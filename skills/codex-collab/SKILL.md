---
name: codex-collab
description: >-
  Delegate code reviews, second-opinion architecture/algorithm checks, hard bug
  investigations, or isolated implementation subtasks to OpenAI Codex CLI
  (automatically running via WSL2 on Windows, or natively on macOS/Linux). Use
  when the user asks Gemini to consult Codex/GPT, run an adversarial code
  review, delegate coding work to Codex, or continue an earlier Codex thread.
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

Both wrappers share the same backend (`./scripts/codex_bridge.py`), handling
Windows-to-WSL path translation, UTF-8 multiline/Unicode prompts, JSONL
`thread_id` extraction, token usage reporting, and lightweight audit logging
(`~/.codex/antigravity-runs/history.jsonl`).

## Model & Reasoning Effort Tiers

Before every new Codex invocation, confirm the plan and let the user choose from
3–4 `(model, effort)` options suited to the task difficulty (recommending the
best quality-to-efficiency balance):

- **Light / Fast**: `gpt-6-luna` (`medium`) or `gpt-6.2-sol` (`low`)
- **Balanced (Go-To)**: `gpt-6.2-sol` (`medium` or `high`)
- **Deep / Heavy**: `gpt-6.2-astra` (`medium` or `high`; `xhigh` for extreme cases)
- Supported effort values: `low`, `medium`, `high`, `xhigh`, `max`, `ultra`.

## Supported Modes

### 1. `ask` (Read-only consultation — default)
Use for second opinions, algorithm/math verification, debugging hypotheses, or
targeted file analysis without mutating the workspace.

**Windows (PowerShell):**
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "<skill-dir>\scripts\invoke-codex.ps1" `
  -Mode ask -Workdir "<project-path>" -Model gpt-6.2-sol -Effort medium `
  -Prompt "<focused question & exact file list>"
```

**macOS / Linux:**
```bash
bash "<skill-dir>/scripts/invoke-codex.sh" \
  --mode ask --workdir "<project-path>" --model gpt-6.2-sol --effort medium \
  --prompt "<focused question & exact file list>"
```

### 2. `review` (Adversarial Git diff review — read-only)
Use to catch subtle logic bugs, edge cases, regressions, or ML/research pitfalls.

**Windows (PowerShell):**
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "<skill-dir>\scripts\invoke-codex.ps1" `
  -Mode review -Workdir "<git-repo-path>" -Uncommitted -Model gpt-6.2-sol -Effort medium `
  -Prompt "Focus on correctness, subtle logic bugs, edge cases, and readability."
```

**macOS / Linux:**
```bash
bash "<skill-dir>/scripts/invoke-codex.sh" \
  --mode review --workdir "<git-repo-path>" --uncommitted --model gpt-6.2-sol --effort medium \
  --prompt "Focus on correctness, subtle logic bugs, edge cases, and readability."
```
Optional diff scope flags: `-Base main` / `--base main` or `-Commit <sha>` / `--commit <sha>`.

### 3. `edit` (Scoped implementation / bugfix — `workspace-write`)
Use after user confirmation to delegate scoped coding work. Prefer `-Worktree`
/ `--worktree` to isolate edits in a Codex-managed Git worktree.

**Windows (PowerShell):**
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "<skill-dir>\scripts\invoke-codex.ps1" `
  -Mode edit -Workdir "<project-path>" -Model gpt-6.2-sol -Effort medium `
  -PromptFile "<path-to-utf8-brief.md>"
```

**macOS / Linux:**
```bash
bash "<skill-dir>/scripts/invoke-codex.sh" \
  --mode edit --workdir "<project-path>" --model gpt-6.2-sol --effort medium \
  --prompt-file "<path-to-utf8-brief.md>"
```

### 4. `resume` (Multi-turn continuation on the same subtask)
Reuse the `thread_id` returned by an earlier call so Codex retains full context
and prompt cache.

**Windows (PowerShell):**
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "<skill-dir>\scripts\invoke-codex.ps1" `
  -Mode resume -Workdir "<project-path>" -ThreadId "<UUID>" -Model gpt-6.2-sol -Effort medium `
  -Prompt "<follow-up feedback or test output>"
```

**macOS / Linux:**
```bash
bash "<skill-dir>/scripts/invoke-codex.sh" \
  --mode resume --workdir "<project-path>" --thread-id "<UUID>" --model gpt-6.2-sol --effort medium \
  --prompt "<follow-up feedback or test output>"
```

### Optional Environment Overrides (Windows)
- `-Distro <name>` or `$env:CODEX_WSL_DISTRO`: Target a specific WSL2 distro (defaults to your default WSL distro).
- `-NativeWindows`: Run native Windows `codex` instead of WSL2.
- `-PromptFile <file>` / `--prompt-file <file>`: Recommended for long briefs, diffs, or error logs.

## Guardrails (Mandatory)

1. **Focused Context Handoff**: Digest large repos/logs first and pass exact file paths, constraints, and minimal repro snippets.
2. **Single-Writer Rule**: Never edit the same files concurrently while Codex runs in `edit` mode. Verify `git diff` and tests after Codex finishes, or isolate with `-Worktree` / `--worktree`.
3. **Anti-Loop Cap (Max 3 Rounds)**: Cap automated back-and-forth at at most 3 rounds per subtask; escalate to the user with both analyses if unresolved.
4. **Safety**: Never delegate destructive deletion of data/checkpoints, killing unknown processes, or plaintext credentials.
5. **Transparency**: Always include the model/effort used and returned `thread_id` so the user can inspect or continue directly via `codex resume <thread_id>`.
