#!/usr/bin/env node
/**
 * Zero-dependency MCP stdio server + MCP App UI host for codex-collab.
 * Exposes side-pane (aux_pane) & global control panel plus model-callable status/mode tools.
 */

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import {
  PLAN_BASELINES,
  VALID_MODES,
  addCustomPhrase,
  defaultDataDir,
  deleteCustomPhrase,
  formatSnapshotSummaryText,
  getDashboardSnapshot,
  isValidPlan,
  parseDurationHours,
  resetCalibrationState,
  saveModeState,
  setMode,
  syncAntigravityUsageAnchor,
  updateCustomPhrase,
  validateUsageAnchorParams,
} from "./quota_engine.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, "..");

export const DASHBOARD_URI = "ui://codex-collab/dashboard.html";
const DASHBOARD_META = { ui: { prefersBorder: false, permissions: { clipboardWrite: {} } } };
export const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
];

const QUICK_PHRASE_ACTIONS = ["add", "update", "delete"];
const QUICK_PHRASE_FIELDS = {
  action: { type: "string", enum: QUICK_PHRASE_ACTIONS },
  code: { type: ["string", "null"], description: "Optional shorthand. Leave blank to save without a code." },
  label: { type: "string" },
  text: { type: "string" },
  id: { type: "string" },
};

function parseDataDirArg(argv) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--data-dir=")) return arg.slice("--data-dir=".length);
    if (arg === "--data-dir" && argv[i + 1]) return argv[i + 1];
  }
  return defaultDataDir();
}

function readDashboardHtml() {
  const override = process.env.CODEX_COLLAB_DASHBOARD_HTML;
  const htmlPath = override || path.join(PLUGIN_ROOT, "ui", "dashboard.html");
  if (!fs.existsSync(htmlPath)) {
    return "<!doctype html><html><body><p>Dashboard UI bundle missing (ui/dashboard.html).</p></body></html>";
  }
  return fs.readFileSync(htmlPath, "utf8");
}

export function getToolDefinitions() {
  return [
    {
      name: "open_dashboard",
      title: "Codex Collab Control Panel",
      description:
        "Open the Codex Collaboration control panel showing the 3-mode switcher (balanced / codex-first / quota-auto), live OpenAI Codex 5h/7d quotas, and auto-tracked Antigravity usage.",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      _meta: {
        ui: { resourceUri: DASHBOARD_URI },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "aux_pane", title: "Codex Collab" },
            { type: "global", title: "Codex Collab" },
          ],
        },
      },
    },
    {
      name: "get_collab_status",
      title: "Get Collaboration Mode & Quota Status",
      description:
        "Read the active collaboration mode (balanced / codex-first / quota-auto), live Codex 5h/7d remaining quotas & reset countdowns, auto-tracked Antigravity Gemini-pool usage, and dynamic routing recommendation.",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },
    {
      name: "set_collab_mode",
      title: "Set Collaboration Mode",
      description:
        "Switch and persist the active collaboration mode: 'balanced' (default quality-first), 'codex-first' (thin-dispatch to save Antigravity quota), or 'quota-auto' (dynamic burn-rate balancing).",
      inputSchema: {
        type: "object",
        properties: {
          mode: {
            type: "string",
            enum: VALID_MODES,
            description: "Target collaboration mode.",
          },
        },
        required: ["mode"],
        additionalProperties: false,
      },
    },
    {
      name: "manage_quick_phrases",
      title: "Manage Quick Phrases",
      description: "Add a quick phrase, edit a custom phrase by ID, or delete it by ID or non-empty code.",
      inputSchema: {
        type: "object",
        properties: QUICK_PHRASE_FIELDS,
        required: ["action"],
        additionalProperties: false,
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "update_quota_settings",
      title: "Update Antigravity Quota Settings",
      description: "Update the plan baseline, reset calibration, or align the Gemini pool with official Usage.",
      inputSchema: {
        type: "object",
        properties: {
          antigravityPlan: {
            type: "string",
            enum: Object.keys(PLAN_BASELINES),
          },
          resetCalibration: {
            type: "boolean",
          },
          syncUsage: {
            type: "object",
            properties: {
              rem5hPercent: { type: "number" },
              reset5h: { type: ["number", "string"] },
              rem7dPercent: { type: "number" },
              reset7d: { type: ["number", "string"] },
            },
            additionalProperties: false,
          },
        },
        additionalProperties: false,
      },
      _meta: {
        ui: { visibility: ["app"] },
      },
    },
  ];
}

