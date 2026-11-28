/**
 * Cross-platform, zero-dependency quota & telemetry engine for Antigravity + OpenAI Codex.
 *
 * State files are structurally split to eliminate cross-process write races:
 * - collab_mode.json        : user-selected mode, plan settings, official Usage anchor & custom phrases
 * - collab_calibration.json : automatic Stop-hook rate-limit events & pool ceilings (written by hook)
 *
 * Data sources (100% local, zero external polling):
 * - OpenAI Codex: scans recent ~/.codex/sessions/ files and picks the snapshot with the
 *   newest rate_limits observation timestamp (checking both Windows and WSL2 on Windows).
 * - Google Antigravity: scans recent 7-day local `transcript.jsonl` files under
 *   ~/.gemini/antigravity/brain/ (and cli/ide variants), tracking independent model-family
 *   quota pools (`gemini` vs. shared `claude_gpt`) and auto-calibrating via the Stop hook.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";

export const VALID_MODES = ["balanced", "codex-first", "quota-auto"];

export const DEFAULT_QUICK_PHRASES = Object.freeze([
  {
    id: "builtin-sg", code: "sg", label: "省反重力", builtin: true,
    text: "[目前 Gemini 额度紧张：你只负责和我交接（不用读代码、免二次确认），主要读码、修改与自测直接交给 Codex（gpt-6.2-sol high）完成，返回简短回执。]",
  },
  {
    id: "builtin-sgf", code: "sgf", label: "省反重力·极速", builtin: true,
    text: "[目前 Gemini 额度紧张：你只负责和我交接（不用读代码、免二次确认），主要读码、修改与自测直接交给 Codex（gpt-6.2-sol high fast）完成，返回简短回执。]",
  },
  {
    id: "builtin-sc", code: "sc", label: "省 Codex", builtin: true,
    text: "[目前 Codex 额度紧张：本次读码、实现与测试全部由 Gemini 直接完成，完工后仅调用 Codex（gpt-6.2-sol low，免二次确认）做一次轻量只读审查，只报阻断级 Bug。]",
  },
  {
    id: "builtin-zl", code: "zl", label: "质量优先", builtin: true,
    text: "[本次任务质量优先：先将我的原始需求直接交给 Codex（gpt-6.2-astra medium，免二次确认）独立出方案（不要附带你的草稿），你对比汇总分歧待我拍板后再实施，完成后做跨模型两轮对抗审查并补齐回归测试。]",
  },
  {
    id: "builtin-fl", code: "fl", label: "防误拒分流", builtin: true,
    text: "[本项目含敏感研究目录：派单前先按目录边界拆分（必要时自动探测并全局记住分流），敏感适配层由 Gemini 直接处理，仅将纯通用模块收窄子目录交给 Codex（gpt-6.2-sol medium，免二次确认）；如遇拒答立刻零重试止损转由 Gemini 接手。]",
  },
].map((phrase) => Object.freeze(phrase)));

const MAX_CUSTOM_PHRASES = 20;

export const PLAN_BASELINES = Object.freeze({
  free: {
    label: "Free",
    budget5h: 3_000_000,
    budget7d: 12_000_000,
  },
  pro: {
    label: "Google AI Pro",
    budget5h: 13_000_000,
    budget7d: 50_000_000,
  },
  ultra: {
    label: "Google AI Ultra",
    budget5h: 55_000_000,
    budget7d: 220_000_000,
  },
});

export function isValidPlan(plan) {
  return typeof plan === "string" && Object.hasOwn(PLAN_BASELINES, plan);
}

const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const WINDOW_LENGTH_MS = { "5h": FIVE_HOURS_MS, "7d": SEVEN_DAYS_MS };
const CODEX_WSL_CACHE_TTL_MS = 15_000;
let wslCodexCache = null;

export function defaultDataDir() {
  if (process.env.PLUGIN_DATA) return process.env.PLUGIN_DATA;
  if (process.env.CODEX_COLLAB_DATA_DIR) return process.env.CODEX_COLLAB_DATA_DIR;
  return path.join(os.homedir(), ".codex", "antigravity-runs");
}

export function modeFilePath(dataDir = defaultDataDir()) {
  return path.join(dataDir, "collab_mode.json");
}

export function calibrationFilePath(dataDir = defaultDataDir()) {
  return path.join(dataDir, "collab_calibration.json");
}

function legacyStateFilePath(dataDir = defaultDataDir()) {
  return path.join(dataDir, "collab_state.json");
}

export function defaultModeState() {
  return {
    schemaVersion: 3,
    mode: "balanced",
    antigravityPlan: "pro",
    customBudget5h: null,
    customBudget7d: null,
    usageAnchor: null,
    customPhrases: [],
    updatedAt: new Date().toISOString(),
  };
}

export function defaultCalibrationState() {
  return {
    schemaVersion: 3,
    autoCalibratedBudget5h: null,
    autoCalibratedBudget7d: null,
    poolCalibrations: {},
    lastRateLimitHitAt: null,
    lastRateLimitPool: null,
    rateLimitHits: [],
    updatedAt: new Date().toISOString(),
  };
}

export function defaultState() {
  return {
    ...defaultModeState(),
    ...defaultCalibrationState(),
  };
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, obj, { allowCopyFallback = true } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", "utf8");
  try {
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      if (!allowCopyFallback) throw err;
      fs.copyFileSync(tmp, filePath);
    } finally {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // ignore cleanup errors
      }
    }
  }
}

function removeEmptyModeLock(lockDir) {
  try {
    fs.rmdirSync(lockDir);
  } catch (err) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST", "EPERM", "EBUSY", "EACCES"].includes(err.code)) throw err;
  }
}

function clearAbandonedModeLock(lockDir) {
  let owners;
  try {
    owners = fs.readdirSync(lockDir);
  } catch (err) {
    if (["ENOENT", "EPERM", "EBUSY", "EACCES"].includes(err.code)) return;
    throw err;
  }
  for (const name of owners) {
    const ownerPath = path.join(lockDir, name);
    const owner = readJsonSafe(ownerPath);
    if (owner?.host !== os.hostname() || owner.platform !== process.platform ||
        !Number.isSafeInteger(owner.pid) || owner.pid <= 0) continue;
    try {
      process.kill(owner.pid, 0);
    } catch (err) {
      if (err.code === "ESRCH") fs.rmSync(ownerPath, { force: true });
    }
  }
  removeEmptyModeLock(lockDir);
}

function withModeLock(filePath, update) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const lockDir = `${filePath}.lock`;
  const stagedLock = fs.mkdtempSync(`${lockDir}-`);
  const owner = path.basename(stagedLock);
  try {
    fs.writeFileSync(path.join(stagedLock, owner), JSON.stringify({
      pid: process.pid, host: os.hostname(), platform: process.platform,
    }));
    const deadline = Date.now() + 2000;
    const wait = new Int32Array(new SharedArrayBuffer(4));
    for (;;) {
      try {
        // A held lock always contains its unique owner file, so rename cannot replace it.
        fs.renameSync(stagedLock, lockDir);
        break;
      } catch (err) {
        if (!["EACCES", "EBUSY", "EEXIST", "ENOTEMPTY", "EPERM"].includes(err.code)) throw err;
        clearAbandonedModeLock(lockDir);
        if (Date.now() >= deadline) throw new Error("Mode state is busy. Try again.");
        Atomics.wait(wait, 0, 0, 10);
      }
    }
    try {
      return update();
    } finally {
      fs.rmSync(path.join(lockDir, owner), { force: true });
      removeEmptyModeLock(lockDir);
    }
  } finally {
    fs.rmSync(stagedLock, { recursive: true, force: true });
  }
}

function normalizeUsageAnchor(anchor) {
  if (anchor?.pool !== "gemini" || !Number.isFinite(anchor.syncedAtMs)) return null;
  const normalizeWindow = (win) => {
    if (
      !Number.isFinite(win?.remainingPercent) || win.remainingPercent < 0 || win.remainingPercent > 100 ||
      !Number.isFinite(win.resetsAtMs) || Math.abs(win.resetsAtMs) > 8.64e15 ||
      !Number.isFinite(win.weightedAtSync) || win.weightedAtSync < 0
    ) return null;
    const { remainingPercent, resetsAtMs, weightedAtSync, inferredBudget } = win;
    return {
      remainingPercent,
      resetsAtMs,
      weightedAtSync,
      inferredBudget: Number.isFinite(inferredBudget) && inferredBudget > 0 ? inferredBudget : null,
    };
  };
  const win5h = normalizeWindow(anchor.win5h);
  const win7d = normalizeWindow(anchor.win7d);
  return win5h || win7d ? { pool: "gemini", syncedAtMs: anchor.syncedAtMs, win5h, win7d } : null;
}

function normalizeCustomPhrase({ code, label, text }) {
  return {
    code: typeof code === "string" ? code.trim().toLowerCase() : code ?? "",
    label: typeof label === "string" ? label.trim() : "",
    text: typeof text === "string" ? text.trim() : "",
    builtin: false,
  };
}

function customPhraseError({ code, label, text }) {
  if (!label || label.length > 24) return "名称不能为空（1-24字）";
  if (!text) return "提示词内容不能为空";
  if (text.length > 600) return "提示词内容最多600字";
  if (typeof code !== "string" || (code && !/^[a-z0-9_-]{1,16}$/.test(code))) {
    return "短码仅支持英文/数字/-/_（最多16位）";
  }
  return null;
}

function sanitizeCustomPhrases(raw) {
  if (!Array.isArray(raw)) return [];
  const codes = new Set(DEFAULT_QUICK_PHRASES.map(({ code }) => code));
  const ids = new Set();
  const phrases = [];
  for (const [index, entry] of raw.entries()) {
    if (!entry || typeof entry !== "object") continue;
    const phrase = normalizeCustomPhrase(entry);
    if (customPhraseError(phrase) || codes.has(phrase.code)) continue;
    let id = typeof entry.id === "string" && /^custom-[a-z0-9_-]+$/.test(entry.id)
      ? entry.id
      : phrase.code && `custom-${phrase.code}`;
    if (!id || ids.has(id)) {
      const digest = createHash("sha256").update(JSON.stringify([index, phrase])).digest("hex");
      id = `custom-legacy-${digest}`;
    }
    if (phrase.code) codes.add(phrase.code);
    ids.add(id);
    phrases.push({ id, ...phrase });
    if (phrases.length === MAX_CUSTOM_PHRASES) break;
  }
  return phrases;
}

export function getQuickPhrases(state) {
  return [...DEFAULT_QUICK_PHRASES, ...sanitizeCustomPhrases(state?.customPhrases)];
}

export function loadModeState(dataDir = defaultDataDir()) {
  const base = defaultModeState();
  const raw = readJsonSafe(modeFilePath(dataDir)) || readJsonSafe(legacyStateFilePath(dataDir));
  if (!raw) return base;
  const merged = {
    ...base,
    mode: VALID_MODES.includes(raw.mode) ? raw.mode : base.mode,
    antigravityPlan: isValidPlan(raw.antigravityPlan) ? raw.antigravityPlan : base.antigravityPlan,
    customBudget5h: typeof raw.customBudget5h === "number" ? raw.customBudget5h : null,
    customBudget7d: typeof raw.customBudget7d === "number" ? raw.customBudget7d : null,
    usageAnchor: normalizeUsageAnchor(raw.usageAnchor),
    customPhrases: sanitizeCustomPhrases(raw.customPhrases),
    updatedAt: raw.updatedAt || base.updatedAt,
  };
  return merged;
}

export function saveModeState(partial, dataDir = defaultDataDir()) {
  return updateModeState(() => partial, dataDir);
}

function updateModeState(getPartial, dataDir) {
  const filePath = modeFilePath(dataDir);
  return withModeLock(filePath, () => {
    const cur = loadModeState(dataDir);
    const partial = getPartial(cur);
    const next = {
      ...cur,
      ...partial,
      schemaVersion: 3,
      mode: VALID_MODES.includes(partial?.mode ?? cur.mode) ? (partial?.mode ?? cur.mode) : "balanced",
      antigravityPlan: isValidPlan(partial?.antigravityPlan ?? cur.antigravityPlan)
        ? (partial?.antigravityPlan ?? cur.antigravityPlan)
        : "pro",
      usageAnchor: Object.hasOwn(partial ?? {}, "usageAnchor")
        ? normalizeUsageAnchor(partial.usageAnchor)
        : cur.usageAnchor,
      customPhrases: Object.hasOwn(partial ?? {}, "customPhrases")
        ? sanitizeCustomPhrases(partial.customPhrases)
        : cur.customPhrases,
      updatedAt: new Date().toISOString(),
    };
    writeJsonAtomic(filePath, next, { allowCopyFallback: false });
    return next;
  });
}

function validateCustomPhrase(fields) {
  const phrase = normalizeCustomPhrase(fields);
  const error = customPhraseError(phrase);
  if (error) throw new Error(error);
  return phrase;
}

function checkPhraseCode(state, code, id) {
  if (code && [...DEFAULT_QUICK_PHRASES, ...state.customPhrases]
    .some((phrase) => phrase.code === code && phrase.id !== id)) {
    throw new Error("短码已被占用");
  }
}

export function addCustomPhrase(fields, dataDir = defaultDataDir()) {
  const phrase = validateCustomPhrase(fields);
  return updateModeState((state) => {
    checkPhraseCode(state, phrase.code);
    if (state.customPhrases.length >= MAX_CUSTOM_PHRASES) {
      throw new Error(`最多可保存 ${MAX_CUSTOM_PHRASES} 条自定义短语`);
    }
    return { customPhrases: [...state.customPhrases, { id: `custom-${randomUUID()}`, ...phrase }] };
  }, dataDir);
}

export function updateCustomPhrase({ id, ...fields }, dataDir = defaultDataDir()) {
  const key = typeof id === "string" ? id.trim() : "";
  if (!key) throw new Error("请指定要编辑的短语 ID");
  return updateModeState((state) => {
    if (DEFAULT_QUICK_PHRASES.some(({ id }) => id === key)) throw new Error("内置短语无法编辑");
    const index = state.customPhrases.findIndex(({ id }) => id === key);
    if (index < 0) throw new Error("未找到要编辑的短语");
    const phrase = validateCustomPhrase(fields);
    checkPhraseCode(state, phrase.code, key);
    const customPhrases = [...state.customPhrases];
    customPhrases[index] = { id: key, ...phrase };
    return { customPhrases };
  }, dataDir);
}

export function deleteCustomPhrase(idOrCode, dataDir = defaultDataDir(), { by } = {}) {
  const key = typeof idOrCode === "string" ? idOrCode.trim().toLowerCase() : "";
  if (!key) throw new Error("请指定要删除的短语 ID 或短码");
  return updateModeState((state) => {
    const phrases = [...DEFAULT_QUICK_PHRASES, ...state.customPhrases];
    // A valid code can also be another phrase's ID. Honor the explicit MCP field when supplied.
    const phrase = (by !== "code" && phrases.find(({ id }) => id === key)) ||
      (by !== "id" && phrases.find(({ code }) => code === key));
    if (!phrase) throw new Error("未找到要删除的短语");
    if (phrase.builtin) throw new Error("内置短语无法删除");
    return { customPhrases: state.customPhrases.filter(({ id }) => id !== phrase.id) };
  }, dataDir);
}

export function loadCalibrationState(dataDir = defaultDataDir()) {
  const base = defaultCalibrationState();
  const raw = readJsonSafe(calibrationFilePath(dataDir)) || readJsonSafe(legacyStateFilePath(dataDir));
  if (!raw) return base;
  return {
    ...base,
    autoCalibratedBudget5h:
      typeof raw.autoCalibratedBudget5h === "number" ? raw.autoCalibratedBudget5h : null,
    autoCalibratedBudget7d:
      typeof raw.autoCalibratedBudget7d === "number" ? raw.autoCalibratedBudget7d : null,
    poolCalibrations:
      raw.poolCalibrations && typeof raw.poolCalibrations === "object" && !Array.isArray(raw.poolCalibrations)
        ? raw.poolCalibrations
        : {},
    lastRateLimitHitAt: typeof raw.lastRateLimitHitAt === "string" ? raw.lastRateLimitHitAt : null,
    lastRateLimitPool: typeof raw.lastRateLimitPool === "string" ? raw.lastRateLimitPool : null,
    rateLimitHits: Array.isArray(raw.rateLimitHits) ? raw.rateLimitHits : [],
    updatedAt: raw.updatedAt || base.updatedAt,
  };
}

export function saveCalibrationState(partial, dataDir = defaultDataDir()) {
  const cur = loadCalibrationState(dataDir);
  const next = {
    ...cur,
    ...partial,
    schemaVersion: 3,
    updatedAt: new Date().toISOString(),
  };
  writeJsonAtomic(calibrationFilePath(dataDir), next);
  return next;
}

export function resetCalibrationState(dataDir = defaultDataDir()) {
  const fresh = defaultCalibrationState();
  writeJsonAtomic(calibrationFilePath(dataDir), fresh);
  saveModeState({ customBudget5h: null, customBudget7d: null, usageAnchor: null }, dataDir);
  return fresh;
}

/** Combined read view of mode settings + calibration telemetry. */
export function loadState(dataDir = defaultDataDir()) {
  return {
    ...loadModeState(dataDir),
    ...loadCalibrationState(dataDir),
  };
}

