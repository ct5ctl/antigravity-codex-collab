#!/usr/bin/env python3
"""Dispatch a manifest of read-only Codex bridge runs and report results in order."""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import subprocess
import sys
import tempfile

from codex_bridge import is_wsl, resolve_scope_paths, to_runtime_path

BRIDGE = Path(__file__).resolve().with_name("codex_bridge.py")
STRING_FIELDS = ("id", "prompt", "preset", "model", "effort", "workdir", "config", "base", "commit")
EFFORTS = ("low", "medium", "high", "xhigh", "max", "ultra")
SUMMARY_FIELDS = ("total", "succeeded", "blocked", "refused", "failed", "max_workers")


def validate_max_workers(value: int) -> int:
    if type(value) is not int or not 1 <= value <= 4:
        raise ValueError("max_workers must be an integer from 1 to 4")
    return value


def validate_tasks(manifest: object, args: argparse.Namespace) -> tuple[list[dict], int]:
    options = manifest if isinstance(manifest, dict) else {}
    tasks = options.get("tasks") if isinstance(manifest, dict) else manifest
    if not isinstance(tasks, list) or not tasks:
        raise ValueError("tasks must be a non-empty JSON array")

    worker_count = validate_max_workers(options.get("max_workers", min(3, len(tasks))))
    if args.max_workers is not None:
        worker_count = validate_max_workers(args.max_workers)
    default_workdir = options.get("workdir", ".")
    if not isinstance(default_workdir, str) or not default_workdir or "\x00" in default_workdir:
        raise ValueError("manifest workdir must be a non-empty path string")

    validated = []
    ids = set()
    for index, task in enumerate(tasks, 1):
        label = f"task-{index}"
        if not isinstance(task, dict):
            raise ValueError(f"{label} must be a JSON object")
        mode = task.get("mode")
        if mode not in ("ask", "review"):
            raise ValueError(
                f"{label} has invalid mode {mode!r}. Parallel dispatch is strictly read-only (ask or review). "
                "Edit tasks must run serially under the Single-Writer Rule."
            )
        for field in STRING_FIELDS:
            if field in task and (not isinstance(task[field], str) or "\x00" in task[field]):
                raise ValueError(f"{label}.{field} must be a string without null characters")
        task_id = task.get("id", label)
        if not task_id.strip() or not task_id.isprintable():
            raise ValueError(f"{label}.id must be a non-empty printable string")
        if task_id in ids:
            raise ValueError(f"duplicate task id: {task_id!r}")
        ids.add(task_id)
        label = task_id

        if "preset" in task and task["preset"] not in ("plan", "review", "debug"):
            raise ValueError(f"{label}.preset must be plan, review, or debug")
        if "effort" in task and task["effort"] not in EFFORTS:
            raise ValueError(f"{label}.effort must be one of {', '.join(EFFORTS)}")
        scopes = task.get("scope_paths", [])
        if not isinstance(scopes, list) or any(
            not isinstance(scope, str) or not scope or "\x00" in scope for scope in scopes
        ):
            raise ValueError(f"{label}.scope_paths must be a list of non-empty path strings")
        for field in ("uncommitted", "fast"):
            if field in task and not isinstance(task[field], bool):
                raise ValueError(f"{label}.{field} must be a boolean")
        has_diff = task.get("uncommitted") or task.get("base") or task.get("commit")
        if not task.get("prompt", "").strip() and (mode == "ask" or not has_diff):
            raise ValueError(f"{label}.prompt is required for ask and for review without a diff target")

        validated.append({
            **task, "id": task_id,
            "workdir": task.get("workdir") or args.workdir or default_workdir,
            "config": task.get("config") or args.config,
            "fast": task.get("fast", args.fast),
        })
    # Resolve scopes after checking every task's mode and manifest fields.
    wsl = is_wsl()
    for task in validated:
        if task.get("scope_paths"):
            try:
                workdir = Path(to_runtime_path(task["workdir"], wsl)).resolve()
                resolve_scope_paths(task["scope_paths"], workdir)
            except (OSError, RuntimeError, ValueError) as exc:
                raise ValueError(f"{task['id']}.scope_paths: {exc}") from exc
    return validated, worker_count


def parse_worker_result(task: dict, process: subprocess.CompletedProcess) -> dict:
    stdout, stderr = process.stdout or "", process.stderr or ""
    fields = {}
    response = stdout
    codex_stderr = ""
    if stdout.startswith("=== CODEX RESULT ===\n"):
        header, _, response = stdout.partition("\n--- RESPONSE ---\n")
        for line in header.splitlines()[1:]:
            key, separator, value = line.partition(": ")
            if separator:
                fields[key] = value
        if process.returncode and "\n--- STDERR ---\n" in response:
            response, _, codex_stderr = response.rpartition("\n--- STDERR ---\n")
    try:
        usage = json.loads(fields.get("usage", "{}"))
    except ValueError:
        usage = {}
    try:
        reported_code = int(fields.get("exit_code", ""))
    except ValueError:
        reported_code = process.returncode
    # Prefer a process failure if the worker died after producing a result.
    code = process.returncode or reported_code
    thread_id = fields.get("thread_id", "")
    return {
        **fields,
        "id": task["id"], "mode": task["mode"], "exit_code": code if code >= 0 else 128 - code,
        "thread_id": "" if thread_id == "N/A" else thread_id,
        "effective_workdir": fields.get("effective_workdir", ""),
        "service_tier": fields.get("service_tier", ""),
        "refused": fields.get("refused") == "true",
        "interrupted_by_safety": fields.get("interrupted_by_safety") == "true",
        "server_error": fields.get("server_error", ""),
        "partial_changes": fields.get("partial_changes", ""),
        "route_to": fields.get("route_to", ""),
        "blocked_reason": fields.get("blocked_reason", ""),
        "preflight_warning": fields.get("preflight_warning", ""),
        "usage": usage if isinstance(usage, dict) else {}, "response": response.rstrip("\n"),
        "stdout": stdout, "stderr": stderr, "codex_stderr": codex_stderr,
    }


