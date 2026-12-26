(function () {
  "use strict";

  const CHANNEL = "__gv_live_translator__";
  const RELAY_SOURCE = "__gv_hud_relay__";
  const CTRL_RELAY = "__gv_ctrl_relay__";
  const IS_TOP = window === window.top;

  let port = null;
  let isActive = false;
  let settings = {
    outboundMode: "auto",
    inboundEnabled: true,
    outboundEnabled: true,
    playInboundAudio: false,
    localMonitor: false,
  };

  function postToPage(type, data = {}) {
    window.postMessage({ channel: CHANNEL, from: "bridge", type, ...data }, "*");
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
              localMonitor: settings.localMonitor,
            });
          }
        }
        if (msg.direction === "inbound" && settings.playInboundAudio && Array.isArray(msg.audioChunks)) {
          for (const chunk of msg.audioChunks) {
            postToPage("playInboundMonitor", { data: chunk.data });
          }
        }
        if (msg.direction === "outbound" && msg.interrupted) {
          postToPage("interruptTts");
        }
      }
      relayToTop({ kind: "bg", msg });
    });

    port.onDisconnect.addListener(() => {
      port = null;
      if (isActive) {
        isActive = false;
        postToPage("setState", { active: false });
        relayToTop({
          kind: "statusNote",
          text: "后台连接已断开，请重新点击开始同传。",
        });
      }
    });

    return port;
  }

  // Receive audio chunks and hook events from page_hook.js in this frame
  window.addEventListener("message", (event) => {
    if (event.source !== window || !event.data || event.data.channel !== CHANNEL || event.data.from !== "page") {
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
  let emptyHintEl = null;
  const activeRows = {
    inbound: null,
    outbound: null,
  };
  const statusMap = {
    inbound: "idle",
    outbound: "idle",
  };

  function startTranslation() {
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

        syncPageState();
        updateHudButtons();
        setStatusNote("");
      }
    );
  }

  function stopTranslation(manual = true) {
    if (manual) manualStopForCall = true;
    isActive = false;
    if (port) {
      port.postMessage({ cmd: "stop" });
    }
    postToPage("setState", { active: false });
    broadcastControlToFrames({ type: "setState", active: false, settings });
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
    } else if (states.includes("connected")) {
      ui.dotEl.classList.add("connected");
      ui.titleTextEl.textContent = "GV 同传 · 运行中";
    } else if (states.includes("connecting") || states.includes("reconnecting")) {
      ui.dotEl.classList.add("connecting");
      ui.titleTextEl.textContent = "GV 同传 · 连接中";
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

  function getOrCreateTranscriptRow(direction) {
    if (activeRows[direction]) return activeRows[direction];
    const row = document.createElement("div");
    row.className = `gv-msg ${direction}`;

    const roleEl = document.createElement("div");
    roleEl.className = "gv-msg-role";
    roleEl.textContent = direction === "inbound" ? "对方 (EN → 中文)" : "我方 (中文 → EN)";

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
      while (ui.transcriptBox.children.length > 40) {
        ui.transcriptBox.removeChild(ui.transcriptBox.firstChild);
      }
      ui.transcriptBox.scrollTop = ui.transcriptBox.scrollHeight;
    }

    const entry = { row, srcEl, dstEl, srcText: "", dstText: "" };
    activeRows[direction] = entry;
    return entry;
  }

  function appendTranscriptChunk(direction, msg) {
    const hasInput = Boolean(msg.inputText);
    const hasOutput = Boolean(msg.outputText || msg.modelText);

    if (hasInput || hasOutput) {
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
      if (ui?.transcriptBox) {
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
      } else if (m.type === "remoteTrackState") {
        ui.remoteBadge.textContent = m.active ? "已捕获" : "等待通话";
        if (m.active && !isActive && !manualStopForCall) {
          startTranslation();
        }
        if (!m.active) {
          manualStopForCall = false;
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
        if (m.detail) setStatusNote(m.detail);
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
          按住这里说中文（松开发送英语）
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
          <button class="gv-icon-btn" id="gv-clear-log" type="button">清屏</button>
        </div>
        <div class="gv-status-note" id="gv-status-note"></div>
        <div class="gv-transcript-box" id="gv-transcript-box">
          <div class="gv-msg-src" id="gv-empty-hint" style="padding: 8px;">提示：拨通后会自动启动同传；也可随时点上方“开始同传”或“停止同传”。</div>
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

    root.querySelector("#gv-clear-log").addEventListener("click", () => {
      ui.transcriptBox.innerHTML = "";
      activeRows.inbound = null;
      activeRows.outbound = null;
    });

    ui.toggleBtn.addEventListener("click", () => {
      if (isActive) stopTranslation();
      else startTranslation();
    });

    ui.modeBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        settings.outboundMode = btn.dataset.mode;
        chrome.storage.local.set({ outboundMode: settings.outboundMode });
        syncPageState();
        updateHudButtons();
      });
    });

    const pressPtt = () => {
      if (!isActive) return;
      ui.pttBtn.classList.add("pressed");
      ui.pttBtn.textContent = "正在听中文… 松开立刻翻译成英语";
      postToPage("setPtt", { pressed: true });
      broadcastControlToFrames({ type: "setPtt", pressed: true });
    };
    const releasePtt = () => {
      ui.pttBtn.classList.remove("pressed");
      ui.pttBtn.textContent = "按住这里说中文（松开发送英语）";
      postToPage("setPtt", { pressed: false });
      broadcastControlToFrames({ type: "setPtt", pressed: false });
    };

    ui.pttBtn.addEventListener("pointerdown", pressPtt);
    ui.pttBtn.addEventListener("pointerup", releasePtt);
    ui.pttBtn.addEventListener("pointercancel", releasePtt);
    ui.pttBtn.addEventListener("pointerleave", () => {
      if (ui.pttBtn.classList.contains("pressed")) releasePtt();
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
