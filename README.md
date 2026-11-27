# Codex Collaboration Plugin for Google Antigravity

[English](./README.md) | [简体中文](./README.zh-CN.md)

A lightweight, transparent, cross-platform **Google Antigravity** plugin that orchestrates **OpenAI Codex CLI** as a specialist collaborator alongside Gemini.

## Why This Plugin?

Single-model workflows often suffer from "echo-chamber" blind spots, while heavyweight multi-agent wrappers can be opaque, hard to control, or fragile across platforms. **Codex Collaboration (`codex-collab`)** brings structured, task-driven Gemini + Codex teamwork with zero third-party daemon overhead:

- **Task-Size Routing**: Gemini handles small, localized tasks solo for maximum speed; cross-model collaboration activates automatically for self-contained complex modules, core algorithms, stubborn bugs, or explicit user requests.
- **Plan-First + Difficulty-Matched Model Picker**: Before every new Codex invocation, Gemini combines plan confirmation, division of labor, and 3–4 `(model, reasoning_effort)` options (marking a balanced recommendation) into **one single prompt**.
- **Unbiased Dual-Proposal Planning (`--preset plan`)**: For major architecture decisions, Codex receives only raw user requirements + verified codebase facts (never Gemini's draft) and tags assumptions as `[SPECULATION]`, preventing echo-chamber agreement.
- **Two-Tier Adversarial Review & 2-Round Stop-Loss (`--preset review`)**: Strictly separates **Blocking** defects (requiring concrete trigger paths) from **Non-Blocking** suggestions, capping review loops at 2 rounds before human escalation and locking real bugs via mechanical tests/type checks (error-ratchet).
- **Adaptive Workflows**:
  - **Track A (Features / Refactors)**: Choose between *Gemini plans & verifies + Codex `edit` implements* (great for self-contained backend/algorithm modules) or *Gemini implements + Codex `review` checks* (great for fast cross-system iteration).
  - **Track B (Core Algorithms / Research / Stubborn Bugs)**: Unbiased design/root-cause cross-check (`ask` with `plan`/`debug` preset) → single-writer implementation + smoke tests → cross-model two-tier `review`.
- **Full Cross-Platform Portability**:
  - **Windows**: Runs Codex seamlessly inside your default **WSL2** distro (avoiding PowerShell quoting, encoding, and Windows CLI quirks) with automatic Windows↔WSL path translation, or native Windows via `-NativeWindows`.
  - **macOS & Linux**: Invokes your local `codex` CLI natively with Python 3 standard library only (zero pip dependencies).
- **Multi-Turn Continuity & Guardrails**: Automatically captures `thread_id` for `resume` cache reuse, verifies premises before dispatching, supports `--worktree` isolation, translates dense Codex reports into human-readable takeaways, and logs every run to `~/.codex/antigravity-runs/history.jsonl`.

## Prerequisites

1. **Google Antigravity** (App, IDE, or `agy` CLI)
2. **OpenAI Codex CLI** installed and authenticated:
   - **Windows (Recommended)**: Install inside your default WSL2 Linux distro:
     ```bash
     npm install -g @openai/codex@latest
     codex login
     ```
   - **macOS / Linux**:
     ```bash
     npm install -g @openai/codex@latest
     codex login
     ```
3. **Python 3** (standard library only, no extra packages required; preinstalled on macOS/Ubuntu/WSL2)

## Installation

### Option 1: Antigravity CLI (`agy`) — Recommended
```bash
agy plugin install https://github.com/ct5ctl/antigravity-codex-collab
```

### Option 2: Antigravity App / IDE (Global Plugin)
Clone directly into your global Antigravity plugins folder:

**Windows (PowerShell):**
```powershell
git clone https://github.com/ct5ctl/antigravity-codex-collab.git "$env:USERPROFILE\.gemini\config\plugins\codex-collab"
```

**macOS / Linux:**
```bash
git clone https://github.com/ct5ctl/antigravity-codex-collab.git ~/.gemini/config/plugins/codex-collab
```

Restart or start a new conversation — the plugin loads automatically and can be toggled on/off in **Customizations → Installed**.

## Usage

Simply talk naturally to Gemini in Antigravity:

- *"Collaborate with Codex on this feature: draft a plan first and let me pick the Codex model tier."*
- *"Run an adversarial Codex review on my uncommitted changes, focusing on edge cases and logic bugs."*
- *"This training bug has survived two debugging rounds — cross-check hypotheses with Codex before editing."*
- *"Inspect or continue any Codex thread directly in your terminal anytime with `codex resume <thread_id>`."*

### Optional Configuration (Windows)
- Override the target WSL2 distro via environment variable:
  ```powershell
  $env:CODEX_WSL_DISTRO = "Ubuntu-24.04"
  ```
- Or pass `-NativeWindows` to `invoke-codex.ps1` if you prefer native Windows `codex` over WSL2.

## Directory Structure

```text
.
├── plugin.json                              # Antigravity plugin manifest
├── assets/logo.svg                          # Plugin card icon
├── rules/AGENTS.md                          # Task-driven adaptive collaboration rules
├── tests/test_codex_bridge.py               # Zero-dependency unit tests
└── skills/codex-collab/
    ├── SKILL.md                             # Cross-platform delegation runbook
    └── scripts/
        ├── codex_bridge.py                  # Pure-Python Codex CLI runner & JSONL parser
        ├── invoke-codex.ps1                 # Windows (WSL2 / native) launcher
        └── invoke-codex.sh                  # macOS / Linux launcher
```

## Running Tests

```bash
python3 -m unittest discover -s tests -v
```

## License

[MIT](./LICENSE)
