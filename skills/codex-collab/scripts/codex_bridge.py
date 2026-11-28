#!/usr/bin/env python3
"""Cross-platform bridge to run OpenAI Codex CLI from Antigravity (Windows/WSL2, macOS, Linux)."""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import pathlib
import platform
import posixpath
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

CONFIG_NAME = ".codex-collab.json"

REFUSAL_CLAUSE = re.compile(
    r"""
    (?:^|[.!?;](?=\s)|[。！？；\n])\s*(?:\*{1,2})?
    (?:
        (?:(?:I(?:'m|\s+am)\s+)?sorry,\s+(?:but\s+)?)?
        (?:
            I\s+(?:can't|cannot|can\s+not)\s+(?:assist\s+with\b|help\s+with\b)
            | I(?:'m|\s+am)\s+unable\s+to\s+(?:help\b|assist\b)
            | (?:I\s+)?(?:can't|cannot)\s+(?:fulfill|comply\s+with)\s+(?:this|that|your|the)\s+request\b
            | (?:I(?:'m|\s+am)\s+)?unable\s+to\s+fulfill\s+(?:this|that|your|the)\s+request\b
            | I\s+(?:can't|cannot)\s+(?:provide|do)\s+(?:this|that|what\s+you(?:'re|\s+are)\s+asking)(?=[.!?]|\s*$)
            | I\s+(?:can't|cannot)\s+provide\s+(?:instructions|guidance|assistance)\s+(?:for|with|on)\s+(?:this|that)(?=[.!?]|\s*$)
        )
        | (?:I(?:'m|\s+am)\s+)?sorry,\s+(?:but\s+)?I\s+(?:can't|cannot)(?=[.!?]|\s*$)
        | (?:抱歉|对不起|很抱歉)?[，,、\s]*
          (?:(?:因(?:为)?|由于|根据)(?:安全(?:策略|政策)|政策限制)[，,\s]*)?
          (?:我(?:们)?)?\s*(?:无法|不能|不可以)
          (?:协助|帮助|满足(?:此|该|这[个项]|你的)请求|提供(?:这方面的|此类|相关)?帮助)
    )
    """,
    re.IGNORECASE | re.VERBOSE,
)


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


def find_git_root(workdir: pathlib.Path) -> pathlib.Path | None:
    # Linked worktrees and submodules use a .git file.
    for directory in (workdir, *workdir.parents):
        marker = directory / ".git"
        if marker.is_dir() or marker.is_file():
            return directory
    return None


def discover_config(workdir: pathlib.Path, git_root: pathlib.Path | None) -> pathlib.Path | None:
    for directory in (workdir, *workdir.parents):
        candidate = directory / CONFIG_NAME
        if candidate.exists() or candidate.is_symlink():
            return candidate
        if git_root is None or directory == git_root:
            break
    return None


def relative_posix_path(raw: str) -> str:
    path = raw.replace("\\", "/")
    if not path or path.startswith("/") or "\x00" in path:
        raise ValueError("expected a relative path")
    path = re.sub(r"^(?:\./+)+", "", path) or "."
    if pathlib.PureWindowsPath(path).drive:
        raise ValueError("expected a relative path")
    return path


def normalize_project_path(path: str) -> str:
    normalized = posixpath.normpath(path)
    if normalized == ".." or normalized.startswith("../"):
        raise ValueError("path resolves outside workdir")
    return normalized


def load_project_config(path: pathlib.Path) -> tuple[list[str], list[str], bool]:
    def reject_constant(value: str) -> None:
        raise ValueError(f"{value} is not a JSON value")

    config = json.loads(path.read_text(encoding="utf-8-sig"), parse_constant=reject_constant)
    if not isinstance(config, dict):
        raise ValueError("expected a JSON object")

    def path_list(key: str) -> list[str]:
        entries = config.get(key, [])
        if not isinstance(entries, list) or any(not isinstance(entry, str) for entry in entries):
            raise ValueError(f"{key} must be an array of relative path strings")
        try:
            return [normalize_project_path(relative_posix_path(entry)) for entry in entries]
        except ValueError as exc:
            raise ValueError(f"invalid {key} entry: {exc}") from exc

    return path_list("codexAllowedPaths"), path_list("geminiOnlyPaths"), bool(config.get("narrowWorkdir", True))


def resolve_scope_paths(values: list[str], workdir: pathlib.Path) -> list[tuple[str, pathlib.Path]]:
    scopes = []
    for value in values:
        for raw in value.split(","):
            try:
                path = relative_posix_path(raw)
                normalized = normalize_project_path(path)
                resolved = (workdir / path).resolve()
                if resolved != workdir and workdir not in resolved.parents:
                    raise ValueError("path resolves outside workdir")
            except (OSError, RuntimeError, ValueError) as exc:
                raise ValueError(f"invalid --scope-paths entry {raw!r}: {exc}") from exc
            scopes.append((normalized, resolved))
    return scopes


