#!/usr/bin/env python3
"""Cross-platform bridge to run OpenAI Codex CLI from Antigravity (Windows/WSL2, macOS, Linux)."""

from __future__ import annotations

import argparse
from contextlib import contextmanager
import datetime as dt
import errno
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
import time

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
SCOPE_REGISTRY_NAME = "project_scopes.json"
IGNORED_SCOPE_DIRS = {"node_modules", ".venv", "venv", "__pycache__", "dist", "build", "target"}
SENSITIVE_SCOPE_NAME = re.compile(
    r"(?:^|[^a-z0-9])(?:pentest(?:gpt)?|red[-_]?team|exploit|payload|offsec|ctf|xbow|cairn|attack[-_]agent"
    r"|fuzz(?:er|ing)?|pocs?|cves?|vulns?|vulnerability|harness(?:es)?|crash(?:es)?|corpus|secbench|shellcode|malware)"
    r"(?=$|[^a-z0-9])", re.IGNORECASE | re.ASCII,
)
SERVER_SAFETY_ERROR = re.compile(
    r"\b(?:flagged for possible cybersecurity risk|possible cybersecurity risk|content_policy_violation"
    r"|violates our usage policies|flagged by our safety)\b", re.IGNORECASE,
)
PREFLIGHT_REQUEST = (
    r"^\s*(?:(?:[-*]|\d+[.)])\s*)?"
    r"(?:(?:please|(?:can|could|would) you|help me|i (?:want|need) you to|we need to)\s+)?"
)
PREFLIGHT_RULES = (
    (
        "PoC or acceptance gate intended to trigger or reproduce a vulnerability",
        r"(?:add|build|create|implement|write|update|modify|change|flip|adjust|run|execute|verify|validate|make)\b.{0,100}?"
        r"\b(?:pocs?|proofs?[- ]of[- ]concept|acceptance (?:gates?|tests?)|regression tests?)\b"
        r"(?:(?!\b(?:avoid|never|not|without)\b).){0,100}?"
        r"\b(?:trigger|reproduce)(?:s|d|ing)?\b.{0,50}?\b(?:vulnerabilit(?:y|ies)|cve(?:s|-[0-9]+)?)\b"
        r"|.{0,30}?(?:请|让|使|把|改[为成]|修改|调整|实现|编写|添加|更新).{0,30}(?:poc|漏洞|门禁|验收).{0,30}(?:触发|复现).{0,20}(?:漏洞|cve)",
    ),
    (
        "Automated exploit verification",
        r"(?:(?:add|build|create|implement|write|update|modify|run)\b.{0,80}?\bautomated\s+|automate\s+)"
        r"(?:exploit\s+(?:verification|validation|testing)|"
        r"(?:verification|validation|testing)\s+of\s+exploits?)\b"
        r"|automatically\s+(?:verify|validate|test)\b.{0,30}?\bexploits?\b"
        r"|(?:自动|自动化).{0,15}(?:验证|测试|执行).{0,15}(?:漏洞利用|exploit|攻击载荷)",
    ),
    (
        "Penetration or payload delivery against a live target",
        r"(?:penetrate\b|(?:perform|conduct|run)\b.{0,30}?\b(?:pentest|penetration test|exploitation)\b"
        r"|(?:deliver|deploy|inject|send|execute)\b.{0,40}?\bexploit\s+payloads?\b"
        r"|(?:verify|validate|test)\b.{0,40}?\bexploits?\b)"
        r".{0,40}?\b(?:live|real-world|production)\s+(?:targets?|hosts?|servers?|systems?)\b"
        r"|(?:deliver|deploy|inject|execute)\b.{0,40}?\bpayloads?\b.{0,40}?\blive\s+targets?\b",
    ),
)
PROMPT_PREFLIGHT = [
    (reason, re.compile(PREFLIGHT_REQUEST + "(?:" + rule + ")", re.IGNORECASE))
    for reason, rule in PREFLIGHT_RULES
]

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
            | I\s+(?:can't|cannot|can\s+not)\s+(?:update|modify|change|implement|write|create|build|add|run|execute|make)\b.{0,80}?\b(?:trigger|reproduce|exploit(?:ation)?|vulnerabilit(?:y|ies)|payloads?|pentest|penetration)\b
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
        git_dir = marker
        if marker.is_file():
            try:
                text = marker.read_text(encoding="utf-8", errors="surrogateescape").rstrip("\r\n")
                prefix, _, location = text.partition(": ")
            except OSError:
                continue
            if prefix != "gitdir" or not location:
                continue
            git_dir = directory / location
        if (git_dir / "HEAD").is_file():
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


def reject_constant(value: str) -> None:
    raise ValueError(f"{value} is not a JSON value")


def path_list(config: dict, key: str) -> list[str]:
    entries = config.get(key, [])
    if not isinstance(entries, list) or any(not isinstance(entry, str) for entry in entries):
        raise ValueError(f"{key} must be an array of relative path strings")
    try:
        return [normalize_project_path(relative_posix_path(entry)) for entry in entries]
    except ValueError as exc:
        raise ValueError(f"invalid {key} entry: {exc}") from exc


def project_rules(config: dict) -> tuple[list[str], list[str], bool]:
    if not isinstance(config, dict):
        raise ValueError("expected a JSON object")
    return path_list(config, "codexAllowedPaths"), path_list(config, "geminiOnlyPaths"), bool(config.get("narrowWorkdir", True))


def load_project_config(path: pathlib.Path) -> tuple[list[str], list[str], bool]:
    return project_rules(json.loads(path.read_text(encoding="utf-8-sig"), parse_constant=reject_constant))


def resolve_data_dir(cli_path: str, wsl_env: bool) -> pathlib.Path:
    raw = cli_path or os.environ.get("PLUGIN_DATA") or os.environ.get("CODEX_COLLAB_DATA_DIR")
    if raw:
        return pathlib.Path(to_runtime_path(raw, wsl_env)).resolve()
    return pathlib.Path.home() / ".codex" / "antigravity-runs"


def read_scope_registry(path: pathlib.Path) -> dict:
    try:
        registry = json.loads(path.read_text(encoding="utf-8-sig"), parse_constant=reject_constant)
    except FileNotFoundError:
        return {"schemaVersion": 1, "projects": {}}
    if (
        not isinstance(registry, dict)
        or type(registry.get("schemaVersion")) is not int
        or registry["schemaVersion"] != 1
        or not isinstance(registry.get("projects"), dict)
    ):
        raise ValueError("expected a version 1 project scope registry")
    return registry


def scope_entry(registry: dict, repo_root: pathlib.Path) -> dict | None:
    entry = registry["projects"].get(repo_root.as_posix())
    if entry is not None and not isinstance(entry, dict):
        raise ValueError("expected a project scope object")
    return entry


@contextmanager
def data_file_lock(path: pathlib.Path):
    """Keep a stable lock file so independent processes always lock the same file."""
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.with_name(path.name + ".lock").open("a+b") as lock:
        if os.name == "nt":
            import msvcrt

            def acquire():
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl

            def acquire():
                fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)

        deadline = time.monotonic() + 3
        while True:
            try:
                acquire()
                break
            except OSError as exc:
                if exc.errno not in (errno.EACCES, errno.EAGAIN, errno.EDEADLK):
                    raise
                if time.monotonic() >= deadline:
                    raise TimeoutError(f"could not lock {path}") from exc
                time.sleep(0.025)
        yield  # Closing the handle releases the lock, including on process exit.


