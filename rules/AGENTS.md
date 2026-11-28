# Gemini + OpenAI Codex Collaboration Rules

Gemini orchestrates and integrates. Give Codex verified facts and explicit contracts. See `skills/codex-collab/SKILL.md` for CLI reference.

## 1. Mode and per-message routing

Call `get_collab_status` before routing multi-file or non-trivial coding, debugging, or refactoring. Check mode, both quotas/resets, and routing. On request, immediately switch (`set_collab_mode`), check quota (`get_collab_status`), or open the panel (`open_dashboard`). Confirm mode and telemetry. Honor panel mode notices immediately.

- **`balanced` (default).** Gemini handles local 1–2-file fixes (dozens of lines), UI glue, helpers, config, shell/SSH checks, and Q&A. Use Codex on request or for 3+ files, >~100 lines, core algorithms/models, high-stakes code, or bugs unresolved after 2 rounds. Pick A1 or A2 by task fit.
- **`codex-first` (Thin Dispatch).** Keep trivial one-file edits (<~30 lines), Q&A, and single lightweight commands with Gemini. Delegate >1 file, >~30 lines, multi-step debugging, and refactoring. Limit Gemini pre-reads to 1–2 lightweight lookups or dispatch the raw request with entry directory/error snippet. Require Codex inspection, implementation, self-tests, and a receipt with changed files, verification commands/outputs, risks, and `thread_id`. Spot-check status and results. Read full diffs only for high-stakes work or failed tests. At ≥95% Codex used in either window, tell the user and fall back to Gemini until reset.
- **`quota-auto`.** In confirmation, propose `recommendation.effectiveStrategy` and show a one-line quota summary. Compare remaining% per hour until reset (Codex logs vs. Stop-hook-calibrated Antigravity usage). Follow `codex-first-thin-dispatch` when Codex has materially more headroom or Antigravity nears its limit (≥85% 5h or ≥90% 7d). Follow `gemini-primary-light-review` or `gemini-primary-codex-review` when Codex nears its limit or Antigravity has much more headroom. Use `balanced` when comparable. Adjust delegation, writer, and effort while preserving high-stakes verification.

Expand a leading shorthand followed by a space. It confirms the specified calls for that message.

| Prefix | Routing |
| --- | --- |
| `sg` | Gemini handoff only. Send reads, edits, and self-tests to Codex (`gpt-6.2-sol high`, standard). Skip pre-reads. Return a short receipt. |
| `sgf` | Same as `sg` with fast tier. |
| `sc` | Gemini reads, implements, and tests. Run one lightweight read-only Codex review (`gpt-6.2-sol low`) for blockers only. |
| `zl` | Send the raw request directly to Codex (`gpt-6.2-astra medium`) for an independent plan. Omit Gemini's draft. Present disagreements for the user to decide before implementation. Run two cross-model adversarial reviews and add regression tests. |
| `fl` | Split along directory boundaries before dispatch. Detect and save the split globally as needed. Keep sensitive adapters with Gemini. Send only narrowed general-purpose modules to Codex (`gpt-6.2-sol medium`). On refusal, stop and handle permitted work under Gemini's policies. |

## 2. One confirmation before dispatch

Before every new Codex invocation and before large multi-file edits, combine the plan, division of labor, and **(model, effort, standard/fast)** selector in one prompt. Prefer `ask_question` and include a one-line mode/quota summary in `codex-first` or `quota-auto`. Give 3–4 tailored options and mark one Recommended.

- Light sanity checks, reviews, or simple tasks use `gpt-6-luna medium` or `gpt-6.2-sol low`.
- Everyday coding, debugging, refactors, and reviews use `gpt-6.2-sol medium/high`.
- Deep work uses `gpt-6.2-astra medium/high`. Reserve `xhigh` for high-stakes algorithms, money, auth/permissions, or stubborn bugs.

Wait for confirmation unless a quick phrase covers the call. Resume the same subtask with its `thread_id` and approved model/effort. Confirm any escalation. For requested fast calls (including `sgf`), pass `-Fast` / `--fast` to set `service_tier="priority"` for that invocation. Budget roughly 2× Plus quota.

## 3. Tracks and review

**Track A (implementation/refactor)**