def run_worker(task: dict, data_dir: str) -> dict:
    cmd = [sys.executable, "-X", "utf8", str(BRIDGE), f"--mode={task['mode']}"]
    for field in ("workdir", "config", "preset", "model", "effort", "base", "commit"):
        if task.get(field):
            cmd.append(f"--{field}={task[field]}")
    if data_dir:
        cmd.append(f"--data-dir={data_dir}")
    if task.get("uncommitted"):
        cmd.append("--uncommitted")
    if task.get("fast"):
        cmd.append("--fast")
    cmd.extend(f"--scope-paths={scope}" for scope in task.get("scope_paths", []))

    prompt_file = None
    cleanup_warning = ""
    try:
        if task.get("prompt"):
            with tempfile.NamedTemporaryFile(
                mode="w", encoding="utf-8", newline="", prefix="codex_parallel_", suffix=".txt", delete=False,
            ) as prompt:
                prompt_file = Path(prompt.name)
                prompt.write(task["prompt"])
            cmd.append(f"--prompt-file={prompt_file}")
        process = subprocess.run(
            cmd, stdin=subprocess.DEVNULL, capture_output=True, encoding="utf-8", errors="replace", check=False,
        )
    except (OSError, UnicodeError) as exc:
        code = 127 if isinstance(exc, FileNotFoundError) else 1
        process = subprocess.CompletedProcess(cmd, code, stdout="", stderr=f"ERROR: {exc}\n")
    finally:
        if prompt_file is not None:
            try:
                prompt_file.unlink(missing_ok=True)
            except OSError as exc:
                cleanup_warning = f"WARNING: could not remove temporary prompt: {exc}\n"
    if cleanup_warning:
        process.stderr = (process.stderr or "") + cleanup_warning
    return parse_worker_result(task, process)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tasks-file", required=True, help="JSON manifest path, or - for stdin")
    parser.add_argument("--workdir", default="", help="Default workdir for tasks that omit it")
    parser.add_argument("--max-workers", type=int, help="Maximum concurrent workers (1–4)")
    parser.add_argument("--data-dir", default="", help="Global plugin data directory for all workers")
    parser.add_argument("--config", default="", help="Default config override for tasks that omit it")
    parser.add_argument("--fast", action="store_true", help="Default to priority service tier for all tasks")
    parser.add_argument("--json", action="store_true", help="Print the aggregate report as JSON")
    parser.add_argument("--include-raw", action="store_true", help="Include raw worker stdout in JSON receipts")
    try:
        args = parser.parse_args(argv)
    except SystemExit as exc:
        return exc.code
    try:
        raw = sys.stdin.read() if args.tasks_file == "-" else Path(args.tasks_file).expanduser().read_text(encoding="utf-8-sig")
        tasks, max_workers = validate_tasks(json.loads(raw.lstrip("\ufeff")), args)
    except (OSError, ValueError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2

    with ThreadPoolExecutor(max_workers=max_workers) as executor:
        futures = [executor.submit(run_worker, task, args.data_dir) for task in tasks]
        results = [future.result() for future in futures]

    codes = [result["exit_code"] for result in results]
    failures = [code for code in codes if code not in (0, 3, 4)]
    report = {
        "total": len(results), "succeeded": codes.count(0), "blocked": codes.count(3),
        "refused": codes.count(4), "failed": len(failures), "max_workers": max_workers, "tasks": results,
    }
    if args.json:
        for result in results:
            codex_stderr = result.pop("codex_stderr")
            if codex_stderr:
                result["stderr"] = "\n".join(filter(None, (result["stderr"].rstrip("\n"), codex_stderr)))
            if not args.include_raw:
                result.pop("stdout")
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print("=== CODEX PARALLEL RESULT ===")
        print(" | ".join(f"{key}: {report[key]}" for key in SUMMARY_FIELDS))
        for result in results:
            print(
                f"--- TASK: {result['id']} (mode={result['mode']}, exit_code={result['exit_code']}, "
                f"thread_id={result['thread_id'] or 'N/A'}) ---"
            )
            if result["stdout"]:
                print(result["stdout"].rstrip("\n"))
            if result["stderr"]:
                print("--- WORKER STDERR ---")
                print(result["stderr"].rstrip("\n"))
    return failures[0] if failures else 4 if 4 in codes else 3 if 3 in codes else 0


if __name__ == "__main__":
    sys.exit(main())