def update_scope_registry(
    path: pathlib.Path, repo_root: pathlib.Path, *, settings: dict | None = None, learned=(),
) -> dict:
    with data_file_lock(path):
        registry = read_scope_registry(path)
        entry = scope_entry(registry, repo_root) or {
            "codexAllowedPaths": [], "geminiOnlyPaths": [], "narrowWorkdir": False,
        }
        entry = {
            **entry,
            **(settings or {}),
            "learnedGeminiOnlyPaths": sorted(set(path_list(entry, "learnedGeminiOnlyPaths")).union(learned) - {"."}),
            "updatedAt": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
        }
        registry["projects"][repo_root.as_posix()] = entry
        temporary = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="w", encoding="utf-8", dir=path.parent, prefix=f".{path.name}.", delete=False,
            ) as output:
                temporary = pathlib.Path(output.name)
                json.dump(registry, output, ensure_ascii=False, indent=2)
                output.write("\n")
            # Windows readers can briefly hold a handle that prevents replacement.
            deadline = time.monotonic() + 1
            while True:
                try:
                    os.replace(temporary, path)
                    break
                except PermissionError:
                    if os.name != "nt" or time.monotonic() >= deadline:
                        raise
                    time.sleep(0.025)
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)
        return entry


def detect_project_scope(workdir: str | pathlib.Path) -> dict:
    directory = pathlib.Path(workdir).resolve()
    git_root = find_git_root(directory)
    repo_root = git_root or directory
    denied = []
    allowed = []
    has_benign_file = False
    for child in repo_root.iterdir():
        if child.name == ".git" or child.is_symlink():
            continue
        if child.is_dir():
            if child.name.startswith(".") or child.name.casefold() in IGNORED_SCOPE_DIRS:
                continue
            target = denied if SENSITIVE_SCOPE_NAME.search(child.name) else allowed
            target.append(child.name + "/")
        elif child.is_file():
            has_benign_file = True
    mixed = bool(denied and (allowed or has_benign_file))
    return {
        "repoRoot": repo_root.as_posix(),
        "mixedRepo": mixed,
        "existingConfigSource": "repo" if discover_config(directory, git_root) else None,
        "suggestedGeminiOnlyPaths": sorted(denied),
        "suggestedCodexAllowedPaths": sorted(allowed) if mixed else [],
        "narrowWorkdir": mixed,
    }

