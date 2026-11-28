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

Always call `get_collab_status` before routing non-trivial tasks so you follow the active mode (`balanced`, `codex-first` Thin Dispatch, or `quota-auto`).

## Helper Scripts (Codex CLI Execution)

Locate the script directory relative to this `SKILL.md` file (`./scripts/`):

- **Windows (default: runs inside WSL2; add `-NativeWindows` for native Windows Codex)**:
  `./scripts/invoke-codex.ps1`
- **macOS / Linux (native Codex CLI)**:
  `./scripts/invoke-codex.sh` (or `python3 ./scripts/codex_bridge.py`)

Both wrappers call `./scripts/codex_bridge.py` (Python 3 stdlib only), handling
Windows-to-WSL path translation, UTF-8 prompts, built-in structured presets,
JSONL `thread_id` extraction, token usage reporting, and audit logging
(`~/.codex/antigravity-runs/history.jsonl`).

## Model & Reasoning Effort Tiers

Before every new Codex invocation, confirm the plan, division of labor, and
let the user pick from 3–4 `(model, effort)` options matched to task difficulty:

- **Light / Fast**: `gpt-6-luna` (`medium`) or `gpt-6.2-sol` (`low`)
- **Balanced (Go-To)**: `gpt-6.2-sol` (`medium` or `high` — best cost-performance for daily coding & code review)
- **Deep / Heavy**: `gpt-6.2-astra` (`medium` or `high`; `xhigh` for high-stakes algorithms, auth/money, or extreme bugs)
- Supported effort values: `low`, `medium`, `high`, `xhigh`, `max`, `ultra`.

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
Prefer `-Worktree` / `--worktree` when isolating parallel edits.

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

Use `-ScopePaths @("libs/graph/store.py", "libs/graph/view.py")` when calling the
script directly in PowerShell. In Bash, use repeated `--scope-paths` flags or
`--scope-paths libs/graph/store.py,libs/graph/view.py`. Paths are relative to
`Workdir` and use forward slashes. Absolute paths and paths resolving outside
the workdir are usage errors (exit `2`).

Place an optional `.codex-collab.json` in the workdir or an ancestor up to
the Git root. The nearest file wins. Use `-Config <file>` / `--config <file>`
to load a specific file. Relative config filenames resolve from the launch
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
`narrowWorkdir` defaults to `true` when a config is loaded. Eligible `ask` and
`edit` runs start in the deepest common existing subdirectory of the scope
if the allowlist permits it. Review, resume, and worktree runs use the
original workdir. Results report `effective_workdir` and, when loaded,
`config_path`.

| Exit code | Result |
| --- | --- |
| `2` | Usage, scope path, or config error |
| `3` | Scope routed to Gemini before Codex starts (`route_to: gemini`) |
| `4` | Policy refusal stop-loss (`refused: true`) |

On exit `3` or `4` with the corresponding result marker, stop immediately.
Never reword, retry, or work around a refusal. Gemini can handle permitted
work under its own policies or ask the user to narrow the scope to standalone
general-purpose modules.

## Guardrails (Mandatory)

1. **Follow Active Mode**: Respect `balanced`, `codex-first` (Thin Dispatch), or `quota-auto` from `get_collab_status`.
2. **Unbiased Planning**: When using `ask -Preset plan`, pass raw user requirements + facts only — never feed Gemini's draft.
3. **2-Round Review Stop-Loss**: Enforce two-tier review (`Blocking` with concrete trigger paths vs. `Non-Blocking`). Stop and escalate to the user if unresolved after 2 review rounds (max 3 total automated rounds).
4. **Single-Writer Rule & Error-Ratchet**: Never edit the same files concurrently with Codex `edit`; lock real bugs caught in review with automated tests or type checks.
5. **Translate & Report `thread_id`**: Translate Codex's dense output into concise takeaways and always report model/effort + `thread_id` (`codex resume <thread_id>`).
