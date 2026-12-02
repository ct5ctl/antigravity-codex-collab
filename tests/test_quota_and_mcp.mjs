import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import vm from "node:vm";

import {
  calibrationFilePath,
  computeRoutingRecommendation,
  computeWeightedTokens,
  DEFAULT_QUICK_PHRASES,
  formatSnapshotSummaryText,
  getDashboardSnapshot,
  loadModeState,
  loadState,
  modeFilePath,
  normalizeCodexSnapshot,
  parseCodexRateLimitFromText,
  parseDurationHours,
  PLAN_BASELINES,
  readAntigravityUsage,
  readCodexQuota,
  recordRateLimitEvent,
  resetCalibrationState,
  saveCalibrationState,
  saveModeState,
  setMode,
  syncAntigravityUsageAnchor,
} from "../mcp/quota_engine.mjs";
import { DASHBOARD_URI, SUPPORTED_PROTOCOL_VERSIONS, createRequestHandler, getToolDefinitions } from "../mcp/server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function mkTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "codex-collab-test-"));
}

const WEEK_MS = 7 * 24 * 3600_000;

function codexQuotaFixture(t) {
  const dataDir = mkTmpDir();
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const sessionsDir = path.join(dataDir, "sessions");
  const nowMs = Date.now();
  const resetsAtMs = (Math.floor(nowMs / 1000) + 3600) * 1000;
  fs.mkdirSync(sessionsDir);
  const writeQuota = (secondary) => fs.writeFileSync(path.join(sessionsDir, "session.jsonl"),
    JSON.stringify({ timestamp: new Date(nowMs).toISOString(), rate_limits: {
      primary: { used_percent: 0, resets_at: resetsAtMs / 1000 }, secondary,
    } }));
  const historyFile = path.join(dataDir, "history.jsonl");
  const opts = { dataDir, sessionsDir, includeWsl: false, nowMs };
  return { opts, historyFile, writeQuota, resetsAtMs };
}

test("weekly Codex history counts dispatched runs by model and tier within the active cycle", (t) => {
  const { opts, historyFile, writeQuota, resetsAtMs } = codexQuotaFixture(t);
  const cycleStartMs = resetsAtMs - WEEK_MS;
  writeQuota({ used_percent: 25, resets_at: resetsAtMs / 1000 });
  const row = (fields, ms = cycleStartMs + 1) => JSON.stringify({
    timestamp: new Date(ms).toISOString(), exit_code: 0, ...fields,
  });
  fs.writeFileSync(historyFile, [
    row({ mode: "ask", model: "gpt-6.2-sol", service_tier: "standard" }, cycleStartMs),
    row({ mode: "edit", model: "gpt-6.2-sol", service_tier: "priority", exit_code: 1 }),
    row({ mode: "resume", model: "default", service_tier: "standard" }),
    row({ mode: "ask", model: " ", service_tier: "other" }),
    row({ exit_code: 3, model: "blocked" }),
    row({ route_to: "gemini", model: "blocked" }),
    row({ model: "out-of-cycle" }, cycleStartMs - 1),
    row({ model: "at-now" }, opts.nowMs),
    row({ model: "at-reset" }, resetsAtMs),
    row({ timestamp: "invalid" }),
    "{malformed", "null",
  ].join("\n"));
  const otherHistory = path.join(opts.dataDir, "worker-history.jsonl");
  fs.writeFileSync(otherHistory, [
    row({ mode: "review", model: "gpt-6.2-sol", service_tier: "priority", exit_code: 4, interrupted_by_safety: true }),
    row({ mode: "review", service_tier: "priority" }),
    row({ mode: "ask", model: "z", service_tier: "standard" }),
    row({ mode: "ask", model: "a" }, opts.nowMs - 1),
  ].join("\n"));
  const { codex } = getDashboardSnapshot({
    ...opts, codexSessionsDir: opts.sessionsDir, brainRoots: [opts.dataDir],
    historyFiles: [historyFile, path.join(opts.sessionsDir, "../history.jsonl"), otherHistory],
  });
  assert.deepEqual(codex.weeklyCalls, {
    available: true, resetReason: null,
    cycleStartAt: new Date(cycleStartMs).toISOString(), resetsAt: new Date(resetsAtMs).toISOString(),
    total: 8, standard: 3, fast: 3, unknownTier: 2,
    byModel: [
      { model: "default", total: 3, standard: 1, fast: 1, unknownTier: 1 },
      { model: "gpt-6.2-sol", total: 3, standard: 1, fast: 2, unknownTier: 0 },
      { model: "a", total: 1, standard: 0, fast: 0, unknownTier: 1 },
      { model: "z", total: 1, standard: 1, fast: 0, unknownTier: 0 },
    ],
  });
});

test("weekly Codex history resets only for exact zero usage or an expired window", (t) => {
  const { opts, historyFile, writeQuota, resetsAtMs } = codexQuotaFixture(t);
  opts.historyFiles = [historyFile];
  fs.writeFileSync(historyFile, JSON.stringify({ timestamp: new Date(opts.nowMs - 1).toISOString() }));
  const empty = { total: 0, standard: 0, fast: 0, unknownTier: 0, byModel: [] };
  assert.deepEqual(readCodexQuota(opts).weeklyCalls, { available: false, reason: "no-weekly-window", ...empty });
  writeQuota({ used_percent: 0 });
  assert.deepEqual(readCodexQuota(opts).weeklyCalls, { available: false, reason: "no-weekly-window", ...empty });
  for (const [used, reset, reason] of [[0, resetsAtMs, "full-quota"], [40, opts.nowMs, "expired"]]) {
    writeQuota({ used_percent: used, resets_at: reset / 1000 });
    const codex = readCodexQuota(opts);
    assert.equal(codex.secondary.rawUsedPercent, used);
    assert.equal(codex.secondary.isFullQuota, used === 0);
    assert.deepEqual(codex.weeklyCalls, { available: true, resetReason: reason, ...empty });
  }
  for (const used of [0.01, undefined, null, "0"]) {
    writeQuota({ used_percent: used, resets_at: resetsAtMs / 1000 });
    const codex = readCodexQuota(opts);
    assert.equal(codex.primary.rawUsedPercent, 0);
    assert.equal(codex.primary.isFullQuota, true);
    assert.equal(codex.secondary.rawUsedPercent, used === 0.01 ? 0.01 : null);
    assert.equal(codex.secondary.isFullQuota, false);
    assert.equal(codex.secondary.remainingPercent, 100);
    assert.equal(codex.weeklyCalls.resetReason, null);
    assert.equal(codex.weeklyCalls.total, 1);
  }
});

test("always-loaded collaboration rules stay within 4500 characters", () => {
  const rules = fs.readFileSync(path.join(REPO_ROOT, "rules", "AGENTS.md"), "utf8").replaceAll("\r\n", "\n");
  assert.ok([...rules].length <= 4500, `rules/AGENTS.md is ${[...rules].length} characters`);
});

test("MCP status summarizes strategy, both quota windows, weekly calls, and Codex tier compactly", (t) => {
  const { opts, writeQuota, resetsAtMs } = codexQuotaFixture(t);
  writeQuota({ used_percent: 25, resets_at: resetsAtMs / 1000 });
  setMode("codex-first", opts.dataDir);
  const snap = getDashboardSnapshot({
    ...opts, codexSessionsDir: opts.sessionsDir, brainRoots: [opts.dataDir], historyFiles: [],
  });
  const summary = formatSnapshotSummaryText(snap);
  assert.ok(summary.length <= 300, `Summary is ${summary.length} characters`);
  assert.match(summary, /codex-first-thin-dispatch.*thinDispatch=true/);
  assert.match(summary, /Codex.*5h 100%.*resets? 1h.*7d 75%.*resets? 1h.*0 calls/);
  assert.match(summary, /Antigravity.*5h ~100%.*7d ~100%/);
  assert.match(summary, /gpt-6\.2-sol.*gpt-6\.2-astra/);
});