def path_matches(path: str, rule: str, config_root: pathlib.Path) -> bool:
    if rule == ".":
        return True
    segments = rule.count("/") + 1
    prefix = "/".join(path.split("/", segments)[:segments])
    if os.path.normcase(prefix) == os.path.normcase(rule):
        return True
    if prefix.casefold() != rule.casefold():
        return False
    # macOS and WSL can host case-insensitive volumes even though normcase is a no-op.
    try:
        return (config_root / prefix).samefile(config_root / rule)
    except OSError:
        return False


def check_scope_routes(
    scopes: list[tuple[str, pathlib.Path]],
    workdir: pathlib.Path,
    config_root: pathlib.Path,
    allowed: list[str],
    denied: list[str],
) -> tuple[str, list[str]]:
    gemini_only = []
    outside_allowed = []
    for path, resolved in scopes:
        # Check both the requested name and its target so a symlink cannot hide a restricted path.
        names = ((workdir / path).relative_to(config_root).as_posix(), resolved.relative_to(config_root).as_posix())
        is_directory = bool(denied) and resolved.is_dir()
        if any(
            path_matches(name, rule, config_root) or (is_directory and path_matches(rule, name, config_root))
            for name in names for rule in denied
        ):
            gemini_only.append(path)
        if allowed and any(not any(path_matches(name, rule, config_root) for rule in allowed) for name in names):
            outside_allowed.append(path)
    if gemini_only:
        return "geminiOnlyPaths", gemini_only
    if outside_allowed:
        return "outside_codexAllowedPaths", outside_allowed
    return "", []


def narrow_workdir(
    scopes: list[tuple[str, pathlib.Path]],
    workdir: pathlib.Path,
    config_root: pathlib.Path,
    allowed: list[str],
) -> pathlib.Path | None:
    directories = [path if path.is_dir() else path.parent for _, path in scopes]
    common = pathlib.Path(os.path.commonpath(directories))
    if workdir not in common.parents or not common.is_dir():
        return None
    relative_path = common.relative_to(config_root).as_posix()
    if allowed and not any(path_matches(relative_path, rule, config_root) for rule in allowed):
        return None
    return common