export function createRequestHandler(options = {}) {
  const dataDir = options.dataDir || defaultDataDir();
  const snapshotOpts = () => ({
    dataDir,
    codexSessionsDir: options.codexSessionsDir || null,
    brainRoots: options.brainRoots || null,
    includeWsl: options.includeWsl !== false,
  });

  return function handleMessage(msg) {
    if (!msg || typeof msg !== "object") return null;
    const { id, method, params } = msg;

    // JSON-RPC notifications (no id) do not receive a response
    if (id === undefined || id === null) {
      return null;
    }

    try {
      if (method === "initialize") {
        const requested = typeof params?.protocolVersion === "string" ? params.protocolVersion : "";
        const negotiated = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : SUPPORTED_PROTOCOL_VERSIONS[0];
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: negotiated,
            capabilities: {
              tools: {},
              resources: {},
            },
            serverInfo: {
              name: "codex-collab-panel",
              version: "1.2.0",
            },
          },
        };
      }

      if (method === "ping") {
        return { jsonrpc: "2.0", id, result: {} };
      }

      if (method === "resources/list") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            resources: [
              {
                uri: DASHBOARD_URI,
                name: "Codex Collaboration Control Panel",
                description: "Interactive 3-mode switcher and dual-side quota telemetry dashboard.",
                mimeType: "text/html;profile=mcp-app",
                _meta: DASHBOARD_META,
              },
            ],
          },
        };
      }

      if (method === "resources/templates/list") {
        return {
          jsonrpc: "2.0",
          id,
          result: { resourceTemplates: [] },
        };
      }

      if (method === "resources/read") {
        const uri = params?.uri;
        if (uri !== DASHBOARD_URI) {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: `Unknown resource URI: ${uri}` },
          };
        }
        return {
          jsonrpc: "2.0",
          id,
          result: {
            contents: [
              {
                uri: DASHBOARD_URI,
                mimeType: "text/html;profile=mcp-app",
                text: readDashboardHtml(),
                _meta: DASHBOARD_META,
              },
            ],
          },
        };
      }

      if (method === "tools/list") {
        return {
          jsonrpc: "2.0",
          id,
          result: { tools: getToolDefinitions() },
        };
      }

      if (method === "tools/call") {
        const name = params?.name;
        const args = params?.arguments;
        if (args !== undefined && (typeof args !== "object" || args === null || Array.isArray(args))) {
          return {
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [{ type: "text", text: "Tool arguments must be a JSON object." }],
            },
          };
        }
        const safeArgs = args || {};

        if (name === "open_dashboard" || name === "get_collab_status") {
          const snap = getDashboardSnapshot(snapshotOpts());
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: formatSnapshotSummaryText(snap) }],
              structuredContent: snap,
            },
          };
        }

        if (name === "set_collab_mode") {
          const targetMode = typeof safeArgs.mode === "string" ? safeArgs.mode : "";
          if (!VALID_MODES.includes(targetMode)) {
            return {
              jsonrpc: "2.0",
              id,
              result: {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: `Invalid mode '${targetMode}'. Allowed: ${VALID_MODES.join(", ")}`,
                  },
                ],
              },
            };
          }
          setMode(targetMode, dataDir);
          const snap = getDashboardSnapshot(snapshotOpts());
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                {
                  type: "text",
                  text: `Switched collaboration mode to '${targetMode}'.\n` + formatSnapshotSummaryText(snap),
                },
              ],
              structuredContent: snap,
            },
          };
        }

        if (name === "manage_quick_phrases") {
          const { action } = safeArgs;
          try {
            for (const key of Object.keys(safeArgs)) {
              if (!Object.hasOwn(QUICK_PHRASE_FIELDS, key)) throw new Error(`不支持的短语字段：${key}`);
            }
            if (!QUICK_PHRASE_ACTIONS.includes(action)) throw new Error("请选择添加、编辑或删除短语");
            if (action === "add") {
              addCustomPhrase(safeArgs, dataDir);
            } else if (action === "update") {
              updateCustomPhrase(safeArgs, dataDir);
            } else {
              const by = Object.hasOwn(safeArgs, "id") ? "id" : "code";
              deleteCustomPhrase(safeArgs[by], dataDir, { by });
            }
          } catch (err) {
            return {
              jsonrpc: "2.0",
              id,
              result: { isError: true, content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }] },
            };
          }
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: { add: "已添加短语", update: "已保存修改", delete: "已删除短语" }[action] }],
              structuredContent: getDashboardSnapshot(snapshotOpts()),
            },
          };
        }

        if (name === "update_quota_settings") {
          if (safeArgs.antigravityPlan !== undefined && !isValidPlan(safeArgs.antigravityPlan)) {
            return {
              jsonrpc: "2.0",
              id,
              result: {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: `Invalid antigravityPlan. Allowed: ${Object.keys(PLAN_BASELINES).join(", ")}`,
                  },
                ],
              },
            };
          }
          if (safeArgs.resetCalibration !== undefined && typeof safeArgs.resetCalibration !== "boolean") {
            return {
              jsonrpc: "2.0",
              id,
              result: {
                isError: true,
                content: [{ type: "text", text: "Invalid resetCalibration: must be a boolean." }],
              },
            };
          }

          let syncParams;
          if (Object.hasOwn(safeArgs, "syncUsage")) {
            const usage = safeArgs.syncUsage;
            let error;
            if (!usage || typeof usage !== "object" || Array.isArray(usage)) {
              error = "Invalid syncUsage: must be an object.";
            } else {
              syncParams = {};
              for (const [key, value] of Object.entries(usage)) {
                if (key === "rem5hPercent" || key === "rem7dPercent") {
                  syncParams[key] = value;
                } else if (key === "reset5h" || key === "reset7d") {
                  syncParams[`${key}Hours`] = parseDurationHours(value);
                } else {
                  error = `Unknown syncUsage field '${key}'.`;
                  break;
                }
              }
              error ||= validateUsageAnchorParams(syncParams);
            }
            if (error) {
              return { jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: error }] } };
            }
          }

          if (safeArgs.antigravityPlan !== undefined) {
            saveModeState({ antigravityPlan: safeArgs.antigravityPlan }, dataDir);
          }
          if (safeArgs.resetCalibration === true) {
            resetCalibrationState(dataDir);
          }
          const snapOptions = snapshotOpts();
          if (syncParams) {
            snapOptions.nowMs = Date.now();
            syncAntigravityUsageAnchor(syncParams, snapOptions);
          }

          const snap = getDashboardSnapshot(snapOptions);
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: formatSnapshotSummaryText(snap) }],
              structuredContent: snap,
            },
          };
        }

        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Unknown tool: ${name}` },
        };
      }

      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
      };
    }
  };
}

function runStdioServer() {
  const dataDir = parseDataDirArg(process.argv.slice(2));
  const handleMessage = createRequestHandler({ dataDir });

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        }) + "\n"
      );
      return;
    }

    const resp = handleMessage(msg);
    if (resp) {
      process.stdout.write(JSON.stringify(resp) + "\n");
    }
  });
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename);
  } catch {
    return path.resolve(process.argv[1]) === __filename;
  }
}

if (isExecutedDirectly()) {
  runStdioServer();
}
