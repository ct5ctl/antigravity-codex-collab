# Codex Collaboration — Google Antigravity 双模型协同与额度面板插件

[English](./README.md) | [简体中文](./README.zh-CN.md)

一个轻量、透明、全平台兼容的 **Google Antigravity** 插件，让 **Gemini（主智能体）** 与本地 **OpenAI Codex CLI** 结构化协同工作，并内置**右侧辅助栏可视化控制面板（MCP App）**、**三种可一键切换的协同模式**和**双边全自动本地额度追踪**。

## 核心特性

- **右侧常驻控制面板 + 3 种协同模式一键切换**：
  随时在 Antigravity 右侧辅助栏（`+` 菜单 → **Codex Collab**）或左侧导航栏打开面板，一键切换模式（全局持久化，并通过官方 `updateModelContext` 在下一条消息上自动同步）：
  1. **`balanced`（默认 · 均衡/质量优先）**：小活 Gemini 秒完，大活、核心算法和疑难 Bug 按任务特性选最佳分工。
  2. **`codex-first`（省反重力 · 薄调度 Thin Dispatch）**：中大型任务（`>1 文件` / `>30 行` / 多步调试）一律交由 Codex 在沙箱内自行读码、修改、跑测并返回简短回执；Gemini 不通读大仓、不逐行重读全量 Diff，最大化节省 Antigravity 额度。
  3. **`quota-auto`（智能额度均衡）**：自动对比 Codex 5h/7d 实时剩余与重置倒计时、以及 Antigravity 自动追踪的 5h/7d 加权消耗（按 `剩余% ÷ 距刷新小时数` + `85%/90%` 防撞墙阈值），动态偏向余量更足或快刷新的一方。
- **双边全自动本地额度追踪（零手工报数、零后台轮询风控）**：
  - **OpenAI Codex**：自动读取本地 `~/.codex/sessions/` 最新官方 `rate_limits` 快照（Windows 下同时扫描 WSL2 与 Windows 桌面版取最新），精准获取 5 小时/7 天剩余百分比与重置倒计时。
  - **Google Antigravity**：增量扫描近 7 天本地 `transcript.jsonl` 里的精确逐轮 `model` + `input` / `cache_read` / `output` Token 数据，并搭配官方 `Stop` 生命周期 Hook（`hooks.json`）在触发限流时自动反推校准账号容量上限。
- **计划确认 + 按难度选模型（一次问完）**：每次新调用 Codex 前，把「简短计划 + 当前模式/额度状态 + 分工 + 3~4 档 `(模型, 推理强度)` 选项」合并在一次交互中确认。
- **无偏见独立双方案（`--preset plan`）**：重大架构决策只给 Codex 喂用户原始需求和已核实的代码背景，不喂 Gemini 草稿，未核实假设标 `[SPECULATION]`。
- **两级对抗式审查 + 2 轮止损（`--preset review`）**：严格区分**阻断项**（必附精确 `file:line` 与触发路径）与**非阻断建议**，最多审查 2 轮即交由人拍板，修完真实 Bug 优先加测试锁死。
- **全平台零运行依赖**：纯 Python 3 标准库 + 纯 Node.js 标准库 + 预打包单文件 HTML 面板（`ui/dashboard.html`），**终端用户 0 `pip install`、0 `npm install`**。

## 前置准备

1. 已安装 **Google Antigravity**（App / IDE / `agy` CLI）。
2. 已安装 **Node.js 18+**（用于运行零依赖 MCP 面板服务与 `Stop` Hook）及 **Python 3**（标准库，无需额外 pip 包）。
3. 已安装并登录 **OpenAI Codex CLI**：
   - **Windows 用户（推荐装在 WSL2 默认发行版内）**：`npm install -g @openai/codex@latest && codex login`
   - **macOS / Linux 用户**：`npm install -g @openai/codex@latest && codex login`

## 安装方式

### 方式一：通过 Antigravity CLI 一键安装（推荐）
```bash
agy plugin install https://github.com/ct5ctl/antigravity-codex-collab
```

### 方式二：Antigravity App / IDE 全局安装

**Windows (PowerShell)：**
```powershell
git clone https://github.com/ct5ctl/antigravity-codex-collab.git "$env:USERPROFILE\.gemini\config\plugins\codex-collab"
```

**macOS / Linux：**
```bash
git clone https://github.com/ct5ctl/antigravity-codex-collab.git ~/.gemini/config/plugins/codex-collab
```

安装完成后即可在 **Customizations → Installed** 查看并启停；点击右侧辅助栏 `+` 菜单选择 **Codex Collab**（或在对话中说“打开 Codex Collab 面板”）即可常驻使用。

