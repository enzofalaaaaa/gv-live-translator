(function () {
  "use strict";

  const CHANNEL = "__gv_live_translator__";
  const RELAY_SOURCE = "__gv_hud_relay__";
  const CTRL_RELAY = "__gv_ctrl_relay__";
  const IS_TOP = window === window.top;
  const TARGET_ORIGIN = window.location.origin;
  const HANGUP_AUTO_STOP_DELAY_MS = 2500;
  const BUBBLE_PAUSE_SPLIT_MS = 4000;
  const BUBBLE_SOFT_CHAR_LIMIT = 180;

  let port = null;
  let isActive = false;
  let keepaliveTimer = null;
  let settings = {
    outboundMode: "auto",
    inboundEnabled: true,
    outboundEnabled: true,
    playInboundAudio: false,
    localMonitor: false,
  };

  function postToPage(type, data = {}) {
    window.postMessage({ channel: CHANNEL, from: "bridge", type, ...data }, TARGET_ORIGIN);
  }

  function startKeepalive() {
    if (!IS_TOP) return;
    stopKeepalive();
    keepaliveTimer = setInterval(() => {
      if (isActive && port) {
        try {
          port.postMessage({ cmd: "ping" });
        } catch {
          // Ignore; onDisconnect will clean up
        }
      }
    }, 20000);
  }

  function stopKeepalive() {
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
  }

  function broadcastControlToFrames(msg) {
    if (!IS_TOP) return;
    for (let i = 0; i < window.frames.length; i++) {
      try {
        window.frames[i].postMessage({ source: CTRL_RELAY, ...msg }, "https://voice.google.com");
      } catch {
        // Ignore cross-origin frame
      }
    }
  }

  function relayToTop(payload) {
    if (IS_TOP) {
      handleHudEvent(payload);
    } else {
      window.top.postMessage({ source: RELAY_SOURCE, ...payload }, "https://voice.google.com");
    }
  }

  function ensurePort() {
    if (port) return port;
    port = chrome.runtime.connect({ name: "gv-translator" });

    port.onMessage.addListener((msg) => {
      if (msg.event === "data") {
        if (msg.direction === "outbound" && Array.isArray(msg.audioChunks)) {
          for (const chunk of msg.audioChunks) {
            postToPage("playTts", {
              data: chunk.data,
              localMonitor: IS_TOP && settings.localMonitor,
            });
          }
        }
        if (IS_TOP && msg.direction === "inbound" && settings.playInboundAudio && Array.isArray(msg.audioChunks)) {
          for (const chunk of msg.audioChunks) {
            postToPage("playInboundMonitor", { data: chunk.data });
          }
        }
        if (msg.direction === "outbound" && msg.interrupted) {
          postToPage("interruptTts");
        }
        if (IS_TOP && msg.direction === "inbound" && msg.interrupted) {
          postToPage("interruptInbound");
        }
      }
      if (IS_TOP) {
        handleHudEvent({ kind: "bg", msg });
      }
    });

    port.onDisconnect.addListener(() => {
      port = null;
      if (isActive) {
        isActive = false;
        stopKeepalive();
        clearHangupStopTimer();
        hadRemoteTrackInSession = false;
        resetPttUi();
        postToPage("setState", { active: false });
        if (IS_TOP) {
          broadcastControlToFrames({ type: "setState", active: false });
          statusMap.inbound = "idle";
          statusMap.outbound = "idle";
          updateHudButtons();
          updateConnectionDot();
          handleHudEvent({
            kind: "statusNote",
            text: "后台连接已断开，请重新点击开始同传。",
          });
        }
      }
    });

    return port;
  }

  // Receive audio chunks and hook events from page_hook.js in this frame
  window.addEventListener("message", (event) => {
    if (
      event.source !== window ||
      event.origin !== TARGET_ORIGIN ||
      !event.data ||
      event.data.channel !== CHANNEL ||
      event.data.from !== "page"
    ) {
      return;
    }
    const msg = event.data;

    if (msg.type === "audioChunk") {
      if (isActive && port) {
        port.postMessage({
          cmd: "audio",
          direction: msg.direction,
          data: msg.data,
        });
      }
      return;
    }

    if (msg.type === "streamEnd") {
      if (isActive && port) {
        port.postMessage({
          cmd: "streamEnd",
          direction: msg.direction,
        });
      }
      return;
    }

    relayToTop({ kind: "page", msg });
  });

  // Top frame UI + cross-frame relay
  let ui = null;
  let manualStopForCall = false;
  let hadRemoteTrackInSession = false;
  let hangupStopTimer = null;
  let emptyHintEl = null;
  let pttPressed = false;
  let pttPressedByKey = false;
  const activeRows = {
    inbound: null,
    outbound: null,
  };
  const statusMap = {
    inbound: "idle",
    outbound: "idle",
  };

  function clearHangupStopTimer() {
    if (hangupStopTimer) {
      clearTimeout(hangupStopTimer);
      hangupStopTimer = null;
    }
  }

  function resetPttUi() {
    pttPressed = false;
    pttPressedByKey = false;
    if (ui?.pttBtn) {
      ui.pttBtn.classList.remove("pressed");
      ui.pttBtn.textContent = "按住这里或按住空格键说中文（松开发送英语）";
    }
  }

  function isEditableElement(el) {
    if (!el) return false;
    const tag = el.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
    return Boolean(el.isContentEditable);
  }

  function startTranslation() {
    clearHangupStopTimer();
    chrome.storage.local.get(
      {
        apiKey: "",
        outboundMode: "auto",
        inboundEnabled: true,
        outboundEnabled: true,
        playInboundAudio: false,
      },
      (stored) => {
        if (!stored.apiKey || !stored.apiKey.trim()) {
          setStatusNote("请先点右上角“⚙ 设置”填写 Gemini API Key。");
          chrome.runtime.sendMessage({ type: "openOptions" });
          return;
        }
        settings.outboundMode = stored.outboundMode || "auto";
        settings.inboundEnabled = stored.inboundEnabled !== false;
        settings.outboundEnabled = stored.outboundEnabled !== false;
        settings.playInboundAudio = Boolean(stored.playInboundAudio);

        isActive = true;
        const p = ensurePort();
        p.postMessage({
          cmd: "start",
          inbound: settings.inboundEnabled,
          outbound: settings.outboundEnabled,
        });
        startKeepalive();

        syncPageState();
        updateHudButtons();
        setStatusNote("");
      }
    );
  }

  function stopTranslation(manual = true) {
    clearHangupStopTimer();
    if (manual) manualStopForCall = true;
    isActive = false;
    hadRemoteTrackInSession = false;
    stopKeepalive();
    resetPttUi();
    if (port) {
      port.postMessage({ cmd: "stop" });
    }
    postToPage("setState", { active: false });
    broadcastControlToFrames({ type: "setState", active: false });
    statusMap.inbound = "idle";
    statusMap.outbound = "idle";
    updateHudButtons();
    updateConnectionDot();
  }

  function syncPageState() {
    const statePayload = {
      active: isActive,
      inboundEnabled: settings.inboundEnabled,
      outboundEnabled: settings.outboundEnabled,
      outboundMode: settings.outboundMode,
    };
    postToPage("setState", statePayload);
    broadcastControlToFrames({ type: "setState", ...statePayload, localMonitor: settings.localMonitor });
  }

  function setStatusNote(text) {
    if (ui?.noteEl) {
      ui.noteEl.textContent = text || "";
    }
  }

  function updateConnectionDot() {
    if (!ui) return;
    const states = [statusMap.inbound, statusMap.outbound];
    ui.dotEl.className = "gv-dot";
    if (states.includes("error")) {
      ui.dotEl.classList.add("error");
      ui.titleTextEl.textContent = "GV 同传 · 出错";
    } else if (states.includes("connecting") || states.includes("reconnecting")) {
      ui.dotEl.classList.add("connecting");
      ui.titleTextEl.textContent = "GV 同传 · 连接中";
    } else if (states.includes("connected")) {
      ui.dotEl.classList.add("connected");
      ui.titleTextEl.textContent = "GV 同传 · 运行中";
    } else if (states.includes("standby")) {
      ui.dotEl.classList.add("standby");
      ui.titleTextEl.textContent = "GV 同传 · 待机中";
    } else {
      ui.titleTextEl.textContent = "GV 同传助手";
    }
  }

  function updateHudButtons() {
    if (!ui) return;
    ui.toggleBtn.textContent = isActive ? "停止同传" : "开始同传";
    ui.toggleBtn.classList.toggle("running", isActive);
    ui.modeBtns.forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.mode === settings.outboundMode);
    });
    ui.pttBtn.style.display = settings.outboundMode === "ptt" ? "block" : "none";
  }

  function formatTime(ts) {
    const d = new Date(ts);
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function isTranscriptNearBottom() {
    if (!ui?.transcriptBox) return true;
    const box = ui.transcriptBox;
    return box.scrollHeight - box.scrollTop - box.clientHeight < 48;
  }

  function getOrCreateTranscriptRow(direction) {
    const now = Date.now();
    const existing = activeRows[direction];
    if (existing) {
      const pausedLong = now - existing.updatedAt >= BUBBLE_PAUSE_SPLIT_MS;
      const reachedSoftLimit =
        existing.dstText.length >= BUBBLE_SOFT_CHAR_LIMIT &&
        /[。！？.!?\n]\s*$/.test(existing.dstText);
      if (!pausedLong && !reachedSoftLimit) {
        existing.updatedAt = now;
        return existing;
      }
      activeRows[direction] = null;
    }

    const nearBottom = isTranscriptNearBottom();
    const row = document.createElement("div");
    row.className = `gv-msg ${direction}`;

    const roleEl = document.createElement("div");
    roleEl.className = "gv-msg-role";
    const roleLabel = document.createElement("span");
    roleLabel.textContent = direction === "inbound" ? "对方 (EN → 中文)" : "我方 (中文 → EN)";
    const timeEl = document.createElement("span");
    timeEl.className = "gv-msg-time";
    timeEl.textContent = formatTime(now);
    roleEl.appendChild(roleLabel);
    roleEl.appendChild(timeEl);

    const srcEl = document.createElement("div");
    srcEl.className = "gv-msg-src";

    const dstEl = document.createElement("div");
    dstEl.className = "gv-msg-dst";

    row.appendChild(roleEl);
    row.appendChild(srcEl);
    row.appendChild(dstEl);

    if (ui?.transcriptBox) {
      if (emptyHintEl && emptyHintEl.parentNode) {
        emptyHintEl.remove();
      }
      ui.transcriptBox.appendChild(row);
      while (ui.transcriptBox.children.length > 60) {
        ui.transcriptBox.removeChild(ui.transcriptBox.firstChild);
      }
      if (nearBottom) {
        ui.transcriptBox.scrollTop = ui.transcriptBox.scrollHeight;
      }
    }

    const entry = { row, srcEl, dstEl, srcText: "", dstText: "", updatedAt: now };
    activeRows[direction] = entry;
    return entry;
  }

  function appendTranscriptChunk(direction, msg) {
    const hasInput = Boolean(msg.inputText);
    const hasOutput = Boolean(msg.outputText || msg.modelText);

    if (hasInput || hasOutput) {
      // Split bubbles chronologically when speakers alternate so replies line up cleanly
      const otherDir = direction === "inbound" ? "outbound" : "inbound";
      if (activeRows[otherDir] && (activeRows[otherDir].srcText || activeRows[otherDir].dstText)) {
        activeRows[otherDir] = null;
      }

      const nearBottom = isTranscriptNearBottom();
      const entry = getOrCreateTranscriptRow(direction);
      if (msg.inputText) {
        entry.srcText += msg.inputText;
        entry.srcEl.textContent = entry.srcText;
      }
      const dstDelta = msg.outputText || msg.modelText;
      if (dstDelta) {
        entry.dstText += dstDelta;
        entry.dstEl.textContent = entry.dstText;
      }
      entry.updatedAt = Date.now();
      if (nearBottom && ui?.transcriptBox) {
        ui.transcriptBox.scrollTop = ui.transcriptBox.scrollHeight;
      }
    }

    if (msg.turnComplete || msg.generationComplete || msg.interrupted) {
      if (activeRows[direction] && (activeRows[direction].srcText || activeRows[direction].dstText)) {
        activeRows[direction] = null;
      }
    }
  }

  function handleHudEvent(payload) {
    if (!ui) return;
    if (payload.kind === "statusNote") {
      setStatusNote(payload.text);
      return;
    }

    if (payload.kind === "page") {
      const m = payload.msg;
      if (m.type === "micLevel") {
        const pct = Math.min(100, Math.round((m.level || 0) * 500));
        ui.micMeter.style.width = `${pct}%`;
      } else if (m.type === "remoteLevel") {
        const pct = Math.min(100, Math.round((m.level || 0) * 500));
        ui.remoteMeter.style.width = `${pct}%`;
      } else if (m.type === "micHookState") {
        ui.micBadge.textContent = m.hooked ? "已接管" : "等待通话";
        if (m.hooked && isActive) {
          syncPageState();
        }
      } else if (m.type === "remoteTrackState") {
        ui.remoteBadge.textContent = m.active ? "已捕获" : "等待通话";
        if (m.active) {
          clearHangupStopTimer();
          hadRemoteTrackInSession = true;
          if (!isActive && !manualStopForCall) {
            startTranslation();
          } else if (isActive) {
            syncPageState();
          }
        } else {
          manualStopForCall = false;
          if (isActive && hadRemoteTrackInSession) {
            clearHangupStopTimer();
            hangupStopTimer = setTimeout(() => {
              hangupStopTimer = null;
              if (isActive) {
                stopTranslation(false);
                setStatusNote("通话已结束，已自动停止同传。");
              }
            }, HANGUP_AUTO_STOP_DELAY_MS);
          }
        }
      } else if (m.type === "hookWarning") {
        setStatusNote(m.message);
      }
      return;
    }

    if (payload.kind === "bg") {
      const m = payload.msg;
      if (m.event === "status") {
        if (m.direction === "inbound" || m.direction === "outbound") {
          statusMap[m.direction] = m.status;
        }
        updateConnectionDot();
        if (m.detail) {
          setStatusNote(m.detail);
        } else if (m.status === "connected" && statusMap.inbound !== "error" && statusMap.outbound !== "error") {
          setStatusNote("");
        }
      } else if (m.event === "error") {
        if (m.direction === "inbound" || m.direction === "outbound") {
          statusMap[m.direction] = "error";
        }
        updateConnectionDot();
        setStatusNote(m.message);
      } else if (m.event === "data") {
        appendTranscriptChunk(m.direction, m);
      }
    }
  }

  function buildHud() {
    if (!IS_TOP || document.getElementById("gv-live-hud")) return;

    const root = document.createElement("div");
    root.id = "gv-live-hud";
    root.innerHTML = `
      <div class="gv-hud-header" id="gv-hud-drag">
        <div class="gv-hud-title">
          <span class="gv-dot" id="gv-dot"></span>
          <span id="gv-title-text">GV 同传助手</span>
        </div>
        <div class="gv-hud-actions">
          <button class="gv-icon-btn" id="gv-open-options" type="button">⚙ 设置</button>
          <button class="gv-icon-btn" id="gv-min-btn" type="button">—</button>
        </div>
      </div>
      <div class="gv-hud-body">
        <div class="gv-controls-row">
          <button class="gv-primary-btn" id="gv-toggle-btn" type="button">开始同传</button>
        </div>
        <div class="gv-mode-bar">
          <button class="gv-mode-btn active" data-mode="auto" type="button">自动翻译</button>
          <button class="gv-mode-btn" data-mode="ptt" type="button">按住说话</button>
          <button class="gv-mode-btn" data-mode="bypass" type="button">原声直通</button>
        </div>
        <button class="gv-ptt-btn" id="gv-ptt-btn" type="button" style="display:none">
          按住这里或按住空格键说中文（松开发送英语）
        </button>
        <div class="gv-meters">
          <div class="gv-meter-card">
            <div class="gv-meter-head">
              <span>对方声音</span>
              <span id="gv-remote-badge">等待通话</span>
            </div>
            <div class="gv-meter-track"><div class="gv-meter-fill" id="gv-remote-meter"></div></div>
          </div>
          <div class="gv-meter-card">
            <div class="gv-meter-head">
              <span>我方麦克风</span>
              <span id="gv-mic-badge">等待通话</span>
            </div>
            <div class="gv-meter-track"><div class="gv-meter-fill mic" id="gv-mic-meter"></div></div>
          </div>
        </div>
        <div class="gv-sub-options">
          <label><input type="checkbox" id="gv-local-monitor" /> 本机试听英语输出</label>
          <div class="gv-sub-actions">
            <button class="gv-icon-btn" id="gv-copy-log" type="button">复制记录</button>
            <button class="gv-icon-btn" id="gv-clear-log" type="button">清屏</button>
          </div>
        </div>
        <div class="gv-status-note" id="gv-status-note"></div>
        <div class="gv-call-tip" id="gv-call-tip">
          <div class="gv-call-tip-text">
            <strong>💡 接通人工客服建议开场白：</strong>“您好，我不会说英语，现在正在使用 AI 翻译工具与您交流，可能会有几秒延迟，谢谢您的理解与耐心等候。”
          </div>
          <button class="gv-tip-close" id="gv-tip-close" type="button" title="本次隐藏提示">×</button>
        </div>
        <div class="gv-transcript-box" id="gv-transcript-box">
          <div class="gv-msg-src" id="gv-empty-hint" style="padding: 8px;">提示：拨通后自动启动同传，挂断后自动停止；也可随时点上方按钮手动控制。</div>
        </div>
      </div>
    `;

    document.documentElement.appendChild(root);

    ui = {
      root,
      dotEl: root.querySelector("#gv-dot"),
      titleTextEl: root.querySelector("#gv-title-text"),
      toggleBtn: root.querySelector("#gv-toggle-btn"),
      modeBtns: Array.from(root.querySelectorAll(".gv-mode-btn")),
      pttBtn: root.querySelector("#gv-ptt-btn"),
      remoteBadge: root.querySelector("#gv-remote-badge"),
      micBadge: root.querySelector("#gv-mic-badge"),
      remoteMeter: root.querySelector("#gv-remote-meter"),
      micMeter: root.querySelector("#gv-mic-meter"),
      localMonitorEl: root.querySelector("#gv-local-monitor"),
      noteEl: root.querySelector("#gv-status-note"),
      transcriptBox: root.querySelector("#gv-transcript-box"),
    };
    emptyHintEl = root.querySelector("#gv-empty-hint");

    root.querySelector("#gv-open-options").addEventListener("click", () => {
      chrome.runtime.sendMessage({ type: "openOptions" });
    });

    root.querySelector("#gv-min-btn").addEventListener("click", () => {
      root.classList.toggle("minimized");
    });

    const callTipEl = root.querySelector("#gv-call-tip");
    root.querySelector("#gv-tip-close").addEventListener("click", () => {
      if (callTipEl) callTipEl.style.display = "none";
    });

    root.querySelector("#gv-copy-log").addEventListener("click", async () => {
      const rows = Array.from(ui.transcriptBox.querySelectorAll(".gv-msg"));
      if (rows.length === 0) {
        setStatusNote("暂无字幕记录可复制。");
        return;
      }
      const lines = rows.map((row) => {
        const role = row.querySelector(".gv-msg-role span:first-child")?.textContent || "";
        const time = row.querySelector(".gv-msg-time")?.textContent || "";
        const src = row.querySelector(".gv-msg-src")?.textContent?.trim() || "";
        const dst = row.querySelector(".gv-msg-dst")?.textContent?.trim() || "";
        const head = time ? `[${time}] ${role}` : role;
        return [head, src ? `原文: ${src}` : "", dst ? `译文: ${dst}` : ""].filter(Boolean).join("\n");
      });
      try {
        await navigator.clipboard.writeText(lines.join("\n\n"));
        setStatusNote(`已复制 ${rows.length} 条通话字幕记录到剪贴板。`);
      } catch {
        setStatusNote("复制失败（请确认页面处于聚焦状态）。");
      }
    });

    root.querySelector("#gv-clear-log").addEventListener("click", () => {
      ui.transcriptBox.innerHTML = "";
      activeRows.inbound = null;
      activeRows.outbound = null;
    });

    ui.toggleBtn.addEventListener("click", () => {
      if (isActive) stopTranslation(true);
      else startTranslation();
    });

    const pressPtt = () => {
      if (!isActive || settings.outboundMode !== "ptt" || pttPressed) return;
      pttPressed = true;
      ui.pttBtn.classList.add("pressed");
      ui.pttBtn.textContent = "正在听中文… 松开立刻翻译成英语";
      postToPage("setPtt", { pressed: true });
      broadcastControlToFrames({ type: "setPtt", pressed: true });
    };

    const releasePtt = () => {
      if (!pttPressed) {
        resetPttUi();
        return;
      }
      resetPttUi();
      postToPage("setPtt", { pressed: false });
      broadcastControlToFrames({ type: "setPtt", pressed: false });
    };

    ui.modeBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        if (pttPressed) {
          releasePtt();
        }
        settings.outboundMode = btn.dataset.mode;
        chrome.storage.local.set({ outboundMode: settings.outboundMode });
        syncPageState();
        updateHudButtons();
      });
    });

    ui.pttBtn.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0) return;
      try {
        ui.pttBtn.setPointerCapture(ev.pointerId);
      } catch {
        // Ignore if pointer capture is unavailable
      }
      pressPtt();
    });
    ui.pttBtn.addEventListener("pointerup", releasePtt);
    ui.pttBtn.addEventListener("pointercancel", releasePtt);
    ui.pttBtn.addEventListener("lostpointercapture", releasePtt);

    // Spacebar hold-to-talk hotkey in PTT mode (ignored when typing in inputs or dialpad fields)
    window.addEventListener("keydown", (ev) => {
      if (
        ev.code !== "Space" ||
        ev.repeat ||
        ev.ctrlKey ||
        ev.metaKey ||
        ev.altKey ||
        !isActive ||
        settings.outboundMode !== "ptt"
      ) {
        return;
      }
      if (isEditableElement(document.activeElement)) return;
      ev.preventDefault();
      pttPressedByKey = true;
      pressPtt();
    });

    window.addEventListener("keyup", (ev) => {
      if (ev.code === "Space" && pttPressedByKey) {
        ev.preventDefault();
        pttPressedByKey = false;
        releasePtt();
      }
    });

    window.addEventListener("blur", () => {
      if (pttPressed || pttPressedByKey) {
        releasePtt();
      }
    });

    ui.localMonitorEl.addEventListener("change", () => {
      settings.localMonitor = ui.localMonitorEl.checked;
      broadcastControlToFrames({ type: "setLocalMonitor", localMonitor: settings.localMonitor });
    });

    // Drag HUD by header
    const dragHandle = root.querySelector("#gv-hud-drag");
    let dragState = null;
    dragHandle.addEventListener("pointerdown", (ev) => {
      if (ev.target.closest("button")) return;
      const rect = root.getBoundingClientRect();
      dragState = {
        offsetX: ev.clientX - rect.left,
        offsetY: ev.clientY - rect.top,
      };
      root.style.right = "auto";
      root.style.bottom = "auto";
      root.style.left = `${rect.left}px`;
      root.style.top = `${rect.top}px`;
    });
    window.addEventListener("pointermove", (ev) => {
      if (!dragState) return;
      root.style.left = `${Math.max(0, Math.min(window.innerWidth - 100, ev.clientX - dragState.offsetX))}px`;
      root.style.top = `${Math.max(0, Math.min(window.innerHeight - 50, ev.clientY - dragState.offsetY))}px`;
    });
    window.addEventListener("pointerup", () => {
      dragState = null;
    });

    // Load initial mode
    chrome.storage.local.get({ outboundMode: "auto" }, (stored) => {
      settings.outboundMode = stored.outboundMode || "auto";
      updateHudButtons();
    });

    window.addEventListener("message", (event) => {
      if (event.origin === "https://voice.google.com" && event.data?.source === RELAY_SOURCE) {
        handleHudEvent(event.data);
      }
    });
  }

  if (IS_TOP) {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", buildHud);
    } else {
      buildHud();
    }
  } else {
    window.addEventListener("message", (event) => {
      if (event.origin !== "https://voice.google.com" || event.data?.source !== CTRL_RELAY) return;
      const msg = event.data;
      if (msg.type === "setState") {
        isActive = Boolean(msg.active);
        if (msg.outboundMode) settings.outboundMode = msg.outboundMode;
        if (typeof msg.inboundEnabled === "boolean") settings.inboundEnabled = msg.inboundEnabled;
        if (typeof msg.outboundEnabled === "boolean") settings.outboundEnabled = msg.outboundEnabled;
        if (typeof msg.localMonitor === "boolean") settings.localMonitor = msg.localMonitor;
        if (isActive) {
          ensurePort();
        }
        postToPage("setState", {
          active: isActive,
          inboundEnabled: settings.inboundEnabled,
          outboundEnabled: settings.outboundEnabled,
          outboundMode: settings.outboundMode,
        });
      } else if (msg.type === "setPtt") {
        postToPage("setPtt", { pressed: Boolean(msg.pressed) });
      } else if (msg.type === "setLocalMonitor") {
        settings.localMonitor = Boolean(msg.localMonitor);
      }
    });
  }
})();
