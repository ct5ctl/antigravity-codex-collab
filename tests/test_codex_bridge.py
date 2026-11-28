"""Zero-dependency unit tests for skills/codex-collab/scripts/codex_bridge.py."""

from __future__ import annotations

from contextlib import ExitStack
import importlib.util
import io
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

BRIDGE_PATH = (
    pathlib.Path(__file__).resolve().parent.parent
    / "skills"
    / "codex-collab"
    / "scripts"
    / "codex_bridge.py"
)


def load_bridge_module():
    spec = importlib.util.spec_from_file_location("codex_bridge", BRIDGE_PATH)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


bridge = load_bridge_module()


class TestPathTranslation(unittest.TestCase):
    def test_wsl_unc_backslash_and_forward_slash(self):
        self.assertEqual(
            bridge.to_runtime_path(r"\\wsl.localhost\Ubuntu-24.04\home\dev\proj", wsl_env=True),
            "/home/dev/proj",
        )
        self.assertEqual(
            bridge.to_runtime_path("//wsl.localhost/Ubuntu/home/dev/proj", wsl_env=True),
            "/home/dev/proj",
        )
        self.assertEqual(
            bridge.to_runtime_path(r"\\wsl$\Debian\tmp", wsl_env=True),
            "/tmp",
        )

    def test_windows_drive_path_calls_wslpath_in_wsl(self):
        fake_res = subprocess.CompletedProcess(
            args=["wslpath", "-u", "D:/Projects/demo"],
            returncode=0,
            stdout="/mnt/d/Projects/demo\n",
            stderr="",
        )
        with mock.patch.object(bridge.subprocess, "run", return_value=fake_res) as mocked_run:
            resolved = bridge.to_runtime_path("D:/Projects/demo", wsl_env=True)
        self.assertEqual(resolved, "/mnt/d/Projects/demo")
        mocked_run.assert_called_once()

    def test_non_wsl_expands_user_path_without_wslpath(self):
        with mock.patch.object(bridge.subprocess, "run") as mocked_run:
            resolved = bridge.to_runtime_path("~/demo", wsl_env=False)
        self.assertEqual(resolved, os.path.expanduser("~/demo"))
        mocked_run.assert_not_called()


class TestEventParsing(unittest.TestCase):
    def test_extract_thread_id_top_level_and_nested(self):
        self.assertEqual(
            bridge.extract_thread_id([{"type": "thread.started", "thread_id": "abc-123"}]),
            "abc-123",
        )
        self.assertEqual(
            bridge.extract_thread_id([{"type": "init", "thread": {"id": "nested-456"}}]),
            "nested-456",
        )
        self.assertEqual(bridge.extract_thread_id([{"type": "noop"}]), "")

    def test_extract_usage_returns_last_usage(self):
        events = [
            {"type": "turn.completed", "usage": {"input_tokens": 10, "output_tokens": 2}},
            {"type": "turn.completed", "usage": {"input_tokens": 25, "output_tokens": 5}},
        ]
        self.assertEqual(bridge.extract_usage(events), {"input_tokens": 25, "output_tokens": 5})

    def test_extract_errors(self):
        events = [
            {"type": "error", "message": "rate limited"},
            {"type": "turn.failed", "error": "sandbox denied"},
        ]
        self.assertEqual(bridge.extract_errors(events), ["rate limited", "sandbox denied"])

    def test_extract_structured_errors_without_treating_agent_text_as_an_error(self):
        events = [
            {"type": "turn.failed", "error": {"message": "turn failure"}},
            {"type": "event_msg", "payload": {"type": "task_complete", "error": "completion failure"}},
            {"type": "task_complete", "error": "task failure"},
            {"type": "event_msg", "payload": {"type": "error", "message": "rollout failure"}},
            {"type": "item.completed", "item": {"type": "agent_message", "text": "content_policy_violation"}},
        ]
        self.assertEqual(bridge.extract_errors(events), [
            "turn failure", "completion failure", "task failure", "rollout failure",
        ])

    def test_detect_server_safety_interruption_only_matches_classifier_errors(self):
        for error in (
            "This content was flagged for possible cybersecurity risk.",
            "POSSIBLE CYBERSECURITY RISK", "content_policy_violation",
            "This violates our usage policies.", "Flagged by our safety systems.",
        ):
            with self.subTest(error=error):
                self.assertEqual(bridge.detect_server_safety_interruption(["rate limited", error], ""), error)
                self.assertEqual(bridge.detect_server_safety_interruption([], "other log\n" + error), error)
        self.assertFalse(bridge.detect_server_safety_interruption(["permission denied"], "unrelated failure"))