test("parseCodexRateLimitFromText and normalizeCodexSnapshot handle active, near-reset, and expired windows", () => {
  const nowMs = Date.UTC(2026, 10, 28, 10, 0, 0);
  const future17s = Math.floor((nowMs + 17_000) / 1000);
  const past7d = Math.floor((nowMs - 86_400_000) / 1000);

  const sample = [
    JSON.stringify({ type: "other" }),
    JSON.stringify({
      timestamp: "2026-11-28T09:50:00Z",
      payload: {
        type: "token_count",
        rate_limits: {
          plan_type: "plus",
          primary: { used_percent: 35.5, window_minutes: 300, resets_at: future17s },
          secondary: { used_percent: 80.0, window_minutes: 10080, resets_at: past7d },
        },
      },
    }),
  ].join("\n");

  const parsed = parseCodexRateLimitFromText(sample, "wsl2");
  const norm = normalizeCodexSnapshot(parsed, nowMs);
  assert.equal(norm.available, true);
  assert.equal(norm.primary.usedPercent, 35.5);
  assert.equal(norm.primary.remainingPercent, 64.5);
  // 17s before reset must NOT collapse to 0
  assert.equal(norm.primary.hoursUntilReset, 0.01);
  assert.equal(norm.primary.expired, false);
  // Expired secondary window resets to 100% remaining and null (unknown next) reset time
  assert.equal(norm.secondary.expired, true);
  assert.equal(norm.secondary.usedPercent, 0);
  assert.equal(norm.secondary.remainingPercent, 100);
  assert.equal(norm.secondary.hoursUntilReset, null);

  const malformed = parseCodexRateLimitFromText(JSON.stringify({
    rate_limits: { primary: { used_percent: 10 }, secondary: true },
  }));
  assert.equal(malformed.primary.rawUsedPercent, 10);
  assert.equal(malformed.secondary, null);
});

test("readAntigravityUsage separates Gemini pool from shared Claude/GPT pool", () => {
  const tmp = mkTmpDir();
  try {
    const brainRoot = path.join(tmp, "brain");
    const logDir = path.join(brainRoot, "conv-1", ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });

    const nowMs = Date.UTC(2026, 10, 28, 12, 0, 0);
    const ts2hAgo = new Date(nowMs - 2 * 3600_000).toISOString();
    const ts2dAgo = new Date(nowMs - 48 * 3600_000).toISOString();
    const ts10dAgo = new Date(nowMs - 10 * 24 * 3600_000).toISOString();

    const lines = [
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: ts2hAgo,
        model: "gemini-4-neon-high",
        input_tokens: 100_000,
        cache_read_tokens: 500_000,
        output_tokens: 10_000,
      }),
      // Claude + GPT share the claude_gpt pool and must NOT inflate the Gemini pool
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: ts2hAgo,
        model: "claude-opus-5-5-medium",
        input_tokens: 1_000_000,
        cache_read_tokens: 0,
        output_tokens: 100_000,
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: ts2hAgo,
        model: "gpt-6.2-astra",
        input_tokens: 1_000_000,
        cache_read_tokens: 0,
        output_tokens: 100_000,
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: ts2dAgo,
        model: "gemini-4-neon-medium",
        input_tokens: 200_000,
        cache_read_tokens: 0,
        output_tokens: 20_000,
      }),
      // Older than 7d — must be ignored
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: ts10dAgo,
        model: "gemini-4-neon-xhigh",
        input_tokens: 999_999,
        cache_read_tokens: 0,
        output_tokens: 99_999,
      }),
    ];
    fs.writeFileSync(path.join(logDir, "transcript.jsonl"), lines.join("\n") + "\n", "utf8");

    const usage = readAntigravityUsage({ brainRoots: [brainRoot], nowMs });
    assert.equal(usage.primaryPool, "gemini");
    assert.equal(usage.window5h.calls, 1);
    assert.equal(usage.window7d.calls, 2);

    const expectedGem5h = computeWeightedTokens(100_000, 500_000, 10_000, "gemini-4-neon-high");
    const expectedGem2d = computeWeightedTokens(200_000, 0, 20_000, "gemini-4-neon-medium");
    assert.equal(usage.window5h.weightedTokens, expectedGem5h);
    assert.equal(usage.window7d.weightedTokens, expectedGem5h + expectedGem2d);

    // Claude + GPT combined in shared claude_gpt pool
    assert.equal(usage.pools.claude_gpt.window5h.calls, 2);
    const expectedShared =
      computeWeightedTokens(1_000_000, 0, 100_000, "claude-opus-5-5-medium") +
      computeWeightedTokens(1_000_000, 0, 100_000, "gpt-6.2-astra");
    assert.equal(usage.pools.claude_gpt.window5h.weightedTokens, expectedShared);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("computeRoutingRecommendation handles expired weekly snapshots, zero-weekly-headroom, and both-constrained guards", () => {
  const agModerate = {
    inRecentCooldown: false,
    window5h: { usedPercent: 20, remainingPercent: 80, hoursUntilNextRelease: 3 },
    window7d: { usedPercent: 40, remainingPercent: 60, hoursUntilNextRelease: 120 }, // 0.50%/h
  };

  // Expired Codex weekly snapshot must score as fresh 168h cycle (~0.60%/h), NOT 16.67%/h!
  const codexExpiredWeekly = {
    available: true,
    planType: "plus",
    primary: { usedPercent: 0, remainingPercent: 100, hoursUntilReset: null, expired: true },
    secondary: { usedPercent: 0, remainingPercent: 100, hoursUntilReset: null, expired: true },
  };
  const qaExpired = computeRoutingRecommendation("quota-auto", codexExpiredWeekly, agModerate);
  assert.equal(qaExpired.codexHeadroomPerHour, Number((100 / 168).toFixed(2)));
  assert.equal(qaExpired.effectiveStrategy, "balanced");

  // Near-reset (17s left -> 0.01h) DOES legitimately score with 6h floor (high urgency)
  const codexImminent = {
    available: true,
    planType: "plus",
    primary: { usedPercent: 10, remainingPercent: 90, hoursUntilReset: 3, expired: false },
    secondary: { usedPercent: 30, remainingPercent: 70, hoursUntilReset: 0.01, expired: false },
  };
  const qaImminent = computeRoutingRecommendation("quota-auto", codexImminent, agModerate);
  assert.equal(qaImminent.codexHeadroomPerHour, Number((70 / 6).toFixed(2)));
  assert.equal(qaImminent.effectiveStrategy, "codex-first-thin-dispatch");

  // Both tight on weekly (Gemini 100% weekly used, Codex 90% weekly used, both 5h 20%):
  // must NOT pick Gemini (0% effective weekly margin) over Codex (10% margin)!
  const codexWeekly90 = {
    available: true,
    primary: { usedPercent: 20, remainingPercent: 80, hoursUntilReset: 4, expired: false },
    secondary: { usedPercent: 90, remainingPercent: 10, hoursUntilReset: 24, expired: false },
  };
  const agWeekly100 = {
    inRecentCooldown: false,
    window5h: { usedPercent: 20, remainingPercent: 80, hoursUntilNextRelease: 4 },
    window7d: { usedPercent: 100, remainingPercent: 0, hoursUntilNextRelease: 24 },
  };
  const qaWeeklyZero = computeRoutingRecommendation("quota-auto", codexWeekly90, agWeekly100);
  assert.equal(qaWeeklyZero.preferredExecutor, "codex");
  assert.equal(qaWeeklyZero.effectiveStrategy, "codex-first-thin-dispatch");

  // Both critically exhausted (min margin <= 5% on both) -> both-constrained
  const codex98 = {
    available: true,
    primary: { usedPercent: 98, remainingPercent: 2, hoursUntilReset: 2, expired: false },
    secondary: { usedPercent: 20, remainingPercent: 80, hoursUntilReset: 10, expired: false },
  };
  const ag99 = {
    inRecentCooldown: true,
    window5h: { usedPercent: 99, remainingPercent: 1, hoursUntilNextRelease: 2 },
    window7d: { usedPercent: 50, remainingPercent: 50, hoursUntilNextRelease: 100 },
  };
  const qaBothCritical = computeRoutingRecommendation("quota-auto", codex98, ag99);
  assert.equal(qaBothCritical.effectiveStrategy, "both-constrained");
  assert.equal(qaBothCritical.thinDispatch, false);
  assert.match(qaBothCritical.reasonZh, /Gemini 最低剩 1%，Codex 最低剩 2%/);
  assert.match(qaBothCritical.suggestedCodexTierZh, /gpt-6-luna（低或中）/);
  const codexFirst = computeRoutingRecommendation("codex-first", null, null);
  assert.match(codexFirst.reasonZh, /交给 Codex/);
  assert.match(codexFirst.suggestedCodexTierZh, /gpt-6\.2-astra（中或高）/);
});

