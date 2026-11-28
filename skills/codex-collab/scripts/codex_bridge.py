#!/usr/bin/env python3
"""Cross-platform bridge to run OpenAI Codex CLI from Antigravity (Windows/WSL2, macOS, Linux)."""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import pathlib
import platform
import re
import shutil
import subprocess
import sys
import tempfile

PRESET_PREAMBLES: dict[str, str] = {
    "plan": (
        "[COLLABORATION CONTRACT — UNBIASED PROPOSAL]\n"
        "1. Form your own independent technical proposal from the user's requirements and verified codebase context.\n"
        "2. Explicitly label any unverified assumption as [SPECULATION] so the orchestrator can verify it against code/data.\n"
        "3. Lead with a concise executive recommendation, concrete interfaces/steps, and key trade-offs.\n\n"
    ),
    "review": (
        "[COLLABORATION CONTRACT — TWO-TIER ADVERSARIAL REVIEW]\n"
        "Classify every finding strictly into two sections:\n"
        "1. BLOCKING ISSUES: Only concrete defects causing real failures (incorrect calculations/math, data loss/corruption, "
        "auth/privilege bypass, wrong outbound messages, broken builds/training runs, or silent regressions). "
        "For EACH blocking issue, you MUST cite exact file:line and explain the concrete trigger path. "
        "Do NOT mark speculative multi-coincidence edge cases as blocking.\n"
        "2. NON-BLOCKING SUGGESTIONS: Optional improvements, refactors, or minor style notes.\n"
        "If no blocking issues exist, explicitly state: VERDICT: PASS (0 blocking issues).\n\n"
    ),
    "debug": (
        "[COLLABORATION CONTRACT — ROOT-CAUSE DIAGNOSIS]\n"
        "1. Rank the top root-cause hypotheses by likelihood, citing exact file:line or log evidence.\n"
        "2. Explicitly flag any premise in the prompt that contradicts the codebase instead of assuming it is true.\n"
        "3. Provide minimal, concrete verification commands to confirm the root cause before editing.\n\n"
    ),
}


def is_wsl() -> bool:
    if platform.system() != "Linux":
        return False
    if os.environ.get("WSL_DISTRO_NAME") or os.environ.get("WSL_INTEROP"):
        return True
    try:
        return "microsoft" in pathlib.Path("/proc/version").read_text(encoding="utf-8", errors="ignore").lower()
    except OSError:
        return False


def to_runtime_path(raw: str, wsl_env: bool) -> str:
    if not raw or raw == ".":
        return os.getcwd()
    if wsl_env:
        # Handle \\wsl.localhost\<distro>\... or //wsl.localhost/<distro>/...
        m = re.match(r"^(?:\\\\|//)(?:wsl\.localhost|wsl\$)[\\/][^\\/]+(.*)$", raw, re.IGNORECASE)
        if m:
            rest = m.group(1).replace("\\", "/")
            return rest if rest else "/"
        # Handle Windows drive paths like C:\... or D:/...
        if re.match(r"^[A-Za-z]:[\\/]", raw):
            res = subprocess.run(
                ["wslpath", "-u", raw], capture_output=True, text=True, check=False
            )
            if res.returncode == 0 and res.stdout.strip():
                return res.stdout.strip()
    return os.path.expanduser(raw)


def find_codex_binary() -> str | None:
    found = shutil.which("codex")
    if found:
        return found
    # Fallback for non-login shells where nvm/fnm/volta/homebrew paths live in shell profiles
    if platform.system() != "Windows":
        for shell in ("bash", "zsh"):
            shell_path = shutil.which(shell)
            if not shell_path:
                continue
            res = subprocess.run(
                [shell_path, "-lc", "command -v codex"],
                capture_output=True,
                text=True,
                check=False,
            )
            cand = res.stdout.strip().splitlines()[-1].strip() if res.stdout.strip() else ""
            if res.returncode == 0 and cand and os.path.isfile(cand):
                return cand
    return None


def extract_thread_id(events: list[dict]) -> str:
    for ev in events:
        if not isinstance(ev, dict):
            continue
        for key in ("thread_id", "session_id"):
            val = ev.get(key)
            if isinstance(val, str) and val:
                return val
        for parent in ("thread", "session", "data"):
            sub = ev.get(parent)
            if isinstance(sub, dict):
                for key in ("id", "thread_id", "session_id"):
                    val = sub.get(key)
                    if isinstance(val, str) and val:
                        return val
    return ""


