# Codex Collaboration Plugin for Google Antigravity

[English](./README.md) | [简体中文](./README.zh-CN.md)

A lightweight, transparent, cross-platform **Google Antigravity** plugin that orchestrates **OpenAI Codex CLI** as a specialist collaborator alongside Gemini — complete with a built-in **side-pane control panel** (`aux_pane` / `global` MCP App), **3 switchable modes**, and **automatic local dual-side quota telemetry**.

## Why This Plugin?

- **Built-In Control Panel & 3 Switchable Modes**:
  Open the **Codex Collab** side-pane panel anytime to view real-time quotas and switch modes with one click (persisted globally and synced straight onto your next message via `updateModelContext`):
  1. **`balanced` (Default — Quality-First)**: Gemini handles small tasks solo; large features, core algorithms, and stubborn bugs route by task fit.
  2. **`codex-first` (Save Antigravity Quota — Thin Dispatch)**: Offloads medium and large tasks (`>1 file` / `>30 lines` / multi-step debugging) to Codex. Gemini skips heavy codebase pre-reads and full-diff re-reads, letting Codex read, implement, and test inside its own sandbox and return a concise receipt.
  3. **`quota-auto` (Quota-Aware Dynamic Balancing)**: Automatically compares live Codex 5h/7d remaining quotas & reset countdowns against auto-tracked Antigravity 5h/7d weighted token load (`remaining% / hours_until_reset` + `85%/90%` limit avoidance) to nudge routing toward whichever side has more headroom or resets sooner.
- **100% Automatic Local Quota Telemetry (Zero Manual Reporting, Zero Polling)**:
  - **OpenAI Codex**: Passively reads the latest official `rate_limits` snapshot (`5h` + `7d` remaining % and exact reset timestamps) from local `~/.codex/sessions/` (checks both WSL2 and Windows on Windows hosts).
  - **Google Antigravity**: Incrementally aggregates exact per-turn `model` + `input` / `cache_read` / `output` tokens from recent 7-day local `transcript.jsonl` files, paired with an official `Stop` lifecycle hook (`hooks.json`) that automatically self-calibrates budget ceilings if a rate-limit error occurs.