test("readCodexQuota picks newest observation regardless of wall-clock age when nowMs is passed", () => {
  const tmp = mkTmpDir();
  try {
    const dayDir = path.join(tmp, "2026", "11", "28");
    fs.mkdirSync(dayDir, { recursive: true });
    // Fixed historical timestamp far from wall clock — must still work deterministically via nowMs
    const nowMs = Date.UTC(2025, 0, 15, 10, 0, 0);
    const futureRes = Math.floor((nowMs + 3600_000) / 1000);

    const fileA = path.join(dayDir, "rollout-a.jsonl");
    const fileB = path.join(dayDir, "rollout-b.jsonl");

    fs.writeFileSync(
      fileB,
      JSON.stringify({
        timestamp: new Date(nowMs - 120_000).toISOString(),
        payload: {
          rate_limits: {
            plan_type: "plus",
            primary: { used_percent: 98, window_minutes: 300, resets_at: futureRes },
            secondary: { used_percent: 60, window_minutes: 10080, resets_at: futureRes },
          },
        },
      }) + "\n",
      "utf8"
    );

    fs.writeFileSync(
      fileA,
      [
        JSON.stringify({
          timestamp: new Date(nowMs - 1_200_000).toISOString(),
          payload: {
            rate_limits: {
              plan_type: "plus",
              primary: { used_percent: 10, window_minutes: 300, resets_at: futureRes },
              secondary: { used_percent: 20, window_minutes: 10080, resets_at: futureRes },
            },
          },
        }),
        JSON.stringify({ timestamp: new Date(nowMs - 30_000).toISOString(), type: "tool_event" }),
      ].join("\n") + "\n",
      "utf8"
    );
    fs.utimesSync(fileB, new Date(nowMs - 10_000), new Date(nowMs - 10_000));
    fs.utimesSync(fileA, new Date(nowMs - 1_000), new Date(nowMs - 1_000));

    const res = readCodexQuota({ sessionsDir: tmp, includeWsl: false, nowMs });
    assert.equal(res.available, true);
    assert.equal(res.primary.usedPercent, 98);
    assert.equal(res.secondary.usedPercent, 60);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("MCP server rejects prototype keys ('constructor'), string booleans, and negotiates protocol versions", () => {
  const tmp = mkTmpDir();
  try {
    const dataDir = path.join(tmp, "data");
    const codexDir = path.join(tmp, "codex-sessions");
    const brainDir = path.join(tmp, "brain");
    fs.mkdirSync(codexDir, { recursive: true });
    fs.mkdirSync(brainDir, { recursive: true });

    const handler = createRequestHandler({
      dataDir,
      codexSessionsDir: codexDir,
      brainRoots: [brainDir],
      includeWsl: false,
    });

    const initUnsupported = handler({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "1999-01-01" },
    });
    assert.equal(initUnsupported.result.protocolVersion, SUPPORTED_PROTOCOL_VERSIONS[0]);

    const tplRes = handler({ jsonrpc: "2.0", id: 2, method: "resources/templates/list", params: {} });
    assert.deepEqual(tplRes.result, { resourceTemplates: [] });

    const protoPlan = handler({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "update_quota_settings", arguments: { antigravityPlan: "constructor" } },
    });
    assert.equal(protoPlan.result.isError, true);
    assert.equal(loadState(dataDir).antigravityPlan, "pro");

    recordRateLimitEvent(
      { errorMessage: "5-hour quota exceeded", modelName: "gemini-4-neon-high" },
      { dataDir, brainRoots: [brainDir] }
    );
    const strBool = handler({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "update_quota_settings", arguments: { resetCalibration: "false" } },
    });
    assert.equal(strBool.result.isError, true);
    assert.ok(loadState(dataDir).lastRateLimitHitAt);

    const okSettings = handler({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "update_quota_settings", arguments: { antigravityPlan: "ultra", resetCalibration: true } },
    });
    assert.equal(okSettings.result.structuredContent.antigravity.plan, "ultra");
    assert.equal(loadState(dataDir).lastRateLimitHitAt, null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Mode state and calibration state live in separate files so Stop hook never clobbers mode switches", () => {
  const tmp = mkTmpDir();
  try {
    const dataDir = path.join(tmp, "data");
    const brainRoot = path.join(tmp, "brain");
    const logDir = path.join(brainRoot, "c1", ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });
    const nowMs = Date.UTC(2026, 10, 28, 12, 0, 0);
    fs.writeFileSync(
      path.join(logDir, "transcript.jsonl"),
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: new Date(nowMs - 30 * 60_000).toISOString(),
          model: "gemini-4-neon-medium",
          input_tokens: 1_000_000,
          cache_read_tokens: 0,
          output_tokens: 100_000,
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: new Date(nowMs - 48 * 3600_000).toISOString(),
          model: "gemini-4-neon-medium",
          input_tokens: 3_000_000,
          cache_read_tokens: 0,
          output_tokens: 200_000,
        }),
      ].join("\n") + "\n",
      "utf8"
    );

    setMode("codex-first", dataDir);
    const st = recordRateLimitEvent(
      { errorMessage: "HTTP 429: weekly quota limit reached", modelName: "gemini-4-neon-medium", nowMs },
      { dataDir, brainRoots: [brainRoot] }
    );
    assert.ok(fs.existsSync(modeFilePath(dataDir)));
    assert.ok(fs.existsSync(calibrationFilePath(dataDir)));
    assert.equal(st.mode, "codex-first");
    assert.equal(st.autoCalibratedBudget5h, null);
    assert.ok(st.autoCalibratedBudget7d > 5_000_000);

    // Even if calibration file is rewritten, collab_mode.json is completely untouched
    const modeFileContents = JSON.parse(fs.readFileSync(modeFilePath(dataDir), "utf8"));
    assert.equal(modeFileContents.mode, "codex-first");
    assert.equal(modeFileContents.rateLimitHits, undefined);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Stop hook returns explicit allow decision and auto-calibrates on quota errors", () => {
  const tmp = mkTmpDir();
  try {
    const dataDir = path.join(tmp, "data");
    const hookScript = path.join(REPO_ROOT, "hooks", "track_limit.mjs");

    const inputFile = path.join(tmp, "hook-input.json");
    const outputFile = path.join(tmp, "hook-output.json");
    const runHook = (input) => {
      fs.writeFileSync(inputFile, JSON.stringify(input), "utf8");
      const stdin = fs.openSync(inputFile, "r");
      const stdout = fs.openSync(outputFile, "w");
      try {
        execFileSync(process.execPath, [hookScript], {
          env: { ...process.env, PLUGIN_DATA: dataDir },
          stdio: [stdin, stdout, "inherit"],
        });
      } finally {
        fs.closeSync(stdin);
        fs.closeSync(stdout);
      }
      return JSON.parse(fs.readFileSync(outputFile, "utf8"));
    };
    const outNormal = runHook({ terminationReason: "NO_TOOL_CALL", error: "" });
    assert.equal(outNormal.decision, "allow");
    assert.equal(loadState(dataDir).lastRateLimitHitAt, null);

    const outLimit = runHook({
      terminationReason: "ERROR",
      error: "HTTP 429 RESOURCE_EXHAUSTED: weekly quota limit reached",
      modelName: "gemini-4-neon-high",
    });
    assert.equal(outLimit.decision, "allow");
    assert.ok(loadState(dataDir).lastRateLimitHitAt);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("UI settings actions read inputs before render and clear busy before final render", () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, "ui-src", "app.mjs"), "utf8");

  const saveStart = src.indexOf("async function saveSettings");
  assert.ok(saveStart >= 0);
  const saveBlock = src.slice(saveStart, saveStart + 900);
  const readPlanIdx = saveBlock.indexOf('const plan = el("plan-select").value;');
  const firstRenderIdx = saveBlock.indexOf("if (currentSnapshot) render(");
  assert.ok(readPlanIdx >= 0 && firstRenderIdx > readPlanIdx, "saveSettings must read plan-select BEFORE render()");

  const syncStart = src.indexOf("async function syncUsage");
  const syncBlock = src.slice(syncStart, src.indexOf("\nfunction wireStaticControls", syncStart));
  const readResetIdx = syncBlock.indexOf("const reset = resetInput.value.trim();");
  assert.ok(readResetIdx >= 0 && syncBlock.indexOf("if (currentSnapshot) render(") > readResetIdx);

  for (const fnName of ["refreshSnapshot", "saveSettings", "syncUsage"]) {
    const start = src.indexOf(`async function ${fnName}`);
    assert.ok(start >= 0, `${fnName} must exist`);
    const nextFn = src.indexOf("\nasync function ", start + 1);
    const nextPlainFn = src.indexOf("\nfunction ", start + 1);
    const candidates = [nextFn, nextPlainFn].filter((i) => i > start);
    const end = candidates.length ? Math.min(...candidates) : src.length;
    const block = src.slice(start, end);
    const finIdx = block.indexOf("finally {");
    assert.ok(finIdx >= 0, `${fnName} must have a finally block`);
    const finBlock = block.slice(finIdx);
    assert.ok(
      finBlock.indexOf("busy = false;") >= 0 && finBlock.indexOf("render(") > finBlock.indexOf("busy = false;"),
      `${fnName} must clear busy before final render()`
    );
  }
});

