# Codex Collaboration — Google Antigravity 双模型协同插件

[English](./README.md) | [简体中文](./README.zh-CN.md)

一个轻量、透明、全平台兼容的 **Google Antigravity** 插件，让 **Gemini（主智能体）** 与本地 **OpenAI Codex CLI** 以结构化方式高效协同工作。

## 核心特性

- **大小任务自动路由**：小任务（单/双文件改动、常规排错、脚本与日志查看）由 Gemini 直接极速完成；成块独立大模块、核心算法、疑难 Bug 或你主动要求协同时自动启动双模型协作。
- **计划确认 + 按难度选模型（一次问完）**：每次新调用 Codex 前，Gemini 会把「简短计划与分工」和「3~4 档 `(模型, 推理强度)` 选项（标出质量与性价比均衡的推荐档）」合并在**同一条交互卡片**中让你确认。
- **无偏见独立双方案（`--preset plan`）**：重大架构决策时只给 Codex 喂用户原始需求和核实后的代码背景，不喂 Gemini 草稿，避免互相附和；标记 `[SPECULATION]` 的推测必须查实后才进方案。
- **两级对抗式审查 + 2 轮止损（`--preset review`）**：严格区分**阻断项**（必须说清具体触发路径）与**非阻断建议**，最多审查 2 轮即交由人类拍板，防止无限返工；修完真实 Bug 优先用单测/类型检查机械化锁死防复发。
- **任务驱动的自适应工作流**：
  - **常规大任务（功能开发 / 重构）**：按任务特性灵活选择「Gemini 规划验收 + Codex `edit` 实现」或「Gemini 实现 + Codex `review` 对抗式审查」。
  - **核心算法 / 科研实验 / 疑难 Bug**：无偏见方案/根因 `ask` 互审（`plan`/`debug` 预设）→ 单写者实现 + 冒烟测试 → 跨模型两级 `review` 复审。
- **真正全平台零配置**：
  - **Windows**：默认自动调用本机默认 **WSL2** 发行版内的 Codex CLI（彻底避开 PowerShell 转义、UTF-8 编码和 Windows 依赖问题），自动互转 Windows/WSL 路径；也支持 `-NativeWindows` 走原生 Windows。
  - **macOS / Linux**：直接原生调用本地 `codex` CLI，纯 Python 3 标准库实现，零第三方依赖。
- **多轮续聊与防粗心护栏**：派活前强制核实前提、自动提取 `thread_id` 支持 `resume` 复用缓存、支持 `--worktree` 隔离修改、自动将 Codex 晦涩报告翻译成清晰结论，所有调用记录至 `~/.codex/antigravity-runs/history.jsonl`。

## 前置准备

1. 已安装 **Google Antigravity**（App / IDE / `agy` CLI）。
2. 已安装并登录 **OpenAI Codex CLI**：
   - **Windows 用户（推荐装在 WSL2 默认发行版内）**：
     ```bash
     npm install -g @openai/codex@latest
     codex login
     ```
   - **macOS / Linux 用户**：
     ```bash
     npm install -g @openai/codex@latest
     codex login
     ```
3. 已具备 **Python 3**（仅用标准库，无需 `pip install` 任何依赖）。

## 安装方式

### 方式一：通过 Antigravity CLI 一键安装（推荐）
```bash
agy plugin install https://github.com/ct5ctl/antigravity-codex-collab
```

### 方式二：Antigravity App / IDE 全局安装
将仓库克隆到 Antigravity 全局插件目录即可：

**Windows (PowerShell)：**
```powershell
git clone https://github.com/ct5ctl/antigravity-codex-collab.git "$env:USERPROFILE\.gemini\config\plugins\codex-collab"
```

**macOS / Linux：**
```bash
git clone https://github.com/ct5ctl/antigravity-codex-collab.git ~/.gemini/config/plugins/codex-collab
```

安装完成后新开对话即可自动生效，也可在 Antigravity 左侧 **Customizations → Installed** 页面一键启停。

## 日常使用示例

全程只需用自然语言和 Antigravity (Gemini) 交流：

- *“协同开发这个新模块：先给我计划，并让我选一下 Codex 的模型档位。”*
- *“用 Codex 对我当前未提交的代码做一次对抗式审查，重点查算法逻辑和边界条件。”*
- *“这个报错查了两轮还没定位，先和 Codex 做一次根因会诊再动手改。”*
- 任何时候想亲自接手某个 Codex 线程，直接在终端（或 WSL2）运行 `codex resume <thread_id>` 即可无缝接管。

### 可选环境变量（Windows）
- 如本机装了多个 WSL 发行版，可用环境变量指定目标发行版（默认使用系统默认发行版）：
  ```powershell
  $env:CODEX_WSL_DISTRO = "Ubuntu-24.04"
  ```

## 运行单元测试

仓库自带零依赖标准库单元测试（覆盖路径转换、Preset 注入、JSONL 解析与错误兜底）：

```bash
python3 -m unittest discover -s tests -v
```

## 开源协议

[MIT](./LICENSE)