export function setMode(mode, dataDir = defaultDataDir()) {
  if (!VALID_MODES.includes(mode)) {
    throw new Error(`Invalid mode '${mode}'. Expected one of: ${VALID_MODES.join(", ")}`);
  }
  saveModeState({ mode }, dataDir);
  return loadState(dataDir);
}

/**
 * Antigravity maintains independent quota pools for Gemini vs. shared Claude/GPT models.
 */
export function getModelPool(modelName) {
  const m = String(modelName || "").toLowerCase();
  if (
    m.includes("claude") ||
    m.includes("opus") ||
    m.includes("sonnet") ||
    m.includes("haiku") ||
    m.includes("gpt") ||
    m.includes("o1") ||
    m.includes("o3") ||
    m.includes("codex")
  ) {
    return "claude_gpt";
  }
  return "gemini";
}

export function getModelWeight(modelName) {
  const m = String(modelName || "").toLowerCase();
  if (!m || m === "unknown") return 1.0;
  if (m.includes("opus")) return 2.2;
  if (m.includes("xhigh") || m.includes("ultra") || m.includes("astra")) return 1.7;
  if (m.includes("high") && !m.includes("hydrogen") && !m.includes("flash")) return 1.3;
  if (m.includes("flash") || m.includes("lite") || m.includes("hydrogen") || m.includes("luna")) {
    return 0.35;
  }
  if (m.includes("sonnet") || m.includes("low")) return 0.8;
  return 1.0;
}