test("Bundled ui/dashboard.html has valid, uncorrupted inline module JS (no String.replace $ expansion)", () => {
  const htmlPath = path.join(REPO_ROOT, "ui", "dashboard.html");
  const html = fs.readFileSync(htmlPath, "utf8");
  assert.equal((html.match(/<!doctype html>/gi) || []).length, 1, "dashboard.html must contain exactly one doctype");
  assert.equal(html.includes("/* __INLINE_BUNDLE__ */"), false, "placeholder must be replaced");

  const match = html.match(/<script type="module">([\s\S]*?)<\/script>/);
  assert.ok(match && match[1].length > 1000, "inline module script must be present");

  const tmp = mkTmpDir();
  try {
    const scriptFile = path.join(tmp, "bundle.mjs");
    fs.writeFileSync(scriptFile, match[1], "utf8");
    execFileSync(process.execPath, ["--check", scriptFile], { stdio: "inherit" });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const buildSrc = fs.readFileSync(path.join(REPO_ROOT, "ui-src", "build.mjs"), "utf8");
  assert.ok(buildSrc.includes("() => js"), "build.mjs must use a callback replacer to avoid $-pattern corruption");
});

test("parseDurationHours accepts positive numeric hours and compound durations", () => {
  for (const [input, expected] of [
    ["3h 29m", 3 + 29 / 60], ["6d 5h", 149], ["45m", 0.75],
    [" 2D 3 h 15 M ", 51.25], ["3.5", 3.5], ["3.5h", 3.5], [5, 5],
  ]) {
    assert.equal(parseDurationHours(input), expected);
  }
  for (const input of [
    "", "   ", "3h later", "2h 1h", "1m 2d", "-1h", "0m", "0x10", "Infinity",
    0, -1, NaN, Infinity, null, undefined, true, {},
  ]) {
    assert.equal(parseDurationHours(input), null, String(input));
  }
  assert.deepEqual(Object.values(PLAN_BASELINES).map(({ budget5h, budget7d }) => [budget5h, budget7d]), [
    [3_000_000, 12_000_000], [13_000_000, 50_000_000], [55_000_000, 220_000_000],
  ]);
});

function usageFixture(t) {
  const tmp = mkTmpDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dataDir = path.join(tmp, "data");
  const brainDir = path.join(tmp, "brain");
  const logDir = path.join(brainDir, "conv", ".system_generated", "logs");
  fs.mkdirSync(logDir, { recursive: true });
  return {
    dataDir,
    brainRoots: [brainDir],
    codexSessionsDir: path.join(tmp, "sessions"),
    includeWsl: false,
    append(ts, inputTokens, model = "gemini") {
      fs.appendFileSync(path.join(logDir, "transcript.jsonl"), JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: new Date(ts).toISOString(),
        model,
        input_tokens: inputTokens,
      }) + "\n");
    },
  };
}

