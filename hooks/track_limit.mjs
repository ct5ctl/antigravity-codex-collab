#!/usr/bin/env node
/**
 * Antigravity Stop hook: passively detects quota / rate-limit errors and auto-calibrates
 * local Antigravity budget ceilings without ever blocking or prompting the user.
 */

import { recordRateLimitEvent } from "../mcp/quota_engine.mjs";

const RATE_LIMIT_RE =
  /(quota|rate[\s_-]?limit|too many requests|\b429\b|resource_exhausted|limit reached|out of credits|weekly limit)/i;

let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  raw += chunk;
});

process.stdin.on("end", () => {
  try {
    if (raw.trim()) {
      const payload = JSON.parse(raw);
      const reason = String(payload.terminationReason || "");
      const err = String(payload.error || "");
      const isQuotaStop =
        reason === "MAX_TOKEN_BUDGET_EXCEEDED" ||
        ((reason === "ERROR" || Boolean(err)) && RATE_LIMIT_RE.test(err));

      if (isQuotaStop) {
        recordRateLimitEvent({
          errorMessage: err || reason,
          modelName: payload.modelName || "",
        });
      }
    }
  } catch {
    // Never fail or block the agent stop hook
  }
  // Explicit Stop hook output contract: any decision other than "continue" allows stopping.
  process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
});
