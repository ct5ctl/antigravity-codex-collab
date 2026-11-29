import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

const MODES = [
  { id: "balanced", label: "均衡模式", desc: "按任务复杂度和质量要求分工" },
  { id: "codex-first", label: "省反重力", desc: "Codex 主做中大型任务，Gemini 派单" },
  { id: "quota-auto", label: "智能均衡", desc: "按双方 5h 与 7d 额度动态分工" },
];

const ROUTING_BADGES = {
  balanced: ["均衡分工", "badge-info"],
  "codex-first-thin-dispatch": ["Codex 优先", "badge-teal"],
  "gemini-primary-codex-review": ["Gemini 主写 · Codex 审查", "badge-info"],
  "gemini-primary-light-review": ["Gemini 主写 · Codex 轻量检查", "badge-warn"],
  "gemini-fallback": ["Codex 额度吃紧 · 暂用 Gemini", "badge-danger"],
  "both-constrained": ["双方额度吃紧", "badge-danger"],
};

let currentSnapshot = null;
let busy = false;
let toastTimer = null;
let modeNoticePending = false;
let attachedPhraseId = null;
let attachmentKey = null;
let attachmentSequence = 0;
let previewPhrase = null;
let manageOpen = false;
let editingPhraseId = null;
let confirmingDeleteId = null;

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
  if (!Number.isFinite(hours) || hours <= 0) return null;
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))}分钟`;
  if (hours < 24) return `${hours.toFixed(1)}小时`;
  const total = Math.round(hours);
  const days = Math.floor(total / 24);
  const remainder = total % 24;
  return remainder ? `${days}天${remainder}小时` : `${days}天`;
}

function formatReset(hours) {
  const duration = formatHours(hours);
  return duration ? `${duration}后刷新` : "即将刷新";
}

function formatTokens(n) {
  const num = Number(n) || 0;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(0)}K`;
  return String(num);
}

function showToast(msg) {
  const toast = el("toast");
  toast.textContent = msg;
  toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("show"), 2400);
}

function render(snap) {
  if (!snap) return;
  currentSnapshot = snap;

  const modesGrid = el("modes-grid");
  modesGrid.innerHTML = MODES.map(({ id, label }) => `
    <button type="button" class="mode-tab" data-mode="${id}" aria-pressed="${snap.mode === id}" ${busy ? "disabled" : ""}>${label}</button>
  `).join("");
  modesGrid.querySelectorAll(".mode-tab").forEach((button) => {
    button.addEventListener("click", () => switchMode(button.dataset.mode));
  });
  el("mode-desc").textContent = MODES.find(({ id }) => id === snap.mode)?.desc || "";

  const rec = snap.recommendation || {};
  const [badgeText, badgeClass] = ROUTING_BADGES[rec.effectiveStrategy] || ROUTING_BADGES.balanced;
  el("rec-badge").textContent = badgeText;
  el("rec-badge").className = `pill ${badgeClass}`;
  el("rec-reason").textContent = rec.reasonZh || "";
  el("rec-tier").textContent = rec.suggestedCodexTierZh ? `Codex 档位建议 · ${rec.suggestedCodexTierZh}` : "";

  renderQuickPhrases(snap.quickPhrases || []);
  renderQuotas(snap.codex || {}, snap.antigravity || {});

  const planSelect = el("plan-select");
  if (snap.settings?.antigravityPlan) planSelect.value = snap.settings.antigravityPlan;
  for (const id of ["refresh-btn", "plan-select", "reset-cal-btn", "sync-usage-btn"]) {
    el(id).disabled = busy;
  }
}