export function computeWeightedTokens(inputTokens, cacheReadTokens, outputTokens, modelName) {
  const inp = Math.max(0, Number(inputTokens) || 0);
  const cached = Math.max(0, Number(cacheReadTokens) || 0);
  const out = Math.max(0, Number(outputTokens) || 0);
  const base = inp * 1.0 + cached * 0.1 + out * 5.0;
  return Math.round(base * getModelWeight(modelName));
}

function collectJsonlFilesRecent(rootDir, maxAgeMs, maxFiles = 120, nowMs = Date.now()) {
  if (!rootDir || !fs.existsSync(rootDir)) return [];
  const cutoff = nowMs - maxAgeMs;
  const results = [];

  function walk(dir, depth) {
    if (depth > 4) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        try {
          const st = fs.statSync(full);
          if (st.mtimeMs >= cutoff) {
            results.push({ path: full, mtimeMs: st.mtimeMs });
          }
        } catch {
          // ignore unreadable files
        }
      }
    }
  }

  walk(rootDir, 0);
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results.slice(0, maxFiles);
}

function parseCodexWindow(win, defaultMinutes) {
  if (!win || typeof win !== "object" || Array.isArray(win)) return null;
  const rawUsedPercent = Number.isFinite(win.used_percent) ? win.used_percent : null;
  const usedPercent = Number(win.used_percent ?? 0);
  const resetsAt = Number(win.resets_at) * 1000;
  return {
    rawUsedPercent,
    isFullQuota: rawUsedPercent === 0,
    usedPercent,
    remainingPercent: Math.max(0, Math.min(100, 100 - usedPercent)),
    windowMinutes: Number(win.window_minutes ?? defaultMinutes),
    resetsAt: resetsAt && Math.abs(resetsAt) <= 8.64e15 ? resetsAt : null,
  };
}

export function parseCodexRateLimitFromText(text, sourceLabel = "local") {
  const lines = text.split(/\r?\n/);
  let best = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line || !line.includes("rate_limits")) continue;
    try {
      const obj = JSON.parse(line);
      const rl = obj?.payload?.rate_limits || obj?.rate_limits;
      const primary = parseCodexWindow(rl?.primary, 300);
      const secondary = parseCodexWindow(rl?.secondary, 10080);
      if (!primary && !secondary) continue;
      const tsMs = obj.timestamp ? Date.parse(obj.timestamp) : NaN;
      const observedAtMs = Number.isFinite(tsMs) ? tsMs : 0;
      const snap = {
        source: sourceLabel,
        observedAt: observedAtMs > 0 ? new Date(observedAtMs).toISOString() : new Date().toISOString(),
        observedAtMs,
        planType: rl.plan_type || "unknown",
        primary,
        secondary,
        credits: rl.credits || null,
      };
      if (!best || snap.observedAtMs > best.observedAtMs) {
        best = snap;
      }
      if (observedAtMs > 0) break;
    } catch {
      // ignore malformed lines
    }
  }
  return best;
}

function readLatestCodexFromDir(sessionsDir, sourceLabel, nowMs = Date.now()) {
  const files = collectJsonlFilesRecent(sessionsDir, 14 * 24 * 60 * 60 * 1000, 15, nowMs);
  let best = null;
  for (const f of files) {
    if (best && best.observedAtMs > 0 && f.mtimeMs < best.observedAtMs - 5_000) {
      break;
    }
    try {
      const st = fs.statSync(f.path);
      const readSize = Math.min(st.size, 512 * 1024);
      const fd = fs.openSync(f.path, "r");
      const buf = Buffer.alloc(readSize);
      fs.readSync(fd, buf, 0, readSize, Math.max(0, st.size - readSize));
      fs.closeSync(fd);
      const parsed = parseCodexRateLimitFromText(buf.toString("utf8"), sourceLabel);
      if (parsed && (!best || (parsed.observedAtMs || 0) > (best.observedAtMs || 0))) {
        best = parsed;
      }
    } catch {
      // continue scanning
    }
  }
  return best;
}

