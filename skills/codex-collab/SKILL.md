---
name: codex-collab
description: >-
  Delegate unbiased architecture/plan checks, two-tier adversarial code reviews,
  hard bug investigations, or isolated implementation subtasks to OpenAI Codex
  CLI (via WSL2 on Windows, or natively on macOS/Linux). Use when the user asks
  Gemini to consult Codex/GPT, run a cross-model code review, delegate coding
  work to Codex, or continue an earlier Codex thread.
---

# Codex Collaboration Skill (Cross-Platform)

Use this skill when acting as the primary agent (Gemini / Antigravity)
orchestrating **OpenAI Codex CLI** as a specialist collaborator.

## Helper Scripts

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

Use optional presets to enforce clean, high-signal Codex output automatically:

- **`plan`**: Unbiased independent proposal — instructs Codex to propose its own design from raw requirements + verified context, tag unverified assumptions as `[SPECULATION]`, and list concrete trade-offs. *(Never include Gemini's draft when using `plan`.)*
- **`review`**: Two-tier adversarial review — splits findings strictly into **Blocking** (real failures with concrete trigger paths) vs. **Non-Blocking** (optional improvements/nits), preventing infinite review loops.
- **`debug`**: Root-cause analysis — ranks hypotheses by likelihood with exact `file:line` evidence and minimal verification commands before proposing fixes.

## Supported Modes

### 1. `ask` (Read-only consultation — default)
Use for unbiased dual-proposal planning (`-Preset plan`), debugging diagnosis
(`-Preset debug`), or algorithm/math verification without modifying files.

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
Recommended model: `gpt-6.2-sol` (`high` or `medium`); escalate to `xhigh` or
`gpt-6.2-astra` only for high-stakes modules (auth, billing, core ML/training).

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
Always verify all factual premises in the codebase before delegating (Codex
executes literal premises strictly). Prefer `-Worktree` / `--worktree` to
isolate edits cleanly.

**Windows (PowerShell):**
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "<skill-dir>\scripts\invoke-codex.ps1" `
  -Mode edit -Workdir "<project-path>" -Worktree -Model gpt-6.2-astra -Effort high `
  -PromptFile "<path-to-utf8-brief.md>"
```

**macOS / Linux:**
```bash
bash "<skill-dir>/scripts/invoke-codex.sh" \
  --mode edit --workdir "<project-path>" --worktree --model gpt-6.2-astra --effort high \
  --prompt-file "<path-to-utf8-brief.md>"
```

### 4. `resume` (Multi-turn continuation on the same subtask)
Reuse the `thread_id` returned by an earlier call so Codex retains full context
and prompt cache.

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
- `-Distro <name>` or `$env:CODEX_WSL_DISTRO`: Target a specific WSL2 distro on Windows (defaults to the system default WSL distro).
- `-NativeWindows`: Run native Windows `codex` instead of WSL2.
- `-PromptFile <file>` / `--prompt-file <file>`: Recommended for long briefs, diffs, or logs.

## Guardrails (Mandatory)

1. **Verify Premises Before Dispatching**: Check actual files/data first so Codex never executes a wrong assumption literally.
2. **Unbiased Planning**: When using `ask -Preset plan`, pass raw user requirements + facts only — never feed Gemini's own draft.
3. **2-Round Review Stop-Loss**: Enforce two-tier review (`Blocking` with concrete trigger paths vs. `Non-Blocking`). Stop and escalate to the user if unresolved after 2 review rounds (max 3 total automated rounds per subtask).
4. **Single-Writer Rule & Error-Ratchet**: Never edit the same files concurrently with Codex `edit`; after fixing any real bug caught in review, lock it with a guard test or type check whenever feasible.
5. **Translate & Report `thread_id`**: Verify diffs/tests yourself, translate Codex's dense output into concise user-friendly findings, and always report the model/effort + `thread_id` (`codex resume <thread_id>`).