function renderQuotas(cx, ag) {
  el("codex-meta").textContent = cx.available ? (cx.planType || "plus").toUpperCase() : "等待采样";
  el("codex-details").hidden = !cx.available;
  if (cx.available) {
    el("codex-body").innerHTML = renderCodexWindow("5h", cx.primary) + renderCodexWindow("7d", cx.secondary);
    const source = { local: "本地", windows: "Windows", wsl2: "WSL2" }[cx.source] || "本地";
    const time = cx.observedAt
      ? new Date(cx.observedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
      : "";
    el("codex-source").textContent = `${source} Codex 会话日志${time ? ` · 采样于 ${time}` : ""}`;
  } else {
    el("codex-body").innerHTML = '<p class="empty-note">调用 Codex 后读取 5h 与 7d 额度。</p>';
  }
  renderWeeklyCalls(cx.weeklyCalls);

  const calibration = {
    "usage-synced": "官方已对齐",
    "auto-calibrated": "自动校准",
    custom: "自定义",
  }[ag.calibrationSource] || "套餐基准";
  el("ag-meta").textContent = `${ag.planLabel || "Pro"} · ${calibration}`;
  el("ag-body").innerHTML = `
    ${renderGeminiWindow("5h", ag.window5h)}
    ${renderGeminiWindow("7d", ag.window7d)}
    ${ag.inRecentCooldown ? '<p class="warn-line">近期检测到 Gemini 限流，已提高保护权重。</p>' : ""}
  `;

  const models = (ag.topModels7d || []).map(({ model, calls }) =>
    `<span class="chip">${escapeHtml(model)} · ${escapeHtml(calls)} 次</span>`
  ).join("");
  const sharedCalls = ag.pools?.claude_gpt?.window7d?.calls || 0;
  el("ag-details").hidden = false;
  el("ag-breakdown").innerHTML = `
    ${models ? `<div class="chips">${models}</div>` : "<p>近 7 天未记录模型调用。</p>"}
    ${sharedCalls ? `<p>Claude/GPT 共享池单独统计，近 7 天 ${escapeHtml(sharedCalls)} 次调用。</p>` : ""}
    <p>近 7 天扫描 ${escapeHtml(ag.scannedConversations || 0)} 个本地会话日志（transcript.jsonl），按 Stop Hook 限流记录校准。</p>
  `;
}

function renderWeeklyCalls(weekly) {
  el("codex-weekly-summary").textContent = weekly?.available
    ? `模型明细（本周期 ${weekly.total} 次）`
    : "模型明细（等待周窗口采样）";
  const breakdown = el("codex-weekly-breakdown");
  if (!weekly?.available) {
    breakdown.innerHTML = "<p>调用 Codex 后读取周窗口。</p>";
    return;
  }
  if (weekly.total === 0) {
    breakdown.innerHTML = weekly.resetReason
      ? "<p>周额度已刷新，本周期调用次数已归零</p>"
      : "<p>本周期暂无派单记录。</p>";
    return;
  }
  breakdown.innerHTML = weekly.byModel.map(({ model, total, standard, fast, unknownTier }) => {
    const tiers = [
      standard > 0 && `标准 ${standard}`,
      fast > 0 && `极速 ${fast}`,
      unknownTier > 0 && `档位未知 ${unknownTier}`,
    ].filter(Boolean).join(" / ");
    const label = model === "default" ? "默认模型" : model;
    return `<p>${escapeHtml(label)} · ${escapeHtml(total)} 次（${escapeHtml(tiers)}）</p>`;
  }).join("");
}

function renderCodexWindow(title, window) {
  if (!window) return renderBarRow(title, null, "", "等待采样");
  if (window.expired) return renderBarRow(title, null, "", "窗口已刷新，等待下次调用采样");
  return renderBarRow(title, window.remainingPercent, `剩 ${window.remainingPercent}%`, formatReset(window.hoursUntilReset));
}

function renderGeminiWindow(title, window) {
  if (!window) return renderBarRow(title, null, "", "等待采样");
  if (window.anchored) {
    return renderBarRow(`Gemini ${title}`, window.remainingPercent, `剩 ${window.remainingPercent}%`,
      formatReset(window.hoursUntilNextRelease));
  }
  const duration = formatHours(window.hoursUntilNextRelease);
  const usage = window.calls
    ? `${window.calls} 次 · ${formatTokens(window.weightedTokens)} 加权${title === "5h" && duration ? ` · ${duration}后开始释放` : ""}`
    : "窗口内暂无消耗";
  return renderBarRow(`Gemini ${title} 估算`, window.remainingPercent, `约剩 ${window.remainingPercent}%`, usage);
}

function renderBarRow(title, remainingPct, rightText, subText) {
  const pct = Math.max(0, Math.min(100, remainingPct ?? 0));
  const color = pct <= 15 ? "bar-danger" : pct <= 35 ? "bar-warn" : "bar-ok";
  return `
    <div class="bar-row">
      <div class="bar-head">
        <span class="bar-label">${escapeHtml(title)}</span>
        ${rightText ? `<span class="bar-val">${escapeHtml(rightText)}</span>` : ""}
      </div>
      ${remainingPct == null ? "" : `<div class="bar-track" aria-hidden="true"><div class="bar-fill ${color}" style="width:${pct}%"></div></div>`}
      <p class="bar-sub">${escapeHtml(subText)}</p>
    </div>
  `;
}

function phraseLabel({ code, label }) {
  return `${code ? `<span class="phrase-code">${escapeHtml(code)}</span>` : ""}<span>${escapeHtml(label)}</span>`;
}

function renderQuickPhrases(phrases) {
  const grid = el("phrases-grid");
  grid.innerHTML = phrases.map((phrase) => `
    <button type="button" class="phrase-pill" data-phrase-id="${escapeHtml(phrase.id)}"
      aria-pressed="${phrase.id === previewPhrase?.id}" ${busy ? "disabled" : ""}>${phraseLabel(phrase)}</button>
  `).join("");
  grid.querySelectorAll(".phrase-pill").forEach((button, index) => {
    button.addEventListener("click", () => attachQuickPhrase(phrases[index]));
  });

  const hint = el("phrase-hint");
  hint.hidden = Boolean(previewPhrase);
  hint.textContent = canAttachPhrase() ? "点击短语，随下一条消息发送。" : "点击短语预览，再复制到对话。";
  el("phrase-preview-box").hidden = !previewPhrase;
  el("phrase-preview-status").textContent = attachedPhraseId
    ? "已附着到下条输入（单次生效，不改全局模式）"
    : "短语预览";
  el("phrase-preview").textContent = previewPhrase?.text || "";
  el("clear-phrase-btn").hidden = !attachedPhraseId;
  for (const id of ["clear-phrase-btn", "copy-phrase-btn", "cancel-preview-btn", "toggle-add-phrase-btn"]) {
    el(id).disabled = busy;
  }
  for (const control of el("add-phrase-form").elements) control.disabled = busy;

  renderManageDrawer(phrases.filter(({ builtin }) => !builtin));
}

function renderManageDrawer(phrases) {
  const toggle = el("toggle-manage-phrases-btn");
  const drawer = el("manage-phrases-drawer");
  if (phrases.length === 0) manageOpen = false;
  toggle.hidden = phrases.length === 0;
  toggle.disabled = busy;
  toggle.setAttribute("aria-expanded", String(manageOpen));
  drawer.hidden = !manageOpen;
  if (!manageOpen) return;

  const list = el("manage-phrases-list");
  const disabled = busy ? "disabled" : "";
  list.innerHTML = phrases.map((phrase) => `
    <li class="manage-row" data-phrase-id="${escapeHtml(phrase.id)}">
      <span class="manage-label">${phraseLabel(phrase)}</span>
      <div class="actions">
        ${phrase.id === confirmingDeleteId ? `
          <button type="button" class="icon-btn danger-btn" data-action="confirm" aria-label="确认删除 ${escapeHtml(phrase.label)}" ${disabled}>确认删除</button>
          <button type="button" class="icon-btn" data-action="cancel" ${disabled}>取消</button>
        ` : `
          <button type="button" class="icon-btn" data-action="edit" aria-label="编辑 ${escapeHtml(phrase.label)}" ${disabled}>编辑</button>
          <button type="button" class="icon-btn" data-action="delete" aria-label="删除 ${escapeHtml(phrase.label)}" ${disabled}>删除</button>
        `}
      </div>
    </li>
  `).join("");
  list.querySelectorAll(".manage-row").forEach((row, index) => {
    const phrase = phrases[index];
    row.querySelector('[data-action="edit"]')?.addEventListener("click", () => openPhraseForm(phrase));
    row.querySelector('[data-action="delete"]')?.addEventListener("click", () => {
      confirmingDeleteId = phrase.id;
      renderManageDrawer(phrases);
      findManageAction(phrase.id, "confirm")?.focus();
    });
    row.querySelector('[data-action="confirm"]')?.addEventListener("click", () => deleteQuickPhrase(phrase));
    row.querySelector('[data-action="cancel"]')?.addEventListener("click", () => {
      confirmingDeleteId = null;
      renderManageDrawer(phrases);
      findManageAction(phrase.id, "delete")?.focus();
    });
  });
}

function findManageAction(id, action) {
  if (!manageOpen) return null;
  const row = Array.from(el("manage-phrases-list").children).find((item) => item.dataset.phraseId === id);
  return row?.querySelector(`[data-action="${action}"]`);
}

function canAttachPhrase() {
  return typeof app.updateModelContext === "function" && Boolean(app.getHostCapabilities?.()?.updateModelContext);
}

async function syncHostContext(snapshot = currentSnapshot) {
  if (!canAttachPhrase()) return;
  const { mode, recommendation } = snapshot;
  const content = [];
  if (modeNoticePending) {
    content.push({
      type: "text",
      text: `[codex-collab] 已保存全局协作模式 ${mode}（${recommendation?.effectiveStrategy || mode}，thinDispatch=${Boolean(recommendation?.thinDispatch)}）。这是后续消息的默认模式。`,
    });
  }
  if (attachedPhraseId && previewPhrase?.id === attachedPhraseId) {
    content.push({
      type: "text",
      text: `[codex-collab] 用户为下一条消息附着了单次短语（附着编号 ${attachmentKey}）。仅在收到该编号后的第一条用户消息中应用。若短语与已保存的全局模式 ${mode} 冲突，本次以短语为准。保持全局模式不变，后续消息恢复按全局模式处理。即使宿主再次提供同一附着编号，也不要重复应用。
${previewPhrase.text}`,
    });
  }
  await app.updateModelContext({ content });
}

function selectPhrasePreview() {
  const selection = window.getSelection();
  if (!selection) return;
  const preview = el("phrase-preview");
  preview.focus();
  const range = document.createRange();
  range.selectNodeContents(preview);
  selection.removeAllRanges();
  selection.addRange(range);
}

async function attachQuickPhrase(phrase) {
  if (busy) return;
  if (!canAttachPhrase()) {
    previewPhrase = phrase;
    renderQuickPhrases(currentSnapshot.quickPhrases);
    selectPhrasePreview();
    return;
  }

  const previous = { id: attachedPhraseId, key: attachmentKey, phrase: previewPhrase };
  busy = true;
  attachedPhraseId = phrase.id;
  attachmentKey = `${Date.now().toString(36)}-${++attachmentSequence}`;
  previewPhrase = phrase;
  try {
    renderQuickPhrases(currentSnapshot.quickPhrases);
    await syncHostContext();
  } catch (err) {
    attachedPhraseId = previous.id;
    attachmentKey = previous.key;
    previewPhrase = previous.id ? previous.phrase : phrase;
    showToast(`附着失败：${err?.message || err}`);
  } finally {
    busy = false;
    renderQuickPhrases(currentSnapshot.quickPhrases);
    if (attachedPhraseId === null) {
      selectPhrasePreview();
    } else {
      Array.from(el("phrases-grid").children).find((button) => button.dataset.phraseId === phrase.id)?.focus();
    }
  }
}

async function copyQuickPhrase() {
  if (!previewPhrase || busy) return;
  try {
    await navigator.clipboard.writeText(previewPhrase.text);
    showToast("已复制短语");
  } catch {
    selectPhrasePreview();
    showToast("请手动复制已选中的短语");
  }
}

async function clearQuickPhrase() {
  if (busy || !previewPhrase) return;
  const previous = { id: attachedPhraseId, key: attachmentKey, phrase: previewPhrase };
  busy = true;
  attachedPhraseId = null;
  attachmentKey = null;
  previewPhrase = null;
  try {
    if (previous.id) await syncHostContext();
  } catch (err) {
    attachedPhraseId = previous.id;
    attachmentKey = previous.key;
    previewPhrase = previous.phrase;
    showToast(`取消附着失败：${err?.message || err}`);
  } finally {
    busy = false;
    renderQuickPhrases(currentSnapshot.quickPhrases);
    Array.from(el("phrases-grid").children).find((button) => button.dataset.phraseId === previous.phrase.id)?.focus();
  }
}

function setPhraseFormError(message = "") {
  const error = el("phrase-form-error");
  error.textContent = message;
  error.hidden = !message;
}

function openPhraseForm(phrase) {
  editingPhraseId = phrase?.id || null;
  el("phrase-label").value = phrase?.label || "";
  el("phrase-text").value = phrase?.text || "";
  el("phrase-code").value = phrase?.code || "";
  el("save-phrase-btn").textContent = phrase ? "保存修改" : "保存短语";
  el("add-phrase-form").hidden = false;
  el("toggle-add-phrase-btn").setAttribute("aria-expanded", String(!phrase));
  setPhraseFormError();
  el("phrase-label").focus();
}

function closePhraseForm() {
  editingPhraseId = null;
  el("add-phrase-form").hidden = true;
  el("toggle-add-phrase-btn").setAttribute("aria-expanded", "false");
  setPhraseFormError();
}

async function saveQuickPhrase() {
  if (busy) return;
  const label = el("phrase-label").value;
  const text = el("phrase-text").value;
  const code = el("phrase-code").value;
  const id = editingPhraseId;
  const args = id ? { action: "update", id, code, label, text } : { action: "add", code, label, text };
  let nextSnap = currentSnapshot;
  let saved = false;
  busy = true;
  try {
    render(currentSnapshot);
    setPhraseFormError();
    const res = await app.callServerTool({ name: "manage_quick_phrases", arguments: args });
    if (res?.isError || !res?.structuredContent) {
      setPhraseFormError(res?.content?.[0]?.text || "保存失败，请重试。");
      return;
    }
    nextSnap = res.structuredContent;
    saved = true;
    closePhraseForm();
    if (id && previewPhrase?.id === id) {
      previewPhrase = nextSnap.quickPhrases.find((phrase) => phrase.id === id);
      if (attachedPhraseId === id) await syncHostContext(nextSnap);
    }
    showToast(id ? "已保存修改" : "已保存短语");
  } catch (err) {
    if (saved) {
      showToast(`修改已保存，附着同步失败：${err?.message || err}`);
    } else {
      setPhraseFormError(`保存失败：${err?.message || err}`);
    }
  } finally {
    busy = false;
    render(nextSnap);
    const focusTarget = saved
      ? (findManageAction(id, "edit") || el("toggle-add-phrase-btn"))
      : el("save-phrase-btn");
    focusTarget.focus();
  }
}

async function deleteQuickPhrase(phrase) {
  if (busy || confirmingDeleteId !== phrase.id) return;
  let nextSnap = currentSnapshot;
  let deleted = false;
  busy = true;
  try {
    render(currentSnapshot);
    const res = await app.callServerTool({
      name: "manage_quick_phrases",
      arguments: { action: "delete", id: phrase.id },
    });
    if (res?.isError || !res?.structuredContent) {
      showToast(`删除失败：${res?.content?.[0]?.text || "请重试"}`);
      return;
    }
    nextSnap = res.structuredContent;
    deleted = true;
    confirmingDeleteId = null;
    const wasAttached = attachedPhraseId === phrase.id;
    if (previewPhrase?.id === phrase.id) previewPhrase = null;
    if (wasAttached) {
      attachedPhraseId = null;
      attachmentKey = null;
      await syncHostContext(nextSnap);
    }
    showToast("已删除短语");
  } catch (err) {
    const message = deleted ? "短语已删除，取消附着失败" : "删除失败";
    showToast(`${message}：${err?.message || err}`);
  } finally {
    busy = false;
    if (deleted && editingPhraseId === phrase.id) closePhraseForm();
    render(nextSnap);
    const toggle = el("toggle-manage-phrases-btn");
    (findManageAction(phrase.id, "confirm") || (toggle.hidden ? el("toggle-add-phrase-btn") : toggle)).focus();
  }
}

async function switchMode(mode) {
  if (!mode || mode === currentSnapshot?.mode || busy) return;
  let nextSnap = currentSnapshot;
  let saved = false;
  busy = true;
  try {
    render(currentSnapshot);
    const res = await app.callServerTool({ name: "set_collab_mode", arguments: { mode } });
    if (res?.isError || !res?.structuredContent) {
      showToast(`切换失败：${res?.content?.[0]?.text || "请重试"}`);
      return;
    }
    nextSnap = res.structuredContent;
    saved = true;
    modeNoticePending = true;
    await syncHostContext(nextSnap);
    showToast(`已切换为「${MODES.find(({ id }) => id === mode)?.label}」`);
  } catch (err) {
    const message = saved ? "模式已保存，对话同步失败" : "切换失败";
    showToast(`${message}：${err?.message || err}`);
  } finally {
    busy = false;
    render(nextSnap);
    el("modes-grid").querySelector(`[data-mode="${mode}"]`)?.focus();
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
    if (!res?.isError && res?.structuredContent) {
      nextSnap = res.structuredContent;
      showToast("额度状态已刷新");
    } else {
      const msg = res?.content?.[0]?.text || "未返回结构化状态数据";
      showToast(`刷新失败：${msg}`);
      if (!nextSnap) {
        el("rec-badge").textContent = "加载异常";
        el("rec-badge").className = "pill badge-danger";
        el("rec-reason").textContent = msg;
      }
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
    if (res?.isError || !res?.structuredContent) {
      showToast(`保存失败：${res?.content?.[0]?.text || "未返回额度状态"}`);
      return;
    }
    nextSnap = res.structuredContent;
    showToast(resetCalibration ? "已重置校准与官方对齐" : "套餐基准已更新");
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
  el("copy-phrase-btn").addEventListener("click", copyQuickPhrase);
  el("cancel-preview-btn").addEventListener("click", clearQuickPhrase);
  el("toggle-manage-phrases-btn").addEventListener("click", () => {
    manageOpen = !manageOpen;
    confirmingDeleteId = null;
    if (!manageOpen && editingPhraseId) closePhraseForm();
    renderManageDrawer(currentSnapshot.quickPhrases.filter(({ builtin }) => !builtin));
  });
  el("toggle-add-phrase-btn").addEventListener("click", () => {
    if (el("add-phrase-form").hidden || editingPhraseId) {
      openPhraseForm();
    } else {
      closePhraseForm();
    }
  });
  el("cancel-phrase-form-btn").addEventListener("click", () => {
    const id = editingPhraseId;
    closePhraseForm();
    (findManageAction(id, "edit") || el("toggle-add-phrase-btn")).focus();
  });
  el("add-phrase-form").addEventListener("submit", (event) => {
    event.preventDefault();
    saveQuickPhrase();
  });
  el("settings-btn").addEventListener("click", (event) => {
    const drawer = el("settings-drawer");
    drawer.hidden = !drawer.hidden;
    event.currentTarget.setAttribute("aria-expanded", String(!drawer.hidden));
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
