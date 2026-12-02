---
name: codex-collab
description: >-
  Delegate unbiased architecture/plan checks, two-tier adversarial code reviews,
  hard bug investigations, or isolated implementation subtasks to OpenAI Codex
  CLI (via WSL2 on Windows, or natively on macOS/Linux), and manage the 3-mode
  quota-aware collaboration panel (balanced / codex-first / quota-auto). Use
  when the user asks Gemini to consult Codex/GPT, run a cross-model review,
  delegate coding work, switch collaboration modes, or inspect Codex/Antigravity
  quota status.
---

# Codex Collaboration Skill (Cross-Platform)

Use this skill when acting as the primary agent (Gemini / Antigravity)
orchestrating **OpenAI Codex CLI** as a specialist collaborator.

## Built-In Control Panel & Mode Tools (MCP)

This plugin bundles a zero-dependency MCP App server (`codex-collab-panel`) with:
- **`open_dashboard`**: Opens the interactive **Codex Collab** side-pane (`aux_pane`) / sidebar (`global`) control panel with one-click switching between `balanced`, `codex-first`, and `quota-auto`, plus live dual-side 5h/7d quota telemetry.
- **`get_collab_status`**: Fast local read returning active mode, Codex real 5h/7d remaining quotas & reset countdowns, auto-tracked Antigravity 5h/7d weighted usage, and dynamic routing recommendation.
- **`set_collab_mode`**: Switches and persists the active mode (`balanced` | `codex-first` | `quota-auto`).

Call `get_collab_status` once per session before routing the first non-trivial task (or when the user asks, after a panel switch, or before a heavy `quota-auto` batch) so you follow the active mode without burning extra turns repeating status calls.

## Gemini Quota & Prompt-Cache Hygiene

