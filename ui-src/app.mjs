import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

const MODES = [
  {
    id: "balanced",
    label: "均衡模式",
    sub: "Balanced · 质量优先",
    desc: "小活 Gemini 秒完，大活按任务特性选最佳分工",
  },
  {
    id: "codex-first",
    label: "省反重力",
    sub: "Codex-First · 薄调度",
    desc: "中大型任务交 Codex 读码/编码/跑测，Gemini 仅沟通派单",
  },
  {
    id: "quota-auto",
    label: "智能均衡",
    sub: "Quota-Auto · 额度感知",
    desc: "按双方 5h/7d 余量与刷新倒计时动态调节倾向",
  },
];

let currentSnapshot = null;
let busy = false;
let settingsOpen = false;
let toastTimer = null;
let attachedPhraseId = null;
let previewPhrase = null;

const app = new App({ name: "Codex Collab", version: "1.2.0" }, {});

function el(id) {
  return document.getElementById(id);
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatHours(hours) {
  const h = Number(hours);
  if (!Number.isFinite(h) || h <= 0) return "即将刷新";
  if (h < 1) return `${Math.max(1, Math.round(h * 60))}分钟`;
  if (h < 24) return `${h.toFixed(1)}小时`;
  const days = Math.floor(h / 24);
  const remH = Math.round(h - days * 24);
  return remH > 0 ? `${days}天${remH}小时` : `${days}天`;
}

function formatTokens(n) {
  const num = Number(n) || 0;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(0)}K`;
  return String(num);
}

function barColorClass(usedPct) {
  if (usedPct >= 85) return "bar-danger";
  if (usedPct >= 65) return "bar-warn";
  return "bar-ok";
}

function showToast(msg) {
  const t = el("toast");
  if (!t) return;
  t.textContent = msg;
  t.classList.add("show");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), 2400);
}

function render(snap) {
  if (!snap) return;
  currentSnapshot = snap;

  // Mode buttons
  const modesGrid = el("modes-grid");
  modesGrid.innerHTML = MODES.map((m) => {
    const active = snap.mode === m.id;
    return `
      <button type="button" class="mode-card ${active ? "active" : ""}" data-mode="${m.id}" ${busy ? "disabled" : ""}>
        <div class="mode-top">
          <span class="mode-title">${m.label}</span>
          ${active ? '<span class="mode-dot" title="Active">●</span>' : ""}
        </div>
        <div class="mode-sub">${m.sub}</div>
        <div class="mode-desc">${m.desc}</div>
      </button>
    `;
  }).join("");

  modesGrid.querySelectorAll(".mode-card").forEach((btn) => {
    btn.addEventListener("click", () => switchMode(btn.getAttribute("data-mode")));
  });

  renderQuickPhrases(snap.quickPhrases || []);

  // Recommendation banner
  const rec = snap.recommendation || {};
  const badgeMap = {
    balanced: { text: "均衡分工", cls: "badge-info" },
    "codex-first-thin-dispatch": { text: "偏向 Codex · 薄调度", cls: "badge-teal" },
    "gemini-primary-codex-review": { text: "偏向 Gemini 主写", cls: "badge-blue" },
    "gemini-primary-light-review": { text: "偏向 Gemini · Codex 轻量", cls: "badge-warn" },
    "gemini-fallback": { text: "Codex 满载 · 回退 Gemini", cls: "badge-danger" },
    "both-constrained": { text: "双边吃紧 · 建议轻载/等待", cls: "badge-danger" },
  };
  const b = badgeMap[rec.effectiveStrategy] || { text: rec.effectiveStrategy || "Balanced", cls: "badge-info" };
  el("rec-badge").textContent = b.text;
  el("rec-badge").className = `pill ${b.cls}`;
  el("rec-reason").textContent = rec.reason || "";
  el("rec-tier").textContent = rec.suggestedCodexTier ? `推荐 Codex 档位: ${rec.suggestedCodexTier}` : "";

  // Codex card
  const cx = snap.codex || {};
  el("codex-meta").textContent = cx.available
    ? `${(cx.planType || "plus").toUpperCase()} · ${cx.source || "local"}`
    : "未检测到会话快照";

  if (cx.available) {
    const p5 = cx.primary;
    const p7 = cx.secondary;
    const p5Sub = p5 ? (p5.expired ? "窗口已刷新（等待新会话采样）" : `${formatHours(p5.hoursUntilReset)}后刷新`) : "";
    const p7Sub = p7 ? (p7.expired ? "周窗口已刷新（等待新会话采样）" : `${formatHours(p7.hoursUntilReset)}后刷新`) : "";
    el("codex-body").innerHTML = `
      ${renderBarRow(
        "5 小时窗口",
        p5 ? p5.usedPercent : 0,
        p5 ? `剩 ${p5.remainingPercent}%` : "—",
        p5Sub
      )}
      ${renderBarRow(
        "7 天周额度",
        p7 ? p7.usedPercent : 0,
        p7 ? `剩 ${p7.remainingPercent}%` : "—",
        p7Sub
      )}
      <div class="footnote">来源: 本地 Codex 会话日志（实时快照 · ${cx.observedAt ? new Date(cx.observedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "—"}）</div>
    `;
  } else {
    el("codex-body").innerHTML = `<div class="empty-note">运行一次 Codex 后将自动读取本地 5h/7d 官方限额与重置时间。</div>`;
  }

  // Antigravity card
  const ag = snap.antigravity || {};
  const calLabel = {
    "usage-synced": "官方已对齐",
    "auto-calibrated": "自动校准",
    custom: "自定义",
  }[ag.calibrationSource] || "套餐基准";
  el("ag-meta").textContent = `${ag.planLabel || "Pro"} · ${calLabel}`;

  const w5 = ag.window5h || {};
  const w7 = ag.window7d || {};
  const topModels = (ag.topModels7d || [])
    .slice(0, 3)
    .map((m) => `<span class="chip">${escapeHtml(m.model)} (${m.calls})</span>`)
    .join("");

  const cgCalls = ag.pools?.claude_gpt?.window7d?.calls || 0;
  const cgSummary =
    cgCalls > 0
      ? `<div class="footnote">已按模型池独立统计（Claude/GPT 共享池近7日另计 ${cgCalls} 次，不干扰 Gemini 池判断）</div>`
      : "";

  el("ag-body").innerHTML = `
    ${renderBarRow(
      w5.anchored ? "Gemini 池 5h 窗口" : "Gemini 池 5h 滚动估算",
      w5.usedPercent ?? 0,
      `剩 ${w5.anchored ? "" : "~"}${w5.remainingPercent ?? 100}%`,
      w5.anchored
        ? `${formatHours(w5.hoursUntilNextRelease)}后刷新`
        : w5.calls ? `${w5.calls}次 · ${formatTokens(w5.weightedTokens)}加权 · ${formatHours(w5.hoursUntilNextRelease)}起释放` : "近5h无消耗"
    )}
    ${renderBarRow(
      w7.anchored ? "Gemini 池 7d 周额度" : "Gemini 池 7d 周负载估算",
      w7.usedPercent ?? 0,
      `剩 ${w7.anchored ? "" : "~"}${w7.remainingPercent ?? 100}%`,
      w7.anchored
        ? `${formatHours(w7.hoursUntilNextRelease)}后刷新`
        : w7.calls ? `${w7.calls}次 · ${formatTokens(w7.weightedTokens)} / ${formatTokens(w7.budgetWeightedTokens)}` : "近7d无消耗"
    )}
    ${ag.inRecentCooldown ? '<div class="warn-line">⚠ 刚检测到 Gemini 池限流，已自动拉高保护权重</div>' : ""}
    ${topModels ? `<div class="chips">${topModels}</div>` : ""}
    ${cgSummary}
    <div class="footnote">全自动追踪：本地 transcript.jsonl（${ag.scannedConversations || 0} 个近7日会话）+ Stop Hook 限流自校准</div>
  `;

  // Settings drawer state
  const planSelect = el("plan-select");
  if (planSelect && snap.settings?.antigravityPlan) {
    planSelect.value = snap.settings.antigravityPlan;
  }
}

function renderBarRow(title, usedPct, rightText, subText) {
  const pct = Math.max(0, Math.min(100, Number(usedPct) || 0));
  return `
    <div class="bar-row">
      <div class="bar-head">
        <span class="bar-label">${escapeHtml(title)}</span>
        <span class="bar-val">${escapeHtml(rightText)}</span>
      </div>
      <div class="bar-track">
        <div class="bar-fill ${barColorClass(pct)}" style="width:${pct}%"></div>
      </div>
      ${subText ? `<div class="bar-sub">${escapeHtml(subText)}</div>` : ""}
    </div>
  `;
}

function renderQuickPhrases(phrases) {
  const grid = el("phrases-grid");
  const disabled = busy ? "disabled" : "";
  grid.innerHTML = phrases.map((phrase) => {
    const attached = phrase.id === attachedPhraseId;
    const label = escapeHtml(phrase.label);
    return `
      <div class="phrase-pill ${attached ? "active" : ""}">
        <button type="button" class="phrase-attach" aria-pressed="${attached}" ${disabled}>
          <code>${escapeHtml(phrase.code)}</code><span>${label}</span>
        </button>
        ${phrase.builtin ? "" : `<button type="button" class="phrase-delete" aria-label="删除 ${label}" ${disabled}>×</button>`}
      </div>
    `;
  }).join("");
  grid.querySelectorAll(".phrase-pill").forEach((pill, index) => {
    const phrase = phrases[index];
    pill.querySelector(".phrase-attach").addEventListener("click", () => attachQuickPhrase(phrase));
    pill.querySelector(".phrase-delete")?.addEventListener("click", (event) => {
      event.stopPropagation();
      deleteQuickPhrase(phrase);
    });
  });

  el("phrase-preview").innerHTML = escapeHtml(previewPhrase?.text || "点击短语将自动附着到下一条对话输入并复制");
  const clearButton = el("clear-phrase-btn");
  clearButton.hidden = attachedPhraseId === null;
  clearButton.disabled = busy;
  el("toggle-add-phrase-btn").disabled = busy;
  for (const control of el("add-phrase-form").elements) control.disabled = busy;
}

function selectPhrasePreview() {
  const selection = window.getSelection();
  if (!selection) return;
  const range = document.createRange();
  range.selectNodeContents(el("phrase-preview"));
  selection.removeAllRanges();
  selection.addRange(range);
}

async function attachQuickPhrase(phrase) {
  if (busy) return;
  if (attachedPhraseId === phrase.id) {
    await clearQuickPhrase();
    return;
  }
  busy = true;
  render(currentSnapshot);
  let copied = false;
  let selectPreview = false;
  try {
    try {
      const write = navigator.clipboard?.writeText?.(phrase.text);
      if (write) {
        await write;
        copied = true;
      }
    } catch {
      // Clipboard access can be blocked by the host sandbox.
    }
    if (app.getHostCapabilities?.()?.updateModelContext) {
      await app.updateModelContext({ content: [{ type: "text", text: phrase.text }] });
      attachedPhraseId = phrase.id;
      previewPhrase = phrase;
      showToast(`已附着「${phrase.code} ${phrase.label}」到下条输入${copied ? "（已复制）" : ""}`);
    } else {
      previewPhrase = phrase;
      selectPreview = true;
      showToast(copied ? `已复制「${phrase.code}」（或从下方预览复制）` : `请从下方预览复制「${phrase.code}」`);
    }
  } catch (err) {
    if (attachedPhraseId === null) {
      previewPhrase = phrase;
      selectPreview = true;
    }
    showToast(`附着失败：${err?.message || err}`);
  } finally {
    busy = false;
    render(currentSnapshot);
    if (selectPreview) selectPhrasePreview();
  }
}

async function clearQuickPhraseContext() {
  if (app.getHostCapabilities?.()?.updateModelContext) {
    await app.updateModelContext({ content: [] });
  }
  attachedPhraseId = null;
  previewPhrase = null;
}

async function clearQuickPhrase() {
  if (busy || attachedPhraseId === null) return;
  busy = true;
  render(currentSnapshot);
  try {
    await clearQuickPhraseContext();
    showToast("已取消附着");
  } catch (err) {
    showToast(`取消附着失败：${err?.message || err}`);
  } finally {
    busy = false;
    render(currentSnapshot);
  }
}

function setAddPhraseFormOpen(open) {
  el("add-phrase-form").hidden = !open;
  el("toggle-add-phrase-btn").setAttribute("aria-expanded", String(open));
  if (open) el("phrase-code").focus();
}

async function addQuickPhrase() {
  if (busy) return;
  const code = el("phrase-code").value;
  const label = el("phrase-label").value;
  const text = el("phrase-text").value;
  busy = true;
  if (currentSnapshot) render(currentSnapshot);
  let nextSnap = currentSnapshot;
  try {
    const res = await app.callServerTool({
      name: "manage_quick_phrases",
      arguments: { action: "add", code, label, text },
    });
    if (res?.isError || !res?.structuredContent) {
      showToast(`保存失败：${res?.content?.[0]?.text || "未返回短语列表"}`);
      return;
    }
    nextSnap = res.structuredContent;
    el("add-phrase-form").reset();
    setAddPhraseFormOpen(false);
    showToast("已保存短语");
  } catch (err) {
    showToast(`保存失败：${err?.message || err}`);
  } finally {
    busy = false;
    if (nextSnap) render(nextSnap);
  }
}

async function deleteQuickPhrase(phrase) {
  if (busy) return;
  busy = true;
  if (currentSnapshot) render(currentSnapshot);
  let nextSnap = currentSnapshot;
  try {
    const res = await app.callServerTool({
      name: "manage_quick_phrases",
      arguments: { action: "delete", id: phrase.id },
    });
    if (res?.isError || !res?.structuredContent) {
      showToast(`删除失败：${res?.content?.[0]?.text || "未返回短语列表"}`);
      return;
    }
    nextSnap = res.structuredContent;
    if (attachedPhraseId === phrase.id) {
      await clearQuickPhraseContext();
    } else if (previewPhrase?.id === phrase.id) {
      previewPhrase = null;
    }
    showToast("已删除短语");
  } catch (err) {
    const message = nextSnap !== currentSnapshot ? "短语已删除，取消附着失败" : "删除失败";
    showToast(`${message}：${err?.message || err}`);
  } finally {
    busy = false;
    if (nextSnap) render(nextSnap);
  }
}

async function switchMode(mode) {
  if (!mode || busy) return;
  busy = true;
  render(currentSnapshot);
  try {
    const res = await app.callServerTool({
      name: "set_collab_mode",
      arguments: { mode },
    });
    if (res?.structuredContent) {
      render(res.structuredContent);
      showToast(`已切换为 ${mode}`);
      // Attach pending context pill on the user's next message if supported by this host surface
      const caps = app.getHostCapabilities?.() || {};
      if (caps.updateModelContext) {
        const rec = res.structuredContent.recommendation || {};
        const content = [{
          type: "text",
          text: `[codex-collab] Active collaboration mode switched to "${mode}" (effectiveStrategy=${rec.effectiveStrategy}, thinDispatch=${Boolean(rec.thinDispatch)}). Follow this mode immediately.`,
        }];
        if (attachedPhraseId && previewPhrase?.id === attachedPhraseId) {
          content.push({ type: "text", text: previewPhrase.text });
        }
        await app.updateModelContext({ content });
      }
    }
  } catch (err) {
    showToast(`切换失败: ${err?.message || err}`);
  } finally {
    busy = false;
    render(currentSnapshot);
  }
}

async function refreshSnapshot() {
  if (busy) return;
  busy = true;
  el("refresh-btn").disabled = true;
  if (currentSnapshot) render(currentSnapshot);
  let nextSnap = currentSnapshot;
  try {
    const res = await app.callServerTool({
      name: "get_collab_status",
      arguments: {},
    });
    if (res?.structuredContent) {
      nextSnap = res.structuredContent;
      showToast("额度状态已刷新");
    } else if (!nextSnap) {
      const msg = res?.content?.[0]?.text || "未返回结构化状态数据";
      el("rec-badge").textContent = "加载异常";
      el("rec-badge").className = "pill badge-danger";
      el("rec-reason").textContent = msg;
    }
  } catch (err) {
    const msg = `刷新失败: ${err?.message || err}`;
    showToast(msg);
    if (!nextSnap) {
      el("rec-badge").textContent = "读取失败";
      el("rec-badge").className = "pill badge-danger";
      el("rec-reason").textContent = msg;
    }
  } finally {
    busy = false;
    el("refresh-btn").disabled = false;
    if (nextSnap) render(nextSnap);
  }
}

async function saveSettings(resetCalibration = false) {
  if (busy) return;
  // Read dropdown value BEFORE render(currentSnapshot) can overwrite it with the previous plan!
  const plan = el("plan-select").value;
  busy = true;
  if (currentSnapshot) render(currentSnapshot);
  let nextSnap = currentSnapshot;
  try {
    const res = await app.callServerTool({
      name: "update_quota_settings",
      arguments: {
        antigravityPlan: plan,
        resetCalibration,
      },
    });
    if (res?.structuredContent) {
      nextSnap = res.structuredContent;
      showToast(resetCalibration ? "已重置自校准上限" : "套餐基准已更新");
    }
  } catch (err) {
    showToast(`保存失败: ${err?.message || err}`);
  } finally {
    busy = false;
    if (nextSnap) render(nextSnap);
  }
}

async function syncUsage() {
  if (busy) return;
  const usage = {};
  const inputs = [];
  for (const window of ["5h", "7d"]) {
    const remainingInput = el(`sync-rem-${window}`);
    const resetInput = el(`sync-reset-${window}`);
    inputs.push(remainingInput, resetInput);
    const remaining = remainingInput.value.trim();
    const reset = resetInput.value.trim();
    if (remainingInput.validity.badInput || (remaining && !remainingInput.validity.valid)) {
      showToast(`${window} 剩余百分比须在 0 至 100 之间`);
      return;
    }
    if (Boolean(remaining) !== Boolean(reset)) {
      showToast(`请同时填写 ${window} 的剩余百分比和距刷新时间`);
      return;
    }
    if (remaining) {
      usage[`rem${window}Percent`] = Number(remaining);
      usage[`reset${window}`] = reset;
    }
  }
  if (Object.keys(usage).length === 0) {
    showToast("请至少填写一个窗口");
    return;
  }

  const controls = [...inputs, el("sync-usage-btn")];
  busy = true;
  for (const control of controls) control.disabled = true;
  if (currentSnapshot) render(currentSnapshot);
  let nextSnap = currentSnapshot;
  try {
    const res = await app.callServerTool({
      name: "update_quota_settings",
      arguments: { syncUsage: usage },
    });
    if (res?.isError || !res?.structuredContent) {
      showToast(`对齐失败：${res?.content?.[0]?.text || "未返回额度状态"}`);
      return;
    }
    nextSnap = res.structuredContent;
    for (const input of inputs) input.value = "";
    showToast("已对齐官方 Usage");
  } catch (err) {
    showToast(`对齐失败：${err?.message || err}`);
  } finally {
    busy = false;
    for (const control of controls) control.disabled = false;
    if (nextSnap) render(nextSnap);
  }
}

function wireStaticControls() {
  el("refresh-btn").addEventListener("click", refreshSnapshot);
  el("clear-phrase-btn").addEventListener("click", clearQuickPhrase);
  el("toggle-add-phrase-btn").addEventListener("click", () => {
    setAddPhraseFormOpen(el("add-phrase-form").hidden);
  });
  el("add-phrase-form").addEventListener("submit", (event) => {
    event.preventDefault();
    addQuickPhrase();
  });
  el("settings-btn").addEventListener("click", () => {
    settingsOpen = !settingsOpen;
    el("settings-drawer").classList.toggle("open", settingsOpen);
  });
  el("plan-select").addEventListener("change", () => saveSettings(false));
  el("sync-usage-btn").addEventListener("click", syncUsage);
  el("reset-cal-btn").addEventListener("click", () => saveSettings(true));
}

// Register handlers BEFORE connect() per MCP Apps lifecycle rules
app.ontoolresult = (result) => {
  if (result?.structuredContent) {
    render(result.structuredContent);
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function boot() {
  wireStaticControls();
  await app.connect();
  const ctx = app.getHostContext?.();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  // Ensure initial state renders even if host launched view without pre-delivered tool result
  if (!currentSnapshot) {
    await refreshSnapshot();
  }
}

window.addEventListener("error", (ev) => {
  if (!currentSnapshot && el("rec-reason")) {
    el("rec-badge").textContent = "脚本错误";
    el("rec-badge").className = "pill badge-danger";
    el("rec-reason").textContent = `运行时错误: ${ev?.message || "unknown"}`;
  }
});

window.addEventListener("unhandledrejection", (ev) => {
  if (!currentSnapshot && el("rec-reason")) {
    el("rec-badge").textContent = "脚本错误";
    el("rec-badge").className = "pill badge-danger";
    el("rec-reason").textContent = `未捕获异常: ${ev?.reason?.message || ev?.reason || "unknown"}`;
  }
});

boot().catch((err) => {
  el("rec-badge").textContent = "初始化失败";
  el("rec-badge").className = "pill badge-danger";
  el("rec-reason").textContent = `初始化失败: ${err?.message || err}`;
});