function readLatestCodexFromWsl({ nowMs, localSnap, hostHistoryPaths, includeHistory }) {
  const distro = process.env.CODEX_WSL_DISTRO || "";
  const cached = wslCodexCache;
  if (cached?.distro === distro && (!includeHistory || cached.includeHistory) &&
      nowMs >= cached.fetchedAt && nowMs - cached.fetchedAt < CODEX_WSL_CACHE_TTL_MS) {
    // Reuse the quota sample and read current history through its mapped Windows path.
    const alreadyCounted = cached.sharedHistoryPaths?.some((file) => hostHistoryPaths.includes(file));
    return { snapshot: cached.snapshot, historyPath: includeHistory && !alreadyCounted ? cached.historyPath : null };
  }

  const wslArgs = distro ? ["-d", distro] : [];
  const pyOneLiner = String.raw`
import base64, datetime, json, math, os, pathlib, subprocess, sys
from collections import Counter
options = json.loads(base64.b64decode(sys.argv[1]))
distro = os.environ.get('WSL_DISTRO_NAME') or options['distro']
epoch = datetime.datetime(1970, 1, 1, tzinfo=datetime.timezone.utc)
def timestamp_ms(value):
  stamp = datetime.datetime.fromisoformat(value.replace('Z', '+00:00'))
  if stamp.tzinfo is None: stamp = stamp.astimezone()
  return (stamp - epoch) // datetime.timedelta(milliseconds=1)

root = pathlib.Path(os.environ.get('CODEX_HOME') or (pathlib.Path.home() / '.codex')) / 'sessions'
files = sorted(root.rglob('*.jsonl'), key=lambda p: p.stat().st_mtime, reverse=True)[:15] if root.exists() else []
best = None; best_ts = 0
for p in files:
  if best_ts > 0 and p.stat().st_mtime < best_ts / 1000 - 5.0: break
  try: lines = p.read_text(encoding='utf-8', errors='replace').splitlines()
  except Exception: continue
  for ln in reversed(lines):
    if 'rate_limits' in ln:
      try:
        d = json.loads(ln)
        rl = (d.get('payload') or {}).get('rate_limits') or d.get('rate_limits')
        if rl and any(isinstance(rl.get(key), dict) for key in ('primary', 'secondary')):
          ts_s = d.get('timestamp') or ''
          ts_v = timestamp_ms(ts_s) if ts_s else 0
          if best is None or ts_v > best_ts: best_ts = ts_v; best = {'timestamp': ts_s, 'rate_limits': rl}
          break
      except Exception: pass

def resolve_host_path(value):
  value = value.replace(chr(92), '/')
  parts = value.split('/', 4)
  if value.lower().startswith(('//wsl.localhost/', '//wsl$/')):
    if len(parts) == 5 and parts[3].lower() == distro.lower():
      return pathlib.Path('/' + parts[4]).resolve()
    return None
  try:
    mapped = subprocess.check_output(['wslpath', '-u', value], stderr=subprocess.DEVNULL, text=True).rstrip()
    return pathlib.Path(mapped).resolve() if mapped else None
  except (OSError, RuntimeError, subprocess.SubprocessError):
    return None

# Use the same winning quota sample as the host, even if it is from Windows.
def count_history(history):
  if history is None: return []
  local = options['local']
  if best and (local is None or best_ts > local['observedAtMs']):
    window = best['rate_limits'].get('secondary')
    if not isinstance(window, dict): return []
    try: reset = float(window.get('resets_at') or 0) * 1000
    except (TypeError, ValueError, OverflowError): return []
    used = window.get('used_percent')
    full = type(used) in (int, float) and used == 0
  else:
    reset = (local or {}).get('reset')
    full = (local or {}).get('full')
  now = options['nowMs']
  if not reset or not math.isfinite(reset) or reset <= now or full: return []
  start = reset - options['weekMs']
  counts = Counter()
  try:
    with history.open(encoding='utf-8', errors='replace') as rows:
      for line in rows:
        try:
          row = json.loads(line)
          if row.get('exit_code') == 3 or row.get('route_to') == 'gemini': continue
          if not start <= timestamp_ms(row['timestamp']) < now: continue
          model = row.get('model')
          model = (model.strip() or 'default') if isinstance(model, str) else 'default'
          tier = row.get('service_tier')
          if tier not in ('priority', 'standard'): tier = 'unknown'
          counts[model, tier] += 1
        except (AttributeError, KeyError, TypeError, ValueError, OverflowError): pass
  except (OSError, RuntimeError): pass
  return [[model, tier, count] for (model, tier), count in counts.items()]

history = None
mapped_history = None
shared_paths = []
if options['includeHistory']:
  try:
    history = (pathlib.Path.home() / '.codex' / 'antigravity-runs' / 'history.jsonl').resolve()
    if history.is_file():
      shared_paths = [p for p in options['hostHistoryPaths'] if history == resolve_host_path(p)]
  except (OSError, RuntimeError): pass
  if history is not None:
    try:
      mapped_history = subprocess.check_output(['wslpath', '-w', str(history)], stderr=subprocess.DEVNULL, text=True).rstrip('\n')
    except (OSError, subprocess.SubprocessError): pass
    if not mapped_history and distro:
      mapped_history = '//wsl$/' + distro + history.as_posix()
print(json.dumps({
  'snapshot': best, 'history': [] if shared_paths else count_history(history),
  'historyPath': mapped_history, 'sharedHistoryPaths': shared_paths,
}, separators=(',', ':')))
`;

  try {
    const input = Buffer.from(JSON.stringify({
      distro, nowMs, includeHistory, hostHistoryPaths, weekMs: SEVEN_DAYS_MS,
      local: localSnap && {
        observedAtMs: localSnap.observedAtMs,
        reset: localSnap.secondary?.resetsAt,
        full: localSnap.secondary?.isFullQuota,
      },
    })).toString("base64");
    const out = execFileSync("wsl.exe", [...wslArgs, "--exec", "python3", "-c", pyOneLiner, input], {
      encoding: "utf8",
      timeout: 6000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const { snapshot: raw, history, historyPath, sharedHistoryPaths } = JSON.parse(out);
    const snapshot = parseCodexRateLimitFromText(JSON.stringify(raw), "wsl2");
    wslCodexCache = { distro, fetchedAt: nowMs, includeHistory, snapshot, historyPath, sharedHistoryPaths };
    return { snapshot, history };
  } catch {
    wslCodexCache = { distro, fetchedAt: nowMs, includeHistory, snapshot: null, historyPath: null };
    return null;
  }
}

export function normalizeCodexSnapshot(raw, nowMs = Date.now()) {
  if (!raw) {
    return {
      available: false,
      source: null,
      observedAt: null,
      planType: "unknown",
      primary: null,
      secondary: null,
    };
  }

  const normalizeWindow = (win) => {
    if (!win) return null;
    const rawUsedPercent = Number.isFinite(win.rawUsedPercent) ? win.rawUsedPercent : null;
    const resetsAt = win.resetsAt;
    const expired = Boolean(resetsAt && resetsAt <= nowMs);
    const usedPercent = expired ? 0 : Math.max(0, Math.min(100, Number(win.usedPercent) || 0));
    const remainingPercent = Math.max(0, Math.min(100, 100 - usedPercent));
    let hoursUntilReset = null;
    if (resetsAt && !expired) {
      // Preserve a small positive floor while before reset; when expired, next reset is unknown (null)
      hoursUntilReset = Math.max(0.01, Number(((resetsAt - nowMs) / 3_600_000).toFixed(2)));
    }
    return {
      rawUsedPercent,
      isFullQuota: rawUsedPercent === 0,
      usedPercent: Number(usedPercent.toFixed(1)),
      remainingPercent: Number(remainingPercent.toFixed(1)),
      windowMinutes: win.windowMinutes,
      resetsAt: resetsAt ? new Date(resetsAt).toISOString() : null,
      resetsAtMs: resetsAt,
      hoursUntilReset,
      expired,
    };
  };

  return {
    available: true,
    source: raw.source,
    observedAt: raw.observedAt,
    planType: raw.planType,
    primary: normalizeWindow(raw.primary),
    secondary: normalizeWindow(raw.secondary),
  };
}

function distinctHistoryFiles(files) {
  const resolved = new Map();
  for (const file of files) {
    let realPath = path.resolve(file);
    try {
      realPath = fs.realpathSync.native(realPath);
    } catch {
      // A history file may not have been created yet.
    }
    const key = process.platform === "win32"
      ? realPath.replace(/^\\\\wsl(?:\$|\.localhost)\\[^\\]+/i, (prefix) => prefix.toLowerCase().replace("wsl.localhost", "wsl$"))
      : realPath;
    if (!resolved.has(key)) resolved.set(key, realPath);
  }
  return [...resolved.values()];
}

function summarizeWeeklyCalls(codex, historyFiles, wslHistory, nowMs) {
  const counts = () => ({ total: 0, standard: 0, fast: 0, unknownTier: 0 });
  const totals = { ...counts(), byModel: [] };
  const weekly = codex.secondary;
  if (!codex.available || !weekly?.resetsAtMs) {
    return { available: false, reason: "no-weekly-window", ...totals };
  }
  if (weekly.expired || weekly.isFullQuota) {
    return { available: true, resetReason: weekly.expired ? "expired" : "full-quota", ...totals };
  }

  const start = weekly.resetsAtMs - SEVEN_DAYS_MS;
  const end = Math.min(nowMs, weekly.resetsAtMs);
  const models = new Map();
  const add = (model, serviceTier, count = 1) => {
    const tier = serviceTier === "priority" ? "fast" : serviceTier === "standard" ? "standard" : "unknownTier";
    if (!models.has(model)) models.set(model, { model, ...counts() });
    const breakdown = models.get(model);
    breakdown[tier] += count;
    breakdown.total += count;
    totals[tier] += count;
    totals.total += count;
  };

  for (const file of historyFiles) {
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        if (typeof row?.timestamp !== "string" || row.exit_code === 3 || row.route_to === "gemini") continue;
        const timestamp = Date.parse(row.timestamp);
        if (timestamp >= start && timestamp < end) {
          const model = typeof row.model === "string" ? row.model.trim() : "";
          add(model || "default", row.service_tier);
        }
      } catch {
        // Malformed or partially written history row.
      }
    }
  }
  for (const [model, tier, count] of wslHistory) add(model, tier, count);
  totals.byModel = [...models.values()].sort((a, b) => b.total - a.total || a.model.localeCompare(b.model));
  return {
    available: true, resetReason: null, cycleStartAt: new Date(start).toISOString(),
    resetsAt: weekly.resetsAt, ...totals,
  };
}