test("official Usage anchors align exact percentages, track live burn, and survive window rollover", (t) => {
  const opts = usageFixture(t);
  const { dataDir, append } = opts;
  const nowMs = Date.now();
  const hour = 3600_000;
  const reset5hHours = 3 + 29 / 60;
  const reset7dHours = 149;
  const reset5hMs = nowMs + reset5hHours * hour;
  const reset7dMs = nowMs + reset7dHours * hour;
  const read = (time) => readAntigravityUsage({ ...opts, state: loadState(dataDir), nowMs: time });

  append(nowMs - 20 * hour, 9_000_000); // outside both official windows
  append(nowMs - 4 * hour, 8_500_000); // only in the official weekly window
  append(nowMs - hour, 6_000_000);
  append(nowMs, 500_000, "claude");
  append(nowMs + 30_000, 1_250_000);
  const state = syncAntigravityUsageAnchor(
    { rem5hPercent: 52, reset5hHours, rem7dPercent: 50, reset7dHours },
    { ...opts, nowMs }
  );
  assert.deepEqual(state.usageAnchor, {
    pool: "gemini",
    syncedAtMs: nowMs,
    win5h: { remainingPercent: 52, resetsAtMs: reset5hMs, weightedAtSync: 6_000_000, inferredBudget: 12_500_000 },
    win7d: { remainingPercent: 50, resetsAtMs: reset7dMs, weightedAtSync: 14_500_000, inferredBudget: 29_000_000 },
  });
  assert.equal(fs.existsSync(calibrationFilePath(dataDir)), false);

  const synced = read(nowMs);
  const { window5h: w5, window7d: w7 } = synced;
  assert.equal(synced.calibrationSource, "usage-synced");
  assert.deepEqual([w5.remainingPercent, w7.remainingPercent], [52, 50]);
  assert.deepEqual([w5.calls, w7.calls], [2, 3]); // tolerate up to 60s of transcript clock skew
  assert.deepEqual([w5.weightedTokens, w7.weightedTokens], [7_250_000, 15_750_000]);
  assert.deepEqual([w5.rawTokens, w7.rawTokens], [7_250_000, 15_750_000]);
  assert.equal(synced.pools.claude_gpt.window5h.calls, 1);
  assert.equal(w5.resetsAt, new Date(reset5hMs).toISOString());
  assert.equal(w5.hoursUntilNextRelease, 3.48);
  assert.equal(w7.hoursUntilNextRelease, 149);
  assert.equal(w5.anchored && w7.anchored, true);
  const codex = {
    available: true,
    primary: { usedPercent: 20, remainingPercent: 80 },
    secondary: { usedPercent: 50, remainingPercent: 50, hoursUntilReset: 150 },
  };
  const routing = computeRoutingRecommendation("quota-auto", codex, synced);
  assert.equal(routing.antigravityHeadroomPerHour, 0.34);
  assert.equal(routing.effectiveStrategy, "balanced");

  const live = read(nowMs + 30_000);
  assert.equal(live.window5h.remainingPercent, 42);
  assert.equal(live.window7d.remainingPercent, 45.7);
  syncAntigravityUsageAnchor({ rem5hPercent: 42, reset5hHours: (reset5hMs - nowMs - 30_000) / hour },
    { ...opts, nowMs: nowMs + 30_000 });
  assert.deepEqual(loadState(dataDir).usageAnchor.win7d, state.usageAnchor.win7d);
  assert.equal(read(nowMs + 30_000).window7d.remainingPercent, 45.7);
  append(nowMs + 60_000, 1_250_000);
  assert.equal(read(nowMs + 60_000).window5h.remainingPercent, 32);
  assert.equal(read(nowMs + 60_000).window7d.remainingPercent, 41.4);

  append(reset5hMs, 1_250_000);
  assert.equal(read(reset5hMs - 30_000).window5h.weightedTokens, 8_500_000);
  const rolled5 = read(reset5hMs).window5h;
  assert.equal(rolled5.anchored, false);
  assert.equal(rolled5.resetsAt, null);
  assert.equal(rolled5.budgetWeightedTokens, 12_500_000);
  assert.equal(rolled5.weightedTokens, 1_250_000);
  assert.equal(rolled5.remainingPercent, 90);
  assert.equal(read(reset5hMs + 6 * hour).window5h.calls, 0);

  const rolled7 = read(reset7dMs);
  assert.equal(rolled7.window7d.remainingPercent, 100);
  assert.equal(rolled7.window7d.weightedTokens, 0);
  assert.equal(rolled7.window7d.budgetWeightedTokens, 29_000_000);
  assert.equal(rolled7.window7d.anchored, false);
  assert.equal(rolled7.calibrationSource, "usage-synced");
  assert.equal(read(reset7dMs + 169 * hour).window7d.budgetWeightedTokens, 29_000_000);

  const modeBeforeHook = fs.readFileSync(modeFilePath(dataDir), "utf8");
  recordRateLimitEvent({ nowMs: reset5hMs, errorMessage: "5h limit" }, opts);
  assert.equal(fs.readFileSync(modeFilePath(dataDir), "utf8"), modeBeforeHook);
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(calibrationFilePath(dataDir), "utf8")), "usageAnchor"), false);
  resetCalibrationState(dataDir);
  assert.equal(loadState(dataDir).usageAnchor, null);
  assert.equal(read(nowMs).calibrationSource, "plan-default");
});

test("official Usage clamps inferred ceilings and respects custom and Stop-hook budgets", (t) => {
  const opts = usageFixture(t);
  const { dataDir, append } = opts;
  const nowMs = Date.now();
  const read = () => getDashboardSnapshot({ ...opts, nowMs }).antigravity;
  append(nowMs - 60_000, 1_000_000);
  append(nowMs - 6 * 3600_000, 30_000_000);
  saveCalibrationState({ poolCalibrations: { gemini: { budget5h: 8_000_000, budget7d: 40_000_000 } } }, dataDir);

  const synced = syncAntigravityUsageAnchor(
    { rem5hPercent: 0, reset5hHours: 4, rem7dPercent: 90, reset7dHours: 160 }, { ...opts, nowMs }
  );
  assert.equal(synced.usageAnchor.win5h.inferredBudget, 3_250_000);
  assert.equal(synced.usageAnchor.win7d.inferredBudget, 250_000_000);
  assert.equal(read().window5h.budgetWeightedTokens, 3_250_000);

  saveModeState({ customBudget5h: 10_000_000 }, dataDir);
  assert.equal(read().calibrationSource, "custom");
  assert.equal(read().window5h.budgetWeightedTokens, 10_000_000);
  assert.equal(read().window7d.budgetWeightedTokens, 250_000_000);
  saveModeState({ customBudget5h: null }, dataDir);

  syncAntigravityUsageAnchor({ rem7dPercent: 95.125, reset7dHours: 160 }, { ...opts, nowMs });
  assert.deepEqual(loadState(dataDir).usageAnchor.win5h, synced.usageAnchor.win5h);
  assert.equal(loadState(dataDir).usageAnchor.win7d.inferredBudget, null);
  assert.equal(read().window7d.remainingPercent, 95.125);
  assert.equal(read().window7d.budgetWeightedTokens, 40_000_000);
});

test("MCP quota settings validates Usage pairs before applying settings or resetting calibration", (t) => {
  const opts = usageFixture(t);
  const handler = createRequestHandler(opts);
  const call = (args) => handler({
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "update_quota_settings", arguments: args },
  }).result;
  const pair5h = { rem5hPercent: 52, reset5h: "3h 29m" };
  const pair7d = { rem7dPercent: 50, reset7d: "6d 5h" };

  for (const syncUsage of [
    null, [], false, "3h", {}, { rem5hPercent: 52 }, { reset7d: "6d" },
    { ...pair5h, rem7dPercent: 50 }, { ...pair7d, reset5h: "2h" },
    ...[-1, 101, "52", NaN, Infinity].map((rem5hPercent) => ({ ...pair5h, rem5hPercent })),
    { ...pair7d, rem7dPercent: -1 },
    ...["bogus", "5h 1m", 0, Infinity, null, true].map((reset5h) => ({ ...pair5h, reset5h })),
    { ...pair7d, reset7d: "7d 1m" }, { ...pair5h, unknown: 1 },
  ]) {
    const result = call({ antigravityPlan: "ultra", resetCalibration: true, syncUsage });
    assert.equal(result.isError, true, JSON.stringify(syncUsage));
    assert.equal(result.content[0].type, "text");
  }
  assert.equal(fs.existsSync(modeFilePath(opts.dataDir)), false);
  assert.equal(fs.existsSync(calibrationFilePath(opts.dataDir)), false);

  const valid = call({ syncUsage: { ...pair5h, ...pair7d } }).structuredContent;
  assert.equal(valid.antigravity.window5h.remainingPercent, 52);
  assert.equal(valid.antigravity.window7d.remainingPercent, 50);
  const adjusted = call({ antigravityPlan: "free", resetCalibration: true, syncUsage: pair7d }).structuredContent;
  assert.equal(adjusted.antigravity.plan, "free");
  assert.equal(adjusted.antigravity.window7d.anchored, true);
  assert.equal(adjusted.antigravity.window5h.anchored, false);
  assert.equal(loadState(opts.dataDir).usageAnchor.win5h, null);
});

test("quick phrases include exactly the five frozen built-ins", () => {
  assert.equal(Object.isFrozen(DEFAULT_QUICK_PHRASES), true);
  assert.deepEqual(DEFAULT_QUICK_PHRASES.map(({ code }) => code), ["sg", "sgf", "sc", "zl", "fl"]);
  assert.ok(DEFAULT_QUICK_PHRASES.every(({ builtin, code, id }) => builtin === true && id === `builtin-${code}`));
  assert.match(DEFAULT_QUICK_PHRASES.find(({ code }) => code === "sgf").text, /gpt-6\.2-sol high fast/);
});

test("MCP dashboard resource requests clipboard write access for phrase buttons", (t) => {
  const handler = createRequestHandler(usageFixture(t));
  const listed = handler({ jsonrpc: "2.0", id: 1, method: "resources/list" }).result.resources;
  const read = handler({
    jsonrpc: "2.0", id: 2, method: "resources/read", params: { uri: DASHBOARD_URI },
  }).result.contents;
  for (const entries of [listed, read]) {
    const dashboard = entries.find(({ uri }) => uri === DASHBOARD_URI);
    assert.deepEqual(dashboard?._meta?.ui?.permissions, { clipboardWrite: {} });
  }
});