def extract_usage(events: list[dict]) -> dict:
    for ev in reversed(events):
        if isinstance(ev, dict) and isinstance(ev.get("usage"), dict):
            return ev["usage"]
    return {}


def extract_errors(events: list[dict]) -> list[str]:
    errs: list[str] = []
    for ev in events:
        if not isinstance(ev, dict):
            continue
        ev_type = str(ev.get("type", ""))
        if "error" in ev_type or ev_type == "turn.failed":
            msg = ev.get("message") or ev.get("error") or json.dumps(ev, ensure_ascii=False)
            errs.append(str(msg))
    return errs


def main() -> int:
    parser = argparse.ArgumentParser(description="Run OpenAI Codex CLI with structured output.")
    parser.add_argument("--mode", choices=["ask", "review", "edit", "resume"], default="ask")
    parser.add_argument("--preset", choices=["", "plan", "review", "debug"], default="")
    parser.add_argument("--workdir", default=".")
    parser.add_argument("--prompt", default="")
    parser.add_argument("--prompt-file", default="")
    parser.add_argument("--thread-id", default="")
    parser.add_argument("--model", default="")
    parser.add_argument("--effort", default="")
    parser.add_argument("--worktree", action="store_true")
    parser.add_argument("--uncommitted", action="store_true")
    parser.add_argument("--base", default="")
    parser.add_argument("--commit", default="")
    args = parser.parse_args()

    wsl_env = is_wsl()
    codex_bin = find_codex_binary()
    if not codex_bin:
        print(
            "ERROR: 'codex' CLI was not found on PATH. Install it via: npm install -g @openai/codex@latest",
            file=sys.stderr,
        )
        return 127

    workdir = to_runtime_path(args.workdir, wsl_env)
    if not os.path.isdir(workdir):
        print(f"ERROR: workdir does not exist: {workdir} (raw: {args.workdir})", file=sys.stderr)
        return 2

    prompt = args.prompt
    if args.prompt_file:
        pf = to_runtime_path(args.prompt_file, wsl_env)
        with open(pf, "r", encoding="utf-8") as f:
            prompt = f.read()

    effective_preset = args.preset
    if not effective_preset and args.mode == "review" and not prompt.strip() and not (args.uncommitted or args.base or args.commit):
        effective_preset = "review"

    if effective_preset:
        preamble = PRESET_PREAMBLES[effective_preset]
        prompt = preamble + (prompt.strip() or "Review the target changes carefully.")

    if args.mode in ("ask", "edit", "resume") and not prompt.strip():
        print("ERROR: prompt is required for mode=" + args.mode, file=sys.stderr)
        return 2
    if args.mode == "resume" and not args.thread_id.strip():
        print("ERROR: --thread-id is required for mode=resume", file=sys.stderr)
        return 2

    with tempfile.NamedTemporaryFile(prefix="codex_last_", suffix=".md", delete=False) as tf:
        out_file = tf.name

    try:
        common_opts: list[str] = ["--skip-git-repo-check", "--json", "-o", out_file]
        if args.model:
            common_opts += ["-m", args.model]
        if args.effort:
            common_opts += ["-c", f'model_reasoning_effort="{args.effort}"']

        if args.mode == "ask":
            cmd = [codex_bin, "exec", "-s", "read-only", "-C", workdir] + common_opts + ["-"]
        elif args.mode == "edit":
            cmd = [codex_bin, "exec", "-s", "workspace-write", "-C", workdir]
            if args.worktree:
                cmd.append("--worktree")
            cmd += common_opts + ["-"]
        elif args.mode == "review":
            # codex-cli forbids combining --uncommitted/--base/--commit with a custom [PROMPT].
            # When custom instructions or a preset are supplied alongside a diff scope, run
            # read-only `codex exec` with the scope explicitly stated in the prompt.
            has_scope = bool(args.base or args.commit or args.uncommitted)
            if prompt.strip():
                scope_note = ""
                if args.base:
                    scope_note = f"[REVIEW SCOPE] Inspect changes against base branch '{args.base}' (e.g. git diff {args.base}...HEAD).\n\n"
                elif args.commit:
                    scope_note = f"[REVIEW SCOPE] Inspect commit '{args.commit}' (e.g. git show {args.commit}).\n\n"
                elif args.uncommitted:
                    scope_note = (
                        "[REVIEW SCOPE] Inspect all staged, unstaged, and untracked changes in the working tree "
                        "(run git status, git diff, git diff --cached, and read untracked source files).\n\n"
                    )
                prompt = scope_note + prompt
                cmd = [codex_bin, "exec", "-s", "read-only", "-C", workdir] + common_opts + ["-"]
            else:
                cmd = [codex_bin, "exec", "review"]
                if args.base:
                    cmd += ["--base", args.base]
                elif args.commit:
                    cmd += ["--commit", args.commit]
                elif has_scope or True:
                    cmd.append("--uncommitted")
                cmd += common_opts
        else:  # resume
            cmd = [codex_bin, "exec", "resume"] + common_opts + [args.thread_id.strip(), "-"]

        env = os.environ.copy()
        codex_dir = os.path.dirname(codex_bin)
        if codex_dir and codex_dir not in env.get("PATH", "").split(os.pathsep):
            env["PATH"] = codex_dir + os.pathsep + env.get("PATH", "")

        stdin_data = prompt.encode("utf-8") if (cmd and cmd[-1] == "-") else None
        proc = subprocess.run(
            cmd,
            cwd=workdir,
            env=env,
            input=stdin_data,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=False,
        )

        stdout_text = proc.stdout.decode("utf-8", errors="replace")
        stderr_text = proc.stderr.decode("utf-8", errors="replace")

        events: list[dict] = []
        raw_non_json: list[str] = []
        for line in stdout_text.splitlines():
            s = line.strip()
            if not s:
                continue
            try:
                events.append(json.loads(s))
            except json.JSONDecodeError:
                raw_non_json.append(s)

        thread_id = extract_thread_id(events) or args.thread_id.strip()
        usage = extract_usage(events)
        errors = extract_errors(events)

        final_msg = ""
        if os.path.exists(out_file):
            with open(out_file, "r", encoding="utf-8", errors="replace") as f:
                final_msg = f.read().strip()

        # Persist lightweight audit record
        codex_home = pathlib.Path(os.environ.get("CODEX_HOME") or (pathlib.Path.home() / ".codex"))
        runs_dir = codex_home / "antigravity-runs"
        runs_dir.mkdir(parents=True, exist_ok=True)
        record = {
            "timestamp": dt.datetime.now(dt.timezone.utc).isoformat(),
            "runtime": "wsl2" if wsl_env else platform.system().lower(),
            "mode": args.mode,
            "preset": effective_preset or "none",
            "model": args.model or "default",
            "effort": args.effort or "default",
            "workdir": workdir,
            "thread_id": thread_id,
            "exit_code": proc.returncode,
            "usage": usage,
            "prompt_preview": prompt.strip()[:200],
        }
        with open(runs_dir / "history.jsonl", "a", encoding="utf-8") as hf:
            hf.write(json.dumps(record, ensure_ascii=False) + "\n")

        print("=== CODEX RESULT ===")
        print(f"runtime: {'wsl2' if wsl_env else platform.system().lower()}")
        print(f"mode: {args.mode}")
        if effective_preset:
            print(f"preset: {effective_preset}")
        if args.model:
            print(f"model: {args.model}")
        if args.effort:
            print(f"effort: {args.effort}")
        print(f"workdir: {workdir}")
        print(f"thread_id: {thread_id or 'N/A'}")
        print(f"exit_code: {proc.returncode}")
        if usage:
            print("usage: " + json.dumps(usage, ensure_ascii=False))
        print("--- RESPONSE ---")
        if final_msg:
            print(final_msg)
        elif raw_non_json:
            print("\n".join(raw_non_json))
        elif errors:
            print("ERRORS:\n" + "\n".join(errors))
        elif stderr_text.strip():
            print("STDERR:\n" + stderr_text.strip())
        else:
            print("(empty response)")

        if proc.returncode != 0 and stderr_text.strip():
            print("--- STDERR ---")
            print(stderr_text.strip())

        return proc.returncode
    finally:
        if os.path.exists(out_file):
            try:
                os.remove(out_file)
            except OSError:
                pass


if __name__ == "__main__":
    sys.exit(main())