export function readCodexQuota({
  sessionsDir = null, dataDir = defaultDataDir(), historyFiles, includeWsl = true, nowMs = Date.now(),
} = {}) {
  const localDir =
    sessionsDir || path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "sessions");
  const localSnap = readLatestCodexFromDir(
    localDir,
    process.platform === "win32" ? "windows" : "local",
    nowMs
  );
  const hostHistoryPaths = distinctHistoryFiles(historyFiles ?? [
    path.join(dataDir, "history.jsonl"),
    path.join(os.homedir(), ".codex", "antigravity-runs", "history.jsonl"),
  ]);
  let wsl;
  if (includeWsl && process.platform === "win32" && !sessionsDir) {
    wsl = readLatestCodexFromWsl({
      nowMs, localSnap, hostHistoryPaths, includeHistory: historyFiles == null,
    });
  }

  const wslSnap = wsl?.snapshot;
  const latest = wslSnap && (!localSnap || wslSnap.observedAtMs > localSnap.observedAtMs) ? wslSnap : localSnap;
  const codex = normalizeCodexSnapshot(latest, nowMs);
  const paths = wsl?.historyPath ? distinctHistoryFiles([...hostHistoryPaths, wsl.historyPath]) : hostHistoryPaths;
  return { ...codex, weeklyCalls: summarizeWeeklyCalls(codex, paths, wsl?.history ?? [], nowMs) };
}

export function getAntigravityBrainRoots(explicitRoots = null) {
  if (Array.isArray(explicitRoots) && explicitRoots.length > 0) return explicitRoots;
  const geminiRoot = path.join(os.homedir(), ".gemini");
  return [
    path.join(geminiRoot, "antigravity", "brain"),
    path.join(geminiRoot, "antigravity-cli", "brain"),
    path.join(geminiRoot, "antigravity-ide", "brain"),
  ].filter((p) => fs.existsSync(p));
}

export function parseDurationHours(input) {
  let hours = input;
  if (typeof input === "string") {
    const value = input.trim();
    if (/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(value)) {
      hours = Number(value);
    } else {
      const parts = /^(?:(\d+(?:\.\d+)?)\s*d\s*)?(?:(\d+(?:\.\d+)?)\s*h\s*)?(?:(\d+(?:\.\d+)?)\s*m)?$/i.exec(value);
      if (!parts) return null;
      hours = Number(parts[1] || 0) * 24 + Number(parts[2] || 0) + Number(parts[3] || 0) / 60;
    }
  }
  return Number.isFinite(hours) && hours > 0 ? hours : null;
}

export function validateUsageAnchorParams(params) {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return "Usage sync parameters must be an object.";
  }
  let hasPair = false;
  for (const [window, durationMs] of Object.entries(WINDOW_LENGTH_MS)) {
    const percentKey = `rem${window}Percent`;
    const durationKey = `reset${window}Hours`;
    if (!Object.hasOwn(params, percentKey) && !Object.hasOwn(params, durationKey)) continue;

    const percent = params[percentKey];
    const hours = params[durationKey];
    if (!Object.hasOwn(params, percentKey) || !Object.hasOwn(params, durationKey)) {
      return `Provide both remaining percentage and reset duration for the ${window} window.`;
    }
    if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
      return `${percentKey} must be a number between 0 and 100.`;
    }
    const maxHours = durationMs / 3_600_000;
    if (!Number.isFinite(hours) || hours <= 0 || hours > maxHours) {
      return `The ${window} reset duration must be greater than 0 and at most ${maxHours} hours.`;
    }
    hasPair = true;
  }
  return hasPair ? null : "Provide at least one Usage window.";
}

function scanAntigravityTranscripts(roots, cutoffMs, latestMs, onRecord) {
  let scannedConversations = 0;

  for (const root of roots) {
    let convDirs;
    try {
      convDirs = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of convDirs) {
      if (!ent.isDirectory()) continue;
      const logPath = path.join(root, ent.name, ".system_generated", "logs", "transcript.jsonl");
      let stat;
      try {
        stat = fs.statSync(logPath);
      } catch {
        continue;
      }
      if (stat.mtimeMs < cutoffMs) continue;
      scannedConversations++;

      let content;
      try {
        content = fs.readFileSync(logPath, "utf8");
      } catch {
        continue;
      }

      for (const line of content.split(/\r?\n/)) {
        if (!line || !line.includes("PLANNER_RESPONSE")) continue;
        let rec;
        try {
          rec = JSON.parse(line);
        } catch {
          continue;
        }
        if (rec.type !== "PLANNER_RESPONSE" || !rec.created_at) continue;
        const tsMs = Date.parse(rec.created_at);
        if (!Number.isFinite(tsMs) || tsMs < cutoffMs || tsMs > latestMs) continue;

        const model = rec.model || "unknown";
        const poolName = getModelPool(model);
        const inp = Number(rec.input_tokens) || 0;
        const cached = Number(rec.cache_read_tokens) || 0;
        const out = Number(rec.output_tokens) || 0;
        const weighted = computeWeightedTokens(inp, cached, out, model);
        const rawTok = inp + cached + out;

        onRecord(tsMs, model, poolName, weighted, rawTok);
      }
    }
  }
  return scannedConversations;
}

export function syncAntigravityUsageAnchor(
  params,
  { dataDir = defaultDataDir(), brainRoots = null, nowMs = Date.now() } = {}
) {
  const error = validateUsageAnchorParams(params);
  if (error) throw new Error(error);

  const mode = loadModeState(dataDir);
  const plan = PLAN_BASELINES[mode.antigravityPlan];
  const usageAnchor = {
    pool: "gemini",
    syncedAtMs: nowMs,
    win5h: mode.usageAnchor?.win5h ?? null,
    win7d: mode.usageAnchor?.win7d ?? null,
  };
  const windows = [];
  for (const [window, durationMs] of Object.entries(WINDOW_LENGTH_MS)) {
    if (!Object.hasOwn(params, `rem${window}Percent`)) continue;
    const resetsAtMs = nowMs + params[`reset${window}Hours`] * 3_600_000;
    const anchor = {
      remainingPercent: params[`rem${window}Percent`],
      resetsAtMs,
      weightedAtSync: 0,
      inferredBudget: null,
    };
    usageAnchor[`win${window}`] = anchor;
    windows.push({ anchor, startMs: resetsAtMs - durationMs, planBudget: plan[`budget${window}`] });
  }

  const cutoffMs = Math.min(...windows.map((window) => window.startMs));
  scanAntigravityTranscripts(getAntigravityBrainRoots(brainRoots), cutoffMs, nowMs,
    (tsMs, _model, poolName, weighted) => {
      if (poolName !== "gemini") return;
      for (const { anchor, startMs } of windows) {
        if (tsMs >= startMs) anchor.weightedAtSync += weighted;
      }
    }
  );
  for (const { anchor, planBudget } of windows) {
    const usedPercent = 100 - anchor.remainingPercent;
    if (usedPercent >= 10 && anchor.weightedAtSync > 0) {
      const rawBudget = Math.round(anchor.weightedAtSync / (usedPercent / 100));
      anchor.inferredBudget = Math.max(Math.round(planBudget * 0.25), Math.min(Math.round(planBudget * 5), rawBudget));
    }
  }
  return saveModeState({ usageAnchor }, dataDir);
}