## 日常使用示例

- *“打开 Codex Collab 控制面板，看看两边剩余额度。”*
- *“切到省反重力模式（codex-first），接下来的中等改动主要让 Codex 干。”*
- *“开启智能额度均衡模式，按两边余量和刷新时间帮我安排这次开发。”*
- *“用 Codex 对未提交代码做一次对抗式审查，重点查算法逻辑和边界条件。”*
- 任何时候在终端运行 `codex resume <thread_id>` 均可亲自接管对应线程。

### 单次极速模式

PowerShell 使用 `-Fast`，Bash 使用 `--fast`，通过
`-c service_tier="priority"` 为本次调用请求优先服务。结果和历史会记录请求的服务档位。
快捷短语 `sgf` 沿用 `sg` 的交接流程，使用 `gpt-6.2-sol high fast`。
极速模式按约两倍 Plus 额度消耗估算。

### 可选环境变量（Windows）
- `$env:CODEX_WSL_DISTRO = "Ubuntu-24.04"`：指定目标 WSL2 发行版（默认使用系统默认发行版）。
- 传 `-NativeWindows` 给 `invoke-codex.ps1` 可改用原生 Windows `codex`。

### 项目范围路由与拒绝止损

在陌生项目中，可先用 `--detect-scope`（PowerShell `-DetectScope`）扫描顶层目录并查看范围建议。
确认后用 `--save-scope`（`-SaveScope`）将规则保存到全局 `project_scopes.json`，项目目录保持干净。
注册表和审计日志使用同一个数据目录，依次取 `--data-dir` / `-DataDir`、`PLUGIN_DATA`、
`CODEX_COLLAB_DATA_DIR` 或 `~/.codex/antigravity-runs`。

可选的项目级 `.codex-collab.json` 优先于全局设置。也可通过 `--config` 或 `-Config` 显式指定优先级最高的配置文件。

```json
{
  "codexAllowedPaths": ["libs/graph/", "tests/graph/"],
  "geminiOnlyPaths": ["restricted_module/"],
  "narrowWorkdir": true
}
```

通过 `--scope-paths libs/graph/store.py,libs/graph/view.py` 或 PowerShell
的 `-ScopePaths @("libs/graph/store.py", "libs/graph/view.py")` 传入相对于工作目录的路径。
桥接脚本先检查 Gemini 专属路径，再检查非空的 Codex 允许列表。符合条件的
`ask` 和 `edit` 可以在最深的共同允许子目录中运行。

安全研究任务在派发前拆成两层。Docker、队列、存储、日志解析、CLI/UI 和通用测试等独立基础设施交给 Codex。
PoC 触发验证、CVE 复现、利用或载荷逻辑、模糊测试目标的漏洞逻辑和渗透测试请求留给 Gemini 按其政策审查。

提示词预检默认只输出 `preflight_warning`。启用 `-StrictPreflight` 或
`--strict-preflight` 后，触发预警时会在派发前返回退出码 `3` 和
`blocked_reason: prompt_preflight`。范围检查拦截同样返回退出码 `3`。

拒绝时返回退出码 `4` 和 `refused: true`。服务器安全中断还会报告
`interrupted_by_safety: true`、`server_error` 和 `partial_changes`。
保留已完成的基础设施改动，剩余工作由 Gemini 按其政策审查，只处理允许的部分。
立即停止对应派发，不改写、重试或恢复被中断的步骤。服务器中断时，已有部分改动或无法比较
Git 状态都不会触发范围路径学习。

### 只读并行派发

使用 `invoke-codex-parallel.sh --tasks-file tasks.json` 或
`invoke-codex-parallel.ps1 -TasksFile tasks.json`，可用一条命令派发两到三个独立的
`ask` 或 `review` 任务。添加 `--json` 或 `-Json` 可按任务清单顺序获得结构化结果。
通过 `-Fast` 或 `--fast` 为整批任务请求优先服务。每个任务可用布尔值 `"fast"` 覆盖批次默认值。
Codex 的 5 小时剩余额度低于 30% 时，改为串行检查。所有 `edit` 任务遵循单写入者规则串行执行。
如果清单中存在不支持的模式，派发器会在启动任何工作进程前拒绝整个清单。
[任务清单示例](./skills/codex-collab/SKILL.md#read-only-parallel-dispatch)

## 运行单元测试

```bash
python3 -m unittest discover -s tests -v
node --test tests/test_quota_and_mcp.mjs
```

## 开源协议

[MIT](./LICENSE)