test("MCP manages custom phrases in mode state and exposes them in dashboard snapshots", (t) => {
  const opts = usageFixture(t);
  const { dataDir } = opts;
  const tool = getToolDefinitions().find(({ name }) => name === "manage_quick_phrases");
  assert.deepEqual(tool?._meta?.ui?.visibility, ["app"]);
  assert.deepEqual(tool.inputSchema.required, ["action"]);
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.deepEqual(tool.inputSchema.properties.action.enum, ["add", "update", "delete"]);
  assert.deepEqual(tool.inputSchema.properties.code.type, ["string", "null"]);

  let handler = createRequestHandler(opts);
  const call = (name, args = {}) => handler({
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name, arguments: args },
  }).result;
  const manage = (args) => call("manage_quick_phrases", args);
  const add = { action: "add", code: " BG ", label: " 查Bug ", text: " 检查回归 <bug> " };
  const added = manage(add).structuredContent.quickPhrases;
  const { id } = added.at(-1);
  assert.match(id, /^custom-/);
  assert.notEqual(id, "custom-bg");
  const phrase = { id, code: "bg", label: "查Bug", text: "检查回归 <bug>", builtin: false };
  const expectedPhrases = [...DEFAULT_QUICK_PHRASES, phrase];

  assert.deepEqual(added, expectedPhrases);
  assert.equal(fs.existsSync(calibrationFilePath(dataDir)), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(modeFilePath(dataDir), "utf8")).customPhrases, [phrase]);
  saveCalibrationState({ autoCalibratedBudget5h: 12_000_000 }, dataDir);
  const calibrationBefore = fs.readFileSync(calibrationFilePath(dataDir), "utf8");
  saveModeState({ mode: "quota-auto" }, dataDir);
  handler = createRequestHandler(opts);
  for (const name of ["open_dashboard", "get_collab_status"]) {
    assert.deepEqual(call(name).structuredContent.quickPhrases, expectedPhrases);
  }

  const modeBefore = fs.readFileSync(modeFilePath(dataDir), "utf8");
  for (const [args, error] of [
    [{ ...add, code: " sg " }, /短码已被占用/],
    [{ ...add, code: "bG" }, /短码已被占用/],
    [{ ...add, code: "invalid code" }, /短码仅支持/],
    [{ ...add, code: "a".repeat(17) }, /短码仅支持/],
    [{ ...add, code: false }, /短码仅支持/],
    [{ ...add, label: " " }, /名称不能为空/],
    [{ ...add, label: "a".repeat(25) }, /名称不能为空/],
    [{ ...add, text: "" }, /提示词内容不能为空/],
    [{ ...add, text: "a".repeat(601) }, /提示词内容最多600字/],
    [{ ...add, text: 42 }, /提示词内容不能为空/],
    [{ ...add, extra: true }, /extra/i],
    [{ action: "read" }, /请选择添加、编辑或删除/],
    [{ action: "delete", id: "builtin-fl" }, /内置短语无法删除/],
    [{ action: "delete", code: "SL" }, /未找到要删除的短语/],
    [{ action: "delete", code: "SC" }, /内置短语无法删除/],
  ]) {
    const result = manage(args);
    assert.equal(result?.isError, true, JSON.stringify(args));
    assert.match(result.content[0].text, error);
  }
  assert.equal(fs.readFileSync(modeFilePath(dataDir), "utf8"), modeBefore);

  assert.deepEqual(manage({ action: "delete", id: phrase.id }).structuredContent.quickPhrases, DEFAULT_QUICK_PHRASES);
  manage(add);
  assert.deepEqual(manage({ action: "delete", code: " BG " }).structuredContent.quickPhrases, DEFAULT_QUICK_PHRASES);
  const legacyPhrase = { ...phrase, id: "custom-bg" };
  saveModeState({ customPhrases: [legacyPhrase] }, dataDir);
  manage({ ...add, code: "custom-bg" });
  assert.deepEqual(manage({ action: "delete", code: "custom-bg" }).structuredContent.quickPhrases,
    [...DEFAULT_QUICK_PHRASES, legacyPhrase]);
  manage({ action: "delete", id: legacyPhrase.id });
  assert.deepEqual(loadModeState(dataDir).customPhrases, []);
  assert.equal(fs.readFileSync(calibrationFilePath(dataDir), "utf8"), calibrationBefore);
});

function quickPhraseRequest(handler, args) {
  return handler({
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "manage_quick_phrases", arguments: args },
  }).result;
}

test("MCP persists phrases added with omitted, null, or blank codes with stable unique IDs", (t) => {
  const opts = usageFixture(t);
  const { dataDir } = opts;
  const handler = createRequestHandler(opts);
  const fields = { action: "add", label: " 无短码 ", text: " 保留这条提示词 " };
  const expectedPhrases = [];
  for (const optional of [{}, { code: null }, { code: "" }, { code: "  " }]) {
    const result = quickPhraseRequest(handler, { ...fields, ...optional });
    const phrase = result.structuredContent.quickPhrases.at(-1);
    assert.match(phrase.id, /^custom-/);
    assert.deepEqual(phrase, {
      id: phrase.id, code: "", label: "无短码", text: "保留这条提示词", builtin: false,
    });
    expectedPhrases.push(phrase);
  }
  assert.equal(new Set(expectedPhrases.map(({ id }) => id)).size, expectedPhrases.length);
  assert.deepEqual(JSON.parse(fs.readFileSync(modeFilePath(dataDir), "utf8")).customPhrases, expectedPhrases);
  assert.deepEqual(loadModeState(dataDir).customPhrases, expectedPhrases);
  const restarted = createRequestHandler(opts)({
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "open_dashboard", arguments: {} },
  }).result;
  assert.deepEqual(restarted.structuredContent.quickPhrases, [...DEFAULT_QUICK_PHRASES, ...expectedPhrases]);
  assert.equal(fs.existsSync(calibrationFilePath(dataDir)), false);
});

test("MCP edits a custom phrase in place and validates code, identity, and required fields", (t) => {
  const opts = usageFixture(t);
  const { dataDir } = opts;
  const manage = (args) => quickPhraseRequest(createRequestHandler(opts), args);
  saveModeState({
    mode: "codex-first",
    customPhrases: [{ id: "custom-legacy", code: "legacy", label: "旧名称", text: "旧内容" }],
  }, dataDir);
  saveCalibrationState({ autoCalibratedBudget5h: 7_000_000 }, dataDir);
  const calibration = fs.readFileSync(calibrationFilePath(dataDir), "utf8");
  manage({ action: "add", code: "taken", label: "其他短语", text: "其他内容" });

  const id = "custom-legacy";
  const edit = { action: "update", id, label: " 新名称 ", text: " 新内容 " };
  for (const [fields, expectedCode] of [
    [{ code: " LEGACY " }, "legacy"],
    [{ code: "" }, ""],
    [{ code: " New_Code " }, "new_code"],
    [{ code: null }, ""],
    [{ code: "another" }, "another"],
    [{}, ""],
  ]) {
    const result = manage({ ...edit, ...fields });
    const expected = { id, code: expectedCode, label: "新名称", text: "新内容", builtin: false };
    assert.deepEqual(result.structuredContent.quickPhrases.find((phrase) => phrase.id === id), expected);
    assert.deepEqual(loadModeState(dataDir).customPhrases[0], expected);
  }
  const modeBefore = fs.readFileSync(modeFilePath(dataDir), "utf8");
  for (const [fields, error] of [
    [{ code: " Taken " }, /短码已被占用/],
    [{ code: "SG" }, /短码已被占用/],
    [{ code: "bad code" }, /短码仅支持/],
    [{ label: "" }, /名称不能为空/],
    [{ text: "" }, /提示词内容不能为空/],
    [{ id: "builtin-sg" }, /内置短语无法编辑/],
    [{ id: "custom-unknown" }, /未找到要编辑的短语/],
    [{ id: "" }, /指定要编辑的短语/],
  ]) {
    const result = manage({ ...edit, ...fields });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, error);
  }
  assert.equal(fs.readFileSync(modeFilePath(dataDir), "utf8"), modeBefore);
  assert.equal(loadModeState(dataDir).mode, "codex-first");
  assert.equal(fs.readFileSync(calibrationFilePath(dataDir), "utf8"), calibration);
});

