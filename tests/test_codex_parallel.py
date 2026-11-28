"""Unit tests for the read-only dispatcher, using mocked bridge processes."""

from __future__ import annotations

from contextlib import redirect_stderr, redirect_stdout
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest import mock

PARALLEL_PATH = (
    Path(__file__).resolve().parent.parent / "skills" / "codex-collab" / "scripts" / "codex_parallel.py"
)
spec = importlib.util.spec_from_file_location("codex_parallel", PARALLEL_PATH)
assert spec and spec.loader
parallel = importlib.util.module_from_spec(spec)
with mock.patch.object(sys, "path", [str(PARALLEL_PATH.parent), *sys.path]):
    spec.loader.exec_module(parallel)


class TestParallel(unittest.TestCase):
    def invoke(self, manifest, *args, tasks_file="-"):
        stdout, stderr = io.StringIO(), io.StringIO()
        with (
            mock.patch.object(sys, "stdin", io.StringIO(json.dumps(manifest))),
            redirect_stdout(stdout),
            redirect_stderr(stderr),
        ):
            code = parallel.main(["--tasks-file", tasks_file, *args])
        return code, stdout.getvalue(), stderr.getvalue()

    @mock.patch("subprocess.run")
    def test_fast_cli_default_and_task_overrides_are_forwarded(self, run):
        run.side_effect = lambda cmd, **kwargs: self.worker_result(cmd, 0)
        tasks = [
            {"mode": "ask", "prompt": "first", "model": "default"},
            {"mode": "ask", "prompt": "second", "model": "enabled", "fast": True},
            {"mode": "ask", "prompt": "third", "model": "disabled", "fast": False},
        ]
        for cli_fast in (False, True):
            with self.subTest(cli_fast=cli_fast):
                run.reset_mock()
                code, _, err = self.invoke(tasks, *(["--fast"] if cli_fast else []))
                self.assertEqual((code, err), (0, ""))
                self.assertEqual({
                    next(arg for arg in call.args[0] if arg.startswith("--model=")): "--fast" in call.args[0]
                    for call in run.call_args_list
                }, {"--model=default": cli_fast, "--model=enabled": True, "--model=disabled": False})

    @mock.patch("subprocess.run")
    def test_rejects_non_boolean_fast_without_starting_workers(self, run):
        for value in (0, "true", None):
            with self.subTest(value=value):
                code, out, err = self.invoke([{"mode": "ask", "prompt": "check", "fast": value}])
                self.assertEqual((code, out), (2, ""))
                self.assertIn("fast must be a boolean", err)
        run.assert_not_called()

    @mock.patch("subprocess.run")
    def test_rejects_edit_and_resume_before_starting_any_worker(self, run):
        for mode in ("edit", "resume", "Ask", None, []):
            with self.subTest(mode=mode):
                code, out, err = self.invoke([
                    {"mode": "ask", "prompt": "valid"},
                    {"mode": mode, "prompt": "invalid"},
                ])
                self.assertEqual((code, out), (2, ""))
                self.assertIn("strictly read-only", err)
                self.assertIn("Single-Writer Rule", err)
        run.assert_not_called()

    @mock.patch("subprocess.run")
    def test_rejects_invalid_worker_counts_and_task_lists(self, run):
        ask = {"mode": "ask", "prompt": "check"}
        for count in (0, -1, 5, True, "3", 2.0, None):
            with self.subTest(count=count):
                self.assertEqual(self.invoke({"tasks": [ask], "max_workers": count})[0], 2)
        for count in ("0", "-1", "5", "abc"):
            self.assertEqual(self.invoke([ask], "--max-workers", count)[0], 2)
        for tasks in ([], [ask, None], [ask, {**ask, "id": "task-1"}], [ask, {"mode": "ask"}],
                      [ask, {"mode": "review", "uncommitted": "yes"}],
                      [ask, {"mode": "review"}],
                      [ask, {"mode": "ask", "prompt": "x", "scope_paths": ["src", 42]}],
                      [ask, {**ask, "scope_paths": ["../outside"]}],
                      [ask, {**ask, "scope_paths": ["/absolute"]}],
                      [ask, {**ask, "scope_paths": ["src,,tests"]}]):
            with self.subTest(tasks=tasks):
                self.assertEqual(self.invoke(tasks)[0], 2)
        run.assert_not_called()

    @mock.patch("subprocess.run")
    def test_rejects_scope_symlink_outside_workdir_before_running_workers(self, run):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            module = root / "module"
            module.mkdir()
            outside = root / "outside"
            outside.mkdir()
            try:
                (module / "link").symlink_to(outside, target_is_directory=True)
            except (OSError, NotImplementedError) as exc:
                self.skipTest(f"directory symlinks unavailable: {exc}")
            code, out, err = self.invoke([
                {"mode": "ask", "prompt": "valid"},
                {"mode": "ask", "prompt": "invalid", "workdir": str(module), "scope_paths": ["link"]},
            ])
        self.assertEqual((code, out), (2, ""))
        self.assertIn("path resolves outside workdir", err)
        run.assert_not_called()

    @staticmethod
    def worker_result(cmd, code, thread_id=""):
        fields = {
            3: "route_to: gemini\n",
            4: "refused: true\nlearned_blocked_paths: [\"module/file.py\"]\n",
        }
        return subprocess.CompletedProcess(cmd, code, stdout=(
            "=== CODEX RESULT ===\n"
            f"exit_code: {code}\n"
            f"thread_id: {thread_id or 'N/A'}\n"
            "effective_workdir: /project/module\n"
            'usage: {"input_tokens": 7}\n'
            f"{fields.get(code, '')}"
            "--- RESPONSE ---\nworker response\n"
        ), stderr="")

    def test_runs_read_only_workers_concurrently_and_reports_in_manifest_order(self):
        gate = threading.Barrier(3)
        last_worker_running = threading.Event()
        prompt_files = []
        prompt = 'Read "module".\nThen summarize 日本語.'
        manifest = {"workdir": "/project", "tasks": [
            {"id": "arch-review", "mode": "review", "uncommitted": True, "config": "/config/arch.json"},
            {"mode": "ask", "prompt": prompt, "preset": "plan", "scope_paths": ["module", "tests"]},
            {"id": "regression-review", "mode": "review", "prompt": "Check regressions", "base": "main",
             "workdir": "/different", "model": "gpt-6.2-sol", "effort": "high"},
        ]}

        def fake_run(cmd, **kwargs):
            self.assertEqual(cmd[:3], [sys.executable, "-X", "utf8"])
            self.assertFalse(kwargs["check"])
            self.assertIn("--data-dir=/data", cmd)
            gate.wait(timeout=5)
            if "--uncommitted" in cmd:
                self.assertTrue(last_worker_running.wait(timeout=5))
                self.assertIn("--workdir=/project", cmd)
                self.assertIn("--config=/config/arch.json", cmd)
                self.assertFalse(any(arg.startswith("--prompt-file=") for arg in cmd))
                return self.worker_result(cmd, 0, "native-thread")
            self.assertIn("--config=/config/default.json", cmd)
            prompt_file = Path(next(arg.split("=", 1)[1] for arg in cmd if arg.startswith("--prompt-file=")))
            prompt_files.append(prompt_file)
            if "--mode=ask" in cmd:
                self.assertEqual(prompt_file.read_text(encoding="utf-8"), prompt)
                self.assertIn("--scope-paths=module", cmd)
                self.assertIn("--scope-paths=tests", cmd)
                self.assertIn("--preset=plan", cmd)
                return self.worker_result(cmd, 3)
            self.assertIn("--base=main", cmd)
            self.assertIn("--workdir=/different", cmd)
            self.assertIn("--model=gpt-6.2-sol", cmd)
            self.assertIn("--effort=high", cmd)
            last_worker_running.set()
            return self.worker_result(cmd, 4, "refused-thread")

        for machine_readable in (False, True):
            with self.subTest(json=machine_readable), mock.patch("subprocess.run", side_effect=fake_run) as run:
                last_worker_running.clear()
                args = ["--data-dir", "/data", "--config", "/config/default.json"]
                if machine_readable:
                    args.append("--json")
                code, out, err = self.invoke(manifest, *args)
                self.assertEqual((code, err), (4, ""))
                self.assertEqual(run.call_count, 3)
                self.assertTrue(all(not path.exists() for path in prompt_files))
                if machine_readable:
                    report = json.loads(out)
                    self.assertEqual([report[key] for key in ("total", "succeeded", "blocked", "refused", "failed", "max_workers")],
                                     [3, 1, 1, 1, 0, 3])
                    self.assertEqual([task["id"] for task in report["tasks"]], ["arch-review", "task-2", "regression-review"])
                    first, second, third = report["tasks"]
                    self.assertEqual(first["thread_id"], "native-thread")
                    self.assertEqual(first["effective_workdir"], "/project/module")
                    self.assertEqual(first["usage"], {"input_tokens": 7})
                    self.assertEqual(first["response"], "worker response")
                    self.assertEqual(second["route_to"], "gemini")
                    self.assertTrue(third["refused"])
                    self.assertIn("learned_blocked_paths", third)
                else:
                    self.assertTrue(out.startswith("=== CODEX PARALLEL RESULT ===\n"))
                    self.assertIn("total: 3 | succeeded: 1 | blocked: 1 | refused: 1 | failed: 0 | max_workers: 3", out)
                    self.assertLess(out.index("--- TASK: arch-review"), out.index("--- TASK: task-2"))
                    self.assertLess(out.index("--- TASK: task-2"), out.index("--- TASK: regression-review"))
                    self.assertEqual(out.count("worker response"), 3)

    @mock.patch("subprocess.run")
    def test_json_receipts_keep_safety_and_routing_markers_with_optional_raw_stdout(self, run):
        interrupted = (
            "=== CODEX RESULT ===\nthread_id: interrupted-thread\neffective_workdir: /project/module\n"
            "service_tier: priority\nexit_code: 4\nrefused: true\ninterrupted_by_safety: true\n"
            "server_error: policy interruption\npartial_changes: module/file.py\n"
            'usage: {"input_tokens": 7}\n--- RESPONSE ---\nworker response\n'
            "--- STDERR ---\nCLI diagnostics\n"
        )
        blocked = (
            "=== CODEX RESULT ===\nservice_tier: standard\nexit_code: 3\nroute_to: gemini\n"
            "blocked_reason: prompt_preflight\npreflight_warning: scope warning\n"
            "--- RESPONSE ---\nlocal handoff\n"
        )
        tasks = [{"mode": "ask", "prompt": "check"}] * 2
        for include_raw in (False, True):
            with self.subTest(include_raw=include_raw):
                run.side_effect = [
                    subprocess.CompletedProcess([], 4, interrupted, "bridge diagnostics\n"),
                    subprocess.CompletedProcess([], 3, blocked, ""),
                ]
                args = ["--json", "--max-workers", "1"]
                if include_raw:
                    args.append("--include-raw")
                code, out, err = self.invoke(tasks, *args)
                self.assertEqual((code, err), (4, ""))
                first, second = json.loads(out)["tasks"]
                self.assertEqual(first["response"], "worker response")
                self.assertEqual(first["exit_code"], 4)
                self.assertEqual(first["thread_id"], "interrupted-thread")
                self.assertEqual(first["effective_workdir"], "/project/module")
                self.assertEqual(first["service_tier"], "priority")
                self.assertIs(first["refused"], True)
                self.assertIs(first["interrupted_by_safety"], True)
                self.assertEqual(first["server_error"], "policy interruption")
                self.assertEqual(first["partial_changes"], "module/file.py")
                self.assertEqual(first["usage"], {"input_tokens": 7})
                self.assertIn("bridge diagnostics", first["stderr"])
                self.assertIn("CLI diagnostics", first["stderr"])
                self.assertEqual(second["response"], "local handoff")
                self.assertEqual(second["exit_code"], 3)
                self.assertEqual(second["service_tier"], "standard")
                self.assertEqual(second["route_to"], "gemini")
                self.assertEqual(second["blocked_reason"], "prompt_preflight")
                self.assertEqual(second["preflight_warning"], "scope warning")
                if include_raw:
                    self.assertEqual(first["stdout"], interrupted)
                    self.assertEqual(second["stdout"], blocked)
                else:
                    self.assertNotIn("stdout", first)
                    self.assertNotIn("stdout", second)

    def test_system_errors_win_in_manifest_order_and_keep_all_output(self):
        tasks = [
            {"mode": "ask", "prompt": "check", "model": str(code)}
            for code in (4, 3, 127, 2)
        ]

        def fake_run(cmd, **kwargs):
            model = next(arg.split("=")[1] for arg in cmd if arg.startswith("--model="))
            if model == "127":
                raise FileNotFoundError("bridge launcher unavailable")
            return self.worker_result(cmd, int(model))

        with mock.patch("subprocess.run", side_effect=fake_run):
            code, out, err = self.invoke(tasks, "--json", "--max-workers", "2")
        self.assertEqual((code, err), (127, ""))
        report = json.loads(out)
        self.assertEqual(report["failed"], 2)
        self.assertEqual(report["max_workers"], 2)
        self.assertEqual([task["exit_code"] for task in report["tasks"]], [4, 3, 127, 2])
        self.assertIn("bridge launcher unavailable", report["tasks"][2]["stderr"])

    def test_manifest_file_and_cli_defaults(self):
        with tempfile.TemporaryDirectory() as temporary:
            manifest_path = Path(temporary) / "task file.json"
            manifest_path.write_text(
                '{"workdir":"manifest","max_workers":3,"tasks":[{"mode":"review","commit":"abc123"}]}',
                encoding="utf-8-sig",
            )
            with mock.patch("subprocess.run", side_effect=lambda cmd, **kwargs: self.worker_result(cmd, 0)) as run:
                code, out, err = self.invoke(None, "--workdir", "cli", "--max-workers", "1", "--json",
                                             tasks_file=str(manifest_path))
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(json.loads(out)["max_workers"], 1)
        self.assertIn("--workdir=cli", run.call_args.args[0])
        self.assertIn("--commit=abc123", run.call_args.args[0])


if __name__ == "__main__":
    unittest.main()