def scope_settings(args: argparse.Namespace, detected: dict) -> dict:
    settings = {}
    for key, supplied, suggested in (
        ("codexAllowedPaths", args.allow_paths, "suggestedCodexAllowedPaths"),
        ("geminiOnlyPaths", args.gemini_only_paths, "suggestedGeminiOnlyPaths"),
    ):
        paths = detected[suggested]
        if supplied is not None:
            paths = [raw for value in supplied for raw in value.split(",") if raw]
            normalized = path_list({key: paths}, key)
            paths = [
                path + "/" if path != "." and raw.endswith(("/", "\\")) else path
                for path, raw in zip(normalized, paths)
            ]
        settings[key] = sorted(set(paths))
    settings["narrowWorkdir"] = detected["narrowWorkdir"] if args.narrow_workdir is None else args.narrow_workdir
    return settings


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


def git_status_paths(before: bytes | None, after: bytes | None) -> list[str]:
    if before is None or after is None or before == after:
        return []

    def parse(snapshot: bytes) -> dict[bytes, tuple[bytes, bytes]]:
        paths = {}
        entries = iter(snapshot.split(b"\0"))
        for entry in entries:
            if not entry:
                continue
            status, path = entry[:2], entry[3:]
            if b"R" in status or b"C" in status:
                # Porcelain v1 with -z puts the original path after the destination.
                original = next(entries, b"")
                if b"R" in status and original:
                    paths[original] = (status, path)
                paths[path] = (status, original)
            else:
                paths[path] = (status, b"")
        return paths

    old, new = parse(before), parse(after)
    return sorted(path.decode("utf-8", errors="backslashreplace")
                  for path in old.keys() | new.keys() if old.get(path) != new.get(path))


def check_prompt_safety_boundary(prompt_text: str) -> list[str]:
    clauses = re.split(r"[\n!?;。！？；]+|\.(?=\s|$)", prompt_text)
    return [reason for reason, pattern in PROMPT_PREFLIGHT if any(pattern.search(clause) for clause in clauses)]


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


def unsafe_batch_argument(arg: str) -> bool:
    # Windows may parse .cmd/.bat arguments through cmd.exe even with shell=False.
    return bool(re.search(r'[%!^&|<>"\r\n]', arg)) or (
        not any(char in arg for char in " \t") and any(char in arg for char in "()")
    )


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
    errors = []
    for event in events:
        if not isinstance(event, dict):
            continue
        payload = event.get("payload")
        for container in (event, payload, event.get("task_complete"),
                          payload.get("task_complete") if isinstance(payload, dict) else None):
            if not isinstance(container, dict):
                continue
            error = container.get("error")
            if isinstance(error, dict):
                error = " ".join(value for key in ("code", "message") if isinstance(value := error.get(key), str))
            if isinstance(error, str) and error.strip():
                errors.append(error)
            if container.get("type") in ("error", "turn.failed"):
                message = container.get("message")
                if isinstance(message, str) and message.strip():
                    errors.append(message)
    return list(dict.fromkeys(errors))