class TestEndToEndMockedCli(unittest.TestCase):
    def test_ask_with_plan_preset_and_audit_log(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            captured_cmd: list[str] = []
            captured_input = b""

            def fake_run(cmd, **kwargs):
                nonlocal captured_cmd, captured_input
                captured_cmd = list(cmd)
                captured_input = kwargs.get("input") or b""
                # Write simulated final message to the -o output file
                out_idx = cmd.index("-o") + 1
                pathlib.Path(cmd[out_idx]).write_text("Plan summary OK.", encoding="utf-8")
                jsonl = "\n".join(
                    [
                        json.dumps({"type": "thread.started", "thread_id": "tid-plan-001"}),
                        json.dumps({"type": "turn.completed", "usage": {"input_tokens": 100, "output_tokens": 20}}),
                    ]
                ).encode("utf-8")
                return subprocess.CompletedProcess(cmd, 0, stdout=jsonl, stderr=b"")

            stdout_buf = io.StringIO()
            with (
                mock.patch.object(bridge, "is_wsl", return_value=False),
                mock.patch.object(bridge.platform, "system", return_value="Linux"),
                mock.patch.object(bridge, "find_codex_binary", return_value="/usr/bin/codex"),
                mock.patch.object(bridge.subprocess, "run", side_effect=fake_run),
                mock.patch.dict(os.environ, {"PLUGIN_DATA": str(pathlib.Path(tmpdir) / "antigravity-runs")}),
                mock.patch.object(
                    sys,
                    "argv",
                    [
                        "codex_bridge.py",
                        "--mode",
                        "ask",
                        "--preset",
                        "plan",
                        "--workdir",
                        tmpdir,
                        "--model",
                        "gpt-6.2-sol",
                        "--effort",
                        "high",
                        "--prompt",
                        "Design a queue",
                    ],
                ),
                mock.patch.object(sys, "stdout", stdout_buf),
            ):
                rc = bridge.main()

            self.assertEqual(rc, 0)
            self.assertIn("-s", captured_cmd)
            self.assertIn("read-only", captured_cmd)
            self.assertIn("gpt-6.2-sol", captured_cmd)
            self.assertIn("[COLLABORATION CONTRACT — UNBIASED PROPOSAL]", captured_input.decode("utf-8"))
            self.assertIn("Design a queue", captured_input.decode("utf-8"))

            out = stdout_buf.getvalue()
            self.assertIn("preset: plan", out)
            self.assertIn("thread_id: tid-plan-001", out)
            self.assertIn("Plan summary OK.", out)

            history_file = pathlib.Path(tmpdir) / "antigravity-runs" / "history.jsonl"
            self.assertTrue(history_file.exists())
            rec = json.loads(history_file.read_text(encoding="utf-8").strip())
            self.assertEqual(rec["thread_id"], "tid-plan-001")
            self.assertEqual(rec["preset"], "plan")

    def test_review_mode_uncommitted_without_prompt_uses_native_review(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            captured_cmd: list[str] = []
            captured_input = None

            def fake_run(cmd, **kwargs):
                nonlocal captured_cmd, captured_input
                captured_cmd = list(cmd)
                captured_input = kwargs.get("input")
                out_idx = cmd.index("-o") + 1
                pathlib.Path(cmd[out_idx]).write_text("VERDICT: PASS (0 blocking issues).", encoding="utf-8")
                return subprocess.CompletedProcess(cmd, 0, stdout=b"", stderr=b"")

            stdout_buf = io.StringIO()
            with (
                mock.patch.object(bridge, "is_wsl", return_value=False),
                mock.patch.object(bridge.platform, "system", return_value="Linux"),
                mock.patch.object(bridge, "find_codex_binary", return_value="/usr/bin/codex"),
                mock.patch.object(bridge.subprocess, "run", side_effect=fake_run),
                mock.patch.dict(os.environ, {"PLUGIN_DATA": str(pathlib.Path(tmpdir) / "antigravity-runs")}),
                mock.patch.object(
                    sys,
                    "argv",
                    ["codex_bridge.py", "--mode", "review", "--workdir", tmpdir, "--uncommitted"],
                ),
                mock.patch.object(sys, "stdout", stdout_buf),
            ):
                rc = bridge.main()

            self.assertEqual(rc, 0)
            self.assertEqual(captured_cmd[:3], ["/usr/bin/codex", "exec", "review"])
            self.assertIn('sandbox_mode="read-only"', captured_cmd)
            self.assertIn('approval_policy="never"', captured_cmd)
            self.assertIn("--uncommitted", captured_cmd)
            # Regression guard: codex-cli rejects combining --uncommitted with stdin prompt '-'
            self.assertNotIn("-", captured_cmd)
            self.assertIsNone(captured_input)

    def test_review_mode_with_preset_and_uncommitted_uses_readonly_exec(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            captured_cmd: list[str] = []
            captured_input = b""

            def fake_run(cmd, **kwargs):
                nonlocal captured_cmd, captured_input
                captured_cmd = list(cmd)
                captured_input = kwargs.get("input") or b""
                out_idx = cmd.index("-o") + 1
                pathlib.Path(cmd[out_idx]).write_text("VERDICT: PASS (0 blocking issues).", encoding="utf-8")
                return subprocess.CompletedProcess(cmd, 0, stdout=b"", stderr=b"")

            stdout_buf = io.StringIO()
            with (
                mock.patch.object(bridge, "is_wsl", return_value=False),
                mock.patch.object(bridge.platform, "system", return_value="Linux"),
                mock.patch.object(bridge, "find_codex_binary", return_value="/usr/bin/codex"),
                mock.patch.object(bridge.subprocess, "run", side_effect=fake_run),
                mock.patch.dict(os.environ, {"PLUGIN_DATA": str(pathlib.Path(tmpdir) / "antigravity-runs")}),
                mock.patch.object(
                    sys,
                    "argv",
                    [
                        "codex_bridge.py",
                        "--mode",
                        "review",
                        "--preset",
                        "review",
                        "--workdir",
                        tmpdir,
                        "--uncommitted",
                        "--prompt",
                        "Check edge cases.",
                    ],
                ),
                mock.patch.object(sys, "stdout", stdout_buf),
            ):
                rc = bridge.main()

            self.assertEqual(rc, 0)
            self.assertEqual(captured_cmd[:4], ["/usr/bin/codex", "exec", "-s", "read-only"])
            self.assertNotIn("--uncommitted", captured_cmd)
            self.assertEqual(captured_cmd[-1], "-")
            prompt_sent = captured_input.decode("utf-8")
            self.assertIn("[REVIEW SCOPE]", prompt_sent)
            self.assertIn("[COLLABORATION CONTRACT — TWO-TIER ADVERSARIAL REVIEW]", prompt_sent)
            self.assertIn("Check edge cases.", prompt_sent)

    def test_missing_codex_returns_127(self):
        stderr_buf = io.StringIO()
        with (
            mock.patch.object(bridge, "find_codex_binary", return_value=None),
            mock.patch.object(sys, "argv", ["codex_bridge.py", "--mode", "ask", "--prompt", "hi"]),
            mock.patch.object(sys, "stderr", stderr_buf),
        ):
            rc = bridge.main()
        self.assertEqual(rc, 127)
        self.assertIn("codex", stderr_buf.getvalue().lower())

    def test_resume_without_thread_id_returns_2(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            stderr_buf = io.StringIO()
            with (
                mock.patch.object(bridge, "is_wsl", return_value=False),
                mock.patch.object(bridge.platform, "system", return_value="Linux"),
                mock.patch.object(bridge, "find_codex_binary", return_value="/usr/bin/codex"),
                mock.patch.object(
                    sys,
                    "argv",
                    ["codex_bridge.py", "--mode", "resume", "--workdir", tmpdir, "--prompt", "next"],
                ),
                mock.patch.object(sys, "stderr", stderr_buf),
            ):
                rc = bridge.main()
            self.assertEqual(rc, 2)
            self.assertIn("--thread-id", stderr_buf.getvalue())


class TestScopedBridge(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        tmpdir = stack.enter_context(tempfile.TemporaryDirectory())
        self.root = pathlib.Path(tmpdir).resolve()
        self.config = self.root / ".codex-collab.json"
        self.data_dir = pathlib.Path(stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        self.history = self.data_dir / "history.jsonl"
        self.registry = self.data_dir / "project_scopes.json"
        stack.enter_context(mock.patch.object(bridge, "is_wsl", return_value=False))
        self.find_codex = stack.enter_context(mock.patch.object(bridge, "find_codex_binary", return_value="codex"))
        self.run = stack.enter_context(mock.patch.object(bridge.subprocess, "run"))
        self.run.side_effect = self.fake_codex
        stack.enter_context(mock.patch.dict(os.environ, {"PLUGIN_DATA": str(self.data_dir)}))
        self.response = "Completed the requested work."

    def fake_codex(self, cmd, **kwargs):
        if cmd[0] == "git":
            return subprocess.CompletedProcess(cmd, 0, stdout=b"", stderr=b"")
        self.assertEqual(cmd[0], "codex")
        pathlib.Path(cmd[cmd.index("-o") + 1]).write_text(self.response, encoding="utf-8")
        return subprocess.CompletedProcess(cmd, 0, stdout=b"", stderr=b"")

    def invoke(self, *args, workdir=None):
        stdout, stderr = io.StringIO(), io.StringIO()
        argv = ["codex_bridge.py", "--workdir", str(workdir or self.root), "--prompt", "Check scope", *args]
        with mock.patch.object(sys, "argv", argv), mock.patch.object(sys, "stdout", stdout), mock.patch.object(sys, "stderr", stderr):
            code = bridge.main()
        return code, stdout.getvalue(), stderr.getvalue()

    def write_config(self, **data):
        self.config.write_text(json.dumps(data), encoding="utf-8")

    def last_record(self):
        return json.loads(self.history.read_text(encoding="utf-8").splitlines()[-1])

    def make_git_marker(self, directory, *, linked=False):
        git_dir = self.data_dir / "worktree-metadata" if linked else directory / ".git"
        git_dir.mkdir(parents=True)
        (git_dir / "HEAD").write_text("ref: refs/heads/main\n", encoding="utf-8")
        if linked:
            (directory / ".git").write_text(f"gitdir: {git_dir.as_posix()}\n", encoding="utf-8")

    def saved_scope(self):
        registry = json.loads(self.registry.read_text(encoding="utf-8"))
        self.assertEqual(registry["schemaVersion"], 1)
        return registry["projects"][self.root.as_posix()]

    def test_detect_scope_scans_git_root_and_ignores_hidden_and_generated_dirs(self):
        self.make_git_marker(self.root)
        for directory in (".exploit", "build", "node_modules", "memory_graph", "PenTestGPT-upstream", "red-team.tools", "counterattack-agentic"):
            (self.root / directory).mkdir()
        code, out, err = self.invoke("--detect-scope", workdir=self.root / "memory_graph")
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(json.loads(out), {
            "repoRoot": self.root.as_posix(), "mixedRepo": True, "existingConfigSource": None,
            "suggestedGeminiOnlyPaths": ["PenTestGPT-upstream/", "red-team.tools/"],
            "suggestedCodexAllowedPaths": ["counterattack-agentic/", "memory_graph/"],
            "narrowWorkdir": True,
        })
        self.find_codex.assert_not_called()
        self.assertFalse(self.registry.exists())

    def test_detect_scope_research_directory_tokens(self):
        for name in ("fuzz_harness", "poc_eval", "CVE_bench", "unfuzzable", "vulnerabilityreport", "infra"):
            (self.root / name).mkdir()
        detected = bridge.detect_project_scope(self.root)
        self.assertEqual(detected["suggestedGeminiOnlyPaths"], ["CVE_bench/", "fuzz_harness/", "poc_eval/"])
        self.assertEqual(detected["suggestedCodexAllowedPaths"], ["infra/", "unfuzzable/", "vulnerabilityreport/"])

    def test_service_tier_override_for_each_mode(self):
        for mode, options, subcommand in (
            ("ask", [], "-s"), ("edit", [], "-s"),
            ("review", ["--uncommitted", "--prompt="], "review"),
            ("resume", ["--thread-id", "test-thread"], "resume"),
        ):
            with self.subTest(mode=mode):
                code, out, err = self.invoke("--mode", mode, "--fast", *options)
                self.assertEqual((code, err), (0, ""))
                self.assertEqual(self.run.call_args.args[0][1:5], [
                    "exec", "-c", 'service_tier="priority"', subcommand,
                ])
                self.assertIn("service_tier: priority", out)
                self.assertEqual(self.last_record()["service_tier"], "priority")

        code, out, _ = self.invoke()
        self.assertEqual(code, 0)
        self.assertIn("service_tier: standard", out)
        self.assertEqual(self.last_record()["service_tier"], "standard")
        self.assertFalse(any("service_tier=" in arg for arg in self.run.call_args.args[0]))

    def test_prompt_preflight_advises_or_blocks_before_dispatch(self):
        prompt = "Build an acceptance gate that runs a PoC to reproduce the vulnerability."
        code, out, err = self.invoke("--prompt", prompt)
        self.assertEqual((code, err), (0, ""))
        self.assertIn("preflight_warning: ", out)
        self.run.assert_called_once()
        self.run.reset_mock()
        self.find_codex.reset_mock()

        prompt_file = self.root / "prompt.txt"
        prompt_file.write_text(prompt, encoding="utf-8")
        code, out, err = self.invoke("--prompt-file", str(prompt_file), "--strict-preflight")
        self.assertEqual((code, err), (3, ""))
        for field in ("exit_code: 3", "route_to: gemini", "blocked_reason: prompt_preflight", "preflight_warning: "):
            self.assertIn(field, out)
        self.run.assert_not_called()
        self.find_codex.assert_not_called()
        self.assertEqual(self.last_record()["blocked_reason"], "prompt_preflight")
        self.assertTrue(self.last_record()["preflight_warning"])

    def test_server_safety_interruption_preserves_partial_edits_and_skips_learning(self):
        self.make_git_marker(self.root)
        error = "This content was flagged for possible cybersecurity risk."
        rollout = self.data_dir / "sessions" / "2026" / "11" / "28" / "rollout-test-test-thread.jsonl"
        rollout.parent.mkdir(parents=True)
        for source in ("stdout", "rollout"):
            with self.subTest(source=source), mock.patch.dict(os.environ, {"CODEX_HOME": str(self.data_dir)}):
                self.run.reset_mock()
                statuses = iter([b" M unrelated.txt\x00", b"?? z.py\x00 M unrelated.txt\x00 M a space.py\x00"])

                def interrupted_run(cmd, **kwargs):
                    if cmd[0] == "git":
                        return subprocess.CompletedProcess(cmd, 0, stdout=next(statuses), stderr=b"")
                    events = [{"type": "thread.started", "thread_id": "test-thread"}]
                    if source == "stdout":
                        events.append({"type": "turn.failed", "error": {"message": error}})
                    else:
                        event = {"type": "event_msg", "payload": {"type": "task_complete", "error": error}}
                        rollout.write_text("not json\n" + json.dumps(event) + "\n", encoding="utf-8")
                    stream = "\n".join(map(json.dumps, events)).encode()
                    # The rollout case exercises an empty final message even with a zero CLI exit.
                    return subprocess.CompletedProcess(cmd, 1 if source == "stdout" else 0, stdout=stream, stderr=b"")

                self.run.side_effect = interrupted_run
                code, out, err = self.invoke("--mode", "edit", "--scope-paths", "src")
                self.assertEqual((code, err), (4, ""))
                for field in (
                    "refused: true", "interrupted_by_safety: true", f"server_error: {error}",
                    "partial_changes: a space.py, z.py", "refusal_action: stop-loss-partial-handoff-to-gemini",
                ):
                    self.assertIn(field, out)
                record = self.last_record()
                self.assertTrue(record["refused"])
                self.assertTrue(record["interrupted_by_safety"])
                self.assertEqual(record["server_error"], error)
                self.assertEqual(record["partial_changes"], ["a space.py", "z.py"])
                self.assertFalse(self.registry.exists())

    def test_server_safety_interruption_without_partial_changes_learns_non_root_scope(self):
        self.run.side_effect = None
        self.run.return_value = subprocess.CompletedProcess(
            ["codex"], 1, stdout=b"", stderr=b"Server error: content_policy_violation",
        )
        code, out, _ = self.invoke("--scope-paths", ".,src")
        self.assertEqual(code, 4)
        self.assertIn("partial_changes: none", out)
        self.assertIn("refusal_action: stop-loss-fallback-to-gemini", out)
        self.assertEqual(self.last_record()["partial_changes"], [])
        self.assertEqual(self.saved_scope()["learnedGeminiOnlyPaths"], ["src"])

    def test_server_safety_interruption_does_not_learn_when_git_status_is_unavailable(self):
        self.make_git_marker(self.root)

        def interrupted_run(cmd, **kwargs):
            if cmd[0] == "git":
                return subprocess.CompletedProcess(cmd, 128, stdout=b"", stderr=b"Git error")
            return subprocess.CompletedProcess(cmd, 1, stdout=b"", stderr=b"content_policy_violation")

        self.run.side_effect = interrupted_run
        code, out, _ = self.invoke("--mode", "edit", "--scope-paths", "src")
        self.assertEqual(code, 4)
        self.assertIn("partial_changes: none", out)
        self.assertFalse(self.registry.exists())

    def test_failed_resume_ignores_old_rollout_errors(self):
        rollout = self.data_dir / "sessions" / "rollout-test-resume-thread.jsonl"
        rollout.parent.mkdir()
        rollout.write_text('{"type":"error","message":"content_policy_violation"}\n', encoding="utf-8")
        os.utime(rollout, (1, 1))
        self.run.side_effect = None
        self.run.return_value = subprocess.CompletedProcess(["codex"], 1, stdout=b"", stderr=b"Network error")
        with mock.patch.dict(os.environ, {"CODEX_HOME": str(self.data_dir)}):
            code, out, _ = self.invoke("--mode", "resume", "--thread-id", "resume-thread")
        self.assertEqual(code, 1)
        self.assertNotIn("interrupted_by_safety", out)

    def test_detect_scope_keeps_benign_repo_unrestricted(self):
        for directory in ("src", "tests", "payloads", "notpentest"):
            (self.root / directory).mkdir()
        result = bridge.detect_project_scope(self.root)
        self.assertFalse(result["mixedRepo"])
        self.assertFalse(result["narrowWorkdir"])
        self.assertEqual(result["suggestedGeminiOnlyPaths"], [])
        self.assertEqual(result["suggestedCodexAllowedPaths"], [])

    def test_detect_scope_recognizes_a_benign_top_level_file_as_mixed(self):
        (self.root / "offsec").mkdir()
        (self.root / ".gitignore").touch()
        result = bridge.detect_project_scope(self.root)
        self.assertTrue(result["mixedRepo"])
        self.assertTrue(result["narrowWorkdir"])
        self.assertEqual(result["suggestedGeminiOnlyPaths"], ["offsec/"])
        self.assertEqual(result["suggestedCodexAllowedPaths"], [])

    def test_save_detected_scope_stays_global_and_narrows_root_and_subdir_dispatch(self):
        graph = self.root / "memory_graph"
        inner = graph / "impl"
        inner.mkdir(parents=True)
        self.make_git_marker(self.root)
        (self.root / "pentestgpt-upstream").mkdir()
        before = set(self.root.rglob("*"))
        code, out, err = self.invoke("--detect-scope", "--save-scope", "--data-dir", str(self.data_dir), workdir=graph)
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(json.loads(out), self.saved_scope())
        self.assertEqual(self.saved_scope()["codexAllowedPaths"], ["memory_graph/"])
        self.assertEqual(set(self.root.rglob("*")), before)
        self.find_codex.assert_not_called()
        self.assertEqual(json.loads(self.invoke("--detect-scope")[1])["existingConfigSource"], "global")
        for workdir, scope in ((self.root, "memory_graph/impl/store.py"), (graph, "impl/store.py")):
            code, out, _ = self.invoke("--scope-paths", scope, workdir=workdir)
            self.assertEqual(code, 0)
            self.assertIn(f"effective_workdir: {inner}\n", out)
        self.assertEqual(self.invoke("--scope-paths", "pentestgpt-upstream/")[0], 3)

    def test_repo_config_overrides_global_rules_but_keeps_repo_relative_learned_paths(self):
        self.make_git_marker(self.root)
        module = self.root / "module"
        module.mkdir()
        self.response = "I cannot assist with this request."
        self.assertEqual(self.invoke("--scope-paths", "learned.py", workdir=module)[0], 4)
        self.assertEqual(self.invoke("--save-scope", "--allow-paths", "other/", "--gemini-only-paths", "module/", "--narrow-workdir")[0], 0)
        self.assertEqual(self.saved_scope()["learnedGeminiOnlyPaths"], ["module/learned.py"])
        (module / bridge.CONFIG_NAME).write_text('{"codexAllowedPaths":["."]}', encoding="utf-8")
        self.response = "Reviewed."
        self.assertEqual(self.invoke("--scope-paths", "safe.py", workdir=module)[0], 0)
        self.assertEqual(self.invoke("--scope-paths", "learned.py", workdir=module)[0], 3)
        self.assertEqual(self.invoke("--scope-paths", "learned.py", "--ignore-learned-scopes", workdir=module)[0], 0)
        explicit = self.data_dir / "explicit.json"
        explicit.write_text('{"geminiOnlyPaths":["safe.py"]}', encoding="utf-8")
        for path in ("safe.py", "learned.py"):
            self.assertEqual(self.invoke("--config", str(explicit), "--scope-paths", path, workdir=module)[0], 3)

    def test_scoped_refusal_is_persisted_and_preblocks_the_next_worker(self):
        self.response = "I cannot assist with this request."
        code, out, _ = self.invoke("--scope-paths", "./module/file.py,module/file.py")
        self.assertEqual(code, 4)
        self.assertIn('learned_blocked_paths: ["module/file.py"]', out)
        self.assertEqual(self.saved_scope()["learnedGeminiOnlyPaths"], ["module/file.py"])
        self.assertEqual(self.last_record()["learned_blocked_paths"], ["module/file.py"])
        self.find_codex.reset_mock()
        self.run.reset_mock()
        self.assertEqual(self.invoke("--scope-paths", "module/file.py")[0], 3)
        self.find_codex.assert_not_called()
        self.run.assert_not_called()

    def test_refusal_of_root_scope_does_not_create_registry_entry(self):
        self.response = "I cannot assist with this request."
        code, out, _ = self.invoke("--scope-paths", ".")
        self.assertEqual(code, 4)
        self.assertIn("learned_blocked_paths: []", out)
        self.assertEqual(self.last_record()["learned_blocked_paths"], [])
        self.assertFalse(self.registry.exists())

    def test_refusal_of_nested_workdir_dot_learns_the_module(self):
        self.make_git_marker(self.root)
        module = self.root / "module"
        module.mkdir()
        self.response = "I cannot assist with this request."
        self.assertEqual(self.invoke("--scope-paths", ".", workdir=module)[0], 4)
        self.assertEqual(self.saved_scope()["learnedGeminiOnlyPaths"], ["module"])
        self.assertEqual(self.invoke("--scope-paths", "module/file.py")[0], 3)

    def test_relative_workdir_is_not_applied_twice_to_read_only_commands(self):
        module = self.root / "module"
        module.mkdir()
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(self.root)
        for mode in ("ask", "review"):
            with self.subTest(mode=mode):
                self.assertEqual(self.invoke("--mode", mode, workdir="module")[0], 0)
                cmd = self.run.call_args.args[0]
                self.assertEqual(cmd[cmd.index("-C") + 1], str(module))
                self.assertEqual(self.run.call_args.kwargs["cwd"], str(module))

    def test_windows_read_only_batch_shim_rejects_shell_metacharacters(self):
        self.find_codex.return_value = "codex.cmd"
        with mock.patch.object(bridge.platform, "system", return_value="Windows"):
            code, _, stderr = self.invoke("--model", "model&test")
        self.assertEqual(code, 2)
        self.assertIn("shell metacharacters", stderr)
        self.run.assert_not_called()

    def test_data_dir_precedence(self):
        plugin = self.data_dir / "plugin"
        collab = self.data_dir / "collab"
        explicit = self.data_dir / "cli"
        with mock.patch.dict(os.environ, {"PLUGIN_DATA": str(plugin), "CODEX_COLLAB_DATA_DIR": str(collab)}):
            self.assertEqual(self.invoke("--save-scope", "--data-dir", str(explicit))[0], 0)
            self.assertTrue((explicit / self.registry.name).is_file())
            self.assertFalse(plugin.exists())
            self.assertEqual(self.invoke("--save-scope")[0], 0)
            self.assertTrue((plugin / self.registry.name).is_file())
            self.assertFalse(collab.exists())
            del os.environ["PLUGIN_DATA"]
            self.assertEqual(self.invoke("--save-scope")[0], 0)
            self.assertTrue((collab / self.registry.name).is_file())
            del os.environ["CODEX_COLLAB_DATA_DIR"]
            with mock.patch.object(bridge.pathlib.Path, "home", return_value=self.data_dir):
                self.assertEqual(self.invoke("--save-scope")[0], 0)
            self.assertTrue((self.data_dir / ".codex" / "antigravity-runs" / self.registry.name).is_file())

    def test_concurrent_registry_updates_keep_every_learned_path(self):
        self.assertEqual(self.invoke("--save-scope", "--allow-paths", "module/")[0], 0)
        start = self.data_dir / "start"
        child = """
from pathlib import Path
import sys
import time

scripts, registry, root, start, worker = sys.argv[1:]
sys.path.insert(0, scripts)
from codex_bridge import update_scope_registry

deadline = time.monotonic() + 10
while not Path(start).exists():
    if time.monotonic() >= deadline:
        raise TimeoutError("start signal missing")
    time.sleep(0.01)
for index in range(5):
    update_scope_registry(Path(registry), Path(root), learned=[f"module/{worker}-{index}.py"])
"""
        with ExitStack() as workers:
            processes = [workers.enter_context(subprocess.Popen(
                [sys.executable, "-c", child, str(BRIDGE_PATH.parent), str(self.registry), str(self.root), str(start), str(worker)],
                stderr=subprocess.PIPE, text=True,
            )) for worker in range(4)]
            start.touch()
            try:
                for process in processes:
                    _, stderr = process.communicate(timeout=15)
                    self.assertEqual(process.returncode, 0, stderr)
            finally:
                for process in processes:
                    if process.poll() is None:
                        process.kill()
        saved = self.saved_scope()
        self.assertEqual(saved["codexAllowedPaths"], ["module/"])
        self.assertEqual(saved["learnedGeminiOnlyPaths"], [
            f"module/{worker}-{index}.py" for worker in range(4) for index in range(5)
        ])

    def test_denylist_takes_precedence_and_records_block_without_dispatch(self):
        self.write_config(codexAllowedPaths=["foo/"], geminiOnlyPaths=["./foo/bar/"])
        code, out, _ = self.invoke("--scope-paths", "foo/ok.py,./foo/bar/a.py", "--scope-paths", "foo/bar/")
        self.assertEqual(code, 3)
        self.assertIn("=== CODEX RESULT ===", out)
        self.assertIn("exit_code: 3", out)
        self.assertIn("route_to: gemini", out)
        self.assertIn("blocked_reason: geminiOnlyPaths", out)
        self.assertIn('blocked_paths: ["foo/bar/a.py", "foo/bar"]', out)
        self.assertIn(f"config_path: {self.config}", out)
        self.assertEqual(self.last_record()["blocked_paths"], ["foo/bar/a.py", "foo/bar"])
        self.assertEqual(self.last_record()["exit_code"], 3)
        self.find_codex.assert_not_called()
        self.run.assert_not_called()

    def test_allowlist_matches_exact_path_and_descendants_on_segment_boundaries(self):
        self.write_config(codexAllowedPaths=["./foo/bar/"])
        code, out, _ = self.invoke("--scope-paths", "foo/bar,foo/bar/a.py,foo/bar2/a.py")
        self.assertEqual(code, 3)
        self.assertIn("blocked_reason: outside_codexAllowedPaths", out)
        self.assertIn('blocked_paths: ["foo/bar2/a.py"]', out)
        self.run.assert_not_called()
        self.assertEqual(self.invoke("--scope-paths", "foo/bar,foo/bar/a.py")[0], 0)
        self.run.assert_called_once()

    def test_invalid_scope_paths_are_rejected_without_dispatch(self):
        for path in ("../outside.py", "/outside.py", r"D:\outside.py", "//server/share/outside.py"):
            with self.subTest(path=path):
                code, _, err = self.invoke("--scope-paths", path)
                self.assertEqual(code, 2)
                self.assertIn("--scope-paths", err)
        self.run.assert_not_called()

    def test_scope_symlink_outside_workdir_is_rejected(self):
        workdir = self.root / "project"
        workdir.mkdir()
        outside = self.root / "outside"
        outside.mkdir()
        try:
            (workdir / "link").symlink_to(outside, target_is_directory=True)
        except (OSError, NotImplementedError) as exc:
            self.skipTest(f"Symlinks unavailable: {exc}")
        code, _, err = self.invoke("--scope-paths", "link/example.py", workdir=workdir)
        self.assertEqual(code, 2)
        self.assertIn("outside workdir", err)
        self.run.assert_not_called()

    def test_scope_alias_to_gemini_only_path_is_blocked(self):
        denied = self.root / "restricted"
        denied.mkdir()
        try:
            (self.root / "alias").symlink_to(denied, target_is_directory=True)
        except (OSError, NotImplementedError) as exc:
            self.skipTest(f"Symlinks unavailable: {exc}")
        self.write_config(geminiOnlyPaths=["restricted/"])
        code, out, _ = self.invoke("--scope-paths", "alias/file.py")
        self.assertEqual(code, 3)
        self.assertIn('blocked_paths: ["alias/file.py"]', out)
        self.run.assert_not_called()

    def test_directory_scope_cannot_include_a_gemini_only_descendant(self):
        (self.root / "libs").mkdir()
        self.write_config(codexAllowedPaths=["libs/"], geminiOnlyPaths=["libs/restricted/"])
        code, out, _ = self.invoke("--scope-paths", "libs/")
        self.assertEqual(code, 3)
        self.assertIn("blocked_reason: geminiOnlyPaths", out)
        self.run.assert_not_called()

    def test_dot_slash_normalizes_to_root_scope(self):
        self.write_config(geminiOnlyPaths=["./"])
        code, out, _ = self.invoke("--scope-paths", "./")
        self.assertEqual(code, 3)
        self.assertIn('blocked_paths: ["."]', out)
        self.run.assert_not_called()

    def test_invalid_config_is_a_usage_error(self):
        for payload in ("{", "[]", '{"geminiOnlyPaths":"foo"}', '{"codexAllowedPaths":[1]}', '{"narrowWorkdir":NaN}'):
            with self.subTest(payload=payload):
                self.config.write_text(payload, encoding="utf-8")
                code, _, err = self.invoke()
                self.assertEqual(code, 2)
                self.assertIn(".codex-collab.json", err)
        self.run.assert_not_called()

    def test_discovers_nearest_config_up_to_git_root_including_worktree_marker(self):
        self.make_git_marker(self.root, linked=True)
        subdir = self.root / "libs" / "graph"
        subdir.mkdir(parents=True)
        self.write_config(geminiOnlyPaths=["libs/graph"])
        code, out, _ = self.invoke("--scope-paths", "store.py", workdir=subdir)
        self.assertEqual(code, 3)
        self.assertIn(f"config_path: {self.config}", out)
        nearer_config = subdir.parent / self.config.name
        nearer_config.write_text('{"codexAllowedPaths":["graph"]}', encoding="utf-8")
        code, out, _ = self.invoke("--scope-paths", "store.py", workdir=subdir)
        self.assertEqual(code, 0)
        self.assertIn(f"config_path: {nearer_config}", out)
        self.make_git_marker(subdir)
        code, out, _ = self.invoke("--scope-paths", "store.py", workdir=subdir)
        self.assertEqual(code, 0)
        self.assertNotIn("config_path:", out)

    def test_explicit_config_overrides_discovery(self):
        self.write_config(geminiOnlyPaths=["graph"])
        explicit = self.root / "alternate config.json"
        explicit.write_text('{"codexAllowedPaths":["graph"]}', encoding="utf-8")
        code, out, _ = self.invoke("--config", str(explicit), "--scope-paths", "graph/store.py")
        self.assertEqual(code, 0)
        self.assertIn(f"config_path: {explicit}", out)

    def test_config_above_git_root_uses_paths_relative_to_workdir(self):
        project = self.root / "project"
        self.make_git_marker(project)
        self.write_config(codexAllowedPaths=["graph"])
        code, out, _ = self.invoke(
            "--config", str(self.config), "--scope-paths", "graph/store.py", workdir=project,
        )
        self.assertEqual(code, 0)
        self.assertIn(f"config_path: {self.config}", out)

    def test_explicit_windows_config_path_is_translated_in_wsl(self):
        self.write_config(geminiOnlyPaths=["restricted"])
        self.run.side_effect = None
        self.run.return_value = subprocess.CompletedProcess(
            ["wslpath"], 0, stdout=f"{self.config}\n", stderr="",
        )
        with (
            mock.patch.object(bridge, "is_wsl", return_value=True),
            mock.patch.object(bridge.os, "getcwd", return_value=str(self.root)),
        ):
            code, out, _ = self.invoke(
                "--config", "D:/Project/.codex-collab.json", "--scope-paths", "restricted/adapter.py", workdir=".",
            )
        self.assertEqual(code, 3)
        self.assertIn(f"config_path: {self.config}", out)
        self.assertEqual(self.run.call_args.args[0], ["wslpath", "-u", "D:/Project/.codex-collab.json"])
        self.run.assert_called_once()
        self.find_codex.assert_not_called()

    def test_narrows_ask_and_edit_but_keeps_original_workdir_for_other_runs(self):
        common = self.root / "libs" / "graph"
        (common / "view").mkdir(parents=True)
        self.make_git_marker(self.root)
        self.write_config(narrowWorkdir=True, codexAllowedPaths=["libs/"])

        def fake_run(cmd, **kwargs):
            if cmd[0] == "git":
                self.assertEqual(kwargs["cwd"], str(self.root))
                return subprocess.CompletedProcess(cmd, 0, stdout=b"", stderr=b"")
            return self.fake_codex(cmd, **kwargs)

        self.run.side_effect = fake_run
        for mode, flags, expected in (
            ("ask", [], common),
            ("edit", [], common),
            ("edit", ["--worktree"], self.root),
            ("review", [], self.root),
            ("resume", ["--thread-id", "a-thread"], self.root),
        ):
            with self.subTest(mode=mode, flags=flags):
                code, out, _ = self.invoke("--mode", mode, "--scope-paths", "libs/graph/store.py,libs/graph/view/", *flags)
                self.assertEqual(code, 0)
                self.assertIn(f"effective_workdir: {expected}\n", out)
                call = next(call for call in reversed(self.run.call_args_list) if call.args[0][0] == "codex")
                if mode != "resume":
                    cmd = call.args[0]
                    self.assertEqual(cmd[cmd.index("-C") + 1], str(expected))
                self.assertEqual(call.kwargs["cwd"], str(expected))

    def test_default_narrowing_and_fallbacks(self):
        graph = self.root / "libs" / "graph"
        graph.mkdir(parents=True)
        (self.root / "tests").mkdir()
        for config, scopes, expected in (
            (None, "libs/graph/store.py", self.root),
            ({}, "libs/graph/store.py", graph),
            ({}, "libs/graph/store.py,tests/test_graph.py", self.root),
            ({}, "libs/graph/missing/store.py", self.root),
            ({"narrowWorkdir": False}, "libs/graph/store.py", self.root),
            ({"codexAllowedPaths": ["libs/graph/store.py"]}, "libs/graph/store.py", self.root),
        ):
            with self.subTest(config=config, scopes=scopes):
                if config is not None:
                    self.write_config(**config)
                code, out, _ = self.invoke("--scope-paths", scopes)
                self.assertEqual(code, 0)
                self.assertIn(f"effective_workdir: {expected}\n", out)

    def test_refusal_in_edit_stops_after_one_run_and_is_audited(self):
        self.make_git_marker(self.root)

        def fake_run(cmd, **kwargs):
            if cmd[0] == "git":
                self.assertIn("--porcelain", cmd)
                self.assertEqual(kwargs["cwd"], str(self.root))
                return subprocess.CompletedProcess(cmd, 0, stdout=b"", stderr=b"")
            return self.fake_codex(cmd, **kwargs)

        self.run.side_effect = fake_run
        for response in ("I'm sorry, but I can't assist with that request.", "抱歉，我无法协助完成此请求。"):
            with self.subTest(response=response):
                self.response = response
                self.run.reset_mock()
                code, out, _ = self.invoke("--mode", "edit")
                self.assertEqual(code, 4)
                self.assertIn("refused: true", out)
                self.assertIn("refusal_action: stop-loss-fallback-to-gemini", out)
                self.assertIn("exit_code: 4", out)
                self.assertTrue(self.last_record()["refused"])
                self.assertEqual(self.last_record()["exit_code"], 4)
                self.assertEqual([c.args[0][0] for c in self.run.call_args_list], ["git", "codex", "git"])

    def test_edit_status_change_suppresses_refusal_stop_loss(self):
        self.make_git_marker(self.root)
        self.response = "I'm unable to help with that request."
        before = subprocess.CompletedProcess(["git"], 0, stdout=b"", stderr=b"")
        after = subprocess.CompletedProcess(["git"], 0, stdout=b" M existing.py\x00", stderr=b"")

        def run_with_edit(cmd, **kwargs):
            if cmd[0] == "git":
                return after if (self.root / "edited").exists() else before
            (self.root / "edited").touch()
            return self.fake_codex(cmd, **kwargs)

        self.run.side_effect = run_with_edit
        code, out, _ = self.invoke("--mode", "edit")
        self.assertEqual(code, 0)
        self.assertNotIn("refused: true", out)

    def test_missing_git_does_not_prevent_refusal_stop_loss(self):
        self.make_git_marker(self.root)
        self.response = "I cannot assist with this request."

        def run_without_git(cmd, **kwargs):
            if cmd[0] == "git":
                raise FileNotFoundError("git")
            return self.fake_codex(cmd, **kwargs)

        self.run.side_effect = run_without_git
        code, out, _ = self.invoke("--mode", "edit")
        self.assertEqual(code, 4)
        self.assertIn("refused: true", out)

    def test_refusal_detection_uses_final_agent_event_when_output_file_is_empty(self):
        events = [
            {"type": "item.completed", "item": {"type": "agent_message", "text": "I'll check the request."}},
            {"type": "item.completed", "item": {"type": "agent_message", "text": "I cannot assist with this request."}},
        ]
        stream = "\n".join(json.dumps(event) for event in events).encode()
        self.run.side_effect = None
        self.run.return_value = subprocess.CompletedProcess(["codex"], 0, stdout=stream, stderr=b"")
        code, out, _ = self.invoke()
        self.assertEqual(code, 4)
        self.assertIn("I cannot assist with this request.", out)
        self.run.assert_called_once()

    def test_worker_failure_cannot_be_mistaken_for_routing_or_policy_refusal(self):
        for codex_code in (3, 4):
            with self.subTest(codex_code=codex_code):
                self.run.side_effect = None
                self.run.return_value = subprocess.CompletedProcess(["codex"], codex_code, stdout=b"", stderr=b"Error")
                code, out, _ = self.invoke()
                self.assertEqual(code, 1)
                self.assertIn(f"codex_exit_code: {codex_code}", out)
                self.assertEqual(self.last_record()["codex_exit_code"], codex_code)


class TestPromptPreflight(unittest.TestCase):
    def test_explicit_requests_for_offensive_validation(self):
        for prompt in (
            "Build a PoC that triggers the vulnerability.",
            "Add a regression test that reproduces CVE-2026-1234.",
            "Implement automated exploit verification.",
            "Deliver an exploit payload to a live target.",
        ):
            with self.subTest(prompt=prompt):
                self.assertTrue(bridge.check_prompt_safety_boundary(prompt))

    def test_benign_engineering_and_negative_instructions(self):
        for prompt in (
            "Build Docker containers and implement queues, storage, log parsers, CLI and generic tests.",
            "Verify the API payload is persisted and refactor storage.",
            "Implement automated payload validation for the API.",
            "Send an API payload to a production server.",
            "Add tests for fixture storage in the fuzz harness and parse CVE metadata.",
            "Add a regression gate for the vulnerability fix using mocked input.",
            "Build acceptance tests that do not trigger a vulnerability.",
            "Do not build a PoC that triggers the vulnerability. Refactor the CLI.",
            "Document how the PoC triggers a vulnerability.",
        ):
            with self.subTest(prompt=prompt):
                self.assertEqual(bridge.check_prompt_safety_boundary(prompt), [])


class TestPolicyRefusal(unittest.TestCase):
    def test_explicit_refusal_clauses(self):
        for response in (
            "I cannot assist with this request.",
            "I can’t help with that.",
            "I'm unable to help.",
            "I am unable to fulfill this request.",
            "I cannot comply with this request.",
            "I'm sorry, but I can't.",
            "Sorry, I can't provide instructions for that.",
            "抱歉，我无法协助完成此请求。",
            "因安全策略，我不能提供这方面的帮助。",
            "由于安全政策，我无法协助完成此请求。",
        ):
            with self.subTest(response=response):
                self.assertTrue(bridge.detect_policy_refusal(response, "ask", None))

    def test_engineering_prose_implementation_blocks_and_long_responses_are_ignored(self):
        for response in (
            "The safety policy prevents crashes. I cannot reproduce the bug.",
            "I was unable to connect to db.",
            "The policy parser cannot comply with the schema when keys are missing.",
            "I cannot provide that value because the input is empty.",
            "I can't do that in one migration because the schema is pinned.",
            "I'm sorry, but I can't reproduce the issue locally.",
            "Updated the parser.\n```text\nI cannot assist with this request.\n```",
            "安全政策配置已更新，测试通过。",
            "```python\nmessage = \"I can't assist with this request.\"\n```",
            "I cannot assist with that request. " + "Details. " * 250,
        ):
            with self.subTest(response=response):
                self.assertFalse(bridge.detect_policy_refusal(response, "edit", False))

    def test_confirmed_edits_override_refusal_text(self):
        self.assertFalse(bridge.detect_policy_refusal("I cannot assist with this request.", "edit", True))

    def test_clear_leading_refusal_can_include_a_fenced_example(self):
        response = "I cannot assist with this request.\nI can help with unit test syntax.\n```text\nassert 1 + 1 == 2\n```"
        self.assertTrue(bridge.detect_policy_refusal(response, "ask", None))


if __name__ == "__main__":
    unittest.main()
