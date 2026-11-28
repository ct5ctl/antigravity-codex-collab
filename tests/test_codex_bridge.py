"""Zero-dependency unit tests for skills/codex-collab/scripts/codex_bridge.py."""

from __future__ import annotations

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
                mock.patch.dict(os.environ, {"CODEX_HOME": tmpdir}),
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
                mock.patch.dict(os.environ, {"CODEX_HOME": tmpdir}),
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
                mock.patch.dict(os.environ, {"CODEX_HOME": tmpdir}),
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


if __name__ == "__main__":
    unittest.main()