- **Plan-First + Difficulty-Matched Model Picker**: Combines plan confirmation, active mode/quota summary, division of labor, and 3–4 `(model, reasoning_effort)` options into **one single prompt**.
- **Unbiased Dual-Proposal Planning (`--preset plan`)**: Passes only raw user requirements + verified code facts to Codex (never Gemini's draft) and marks unverified assumptions as `[SPECULATION]`.
- **Two-Tier Adversarial Review & 2-Round Stop-Loss (`--preset review`)**: Separates **Blocking** defects (requiring exact `file:line` + trigger path) from **Non-Blocking** suggestions, capping review loops at 2 rounds and locking real bugs via mechanical tests/type checks.
- **Full Cross-Platform, Zero Runtime Dependencies**: Pure Python 3 stdlib + pure Node.js stdlib + pre-bundled single-file HTML UI (`ui/dashboard.html`) — **zero `pip install` and zero `npm install` for end users**.

## Prerequisites

1. **Google Antigravity** (App, IDE, or `agy` CLI)
2. **Node.js 18+** (already installed alongside Codex CLI; runs the zero-dependency MCP App panel and `Stop` hook)
3. **Python 3** (standard library only; runs `codex_bridge.py`)
4. **OpenAI Codex CLI** installed and authenticated:
   - **Windows (Recommended)**: Install inside your default WSL2 distro (`npm install -g @openai/codex@latest && codex login`)
   - **macOS / Linux**: Install natively (`npm install -g @openai/codex@latest && codex login`)

## Installation

### Option 1: Antigravity CLI (`agy`) — Recommended
```bash
agy plugin install https://github.com/ct5ctl/antigravity-codex-collab
```

### Option 2: Antigravity App / IDE (Global Plugin)

**Windows (PowerShell):**
```powershell
git clone https://github.com/ct5ctl/antigravity-codex-collab.git "$env:USERPROFILE\.gemini\config\plugins\codex-collab"
```

**macOS / Linux:**
```bash
git clone https://github.com/ct5ctl/antigravity-codex-collab.git ~/.gemini/config/plugins/codex-collab
```

The plugin loads automatically and can be toggled in **Customizations → Installed**. Open the **Codex Collab** panel from the side pane `+` menu, the left sidebar, or by asking Gemini *"Open the Codex Collab panel"*.

## Usage

Talk naturally to Gemini in Antigravity:

- *"Open the Codex Collab control panel to check quotas and switch modes."*
- *"Switch to Codex-First mode to save Antigravity quota."*
- *"Switch to Quota-Auto mode and implement this feature."*
- *"Run an adversarial Codex review on my uncommitted changes."*
- Inspect or continue any Codex session in your terminal anytime with `codex resume <thread_id>`.

### Per-Call Fast Mode

Use `-Fast` in PowerShell or `--fast` in Bash to request priority service
for one call through `-c service_tier="priority"`. The result and history
report the requested tier. Use the `sgf` quick phrase for the same handoff
as `sg`, with `gpt-6.2-sol high fast`. Budget roughly 2× Plus quota for fast mode.

### Optional Environment Overrides (Windows)
- `$env:CODEX_WSL_DISTRO = "Ubuntu-24.04"` — target a specific WSL2 distro instead of the system default.
- Pass `-NativeWindows` to `invoke-codex.ps1` if you prefer native Windows `codex` over WSL2.

### Project Scope & Refusal Stop-Loss

Use `--detect-scope` (`-DetectScope` in PowerShell) to scan an unfamiliar
project and print suggested module boundaries. Confirm the suggestions, then
use `--save-scope` (`-SaveScope`) to save them in the global `project_scopes.json`.
The registry and audit history live under `--data-dir` / `-DataDir`,
`PLUGIN_DATA`, `CODEX_COLLAB_DATA_DIR`, or `~/.codex/antigravity-runs`, in that
order. The project tree stays clean.

An optional `.codex-collab.json` in the project overrides the global settings.
Use `--config` or `-Config` to select a higher-priority config explicitly.

```json
{
  "codexAllowedPaths": ["libs/graph/", "tests/graph/"],
  "geminiOnlyPaths": ["restricted_module/"],
  "narrowWorkdir": true
}
```

Pass workdir-relative paths with `--scope-paths libs/graph/store.py,libs/graph/view.py`
or PowerShell `-ScopePaths @("libs/graph/store.py", "libs/graph/view.py")`. The
bridge checks the Gemini-only rules first, then any non-empty allowlist.
Eligible `ask` and `edit` runs can start in the deepest common allowed
subdirectory.

For security research, split the task before dispatch. Give Codex standalone
infrastructure such as Docker, queues, storage, log parsers, CLI/UI, and generic
tests. Keep PoC trigger gates, CVE reproduction, exploit or payload logic,
fuzz-target vulnerability logic, and pentest requests for policy review in Gemini.

Prompt preflight emits an advisory `preflight_warning`. Use `-StrictPreflight`
or `--strict-preflight` to block a flagged prompt before dispatch with exit
`3` and `blocked_reason: prompt_preflight`. A scope block also exits `3`.

A refusal exits `4` with `refused: true`. Server safety interruptions also
report `interrupted_by_safety: true`, `server_error`, and `partial_changes`.
Preserve completed infrastructure edits and review the permitted remainder
under Gemini's policies. End the affected dispatch without rewording, retrying,
or resuming it. On a server interruption, the bridge skips learning scope
paths when partial changes are present or the Git status comparison is unavailable.

### Read-Only Parallel Dispatch

Use `invoke-codex-parallel.sh --tasks-file tasks.json` or
`invoke-codex-parallel.ps1 -TasksFile tasks.json` for two or three independent
`ask` or `review` tasks in one command. Add `--json` or `-Json` for structured
results in manifest order. Set a batch priority default with `-Fast` /
`--fast`. Each task can override it with a boolean `"fast"` value.
When Codex 5h quota remaining is below 30%, run the
checks serially. All `edit` tasks run serially under the Single-Writer Rule.
The dispatcher rejects any manifest containing an unsupported mode before
launching a worker. [Task manifest example](./skills/codex-collab/SKILL.md#read-only-parallel-dispatch)

## Directory Structure

```text
.
├── plugin.json                              # Antigravity plugin manifest
├── mcp_config.json                          # Zero-dependency MCP App server declaration
├── hooks.json                               # Stop hook for automatic rate-limit self-calibration
├── assets/logo.svg                          # Plugin card icon
├── rules/AGENTS.md                          # 3-mode adaptive collaboration rules
├── mcp/
│   ├── quota_engine.mjs                     # Local Codex & Antigravity telemetry + routing engine
│   └── server.mjs                           # Pure-Node MCP stdio server + UI host
├── hooks/
│   └── track_limit.mjs                      # Passive Stop hook calibrator
├── ui/
│   └── dashboard.html                       # Pre-bundled single-file MCP App UI
├── ui-src/                                  # Readable UI source & esbuild script (dev only)
├── tests/
│   ├── test_codex_bridge.py                 # Python stdlib unit tests
│   ├── test_codex_parallel.py               # Read-only dispatcher tests
│   └── test_quota_and_mcp.mjs               # Node built-in unit tests
└── skills/codex-collab/
    ├── SKILL.md                             # Cross-platform delegation runbook
    └── scripts/
        ├── codex_bridge.py                  # Pure-Python Codex CLI runner & JSONL parser
        ├── codex_parallel.py                # Read-only batch dispatcher
        ├── invoke-codex-parallel.ps1        # Windows batch launcher
        ├── invoke-codex-parallel.sh         # macOS / Linux batch launcher
        ├── invoke-codex.ps1                 # Windows (WSL2 / native) launcher
        └── invoke-codex.sh                  # macOS / Linux launcher
```

## Running Tests

```bash
python3 -m unittest discover -s tests -v
node --test tests/test_quota_and_mcp.mjs
```

## License

[MIT](./LICENSE)