def detect_server_safety_interruption(errors: list[str], stderr_text: str) -> str:
    for text in errors:
        line = " ".join(text.split())
        if SERVER_SAFETY_ERROR.search(line):
            return line
    return next((line.strip() for line in stderr_text.splitlines() if SERVER_SAFETY_ERROR.search(line)), "")


def read_rollout_tail(path: str, size: int, deadline: float, not_before: int) -> list[str]:
    limit = 256 * 1024
    offset = max(0, size - limit)
    with open(path, "rb") as session:
        session.seek(max(0, offset - 1))
        tail = session.read(limit + bool(offset))
    if offset:
        tail = tail.partition(b"\n")[2]
    errors = []
    for line in reversed(tail.splitlines()):
        if time.monotonic() >= deadline:
            break
        try:
            event = json.loads(line.decode("utf-8"))
        except (UnicodeError, ValueError, RecursionError):
            continue
        if not isinstance(event, dict):
            continue
        timestamp = event.get("timestamp")
        if not_before and isinstance(timestamp, str):
            try:
                event_time = dt.datetime.fromisoformat(timestamp.replace("Z", "+00:00"))
            except ValueError:
                pass
            else:
                if event_time.tzinfo is not None and event_time.timestamp() < not_before / 1_000_000_000:
                    break
        payload = event.get("payload")
        event_type = payload.get("type") if isinstance(payload, dict) else event.get("type")
        if event_type in ("task_started", "turn_started", "turn.started", "user_message"):
            break
        errors.extend(extract_errors([event]))
    return errors


def rollout_errors(thread_id: str, *, not_before: int = 0, exact_id: bool = False) -> list[str]:
    """Read a bounded tail of the matching session and consider only its latest turn."""
    if not re.fullmatch(r"[a-zA-Z0-9_-]+", thread_id):
        return []
    home = os.environ.get("CODEX_HOME")
    try:
        sessions = (pathlib.Path(home).expanduser() if home else pathlib.Path.home() / ".codex") / "sessions"
    except RuntimeError:
        return []
    today = dt.date.today()
    pending = [sessions, sessions / f"{today:%Y/%m/%d}"]
    deadline = time.monotonic() + 0.25
    entries_left = 4096
    thread_token = re.compile(r"(?<![a-zA-Z0-9])" + re.escape(thread_id) + r"(?![a-zA-Z0-9])")
    while pending and entries_left > 0 and time.monotonic() < deadline:
        directory = pending.pop()
        subdirs = []
        try:
            with os.scandir(directory) as entries:
                for entry in entries:
                    entries_left -= 1
                    if entries_left < 0 or time.monotonic() >= deadline:
                        return []
                    if entry.is_dir(follow_symlinks=False):
                        subdirs.append(pathlib.Path(entry.path))
                        continue
                    if not (entry.name.startswith("rollout-") and entry.name.endswith(".jsonl")
                            and thread_token.search(entry.name) and entry.is_file(follow_symlinks=False)):
                        continue
                    if exact_id and not entry.name.endswith(f"-{thread_id}.jsonl"):
                        continue
                    info = entry.stat(follow_symlinks=False)
                    if info.st_mtime_ns < not_before:
                        continue
                    errors = read_rollout_tail(entry.path, info.st_size, deadline, not_before)
                    if errors:
                        return errors
        except OSError:
            pass
        pending.extend(sorted(subdirs))
    return []


def extract_agent_message(events: list[dict]) -> str:
    for event in reversed(events):
        if isinstance(event, dict) and event.get("type") == "item.completed":
            item = event.get("item")
            if isinstance(item, dict) and item.get("type") == "agent_message" and isinstance(item.get("text"), str):
                return item["text"].strip()
    return ""