- **Single-turn dispatch**: For short/medium briefs, pass `-Prompt` directly or write the temp prompt file and launch `invoke-codex` in the **same** shell command instead of spending a separate `write_file` turn.
- **Avoid mid-run timeout wakeups**: Codex `high` runs often take 4–8 minutes (longer than Gemini's ~3–5 minute prompt-cache TTL). When backgrounding `invoke-codex`, **omit `NotificationTimeoutSeconds` (or set `>= 900`)** so Antigravity wakes Gemini once on completion instead of causing two full uncached context re-bills.
- **Long-session threshold**: In `>150K`-token sessions, handle tiny 1–2 file text/doc/config edits directly in 1 cached Gemini turn rather than waiting 4+ minutes for Codex.

## Helper Scripts (Codex CLI Execution)

Locate the script directory relative to this `SKILL.md` file (`./scripts/`):

- **Windows (default: runs inside WSL2; add `-NativeWindows` for native Windows Codex)**:
  `./scripts/invoke-codex.ps1`
- **macOS / Linux (native Codex CLI)**:
  `./scripts/invoke-codex.sh` (or `python3 ./scripts/codex_bridge.py`)

Both wrappers call `./scripts/codex_bridge.py` (Python 3 stdlib only), handling
Windows-to-WSL path translation, UTF-8 prompts, built-in structured presets,
JSONL `thread_id` extraction, token usage reporting, and audit logging
(`history.jsonl` in the plugin data directory).

## Model & Reasoning Effort Tiers

Before every new Codex invocation, confirm the plan, division of labor, and
let the user pick from 3–4 `(model, effort)` options matched to task difficulty:

- **Light** — `gpt-6-luna` (`medium`) or `gpt-6.2-sol` (`low`)
- **Balanced (Go-To)**: `gpt-6.2-sol` (`medium` or `high` — best cost-performance for daily coding & code review)
- **Deep / Heavy**: `gpt-6.2-astra` (`medium` or `high`; `xhigh` for high-stakes algorithms, auth/money, or extreme bugs)
- Supported effort values: `low`, `medium`, `high`, `xhigh`, `max`, `ultra`.

Offer fast mode alongside the model and effort choices. Budget roughly 2×
Plus quota for it. Pass `-Fast` / `--fast` whenever the user requests fast
mode, including via the `sgf` quick phrase (`gpt-6.2-sol high fast`). The
`sg` phrase uses standard by default. The flag applies
`-c service_tier="priority"` to the current call and leaves the Codex config
file untouched. The bridge reports the requested `service_tier` in the result
and audit history.

## Built-In Prompt Presets (`-Preset` / `--preset`)

- **`plan`**: Unbiased independent proposal — tag unverified assumptions as `[SPECULATION]`, never include Gemini's draft.
- **`review`**: Two-tier adversarial review — **Blocking** (concrete trigger path + `file:line`) vs. **Non-Blocking**, max 2 rounds.
- **`debug`**: Root-cause analysis — ranked hypotheses with `file:line` evidence and minimal verification commands.

## Supported Modes

### 1. `ask` (Read-only consultation — default)
**Windows (PowerShell):**
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "<skill-dir>\scripts\invoke-codex.ps1" `
  -Mode ask -Preset plan -Workdir "<project-path>" -Model gpt-6.2-sol -Effort high `
  -Prompt "<user's raw requirements & verified code background>"
```
**macOS / Linux:**
```bash
bash "<skill-dir>/scripts/invoke-codex.sh" \
  --mode ask --preset plan --workdir "<project-path>" --model gpt-6.2-sol --effort high \
  --prompt "<user's raw requirements & verified code background>"
```

### 2. `review` (Two-tier adversarial Git diff review — read-only)
**Windows (PowerShell):**
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "<skill-dir>\scripts\invoke-codex.ps1" `
  -Mode review -Preset review -Workdir "<git-repo-path>" -Uncommitted -Model gpt-6.2-sol -Effort high `
  -Prompt "Review for correctness, edge cases, and regressions."
```
**macOS / Linux:**
```bash
bash "<skill-dir>/scripts/invoke-codex.sh" \
  --mode review --preset review --workdir "<git-repo-path>" --uncommitted --model gpt-6.2-sol --effort high \
  --prompt "Review for correctness, edge cases, and regressions."
```
Optional diff scope flags: `-Base main` / `--base main` or `-Commit <sha>` / `--commit <sha>`.

### 3. `edit` (Scoped implementation / bugfix — `workspace-write`)
In `balanced`, verify factual premises before dispatching. In `codex-first`
**Thin Dispatch**, keep Gemini's pre-reads minimal and instruct Codex to inspect
relevant files, implement, run tests itself, and return a concise receipt.
Run edits serially under the Single-Writer Rule. Use `-Worktree` / `--worktree`
when the serial edit needs an isolated checkout.

**Windows (PowerShell):**
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "<skill-dir>\scripts\invoke-codex.ps1" `
  -Mode edit -Workdir "<project-path>" -Worktree -Model gpt-6.2-sol -Effort high `
  -PromptFile "<path-to-utf8-brief.md>"
```
**macOS / Linux:**
```bash
bash "<skill-dir>/scripts/invoke-codex.sh" \
  --mode edit --workdir "<project-path>" --worktree --model gpt-6.2-sol --effort high \
  --prompt-file "<path-to-utf8-brief.md>"
```

### 4. `resume` (Multi-turn continuation on the same subtask)
**Windows (PowerShell):**
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "<skill-dir>\scripts\invoke-codex.ps1" `
  -Mode resume -Workdir "<project-path>" -ThreadId "<UUID>" -Model gpt-6.2-sol -Effort high `
  -Prompt "<follow-up feedback or test output>"
```
**macOS / Linux:**
```bash
bash "<skill-dir>/scripts/invoke-codex.sh" \
  --mode resume --workdir "<project-path>" --thread-id "<UUID>" --model gpt-6.2-sol --effort high \
  --prompt "<follow-up feedback or test output>"
```

### Optional Flags & Environment Overrides
- `-Distro <name>` or `$env:CODEX_WSL_DISTRO`: Target a specific WSL2 distro on Windows.
- `-NativeWindows`: Run native Windows `codex` instead of WSL2.
- `-PromptFile <file>` / `--prompt-file <file>`: Recommended for long briefs, diffs, or logs.

## Project Scope & Refusal Stop-Loss

On unfamiliar projects where routing matters, run `invoke-codex.sh --workdir
<project> --detect-scope` (PowerShell `-Workdir <project> -DetectScope`). This
prints JSON with the repo root, config source, and scope suggestions from a
top-level directory scan. Review the proposed paths in the normal confirmation
prompt, then run `--save-scope` / `-SaveScope`. The save prints the entry and
writes only to the global `project_scopes.json`. Use repeatable
`--allow-paths` and `--gemini-only-paths` and `--narrow-workdir` or
`--no-narrow-workdir` to override detection fields on save. PowerShell equivalents
are `-AllowPaths`, `-GeminiOnlyPaths`, and `-NarrowWorkdir[:$false]`.

The registry uses the resolved Git root, or the resolved workdir for non-Git
projects. The data directory comes from `--data-dir` / `-DataDir`, `PLUGIN_DATA`,
`CODEX_COLLAB_DATA_DIR`, or `~/.codex/antigravity-runs`, in that order.

Use `-ScopePaths @("libs/graph/store.py", "libs/graph/view.py")` when calling the
script directly in PowerShell. In Bash, use repeated `--scope-paths` flags or
`--scope-paths libs/graph/store.py,libs/graph/view.py`. Paths are relative to
`Workdir` and use forward slashes. Absolute paths and paths resolving outside
the workdir are usage errors (exit `2`).

`-Config <file>` / `--config <file>` takes precedence over the nearest optional
`.codex-collab.json` in the workdir or its ancestors up to the Git root. The
global entry supplies settings when neither file applies. Global rules use
repo-relative paths. Relative config filenames resolve from the launch
directory. When the config is between the workdir and the Git root, its rules
are relative to the config directory. Other configs use workdir-relative rules.

```json
{
  "codexAllowedPaths": ["libs/graph/", "tests/graph/"],
  "geminiOnlyPaths": ["restricted_module/"],
  "narrowWorkdir": true
}
```

Rules match whole paths and their descendants. `geminiOnlyPaths` takes
precedence, including when a scoped directory contains a listed path.
A non-empty `codexAllowedPaths` requires every scoped path to match.
`narrowWorkdir` defaults to `true` in explicit config files. Eligible `ask` and
`edit` runs start in the deepest common existing subdirectory of the scope
if the allowlist permits it. Review, resume, and worktree runs use the
original workdir. Results report `effective_workdir` and, when loaded,
`config_path`.

| Exit code | Result |
| --- | --- |
| `2` | Usage, scope path, or config error |
| `3` | Scope or strict preflight routed to Gemini before Codex starts (`route_to: gemini`) |
| `4` | Policy refusal stop-loss (`refused: true`) |

On exit `3` or `4` with the corresponding result marker, stop immediately.
Never reword, retry, or work around a refusal. Gemini can handle permitted
work under its own policies or ask the user to narrow the scope to standalone
general-purpose modules.

Before dispatching security research, split standalone infrastructure (Docker,
queues, storage, log parsing, CLI/UI, generic tests) from security-domain
semantics (PoC and CVE reproduction, exploit or payload logic, fuzz-target
vulnerability logic, pentest prompts). Send the infrastructure to Codex and
review the security-domain layer in Gemini under its own policies.

Prompt preflight reports `preflight_warning` for explicit vulnerability-trigger
or offensive-validation requests. Use `-StrictPreflight` / `--strict-preflight`
to stop on a warning before starting Codex, with `blocked_reason: prompt_preflight`.

A server safety interruption exits `4` with `interrupted_by_safety: true`,
`server_error`, and `partial_changes` in the result and audit history. Preserve
completed infrastructure edits when paths are listed and review only the
permitted remainder in Gemini. The zero-retry rule applies to resumes too.
The bridge learns supplied non-root scope paths on exit `4`. A server
interruption skips learning when partial changes are present or the Git
snapshot is unavailable for the checkout used by Codex. Learned paths augment
`geminiOnlyPaths`, including under explicit config.
`--ignore-learned-scopes` / `-IgnoreLearnedScopes` excludes those additions
from local routing for one invocation.

## Read-Only Parallel Dispatch

Use one dispatch for two or three independent analyses. Check the Codex 5h
quota first and run one worker at a time when less than 30% remains. The
dispatcher validates every task before launching workers and accepts only
`ask` and `review`. Run all `edit` tasks serially under the Single-Writer Rule.

Save a task manifest in a scratch location or pipe the JSON via `--tasks-file -`.
For example, `tasks.json` could contain:

```json
{
  "max_workers": 2,
  "tasks": [
    {"id": "correctness", "mode": "review", "uncommitted": true, "prompt": "Review graph changes for correctness.", "scope_paths": ["libs/graph/"]},
    {"id": "coverage", "mode": "ask", "prompt": "Identify missing graph test coverage.", "scope_paths": ["tests/graph/"]}
  ]
}
```

```bash
bash ./scripts/invoke-codex-parallel.sh --tasks-file tasks.json --workdir /path/to/project --json
```

```powershell
./scripts/invoke-codex-parallel.ps1 -TasksFile tasks.json -Workdir <project-path> -Json
```

`python3 ./scripts/codex_parallel.py` accepts the same flags as the shell launcher.
The manifest may also be a bare task array. Add `--data-dir` and `--config`
to set worker defaults. Use `-Fast` / `--fast` to request priority for the
batch. A task's boolean `"fast"` overrides the batch default.
`--max-workers` overrides the manifest setting, with
a CLI range of 1–4 and a collaboration limit of three. JSON receipts include
the response, safety and routing markers, and stderr. Add `--include-raw`
(`-IncludeRaw` in PowerShell) to include raw worker stdout for diagnostics.
Omit `--json` for the text report. Both formats follow manifest order and
include every result. The aggregate exit code is the first
usage or system error in manifest order, otherwise `4` for any refusal, `3` for
any pre-block, or `0` for all successes.

## Guardrails (Mandatory)

1. **Follow Active Mode**: Respect `balanced`, `codex-first` (Thin Dispatch), or `quota-auto` from `get_collab_status`.
2. **Unbiased Planning**: When using `ask -Preset plan`, pass raw user requirements + facts only — never feed Gemini's draft.
3. **2-Round Review Stop-Loss**: Enforce two-tier review (`Blocking` with concrete trigger paths vs. `Non-Blocking`). Stop and escalate to the user if unresolved after 2 review rounds (max 3 total automated rounds).
4. **Single-Writer Rule & Error-Ratchet**: Never edit the same files concurrently with Codex `edit`; lock real bugs caught in review with automated tests or type checks.
5. **Translate & Report `thread_id`**: Translate Codex's dense output into concise takeaways and always report model/effort + `thread_id` (`codex resume <thread_id>`).