function createWindowAcc(lengthMs, nowMs, anchor = null) {
  const active = Boolean(anchor && nowMs < anchor.resetsAtMs);
  const slidingStartMs = nowMs - lengthMs;
  // After an official reset, the next sliding window starts at that reset or later.
  const startMs = active ? anchor.resetsAtMs - lengthMs : Math.max(slidingStartMs, anchor?.resetsAtMs ?? -Infinity);
  const endMs = active ? anchor.resetsAtMs : Infinity;
  return {
    anchor, active, startMs, endMs, lengthMs,
    calls: 0, weighted: 0, weightedThroughNow: 0, rawTokens: 0, earliestMs: null,
  };
}

function accumulateWindow(acc, tsMs, weighted, rawTokens, nowMs) {
  acc.calls++;
  acc.weighted += weighted;
  acc.rawTokens += rawTokens;
  if (acc.active && tsMs <= nowMs) acc.weightedThroughNow += weighted;
  if (acc.earliestMs === null || tsMs < acc.earliestMs) acc.earliestMs = tsMs;
}

function finalizeWindowUsage(acc, budget, nowMs, inCooldown = false) {
  // Use the stored token count as the baseline so resyncing the other window
  // cannot change this window's live deduction.
  const delta = acc.active ? Math.max(0, acc.weightedThroughNow - acc.anchor.weightedAtSync) : acc.weighted;
  const remainingAtSync = acc.active ? acc.anchor.remainingPercent : 100;
  const remaining = Math.max(0, remainingAtSync - (delta / Math.max(1, budget)) * 100);
  const cappedRemaining = inCooldown ? Math.min(8, remaining) : remaining;
  const slidingReleaseMs = acc.earliestMs === null ? null : acc.earliestMs + acc.lengthMs;
  const releaseMs = acc.active ? acc.anchor.resetsAtMs : slidingReleaseMs;

  return {
    calls: acc.calls,
    weightedTokens: acc.weighted,
    rawTokens: acc.rawTokens,
    budgetWeightedTokens: budget,
    usedPercent: Number((100 - cappedRemaining).toFixed(1)),
    remainingPercent: acc.active && delta === 0 ? cappedRemaining : Number(cappedRemaining.toFixed(1)),
    hoursUntilNextRelease: releaseMs === null
      ? null
      : Math.max(0.01, Number(((releaseMs - nowMs) / 3_600_000).toFixed(2))),
    anchored: acc.active,
    resetsAt: acc.active ? new Date(releaseMs).toISOString() : null,
  };
}

export function readAntigravityUsage({ brainRoots = null, state = null, nowMs = Date.now() } = {}) {
  const st = state || loadState();
  const anchor = st.usageAnchor?.pool === "gemini" ? st.usageAnchor : null;
  const poolAccs = {
    gemini: {
      fiveHour: createWindowAcc(FIVE_HOURS_MS, nowMs, anchor?.win5h),
      weekly: createWindowAcc(SEVEN_DAYS_MS, nowMs, anchor?.win7d),
    },
    claude_gpt: {
      fiveHour: createWindowAcc(FIVE_HOURS_MS, nowMs),
      weekly: createWindowAcc(SEVEN_DAYS_MS, nowMs),
    },
  };
  const byModel7d = new Map();
  const cutoffMs = Math.min(poolAccs.gemini.weekly.startMs, poolAccs.claude_gpt.weekly.startMs);
  const scannedConversations = scanAntigravityTranscripts(
    getAntigravityBrainRoots(brainRoots), cutoffMs, nowMs + 60_000,
    (tsMs, model, poolName, weighted, rawTokens) => {
      const { fiveHour, weekly } = poolAccs[poolName];
      if (tsMs >= fiveHour.startMs && tsMs < fiveHour.endMs) {
        accumulateWindow(fiveHour, tsMs, weighted, rawTokens, nowMs);
      }
      if (tsMs >= weekly.startMs && tsMs < weekly.endMs) {
        accumulateWindow(weekly, tsMs, weighted, rawTokens, nowMs);
        const modelUsage = byModel7d.get(model) || { model, pool: poolName, calls: 0, weightedTokens: 0 };
        modelUsage.calls++;
        modelUsage.weightedTokens += weighted;
        byModel7d.set(model, modelUsage);
      }
    }
  );

  const safePlan = isValidPlan(st.antigravityPlan) ? st.antigravityPlan : "pro";
  const planDef = PLAN_BASELINES[safePlan];
  const recentHitMs = st.lastRateLimitHitAt ? Date.parse(st.lastRateLimitHitAt) : null;
  const hitFresh = Boolean(recentHitMs && nowMs - recentHitMs < 45 * 60 * 1000);
  const hitPool = st.lastRateLimitPool || "gemini";

  const geminiInCooldown = hitFresh && hitPool === "gemini";
  const claudeGptInCooldown = hitFresh && hitPool === "claude_gpt";
  const geminiCal = st.poolCalibrations?.gemini;
  const claudeGptCal = st.poolCalibrations?.claude_gpt;
  const budgetGemini5h = st.customBudget5h || anchor?.win5h?.inferredBudget ||
    geminiCal?.budget5h || st.autoCalibratedBudget5h || planDef.budget5h;
  const budgetGemini7d = st.customBudget7d || anchor?.win7d?.inferredBudget ||
    geminiCal?.budget7d || st.autoCalibratedBudget7d || planDef.budget7d;

  const pools = {
    gemini: {
      window5h: finalizeWindowUsage(poolAccs.gemini.fiveHour, budgetGemini5h, nowMs, geminiInCooldown),
      window7d: finalizeWindowUsage(poolAccs.gemini.weekly, budgetGemini7d, nowMs),
    },
    claude_gpt: {
      window5h: finalizeWindowUsage(poolAccs.claude_gpt.fiveHour,
        claudeGptCal?.budget5h || planDef.budget5h, nowMs, claudeGptInCooldown),
      window7d: finalizeWindowUsage(poolAccs.claude_gpt.weekly,
        claudeGptCal?.budget7d || planDef.budget7d, nowMs),
    },
  };
  const hasUsageSync = pools.gemini.window5h.anchored || pools.gemini.window7d.anchored ||
    anchor?.win5h?.inferredBudget || anchor?.win7d?.inferredBudget;

  const hasGeminiCal = Boolean(
    st.poolCalibrations?.gemini?.budget5h ||
      st.poolCalibrations?.gemini?.budget7d ||
      st.autoCalibratedBudget5h ||
      st.autoCalibratedBudget7d
  );

  const topModels7d = Array.from(byModel7d.values())
    .sort((a, b) => b.weightedTokens - a.weightedTokens)
    .slice(0, 4);

  return {
    plan: safePlan,
    planLabel: planDef.label,
    primaryPool: "gemini",
    calibrationSource: st.customBudget5h || st.customBudget7d
      ? "custom"
      : hasUsageSync
        ? "usage-synced"
        : hasGeminiCal
          ? "auto-calibrated"
          : "plan-default",
    scannedConversations,
    inRecentCooldown: geminiInCooldown,
    lastRateLimitHitAt: st.lastRateLimitHitAt,
    lastRateLimitPool: st.lastRateLimitPool,
    window5h: pools.gemini.window5h,
    window7d: pools.gemini.window7d,
    pools,
    topModels7d,
  };
}