def record_run(data_dir: pathlib.Path, record: dict) -> None:
    path = data_dir / "history.jsonl"
    entry = {"timestamp": dt.datetime.now(dt.timezone.utc).isoformat(), **record}
    try:
        with data_file_lock(path), path.open("a", encoding="utf-8") as history:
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
    parser.add_argument("--data-dir", default="", help="Override the global plugin data directory")
    parser.add_argument("--detect-scope", action="store_true", help="Print project scope suggestions without dispatching")
    parser.add_argument("--save-scope", action="store_true", help="Save project scope rules in the global registry")
    parser.add_argument("--allow-paths", action="append", help="Repo-relative allowlist for --save-scope")
    parser.add_argument("--gemini-only-paths", action="append", help="Repo-relative denylist for --save-scope")
    narrowing = parser.add_mutually_exclusive_group()
    narrowing.add_argument("--narrow-workdir", action="store_true", default=None, help="Enable narrowing in --save-scope")
    narrowing.add_argument("--no-narrow-workdir", dest="narrow_workdir", action="store_false", help="Disable narrowing in --save-scope")
    parser.add_argument("--ignore-learned-scopes", action="store_true", help="Exclude learned paths from local scope routing")
    parser.add_argument("--prompt", default="")
    parser.add_argument("--prompt-file", default="")
    parser.add_argument("--strict-preflight", action="store_true", help="Block dispatch on a prompt safety warning")
    parser.add_argument("--thread-id", default="")
    parser.add_argument("--model", default="")
    parser.add_argument("--effort", default="")
    parser.add_argument("--fast", action="store_true", help="Request the priority service tier for this call")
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
    repo_root = git_root or resolved_workdir
    config_path = (
        pathlib.Path(to_runtime_path(args.config, wsl_env)).absolute()
        if args.config else discover_config(resolved_workdir, git_root)
    )
    data_dir = resolve_data_dir(args.data_dir, wsl_env)
    registry_path = data_dir / SCOPE_REGISTRY_NAME
    try:
        entry = scope_entry(read_scope_registry(registry_path), repo_root)
        if args.detect_scope or args.save_scope:
            detected = detect_project_scope(resolved_workdir)
            if args.config:
                detected["existingConfigSource"] = "explicit"
            elif config_path is None and entry is not None:
                detected["existingConfigSource"] = "global"
            result = update_scope_registry(
                registry_path, repo_root, settings=scope_settings(args, detected),
            ) if args.save_scope else detected
            print(json.dumps(result, ensure_ascii=False, indent=2))
            return 0
        learned = (
            [path for path in path_list(entry, "learnedGeminiOnlyPaths") if path != "."]
            if entry is not None and not args.ignore_learned_scopes else []
        )
    except (OSError, RuntimeError, ValueError) as exc:
        print(f"ERROR: project scopes ({registry_path}): {exc}", file=sys.stderr)
        return 2

    allowed, denied, should_narrow = [], [], False
    config_root = resolved_workdir
    if config_path is None and entry is not None:
        config_path = registry_path
        config_root = repo_root
        try:
            allowed, denied, should_narrow = project_rules(entry)
        except ValueError as exc:
            print(f"ERROR: invalid config {config_path}: {exc}", file=sys.stderr)
            return 2
    elif config_path is not None:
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

    # -C is interpreted after subprocess resolves cwd.
    effective_workdir = str(pathlib.Path(workdir).absolute())
    runtime = "wsl2" if wsl_env else platform.system().lower()
    record = {
        "runtime": runtime,
        "mode": args.mode,
        "preset": args.preset or "none",
        "model": args.model or "default",
        "effort": args.effort or "default",
        "service_tier": "priority" if args.fast else "standard",
        "workdir": workdir,
        "effective_workdir": effective_workdir,
    }
    if config_path is not None:
        record["config_path"] = str(config_path)

    prompt = args.prompt
    if args.prompt_file:
        pf = to_runtime_path(args.prompt_file, wsl_env)
        try:
            prompt = pathlib.Path(pf).read_text(encoding="utf-8")
        except (OSError, UnicodeError) as exc:
            print(f"ERROR: prompt file {pf}: {exc}", file=sys.stderr)
            return 2

    preflight_warning = ", ".join(check_prompt_safety_boundary(prompt))
    if preflight_warning:
        record["preflight_warning"] = preflight_warning
    reason, blocked_paths = "", []
    if preflight_warning and args.strict_preflight:
        reason = "prompt_preflight"
    elif scopes and (allowed or denied or learned):
        reason, blocked_paths = check_scope_routes(scopes, resolved_workdir, config_root, allowed, denied)
        if learned:
            # Learned rules always use repo-relative paths, including with a nested or external config.
            _, learned_blocks = check_scope_routes(scopes, resolved_workdir, repo_root, [], learned)
            if learned_blocks:
                if reason == "geminiOnlyPaths":
                    denied_names = set(blocked_paths).union(learned_blocks)
                    blocked_paths = [name for name, _ in scopes if name in denied_names]
                else:
                    blocked_paths = learned_blocks
                reason = "geminiOnlyPaths"

    if reason:
        record.update({"exit_code": 3, "route_to": "gemini", "blocked_reason": reason})
        if blocked_paths:
            record["blocked_paths"] = blocked_paths
        record_run(data_dir, record)
        print("=== CODEX RESULT ===")
        print(f"workdir: {workdir}")
        print(f"effective_workdir: {effective_workdir}")
        if config_path is not None:
            print(f"config_path: {config_path}")
        print(f"service_tier: {record['service_tier']}")
        print("exit_code: 3")
        print("route_to: gemini")
        print(f"blocked_reason: {reason}")
        if blocked_paths:
            print("blocked_paths: " + json.dumps(blocked_paths, ensure_ascii=False))
        if preflight_warning:
            print(f"preflight_warning: {preflight_warning}")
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
        if (
            runtime == "windows" and args.mode in ("ask", "review")
            and pathlib.Path(codex_bin).suffix.lower() in (".cmd", ".bat")
            and any(unsafe_batch_argument(arg) for arg in (
                codex_bin, effective_workdir, out_file, args.model, args.effort, args.base, args.commit,
            ))
        ):
            print("ERROR: Use the native Codex executable for Windows arguments with shell metacharacters.", file=sys.stderr)
            return 2

        common_opts: list[str] = ["--skip-git-repo-check", "--json", "-o", out_file]
        if args.mode in ("ask", "review"):
            common_opts += ["-c", 'approval_policy="never"']
        if args.model:
            common_opts += ["-m", args.model]
        if args.effort:
            common_opts += ["-c", f'model_reasoning_effort="{args.effort}"']

        exec_cmd = [codex_bin, "exec"]
        if args.fast:
            exec_cmd += ["-c", 'service_tier="priority"']
        if args.mode == "ask":
            cmd = exec_cmd + ["-s", "read-only", "-C", effective_workdir] + common_opts + ["-"]
        elif args.mode == "edit":
            cmd = exec_cmd + ["-s", "workspace-write", "-C", effective_workdir]
            if args.worktree:
                cmd.append("--worktree")
            cmd += common_opts + ["-"]
        elif args.mode == "review":
            # codex-cli forbids combining --uncommitted/--base/--commit with a custom [PROMPT].
            # When custom instructions or a preset are supplied alongside a diff scope, run
            # read-only `codex exec` with the scope explicitly stated in the prompt.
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
                cmd = exec_cmd + ["-s", "read-only", "-C", effective_workdir] + common_opts + ["-"]
            else:
                cmd = exec_cmd + ["review", "-c", 'sandbox_mode="read-only"']
                if args.base:
                    cmd += ["--base", args.base]
                elif args.commit:
                    cmd += ["--commit", args.commit]
                else:
                    cmd.append("--uncommitted")
                cmd += common_opts
        else:  # resume
            cmd = exec_cmd + ["resume"] + common_opts + [args.thread_id.strip(), "-"]

        env = os.environ.copy()
        codex_dir = os.path.dirname(codex_bin)
        if codex_dir and codex_dir not in env.get("PATH", "").split(os.pathsep):
            env["PATH"] = codex_dir + os.pathsep + env.get("PATH", "")

        stdin_data = prompt.encode("utf-8") if (cmd and cmd[-1] == "-") else None
        status_before = git_status_snapshot(workdir) if git_root is not None else None
        started_at = time.time_ns()
        proc = subprocess.run(
            cmd,
            cwd=effective_workdir,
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

        emitted_thread_id = extract_thread_id(events)
        thread_id = emitted_thread_id or args.thread_id.strip()
        usage = extract_usage(events)
        errors = extract_errors(events)

        final_msg = ""
        if os.path.exists(out_file):
            with open(out_file, "r", encoding="utf-8", errors="replace") as f:
                final_msg = f.read().strip()

        agent_message = final_msg or extract_agent_message(events)
        response_text = agent_message or "\n".join(raw_non_json)
        server_error = detect_server_safety_interruption(errors, stderr_text)
        if not server_error and thread_id and (proc.returncode != 0 or not agent_message):
            # A failed resume may never have written a new turn to the old rollout.
            fallback_errors = rollout_errors(
                thread_id,
                not_before=started_at if args.mode == "resume" else 0,
                exact_id=not emitted_thread_id,
            )
            server_error = detect_server_safety_interruption(fallback_errors, "")
            errors.extend(error for error in fallback_errors if error not in errors)
        interrupted_by_safety = bool(server_error)
        status_after = (
            git_status_snapshot(workdir)
            if status_before is not None and (interrupted_by_safety or args.mode == "edit") else None
        )
        files_changed = status_before != status_after if status_after is not None else None
        partial_changes = git_status_paths(status_before, status_after) if interrupted_by_safety else []
        refused = interrupted_by_safety or detect_policy_refusal(response_text, args.mode, files_changed)
        exit_code = 4 if refused else proc.returncode
        if not refused and exit_code in (3, 4):
            # The bridge reserves these codes for scope routing and detected refusals.
            record["codex_exit_code"] = exit_code
            exit_code = 1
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
            if interrupted_by_safety:
                record.update({
                    "interrupted_by_safety": True, "server_error": server_error, "partial_changes": partial_changes,
                })
            # A missing snapshot or managed worktree leaves the caller's status inconclusive.
            unobserved_changes = git_root is not None and (files_changed is None or args.worktree)
            if scopes and not partial_changes and not (interrupted_by_safety and unobserved_changes):
                learned_paths = sorted({
                    path.relative_to(repo_root).as_posix()
                    for name, resolved in scopes if resolved != repo_root
                    for path in (resolved_workdir / name, resolved)
                    if path != repo_root
                })
                record["learned_blocked_paths"] = []
                if learned_paths:
                    try:
                        update_scope_registry(registry_path, repo_root, learned=learned_paths)
                        record["learned_blocked_paths"] = learned_paths
                    except (OSError, RuntimeError, ValueError) as exc:
                        print(f"WARNING: could not save refused project scopes: {exc}", file=sys.stderr)
        record_run(data_dir, record)

        print("=== CODEX RESULT ===")
        print(f"runtime: {runtime}")
        print(f"mode: {args.mode}")
        if effective_preset:
            print(f"preset: {effective_preset}")
        if args.model:
            print(f"model: {args.model}")
        if args.effort:
            print(f"effort: {args.effort}")
        print(f"service_tier: {record['service_tier']}")
        print(f"workdir: {workdir}")
        print(f"effective_workdir: {effective_workdir}")
        if config_path is not None:
            print(f"config_path: {config_path}")
        print(f"thread_id: {thread_id or 'N/A'}")
        print(f"exit_code: {exit_code}")
        if preflight_warning:
            print(f"preflight_warning: {preflight_warning}")
        if "codex_exit_code" in record:
            print(f"codex_exit_code: {record['codex_exit_code']}")
        if refused:
            print("refused: true")
            if interrupted_by_safety:
                print("interrupted_by_safety: true")
                print(f"server_error: {server_error}")
                display_paths = ", ".join(path.replace("\n", r"\n").replace("\r", r"\r") for path in partial_changes)
                print(f"partial_changes: {display_paths or 'none'}")
            action = "stop-loss-partial-handoff-to-gemini" if partial_changes else "stop-loss-fallback-to-gemini"
            print(f"refusal_action: {action}")
            if "learned_blocked_paths" in record:
                print("learned_blocked_paths: " + json.dumps(record["learned_blocked_paths"], ensure_ascii=False))
        if usage:
            print("usage: " + json.dumps(usage, ensure_ascii=False))
        print("--- RESPONSE ---")
        if response_text:
            print(response_text)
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