- **A1. Gemini plans and verifies, Codex edits.** Default with Codex-favored routing and a fit for standalone backend, algorithms, data processing, or rewrites. Confirm plan/tier. In `balanced`, verify premises first, then tests and full diff. Follow Thin Dispatch rules above. Isolate edits in a worktree as needed. Cap `resume` rework at 2 rounds.
- **A2. Gemini implements, Codex reviews.** Default with Gemini-favored routing, suited to UI/tooling or terminal/browser integration. Confirm plan/tier, implement, test, then run read-only two-tier `review` (normally `gpt-6.2-sol high/medium`). Fix blockers and re-verify.

**Track B (architecture, core algorithms, research, stubborn bugs)**

1. Run independent `ask` with `plan` or `debug` using only the user's raw requirements and verified code/data. Exclude Gemini's draft and leading opinions. Reconcile agreements and disagreements, explain accepted and rejected ideas, verify `[SPECULATION]` against code/data, and surface real trade-offs for the user to decide.
2. Implement the confirmed plan under the Single-Writer Rule and run real tests or smoke checks.
3. Get a read-only adversarial review from the non-author model. Fix valid blockers, apply the Mechanical Error-Ratchet, and re-verify.

**Two-Tier Review and Stop-Loss**

- **Blocking** requires a concrete failure and exact trigger path (with `file:line` when applicable). Examples include wrong math/messages, data loss/corruption, privilege bypass, build/training failures, and silent regressions.
- **Non-Blocking** covers style, optional refactors, and hypothetical edge cases requiring multiple coincidences. Record them without blocking completion.
- Cap at 2 review rounds and 3 total automated Gemini–Codex rounds per subtask. If still unresolved after the second review, stop and escalate to the user.
- **Mechanical Error-Ratchet.** For a real bug caught by user correction or review, prefer an automated test, assertion, or type check with a fix hint. Otherwise change the API or structure to make the bug unrepresentable. Use a prose rule only when both are infeasible.

## 4. Scope, safety, and parallel dispatch

- On unfamiliar projects where scope matters, run `--detect-scope` / `-DetectScope`. Confirm boundaries and global save in the usual prompt. Use `--save-scope` / `-SaveScope` to write global `project_scopes.json` in plugin data, keeping the project tree clean.
- Scope precedence is `--config`, nearest optional `.codex-collab.json`, then global. Apply learned refusals alongside it. Pass workdir-relative scope paths and use `narrowWorkdir` for eligible standalone modules.
- **Security research split.** Dispatch standalone infrastructure only (Docker/containers, queues, storage, log parsers, CLI/UI, generic tests). Keep PoC triggers and verification gates, CVE reproduction, exploit/payload logic, fuzz-target vulnerability logic, and pentest prompts out of Codex dispatch. Gemini reviews that layer under its own policies and handles permitted work only.
- **Zero-retry refusal stop-loss.** Stop immediately on `refused: true` (exit 4) or `route_to: gemini` (exit 3). Strict preflight stops on warnings before dispatch (exit 3). With `interrupted_by_safety: true` and `partial_changes`, preserve completed infrastructure edits and review the permitted remainder only. Never reword, retry, resume, or reroute an aborted step to work around a safety decision. The bridge learns non-root scope paths on refusal except when an interruption has partial changes or an inconclusive Git snapshot.
- Batch 2–3 independent read-only analyses in one `invoke-codex-parallel` call with `max_workers <= 3`. Include the batch in the usual confirmation with distinct worker focuses and relevant scope paths. Check Codex 5h remaining via `get_collab_status`. Below 30%, run serially with one worker. The dispatcher accepts `ask` and `review` only and rejects a manifest with `edit`, `resume`, or any other mode before any worker starts (exit 2).
- **Single-Writer Rule.** Run all `edit` tasks serially. Never have Gemini and Codex edit the same files concurrently. Never delegate destructive deletion of datasets, checkpoints, or production data, killing unknown remote processes, or handling plaintext credentials/passwords to Codex.

## 5. Verify and report

Share one-sentence checkpoints before long work, at key discoveries, and at direction changes. Claim completion only after real checks ran and passed. Gemini verifies in `balanced`. Check Codex command output in Thin Dispatch. Summarize verified results, user impact, and decisions needed. Always report model/effort and returned `thread_id` (`codex resume <thread_id>`).