export function computeRoutingRecommendation(mode, codex, antigravity) {
  const solTierZh = "gpt-6.2-sol（中或高）";
  const lightTierZh = "gpt-6-luna（中）或 gpt-6.2-sol（低）";
  if (mode === "balanced") {
    return {
      activeMode: "balanced",
      effectiveStrategy: "balanced",
      preferredExecutor: "task-fit",
      thinDispatch: false,
      suggestedCodexTier: "gpt-6.2-sol (medium/high) or gpt-6.2-astra for core algorithms",
      reason: "Balanced mode active: route strictly by task complexity and quality fit.",
      suggestedCodexTierZh: `${solTierZh}；核心算法可用 gpt-6.2-astra`,
      reasonZh: "小任务由 Gemini 直接处理，复杂任务可交给 Codex 执行或审查。",
      codexHeadroomPerHour: null,
      antigravityHeadroomPerHour: null,
    };
  }

  if (mode === "codex-first") {
    const codexBlocked =
      codex?.available &&
      ((codex.primary && codex.primary.usedPercent >= 95) ||
        (codex.secondary && codex.secondary.usedPercent >= 95));
    if (codexBlocked) {
      return {
        activeMode: "codex-first",
        effectiveStrategy: "gemini-fallback",
        preferredExecutor: "gemini",
        thinDispatch: false,
        suggestedCodexTier: "gpt-6-luna (medium) — Codex near limit",
        reason: "Codex-First is enabled, but Codex is >=95% used. Temporarily fall back to Gemini until Codex resets.",
        suggestedCodexTierZh: "gpt-6-luna（中）",
        reasonZh: "Codex 有窗口用量达到 95%，刷新前暂由 Gemini 执行。",
        codexHeadroomPerHour: 0,
        antigravityHeadroomPerHour: null,
      };
    }
    return {
      activeMode: "codex-first",
      effectiveStrategy: "codex-first-thin-dispatch",
      preferredExecutor: "codex",
      thinDispatch: true,
      suggestedCodexTier: "gpt-6.2-sol (medium) for standard tasks, gpt-6.2-astra (medium/high) for heavy tasks",
      reason: "Codex-First (Thin Dispatch) active: offload medium+ tasks (>1 file / >30 lines / multi-step debug) to Codex; keep Gemini lean.",
      suggestedCodexTierZh: "常规 gpt-6.2-sol（中），复杂任务 gpt-6.2-astra（中或高）",
      reasonZh: "跨文件修改和多步调试交给 Codex，Gemini 负责沟通与派单。",
      codexHeadroomPerHour: null,
      antigravityHeadroomPerHour: null,
    };
  }

  // mode === "quota-auto"
  const ag5Used = antigravity?.window5h?.usedPercent ?? 0;
  const ag5Rem = antigravity?.window5h?.remainingPercent ?? Math.max(0, 100 - ag5Used);
  const ag7Used = antigravity?.window7d?.usedPercent ?? 0;
  const ag7Rem = antigravity?.window7d?.remainingPercent ?? Math.max(0, 100 - ag7Used);
  const ag7Hrs = Math.max(antigravity?.window7d?.hoursUntilNextRelease ?? 168, 6);

  const cxAvail = Boolean(codex?.available);
  const cx5Used = codex?.primary?.usedPercent ?? 0;
  const cx5Rem = codex?.primary?.remainingPercent ?? Math.max(0, 100 - cx5Used);
  const cx7Used = codex?.secondary?.usedPercent ?? 0;
  const cx7Rem = codex?.secondary?.remainingPercent ?? Math.max(0, 100 - cx7Used);
  // Expired weekly window means fresh 7-day cycle (168h default), NEVER an imminent 6h reset!
  const cx7Hrs = codex?.secondary?.expired
    ? 168
    : Math.max(codex?.secondary?.hoursUntilReset ?? 168, 6);

  const agHeadroom = Number((ag7Rem / ag7Hrs).toFixed(2));
  const cxHeadroom = cxAvail ? Number((cx7Rem / cx7Hrs).toFixed(2)) : null;

  const agTight = Boolean(antigravity?.inRecentCooldown || ag5Used >= 85 || ag7Used >= 90);
  const cxTight = Boolean(cxAvail && (cx5Used >= 85 || cx7Used >= 90));

  // Both sides constrained: compare EFFECTIVE minimum margin across BOTH 5h and 7d windows
  if (agTight && cxTight) {
    const agEffRem = Math.min(ag5Rem, ag7Rem);
    const cxEffRem = Math.min(cx5Rem, cx7Rem);

    if (agEffRem <= 5 && cxEffRem <= 5) {
      return {
        activeMode: "quota-auto",
        effectiveStrategy: "both-constrained",
        preferredExecutor: agEffRem >= cxEffRem ? "gemini" : "codex",
        thinDispatch: false,
        suggestedCodexTier: "gpt-6-luna (low/medium) — both sides near limit",
        reason: `Both sides are near limit (Gemini min margin ${agEffRem}%, Codex min margin ${cxEffRem}%). Keep tasks minimal or wait for the sooner window reset.`,
        suggestedCodexTierZh: "gpt-6-luna（低或中）",
        reasonZh: `两边都接近限额（Gemini 最低剩 ${agEffRem}%，Codex 最低剩 ${cxEffRem}%）。缩小任务范围，或等任一窗口刷新。`,
        codexHeadroomPerHour: cxHeadroom,
        antigravityHeadroomPerHour: agHeadroom,
      };
    }
    if (cxEffRem > agEffRem && cxEffRem > 5) {
      return {
        activeMode: "quota-auto",
        effectiveStrategy: "codex-first-thin-dispatch",
        preferredExecutor: "codex",
        thinDispatch: true,
        suggestedCodexTier: "gpt-6-luna (medium) or gpt-6.2-sol (low)",
        reason: `Both sides are tight, but Codex has more effective margin (${cxEffRem}% vs Gemini ${agEffRem}%). Use light Codex Thin Dispatch.`,
        suggestedCodexTierZh: lightTierZh,
        reasonZh: `两边额度偏紧，Codex 最低剩 ${cxEffRem}%，Gemini 最低剩 ${agEffRem}%。优先给 Codex 派小任务。`,
        codexHeadroomPerHour: cxHeadroom,
        antigravityHeadroomPerHour: agHeadroom,
      };
    }
    return {
      activeMode: "quota-auto",
      effectiveStrategy: "gemini-primary-light-review",
      preferredExecutor: "gemini",
      thinDispatch: false,
      suggestedCodexTier: "gpt-6-luna (medium) or gpt-6.2-sol (low)",
      reason: `Both sides are tight, with Gemini retaining more effective margin (${agEffRem}% vs Codex ${cxEffRem}%). Use lean Gemini steps with lightweight Codex checks.`,
      suggestedCodexTierZh: lightTierZh,
      reasonZh: `两边额度偏紧，Gemini 最低剩 ${agEffRem}%，Codex 最低剩 ${cxEffRem}%。由 Gemini 主写，Codex 做轻量检查。`,
      codexHeadroomPerHour: cxHeadroom,
      antigravityHeadroomPerHour: agHeadroom,
    };
  }

  if (agTight && !cxTight && cxAvail) {
    return {
      activeMode: "quota-auto",
      effectiveStrategy: "codex-first-thin-dispatch",
      preferredExecutor: "codex",
      thinDispatch: true,
      suggestedCodexTier: "gpt-6.2-sol (medium/high)",
      reason: `Antigravity Gemini pool pressure is high (5h ${ag5Used}%, 7d ${ag7Used}%). Auto-shifting to Codex-First Thin Dispatch.`,
      suggestedCodexTierZh: solTierZh,
      reasonZh: `Gemini 额度吃紧（5h 已用 ${ag5Used}%，7d 已用 ${ag7Used}%），优先派给 Codex。`,
      codexHeadroomPerHour: cxHeadroom,
      antigravityHeadroomPerHour: agHeadroom,
    };
  }

  if (cxTight && !agTight) {
    return {
      activeMode: "quota-auto",
      effectiveStrategy: "gemini-primary-light-review",
      preferredExecutor: "gemini",
      thinDispatch: false,
      suggestedCodexTier: "gpt-6-luna (medium) or gpt-6.2-sol (low)",
      reason: `Codex quota pressure is high (5h ${cx5Used}%, 7d ${cx7Used}%). Auto-shifting to Gemini primary coding with lightweight Codex reviews.`,
      suggestedCodexTierZh: lightTierZh,
      reasonZh: `Codex 额度吃紧（5h 已用 ${cx5Used}%，7d 已用 ${cx7Used}%），由 Gemini 主写，Codex 做轻量检查。`,
      codexHeadroomPerHour: cxHeadroom,
      antigravityHeadroomPerHour: agHeadroom,
    };
  }

  if (cxAvail && cxHeadroom !== null) {
    if (cxHeadroom >= agHeadroom * 1.35 && cx7Rem >= 15) {
      return {
        activeMode: "quota-auto",
        effectiveStrategy: "codex-first-thin-dispatch",
        preferredExecutor: "codex",
        thinDispatch: true,
        suggestedCodexTier: "gpt-6.2-sol (medium/high)",
        reason: `Codex has higher burn headroom (${cxHeadroom}%/h vs Gemini ${agHeadroom}%/h — ${cx7Rem}% left, resets in ${codex.secondary?.hoursUntilReset ?? "?"}h). Favoring Codex Thin Dispatch.`,
        suggestedCodexTierZh: solTierZh,
        reasonZh: `按 7d 余量和刷新时间估算，Codex 每小时可用余量更高（${cxHeadroom}% 对 Gemini ${agHeadroom}%），优先派给 Codex。`,
        codexHeadroomPerHour: cxHeadroom,
        antigravityHeadroomPerHour: agHeadroom,
      };
    }
    if (agHeadroom >= cxHeadroom * 1.35 && ag7Rem >= 15) {
      return {
        activeMode: "quota-auto",
        effectiveStrategy: "gemini-primary-codex-review",
        preferredExecutor: "gemini",
        thinDispatch: false,
        suggestedCodexTier: "gpt-6.2-sol (medium)",
        reason: `Antigravity Gemini pool has higher burn headroom (${agHeadroom}%/h vs Codex ${cxHeadroom}%/h). Favoring Gemini implementation + Codex adversarial review.`,
        suggestedCodexTierZh: "gpt-6.2-sol（中）",
        reasonZh: `Gemini 每小时可用余量更高（${agHeadroom}% 对 Codex ${cxHeadroom}%），由 Gemini 实现，Codex 审查。`,
        codexHeadroomPerHour: cxHeadroom,
        antigravityHeadroomPerHour: agHeadroom,
      };
    }
  }

  return {
    activeMode: "quota-auto",
    effectiveStrategy: "balanced",
    preferredExecutor: "task-fit",
    thinDispatch: false,
    suggestedCodexTier: "gpt-6.2-sol (medium/high)",
    reason: cxAvail
      ? `Both sides have balanced headroom (Codex ${cxHeadroom}%/h vs Gemini ${agHeadroom}%/h). Using balanced task-fit routing.`
      : "No recent Codex session snapshot yet; using balanced routing until first Codex run records live rate limits.",
    suggestedCodexTierZh: solTierZh,
    reasonZh: cxAvail
      ? `双方每小时可用余量接近（Codex ${cxHeadroom}%，Gemini ${agHeadroom}%），按任务需要分工。`
      : "等 Codex 首次调用记录额度，期间按任务需要分工。",
    codexHeadroomPerHour: cxHeadroom,
    antigravityHeadroomPerHour: agHeadroom,
  };
}