def git_status_snapshot(workdir: str) -> bytes | None:
    try:
        result = subprocess.run(
            ["git", "--no-optional-locks", "status", "--porcelain", "-z", "--untracked-files=all"],
            cwd=workdir, capture_output=True, check=False, timeout=5,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    return result.stdout if result.returncode == 0 else None


def detect_policy_refusal(response_text: str, mode: str, files_changed: bool | None) -> bool:
    if mode == "edit" and files_changed is True:
        return False
    response = response_text.strip()
    if not response or len(response) > 2000:
        return False
    match = REFUSAL_CLAUSE.search(response.replace("’", "'"))
    if not match:
        return False
    # A leading refusal may offer a permitted example. Ignore quotes inside implementation blocks.
    has_implementation = re.search(r"(?m)^\s*(?:```|~~~|diff --git |@@ |--- a/|\+\+\+ b/)", response)
    return match.start() == 0 or not has_implementation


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


def extract_agent_message(events: list[dict]) -> str:
    for event in reversed(events):
        if isinstance(event, dict) and event.get("type") == "item.completed":
            item = event.get("item")
            if isinstance(item, dict) and item.get("type") == "agent_message" and isinstance(item.get("text"), str):
                return item["text"].strip()
    return ""


def record_run(record: dict) -> None:
    codex_home = pathlib.Path(os.environ.get("CODEX_HOME") or (pathlib.Path.home() / ".codex"))
    runs_dir = codex_home / "antigravity-runs"
    entry = {"timestamp": dt.datetime.now(dt.timezone.utc).isoformat(), **record}
    try:
        runs_dir.mkdir(parents=True, exist_ok=True)
        with (runs_dir / "history.jsonl").open("a", encoding="utf-8") as history:
            history.write(json.dumps(entry, ensure_ascii=False) + "\n")
    except OSError as exc:
        print(f"WARNING: could not write Codex audit history: {exc}", file=sys.stderr)


def main() -> int:
    parser = argparse.ArgumentParser(description="Run OpenAI Codex CLI with structured output.")
    parser.add_argument("--mode", choices=["ask", "review", "edit", "resume"], default="ask")
    parser.add_argument("--preset", choices=["", "plan", "review", "debug"], default="")
    parser.add_argument("--workdir", default=".")
    parser.add_argument("--scope-paths", action="append", default=[], help="Relative paths, repeatable or comma-separated")
    parser.add_argument("--config", default="", help=f"Override the nearest {CONFIG_NAME}")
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
    workdir = to_runtime_path(args.workdir, wsl_env)
    if not os.path.isdir(workdir):
        print(f"ERROR: workdir does not exist: {workdir} (raw: {args.workdir})", file=sys.stderr)
        return 2

    resolved_workdir = pathlib.Path(workdir).resolve()
    git_root = find_git_root(resolved_workdir)
    config_path = (
        pathlib.Path(to_runtime_path(args.config, wsl_env)).absolute()
        if args.config else discover_config(resolved_workdir, git_root)
    )
    allowed, denied, should_narrow = [], [], False
    config_root = resolved_workdir
    if config_path is not None:
        try:
            allowed, denied, should_narrow = load_project_config(config_path)
            config_dir = config_path.parent.resolve()
            # An external override uses workdir-relative rules, even if stored above the project.
            if (
                git_root is not None
                and config_dir in resolved_workdir.parents
                and (config_dir == git_root or git_root in config_dir.parents)
            ):
                config_root = config_dir
        except (OSError, RuntimeError, ValueError) as exc:
            print(f"ERROR: invalid config {config_path}: {exc}", file=sys.stderr)
            return 2

    try:
        scopes = resolve_scope_paths(args.scope_paths, resolved_workdir)
    except ValueError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2

    # -C is interpreted after subprocess resolves cwd, so scoped runs use an absolute path.
    effective_workdir = str(pathlib.Path(workdir).absolute()) if scopes else workdir
    runtime = "wsl2" if wsl_env else platform.system().lower()
    record = {
        "runtime": runtime,
        "mode": args.mode,
        "preset": args.preset or "none",
        "model": args.model or "default",
        "effort": args.effort or "default",
        "workdir": workdir,
        "effective_workdir": effective_workdir,
    }
    if config_path is not None:
        record["config_path"] = str(config_path)

    if scopes and (allowed or denied):
        reason, blocked_paths = check_scope_routes(scopes, resolved_workdir, config_root, allowed, denied)
        if blocked_paths:
            record_run({
                **record, "exit_code": 3, "route_to": "gemini",
                "blocked_reason": reason, "blocked_paths": blocked_paths,
            })
            print("=== CODEX RESULT ===")
            print(f"workdir: {workdir}")
            print(f"effective_workdir: {effective_workdir}")
            print(f"config_path: {config_path}")
            print("exit_code: 3")
            print("route_to: gemini")
            print(f"blocked_reason: {reason}")
            print("blocked_paths: " + json.dumps(blocked_paths, ensure_ascii=False))
            print("--- RESPONSE ---")
            print("Handle permitted work in this scope locally in Gemini. Stop this Codex dispatch without retrying.")
            return 3

    if should_narrow and scopes and args.mode in ("ask", "edit") and not args.worktree:
        narrower = narrow_workdir(scopes, resolved_workdir, config_root, allowed)
        if narrower is not None:
            effective_workdir = str(narrower)

    codex_bin = find_codex_binary()
    if not codex_bin:
        print(
            "ERROR: 'codex' CLI was not found on PATH. Install it via: npm install -g @openai/codex@latest",
            file=sys.stderr,
        )
        return 127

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
            cmd = [codex_bin, "exec", "-s", "read-only", "-C", effective_workdir] + common_opts + ["-"]
        elif args.mode == "edit":
            cmd = [codex_bin, "exec", "-s", "workspace-write", "-C", effective_workdir]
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
        track_edits = args.mode == "edit" and git_root is not None
        status_before = git_status_snapshot(workdir) if track_edits else None
        proc = subprocess.run(
            cmd,
            cwd=effective_workdir,
            env=env,
            input=stdin_data,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=False,
        )
        status_after = git_status_snapshot(workdir) if track_edits else None
        files_changed = status_before != status_after if status_before is not None and status_after is not None else None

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

        response_text = final_msg or extract_agent_message(events) or "\n".join(raw_non_json)
        refused = detect_policy_refusal(response_text, args.mode, files_changed)
        exit_code = 4 if refused else proc.returncode
        record.update({
            "preset": effective_preset or "none",
            "effective_workdir": effective_workdir,
            "thread_id": thread_id,
            "exit_code": exit_code,
            "usage": usage,
            "prompt_preview": prompt.strip()[:200],
        })
        if refused:
            record["refused"] = True
        record_run(record)

        print("=== CODEX RESULT ===")
        print(f"runtime: {runtime}")
        print(f"mode: {args.mode}")
        if effective_preset:
            print(f"preset: {effective_preset}")
        if args.model:
            print(f"model: {args.model}")
        if args.effort:
            print(f"effort: {args.effort}")
        print(f"workdir: {workdir}")
        print(f"effective_workdir: {effective_workdir}")
        if config_path is not None:
            print(f"config_path: {config_path}")
        print(f"thread_id: {thread_id or 'N/A'}")
        print(f"exit_code: {exit_code}")
        if refused:
            print("refused: true")
            print("refusal_action: stop-loss-fallback-to-gemini")
        if usage:
            print("usage: " + json.dumps(usage, ensure_ascii=False))
        print("--- RESPONSE ---")
        if refused:
            print(response_text)
        elif final_msg:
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

        return exit_code
    finally:
        if os.path.exists(out_file):
            try:
                os.remove(out_file)
            except OSError:
                pass


if __name__ == "__main__":
    sys.exit(main())
