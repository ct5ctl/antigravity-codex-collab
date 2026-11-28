import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  calibrationFilePath,
  computeRoutingRecommendation,
  computeWeightedTokens,
  getDashboardSnapshot,
  loadState,
  modeFilePath,
  normalizeCodexSnapshot,
  parseCodexRateLimitFromText,
  readAntigravityUsage,
  readCodexQuota,
  recordRateLimitEvent,
  setMode,
} from "../mcp/quota_engine.mjs";
import { DASHBOARD_URI, SUPPORTED_PROTOCOL_VERSIONS, createRequestHandler } from "../mcp/server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function mkTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "codex-collab-test-"));
}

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

    const outNormal = JSON.parse(
      execFileSync(process.execPath, [hookScript], {
        input: JSON.stringify({ terminationReason: "NO_TOOL_CALL", error: "" }),
        env: { ...process.env, PLUGIN_DATA: dataDir },
        encoding: "utf8",
      })
    );
    assert.equal(outNormal.decision, "allow");
    assert.equal(loadState(dataDir).lastRateLimitHitAt, null);

    const outLimit = JSON.parse(
      execFileSync(process.execPath, [hookScript], {
        input: JSON.stringify({
          terminationReason: "ERROR",
          error: "HTTP 429 RESOURCE_EXHAUSTED: weekly quota limit reached",
          modelName: "gemini-4-neon-high",
        }),
        env: { ...process.env, PLUGIN_DATA: dataDir },
        encoding: "utf8",
      })
    );
    assert.equal(outLimit.decision, "allow");
    assert.ok(loadState(dataDir).lastRateLimitHitAt);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("UI saveSettings reads dropdown BEFORE render and clears busy BEFORE final render", () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, "ui-src", "app.mjs"), "utf8");

  const saveStart = src.indexOf("async function saveSettings");
  assert.ok(saveStart >= 0);
  const saveBlock = src.slice(saveStart, saveStart + 900);
  const readPlanIdx = saveBlock.indexOf('const plan = el("plan-select").value;');
  const firstRenderIdx = saveBlock.indexOf("if (currentSnapshot) render(");
  assert.ok(readPlanIdx >= 0 && firstRenderIdx > readPlanIdx, "saveSettings must read plan-select BEFORE render()");

  for (const fnName of ["refreshSnapshot", "saveSettings"]) {
    const start = src.indexOf(`async function ${fnName}`);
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
    execFileSync(process.execPath, ["--check", scriptFile], { encoding: "utf8" });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const buildSrc = fs.readFileSync(path.join(REPO_ROOT, "ui-src", "build.mjs"), "utf8");
  assert.ok(buildSrc.includes("() => js"), "build.mjs must use a callback replacer to avoid $-pattern corruption");
});