test("MCP deletes a code-free phrase only by ID and preserves the other code-free phrase", (t) => {
  const opts = usageFixture(t);
  const handler = createRequestHandler(opts);
  const manage = (args) => quickPhraseRequest(handler, args);
  const first = manage({ action: "add", label: "第一条", text: "一" }).structuredContent.quickPhrases.at(-1);
  const second = manage({ action: "add", label: "第二条", text: "二" }).structuredContent.quickPhrases.at(-1);
  for (const args of [{ code: "" }, { code: null }, {}]) {
    const result = manage({ action: "delete", ...args });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /请指定要删除的短语 ID 或短码/);
  }
  const result = manage({ action: "delete", id: first.id });
  assert.deepEqual(result.structuredContent.quickPhrases, [...DEFAULT_QUICK_PHRASES, second]);
  assert.deepEqual(loadModeState(opts.dataDir).customPhrases, [second]);
});

test("mode state sanitizes saved and loaded custom phrases and caps additions at 20", (t) => {
  const opts = usageFixture(t);
  const { dataDir } = opts;
  const customPhrases = [null, { code: "sg", label: "Reserved", text: "Reserved" }, { code: "invalid code" }];
  const expected = Array.from({ length: 20 }, (_, i) => ({
    id: `custom-p${i}`, code: `p${i}`, label: `Phrase ${i}`, text: `Text ${i}`, builtin: false,
  }));
  customPhrases.push(...expected.map((p) => ({ ...p, id: "wrong", code: ` ${p.code.toUpperCase()} `, builtin: true })));
  customPhrases.splice(4, 0, { code: "p0", label: "Duplicate", text: "Duplicate" });
  customPhrases.push({ code: "overflow", label: "Overflow", text: "Overflow" });
  assert.deepEqual(saveModeState({ customPhrases }, dataDir).customPhrases, expected);
  fs.writeFileSync(modeFilePath(dataDir), JSON.stringify({ customPhrases }), "utf8");
  assert.deepEqual(loadModeState(dataDir).customPhrases, expected);

  const result = createRequestHandler(opts)({
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: {
      name: "manage_quick_phrases",
      arguments: { action: "add", code: "new", label: "New", text: "New phrase" },
    },
  }).result;
  assert.equal(result?.isError, true);
  assert.match(result.content[0].text, /20/);
  assert.deepEqual(loadModeState(dataDir).customPhrases, expected);
});

test("concurrent MCP processes preserve custom phrase additions, edits, and mode writes", async (t) => {
  const { dataDir } = usageFixture(t);
  const source = `
    import { addCustomPhrase, saveModeState, updateCustomPhrase } from "./mcp/quota_engine.mjs";
    const [, dataDir, prefix] = process.argv;
    for (let i = 0; i < 5; i++) {
      const code = prefix + i;
      const state = addCustomPhrase({ code, label: code, text: code }, dataDir);
      const { id } = state.customPhrases.find((phrase) => phrase.code === code);
      updateCustomPhrase({ id, code: i % 2 ? "" : code, label: code, text: "Edited " + code }, dataDir);
      saveModeState({ mode: "quota-auto" }, dataDir);
    }
  `;
  const run = promisify(execFile);
  const codes = ["a", "b", "c", "d"];
  await Promise.all(codes.map((prefix) => run(process.execPath, [
    "--input-type=module", "--eval", source, dataDir, prefix,
  ], { cwd: REPO_ROOT })));
  const state = loadModeState(dataDir);
  assert.equal(state.mode, "quota-auto");
  const phrases = state.customPhrases.map(({ label, code, text }) => [label, code, text]).sort();
  assert.deepEqual(phrases, codes.flatMap((prefix) => Array.from({ length: 5 }, (_, i) => {
    const label = prefix + i;
    return [label, i % 2 ? "" : label, "Edited " + label];
  })));
  assert.equal(new Set(state.customPhrases.map(({ id }) => id)).size, 20);
});

test("mode state writes recover a lock abandoned by a local process", (t) => {
  const { dataDir } = usageFixture(t);
  const source = `
    import fs from "node:fs";
    import { saveModeState } from "./mcp/quota_engine.mjs";
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (to.endsWith(".lock")) process.exit(0);
    };
    saveModeState({ mode: "codex-first" }, process.argv[1]);
    process.exit(1);
  `;
  execFileSync(process.execPath, ["--input-type=module", "--eval", source, dataDir], {
    cwd: REPO_ROOT, stdio: "inherit",
  });
  assert.equal(loadModeState(dataDir).mode, "balanced");
  assert.equal(saveModeState({ mode: "quota-auto" }, dataDir).mode, "quota-auto");
  assert.deepEqual(fs.readdirSync(dataDir), ["collab_mode.json"]);
});

