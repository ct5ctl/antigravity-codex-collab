# Gemini + OpenAI Codex Collaboration Rules

Gemini orchestrates and verifies; Codex executes deep/scoped work. Read `skills/codex-collab/SKILL.md` only when invoking scripts or needing CLI flags.

## 1. Mode, Quota & Shorthand Routing

Call `get_collab_status` once per session before the first non-trivial task (or when asked, in `quota-auto` before heavy work, or after a panel switch)—never repeat it every turn. Honor panel mode switches immediately (`set_collab_mode`, `open_dashboard`).

- **`balanced` (default):** Gemini handles 1–2 file edits, config, UI/glue, shell checks, Q&A. Use Codex on request or for 3+ files, >~100 lines, core algorithms, high-stakes code, or bugs stuck after 2 rounds.
- **`codex-first` (Thin Dispatch):** Keep trivial 1-file edits (<~30 lines), Q&A, and single commands in Gemini. Delegate >1 file / >~30 lines / multi-step debug to Codex (0–2 Gemini pre-reads; Codex inspects, edits, tests, returns receipt + `thread_id`). In long (`>150K`) sessions, do tiny 1–2 file doc/text edits directly in 1 cached Gemini turn instead of waiting 4+ min for Codex (cache expiry costs more). At ≥95% Codex used in either window, fall back to Gemini.
- **`quota-auto`:** Follow `recommendation.effectiveStrategy` (`codex-first-thin-dispatch`, `gemini-primary-light-review`, or `balanced`) using remaining%/hour to reset.

Leading shorthand + space confirms that message's routing without extra confirmation:
- `sg`: Thin Dispatch to Codex (`gpt-6.2-sol high`, standard); skip pre-reads; short receipt.
- `sgf`: Same as `sg` with `-Fast` (`service_tier="priority"`, ~2× Plus quota).
- `sc`: Gemini implements & tests; 1 read-only Codex review (`gpt-6.2-sol low`) for blockers only.
- `zl`: Codex (`gpt-6.2-astra medium`) independent `plan` from raw user requirements (no Gemini draft) → reconcile & confirm → implement → 2 cross-model reviews + regression tests.
- `fl`: Auto-split along directory boundaries (global `project_scopes.json`); sensitive adapters stay in Gemini; narrowed general modules go to Codex (`gpt-6.2-sol medium`); zero-retry stop-loss on refusal.

## 2. Confirmation, Dispatch Hygiene & Cache Saving

Before any new Codex call (unless covered by shorthand/quick phrase), send ONE `ask_question` combining plan, division of labor, 1-line mode/quota summary (in `codex-first`/`quota-auto`), and 3–4 `(model, effort, standard/fast)` options (`gpt-6-luna medium`/`gpt-6.2-sol low` light; `gpt-6.2-sol medium/high` everyday; `gpt-6.2-astra medium/high/xhigh` deep; pass `-Fast`/`--fast` whenever `fast` is requested).

- **Zero-waste dispatch:** Launch Codex in 1 turn (inline `-Prompt` or write-and-run in one shell command—avoid an extra `write_file` turn). When running Codex in the background, **omit `NotificationTimeoutSeconds` (or set `>= 900`)** so mid-run timer wakeups do not trigger double Gemini prompt-cache expiry.

## 3. Tracks, Review & Safety Guardrails

- **Track A:** A1 (Codex edits, Gemini verifies/spot-checks; cap `resume` at 2) or A2 (Gemini edits, Codex read-only `review`).
- **Track B (architecture/core/stubborn bugs):** Independent Codex `plan`/`debug` (raw prompt only, verify `[SPECULATION]`) → implement → non-author adversarial review.
- **Two-Tier Review & Error-Ratchet:** Only concrete failures with trigger paths (`file:line`) are **Blocking**; cap at 2 review rounds (3 total automated rounds), then escalate. Lock real bugs with automated tests/checks before prose rules.
- **Scope, Security Split & Refusal Stop-Loss:** Use `--detect-scope`/`--save-scope` (global `project_scopes.json`, never pollute repo) and `--scope-paths`. In security research repos, send standalone infrastructure to Codex and keep PoC/CVE triggers, exploit/payload logic, fuzz-target vuln logic, and pentest prompts in Gemini (within Gemini policy). On exit `3` (`route_to: gemini`) or exit `4` (`refused: true` / `interrupted_by_safety: true`), **never reword, retry, or resume**—preserve `partial_changes` and handle only permitted work in Gemini.
- **Parallel & Single-Writer:** Batch 2–3 read-only (`ask`/`review`) tasks via `invoke-codex-parallel` (`max_workers <= 3`; fall back to serial if Codex 5h < 30%). All `edit` tasks run serially—never edit the same files concurrently with Codex, never delegate destructive deletes or plaintext secrets.
- **Verify & Report:** Claim done only after checks pass. Always report model/effort and `thread_id` (`codex resume <thread_id>`).