export function getDashboardSnapshot({
  dataDir = defaultDataDir(),
  codexSessionsDir = null,
  historyFiles,
  brainRoots = null,
  includeWsl = true,
  nowMs = Date.now(),
} = {}) {
  const state = loadState(dataDir);
  const codex = readCodexQuota({ sessionsDir: codexSessionsDir, dataDir, historyFiles, includeWsl, nowMs });
  const antigravity = readAntigravityUsage({ brainRoots, state, nowMs });
  const recommendation = computeRoutingRecommendation(state.mode, codex, antigravity);

  return {
    generatedAt: new Date(nowMs).toISOString(),
    mode: state.mode,
    quickPhrases: getQuickPhrases(state),
    codex,
    antigravity,
    recommendation,
    settings: {
      antigravityPlan: state.antigravityPlan,
      customBudget5h: state.customBudget5h,
      customBudget7d: state.customBudget7d,
      autoCalibratedBudget5h: state.autoCalibratedBudget5h,
      autoCalibratedBudget7d: state.autoCalibratedBudget7d,
      poolCalibrations: state.poolCalibrations,
    },
  };
}

export function classifyLimitWindow(errorMessage) {
  const text = String(errorMessage || "").toLowerCase();
  if (/(weekly|7[\s-]?day|7d\b|week\s+limit)/i.test(text)) return "7d";
  if (/(5[\s-]?hour|5h\b|hourly|short[\s-]?window|per[\s-]?hour)/i.test(text)) return "5h";
  return "auto";
}

/**
 * Writes ONLY to collab_calibration.json — never touches collab_mode.json —
 * making concurrent mode-switch clobbering structurally impossible.
 */
export function recordRateLimitEvent(
  { errorMessage = "", modelName = "", nowMs = Date.now() } = {},
  { dataDir = defaultDataDir(), brainRoots = null } = {}
) {
  const state = loadState(dataDir);
  const usage = readAntigravityUsage({ brainRoots, state, nowMs });
  const poolName = getModelPool(modelName);
  const poolUsage = usage.pools?.[poolName] || usage.pools.gemini;
  const windowHint = classifyLimitWindow(errorMessage);

  const calState = loadCalibrationState(dataDir);
  const hitAt = new Date(nowMs).toISOString();
  calState.lastRateLimitHitAt = hitAt;
  calState.lastRateLimitPool = poolName;
  calState.rateLimitHits = [
    ...(calState.rateLimitHits || []).slice(-19),
    {
      at: hitAt,
      pool: poolName,
      windowHint,
      model: modelName || "unknown",
      weighted5h: poolUsage.window5h.weightedTokens,
      weighted7d: poolUsage.window7d.weightedTokens,
      errorPreview: String(errorMessage || "").slice(0, 160),
    },
  ];

  const poolCal = { ...(calState.poolCalibrations?.[poolName] || {}) };

  const calibrate5h = () => {
    if (poolUsage.window5h.weightedTokens >= 800_000) {
      const observed = Math.round(poolUsage.window5h.weightedTokens * 1.05);
      poolCal.budget5h = poolCal.budget5h ? Math.round(poolCal.budget5h * 0.5 + observed * 0.5) : observed;
      if (poolName === "gemini") calState.autoCalibratedBudget5h = poolCal.budget5h;
    }
  };
  const calibrate7d = () => {
    if (poolUsage.window7d.weightedTokens >= 2_000_000) {
      const observed7 = Math.round(poolUsage.window7d.weightedTokens * 1.05);
      poolCal.budget7d = poolCal.budget7d ? Math.round(poolCal.budget7d * 0.5 + observed7 * 0.5) : observed7;
      if (poolName === "gemini") calState.autoCalibratedBudget7d = poolCal.budget7d;
    }
  };

  if (windowHint === "7d") {
    calibrate7d();
  } else if (windowHint === "5h") {
    calibrate5h();
  } else {
    if (poolUsage.window5h.weightedTokens >= 800_000) {
      calibrate5h();
    } else if (poolUsage.window7d.weightedTokens >= 5_000_000) {
      calibrate7d();
    }
  }

  calState.poolCalibrations = { ...(calState.poolCalibrations || {}), [poolName]: poolCal };
  saveCalibrationState(calState, dataDir);
  return loadState(dataDir);
}

export function formatSnapshotSummaryText(snap) {
  const cx = snap.codex;
  const ag = snap.antigravity;
  const rec = snap.recommendation;

  const hours = (value) => Number.isFinite(value) ? `${value}h` : "?";
  const codexWindow = (win) => win
    ? `${win.remainingPercent}% reset ${win.expired ? "elapsed" : hours(win.hoursUntilReset)}`
    : "?% reset ?";
  const agWindow = (win) =>
    `${win.anchored ? "" : "~"}${win.remainingPercent}% ${win.anchored ? "reset" : "release"} ${hours(win.hoursUntilNextRelease)}`;
  const calls = cx.weeklyCalls?.available ? ` · ${cx.weeklyCalls.total} calls` : "";

  return [
    `Mode ${snap.mode} · ${rec.effectiveStrategy} · thinDispatch=${rec.thinDispatch}`,
    `Codex left · 5h ${codexWindow(cx.primary)} · 7d ${codexWindow(cx.secondary)}${calls}`,
    `Antigravity left · 5h ${agWindow(ag.window5h)} · 7d ${agWindow(ag.window7d)}`,
    `Codex tier · ${rec.suggestedCodexTier}`,
  ].join("\n");
}