test("UI quick phrase actions read inputs before rendering and re-enable controls before the final render", () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, "ui-src", "app.mjs"), "utf8");
  const template = fs.readFileSync(path.join(REPO_ROOT, "ui-src", "template.html"), "utf8");
  for (const [name, inputs] of [
    ["saveQuickPhrase", ["phrase-code", "phrase-label", "phrase-text"]],
    ["deleteQuickPhrase", []],
  ]) {
    const block = src.match(new RegExp(`async function ${name}\\([^\\n]*\\) \\{([\\s\\S]*?)\\n\\}`))?.[1];
    assert.ok(block, `${name} must exist`);
    const firstRender = block.indexOf("render(");
    assert.ok(firstRender >= 0);
    for (const input of inputs) {
      const read = block.indexOf(`el("${input}").value`);
      assert.ok(read >= 0 && read < firstRender, `${name} must read ${input} before rendering`);
    }
    assert.match(block, /name: "manage_quick_phrases"/);
    assert.match(block, /finally\s*\{\s*busy = false;[\s\S]*?render\(nextSnap\);/);
  }
  assert.match(src, /action: "update", id, code, label, text/);
  assert.match(src, /async function syncHostContext\(/);
  assert.equal([...src.matchAll(/app\.updateModelContext\(/g)].length, 1);
  assert.match(src, /async function copyQuickPhrase\(\)[\s\S]*?navigator\.clipboard\.writeText/);
  assert.equal([...src.matchAll(/navigator\.clipboard/g)].length, 1);
  assert.match(src, /attachedPhraseId = null;\s*attachmentKey = null;\s*await syncHostContext\(nextSnap\);/);
  assert.match(src, /窗口已刷新，等待下次调用采样/);
  assert.doesNotMatch(src + template, /即将刷新后刷新/);
  assert.doesNotMatch(src, /\$\{formatHours\([^\n]*?\)\}后刷新/);
  assert.match(template, /id="manage-phrases-drawer"/);
  assert.match(template, /id="phrase-form-error"[^>]+role="alert"/);
  assert.doesNotMatch(template.match(/<input id="phrase-code"[^>]+>/)[0], /required/);
});

test("UI attaches a single-turn override, preserves mode notices, and only copies on request", async () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, "ui-src", "app.mjs"), "utf8");
  const updates = [];
  const clipboard = [];
  const phrase = DEFAULT_QUICK_PHRASES[0];
  const custom = { id: "custom-example", code: "", label: "无短码", text: "这次用 Gemini" };
  let snapshot = { mode: "balanced", quickPhrases: [phrase, custom] };
  let supportsContext = true;
  let syncFails = false;
  let previewSelections = 0;
  const stubElement = {
    children: [],
    querySelector: () => null,
    focus() {},
  };
  const app = vm.runInNewContext(src.slice(src.indexOf("const MODES"), src.indexOf("// Register handlers")) + `
    currentSnapshot = initialSnapshot;
    render = (snapshot) => { currentSnapshot = snapshot; };
    renderQuickPhrases = () => {};
    selectPhrasePreview = () => onSelectPreview();
    showToast = () => {};
    ({
      attachQuickPhrase, clearQuickPhrase, copyQuickPhrase, deleteQuickPhrase, switchMode, syncHostContext,
      phraseLabel,
      confirm: (id) => { confirmingDeleteId = id; },
      state: () => ({ attachedPhraseId, busy, previewPhrase }),
    });
  `, {
    initialSnapshot: snapshot,
    onSelectPreview: () => { previewSelections++; },
    document: { getElementById: () => stubElement },
    navigator: { clipboard: { writeText: async (text) => { clipboard.push(text); } } },
    App: class {
      getHostCapabilities() {
        return supportsContext ? { updateModelContext: {} } : {};
      }
      async updateModelContext({ content }) {
        if (syncFails) throw new Error("Host update failed");
        updates.push(content.map(({ text }) => text));
      }
      async callServerTool({ name, arguments: args }) {
        if (name === "set_collab_mode") snapshot = { ...snapshot, mode: args.mode };
        if (name === "manage_quick_phrases" && args.action === "delete") {
          snapshot = { ...snapshot, quickPhrases: snapshot.quickPhrases.filter(({ id }) => id !== args.id) };
        }
        return { structuredContent: snapshot };
      }
    },
  });

  await app.attachQuickPhrase(phrase);
  assert.equal(snapshot.mode, "balanced");
  assert.equal(updates.at(-1).length, 1);
  assert.match(updates.at(-1)[0], /单次短语.*保持全局模式不变/);
  const key = updates.at(-1)[0].match(/附着编号 ([^）]+)/)[1];
  assert.ok(updates.at(-1)[0].endsWith(phrase.text));

  await app.switchMode("codex-first");
  assert.equal(snapshot.mode, "codex-first");
  assert.equal(updates.at(-1).length, 2);
  assert.match(updates.at(-1)[0], /已保存全局协作模式 codex-first/);
  assert.ok(updates.at(-1)[1].includes(key));
  assert.deepEqual(clipboard, []);
  await app.copyQuickPhrase();
  assert.deepEqual(clipboard, [phrase.text]);

  await app.clearQuickPhrase();
  assert.equal(updates.at(-1).length, 1);
  assert.match(updates.at(-1)[0], /已保存全局协作模式 codex-first/);
  await app.attachQuickPhrase(custom);
  assert.equal(updates.at(-1).length, 2);
  assert.match(updates.at(-1)[1], /本次以短语为准/);
  await app.deleteQuickPhrase(custom);
  assert.equal(app.state().attachedPhraseId, custom.id);
  assert.ok(snapshot.quickPhrases.includes(custom));
  app.confirm(custom.id);
  syncFails = true;
  await app.deleteQuickPhrase(custom);
  assert.equal(app.state().attachedPhraseId, null);
  assert.equal(app.state().previewPhrase, null);
  assert.equal(app.state().busy, false);
  assert.ok(!snapshot.quickPhrases.includes(custom));
  syncFails = false;
  await app.syncHostContext();
  assert.equal(updates.at(-1).length, 1);

  supportsContext = false;
  const updateCount = updates.length;
  await app.attachQuickPhrase(phrase);
  assert.equal(app.state().attachedPhraseId, null);
  assert.equal(app.state().previewPhrase, phrase);
  assert.equal(previewSelections, 1);
  assert.equal(updates.length, updateCount);
  assert.deepEqual(clipboard, [phrase.text]);

  assert.equal(app.phraseLabel(custom), "<span>无短码</span>");
});

test("UI quota bars reflect remaining quota and preserve unsampled and expired states", () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, "ui-src", "app.mjs"), "utf8");
  const { formatReset, renderCodexWindow, renderGeminiWindow } = vm.runInNewContext(
    src.slice(src.indexOf("const MODES"), src.indexOf("// Register handlers")) +
    "\n({ formatReset, renderCodexWindow, renderGeminiWindow });",
    { App: class {} },
  );
  for (const hours of [undefined, null, 0, -1, NaN]) assert.equal(formatReset(hours), "即将刷新");
  assert.equal(formatReset(0.5), "30分钟后刷新");
  for (const [renderWindow, title, remainingPercent, color, anchored] of [
    [renderCodexWindow, "5h", 94, "bar-ok"],
    [renderCodexWindow, "7d", 15, "bar-danger"],
    [renderGeminiWindow, "5h", 16, "bar-warn", true],
    [renderGeminiWindow, "7d", 35, "bar-warn", false],
    [renderGeminiWindow, "7d", 36, "bar-ok", false],
  ]) {
    const row = renderWindow(title, { usedPercent: 100 - remainingPercent, remainingPercent, anchored });
    assert.ok(row.includes(`剩 ${remainingPercent}%`));
    assert.ok(row.includes(`class="bar-fill ${color}" style="width:${remainingPercent}%"`), row);
  }
  for (const renderWindow of [renderCodexWindow, renderGeminiWindow]) {
    const unsampled = renderWindow("5h", null);
    assert.match(unsampled, /等待采样/);
    assert.doesNotMatch(unsampled, /bar-track/);
  }
  const expired = renderCodexWindow("7d", { expired: true, usedPercent: 0, remainingPercent: 100 });
  assert.match(expired, /窗口已刷新，等待下次调用采样/);
  assert.doesNotMatch(expired, /100%|bar-track/);
  const anchored = renderGeminiWindow("5h", { anchored: true, usedPercent: 20, remainingPercent: 80 });
  assert.match(anchored, /即将刷新/);
  assert.doesNotMatch(anchored, /即将刷新后刷新/);
});

test("Codex side pane shows weekly model tiers and a distinct reset note in a collapsed disclosure", () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, "ui-src", "app.mjs"), "utf8");
  const template = fs.readFileSync(path.join(REPO_ROOT, "ui-src", "template.html"), "utf8");
  const summary = {};
  const breakdown = {};
  const renderWeeklyCalls = vm.runInNewContext(
    src.slice(src.indexOf("const MODES"), src.indexOf("// Register handlers")) + "\nrenderWeeklyCalls;",
    { App: class {}, document: { getElementById: (id) => ({
      "codex-weekly-summary": summary, "codex-weekly-breakdown": breakdown,
    })[id] } },
  );
  const card = template.match(/<section[^>]+aria-labelledby="codex-title"[\s\S]+?<\/section>/)[0];
  const disclosure = card.match(/<details[^>]+class="disclosure"[^>]*>/)[0];
  assert.doesNotMatch(disclosure, /\bopen\b/);
  renderWeeklyCalls();
  assert.equal(summary.textContent, "模型明细（等待周窗口采样）");
  renderWeeklyCalls({ available: true, total: 13, byModel: [
    { model: "gpt-6.2-sol", total: 12, standard: 9, fast: 3, unknownTier: 0 },
    { model: "default", total: 1, standard: 0, fast: 0, unknownTier: 1 },
  ] });
  assert.equal(summary.textContent, "模型明细（本周期 13 次）");
  assert.match(breakdown.innerHTML, /gpt-6\.2-sol · 12 次（标准 9 \/ 极速 3）/);
  assert.match(breakdown.innerHTML, /默认模型 · 1 次（档位未知 1）/);
  for (const resetReason of ["expired", "full-quota"]) {
    renderWeeklyCalls({ available: true, total: 0, resetReason, byModel: [] });
    assert.match(breakdown.innerHTML, /周额度已刷新，本周期调用次数已归零/);
  }
});
