import {
  DEFAULT_SETTINGS,
  buildAudioInputMessage,
  buildAudioStreamEndMessage,
  buildSetupMessage,
  buildWsUrl,
  extractVertexProjectIdFromText,
  isVertexExpressKey,
  parseServerMessage,
  resolveEffectiveModel,
} from "./gemini_protocol.js";

const sessionsByScope = new Map();
const vertexProbeInFlight = new Map();
let nextScopeSeq = 1;

const MAX_PENDING_AUDIO_CHUNKS = 40; // ~4 seconds of 100ms chunks so wake-up / reconnect never drops speech start
const IDLE_CLOSE_THRESHOLD_MS = 90000; // BidiGenerateContent disconnects with 1008 after 120s client inactivity
const GO_AWAY_REFRESH_FALLBACK_MS = 5000;

async function getSettings() {
  const stored = await chrome.storage.local.get(DEFAULT_SETTINGS);
  return { ...DEFAULT_SETTINGS, ...stored };
}

async function resolveVertexProjectId(apiKey, cachedProjectId = "", persist = true) {
  if (cachedProjectId) return cachedProjectId;
  let promise = vertexProbeInFlight.get(apiKey);
  if (!promise) {
    promise = (async () => {
      const resp = await fetch(
        `https://aiplatform.googleapis.com/v1/publishers/google/models/__probe__:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
        }
      );
      const text = await resp.text();
      const projectId = extractVertexProjectIdFromText(text);
      if (!projectId) {
        throw new Error(`无法从 Vertex API Key 解析项目编号 (HTTP ${resp.status}): ${text.slice(0, 160)}`);
      }
      return projectId;
    })().finally(() => {
      vertexProbeInFlight.delete(apiKey);
    });
    vertexProbeInFlight.set(apiKey, promise);
  }
  const projectId = await promise;
  if (persist) {
    await chrome.storage.local.set({ vertexProjectId: projectId });
  }
  return projectId;
}

async function decodeWsData(data) {
  if (typeof data === "string") {
    return JSON.parse(data);
  }
  if (data instanceof Blob) {
    return JSON.parse(await data.text());
  }
  if (data instanceof ArrayBuffer) {
    return JSON.parse(new TextDecoder().decode(data));
  }
  if (ArrayBuffer.isView(data)) {
    return JSON.parse(new TextDecoder().decode(data));
  }
  return null;
}

function explainWsClose(code, reason, sawError = false) {
  const r = reason ? ` (${reason})` : "";
  if (code === 1000) return "连接已正常关闭";
  if (code === 1006 && sawError) {
    return `WebSocket 连接异常 [1006]（请确认代理可访问 Google API 且 Key 有效）`;
  }
  if (code === 1007) return `请求参数被拒绝 [1007]${r}`;
  if (code === 1008) return `认证失败、空闲超时或策略拦截 [1008]${r}`;
  if (code === 1011) return `服务端内部错误 [1011]${r}`;
  return `连接断开 [${code}]${r}`;
}

class GeminiChannel {
  constructor(session, direction, settings) {
    this.session = session;
    this.direction = direction;
    this.settings = settings;
    this.ws = null;
    this.connecting = false;
    this.ready = false;
    this.wasReady = false;
    this.fatalError = false;
    this.closedByClient = false;
    this.sawWsError = false;
    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this.goAwayTimer = null;
    this.pendingRefresh = false;
    this.lastActivityAt = 0;
    this.pendingAudio = [];
    this.pendingStreamEnd = false;
  }

  post(msg) {
    this.session.broadcast({ direction: this.direction, ...msg });
  }

  clearGoAwayTimer() {
    if (this.goAwayTimer) {
      clearTimeout(this.goAwayTimer);
      this.goAwayTimer = null;
    }
    this.pendingRefresh = false;
  }

  triggerRefresh() {
    this.clearGoAwayTimer();
    if (this.closedByClient || this.fatalError) return;
    const oldWs = this.ws;
    this.ws = null;
    this.ready = false;
    this.connecting = false;
    if (oldWs) {
      try {
        oldWs.close(1000, "goAway proactive refresh");
      } catch {
        // Ignore
      }
    }
    this.connect();
  }

  async connect() {
    if (this.closedByClient || this.fatalError || this.ws || this.connecting) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    this.connecting = true;
    this.sawWsError = false;
    let url;
    try {
      if (isVertexExpressKey(this.settings.apiKey) && !this.settings.vertexProjectId) {
        this.post({ event: "status", status: "connecting" });
        this.settings.vertexProjectId = await resolveVertexProjectId(
          this.settings.apiKey,
          this.settings.vertexProjectId,
          true
        );
      }
      url = buildWsUrl(this.settings.apiKey, this.settings.vertexLocation, this.settings.model);
    } catch (err) {
      this.connecting = false;
      this.fatalError = true;
      this.pendingAudio = [];
      this.pendingStreamEnd = false;
      this.post({ event: "error", message: err.message });
      return;
    }

    if (this.closedByClient || this.fatalError) {
      this.connecting = false;
      return;
    }

    this.post({ event: "status", status: "connecting" });
    const ws = new WebSocket(url);
    this.ws = ws;
    this.connecting = false;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      try {
        const setupPayload = buildSetupMessage({
          direction: this.direction,
          model: this.settings.model,
          voiceName: this.settings.voiceName,
          customGlossary: this.settings.customGlossary,
          apiKey: this.settings.apiKey,
          vertexLocation: this.settings.vertexLocation,
          vertexProjectId: this.settings.vertexProjectId,
        });
        ws.send(JSON.stringify(setupPayload));
      } catch (err) {
        this.fatalError = true;
        this.pendingAudio = [];
        this.pendingStreamEnd = false;
        this.post({ event: "error", message: err.message });
        ws.close(1000, "setup error");
      }
    };

    ws.onmessage = async (event) => {
      if (this.ws !== ws) return;
      let raw;
      try {
        raw = await decodeWsData(event.data);
      } catch (err) {
        this.post({ event: "error", message: `解析服务端消息失败: ${err.message}` });
        return;
      }

      if (this.ws !== ws) return;
      const parsed = parseServerMessage(raw);
      if (parsed.type === "setupComplete") {
        this.ready = true;
        this.wasReady = true;
        this.sawWsError = false;
        this.reconnectAttempts = 0;
        this.lastActivityAt = Date.now();
        this.post({ event: "status", status: "connected" });

        while (this.pendingAudio.length > 0 && this.ws === ws && this.ready) {
          const b64 = this.pendingAudio.shift();
          this.sendAudio(b64);
        }
        if (this.pendingStreamEnd && this.ws === ws && this.ready) {
          this.pendingStreamEnd = false;
          this.sendStreamEnd();
        }
        return;
      }

      if (parsed.type === "error") {
        this.post({
          event: "error",
          message: `Gemini API 报错: ${parsed.message}`,
        });
        return;
      }

      if (parsed.type === "goAway") {
        if (!this.pendingRefresh) {
          this.pendingRefresh = true;
          this.post({
            event: "status",
            status: "reconnecting",
            detail: `会话即将到期 (${parsed.timeLeft || "即将刷新"})，正在无缝切换连接...`,
          });
          this.goAwayTimer = setTimeout(() => {
            this.triggerRefresh();
          }, GO_AWAY_REFRESH_FALLBACK_MS);
        }
        return;
      }

      if (parsed.type === "serverContent") {
        if (
          parsed.inputText ||
          parsed.outputText ||
          parsed.modelText ||
          parsed.audioChunks.length > 0 ||
          parsed.turnComplete ||
          parsed.generationComplete ||
          parsed.interrupted
        ) {
          this.post({
            event: "data",
            inputText: parsed.inputText,
            outputText: parsed.outputText,
            modelText: parsed.modelText,
            audioChunks: parsed.audioChunks,
            turnComplete: parsed.turnComplete,
            generationComplete: parsed.generationComplete,
            interrupted: parsed.interrupted,
          });
        }
        if (this.pendingRefresh && (parsed.turnComplete || parsed.generationComplete)) {
          this.triggerRefresh();
        }
      }
    };

    ws.onerror = () => {
      if (this.ws !== ws) return;
      // Wait for onclose to decide whether to auto-reconnect or surface a fatal error.
      this.sawWsError = true;
    };

    ws.onclose = (event) => {
      if (this.ws !== ws) return;
      this.ready = false;
      this.ws = null;
      this.clearGoAwayTimer();
      if (this.closedByClient) return;

      // Expected 120s server inactivity timeout on an already-established channel:
      // Enter calm standby instead of showing an error or burning quota with immediate reconnect loops.
      const idleDurationMs = this.lastActivityAt > 0 ? Date.now() - this.lastActivityAt : 0;
      const isIdleTimeout =
        this.wasReady && event.code === 1008 && idleDurationMs >= IDLE_CLOSE_THRESHOLD_MS;

      if (isIdleTimeout) {
        this.reconnectAttempts = 0;
        this.sawWsError = false;
        this.post({
          event: "status",
          status: "standby",
          detail: `${this.direction === "outbound" ? "我方发声" : "对方来话"}通道空闲待机，有声音时自动秒连。`,
        });
        if (this.pendingAudio.length > 0) {
          this.connect();
        }
        return;
      }

      if (this.wasReady && event.code !== 1007 && this.reconnectAttempts < 5) {
        this.reconnectAttempts += 1;
        const delayMs = Math.min(3000, 400 * this.reconnectAttempts);
        this.post({
          event: "status",
          status: "reconnecting",
          detail: `${explainWsClose(event.code, event.reason, this.sawWsError)}，正在自动重连 (${this.reconnectAttempts}/5)...`,
        });
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          if (!this.closedByClient && !this.fatalError) {
            this.connect();
          }
        }, delayMs);
        return;
      }

      // Fatal failure (invalid key / 1007 / retries exhausted): stop retrying on incoming audio chunks.
      this.fatalError = true;
      this.pendingAudio = [];
      this.pendingStreamEnd = false;
      this.post({
        event: "error",
        message: explainWsClose(event.code, event.reason, this.sawWsError),
      });
    };
  }

  sendAudio(base64Pcm16k) {
    if (this.closedByClient || this.fatalError) return;
    if (!this.ws && !this.connecting && !this.reconnectTimer) {
      this.connect();
    }
    if (!this.ws || !this.ready) {
      if (this.pendingAudio.length >= MAX_PENDING_AUDIO_CHUNKS) {
        this.pendingAudio.shift();
      }
      this.pendingAudio.push(base64Pcm16k);
      return;
    }
    if (this.ws.readyState === WebSocket.OPEN) {
      this.lastActivityAt = Date.now();
      this.ws.send(JSON.stringify(buildAudioInputMessage(base64Pcm16k)));
    }
  }

  sendStreamEnd() {
    if (this.closedByClient || this.fatalError) return;
    if (this.ws && this.ready && this.ws.readyState === WebSocket.OPEN) {
      this.lastActivityAt = Date.now();
      this.ws.send(JSON.stringify(buildAudioStreamEndMessage()));
      return;
    }
    if (this.pendingAudio.length > 0 || this.connecting || (this.ws && !this.ready)) {
      this.pendingStreamEnd = true;
    }
  }

  close() {
    this.closedByClient = true;
    this.connecting = false;
    this.ready = false;
    this.pendingAudio = [];
    this.pendingStreamEnd = false;
    this.clearGoAwayTimer();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      const oldWs = this.ws;
      this.ws = null;
      try {
        oldWs.close(1000, "client stop");
      } catch {
        // Ignore
      }
    }
    this.post({ event: "status", status: "idle" });
  }
}

class TabSession {
  constructor(scopeKey) {
    this.scopeKey = scopeKey;
    this.ports = new Set();
    this.inbound = null;
    this.outbound = null;
  }

  broadcast(msg) {
    for (const port of this.ports) {
      try {
        port.postMessage(msg);
      } catch {
        this.ports.delete(port);
      }
    }
  }

  stopAll() {
    this.inbound?.close();
    this.inbound = null;
    this.outbound?.close();
    this.outbound = null;
  }
}

function getScopeKey(port) {
  const tabId = port.sender?.tab?.id;
  const url = port.sender?.url || "";
  if (typeof tabId === "number" && url.startsWith("https://voice.google.com/")) {
    return `tab:${tabId}`;
  }
  return `isolated:${nextScopeSeq++}`;
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "gv-translator") return;

  const scopeKey = getScopeKey(port);
  let session = sessionsByScope.get(scopeKey);
  if (!session) {
    session = new TabSession(scopeKey);
    sessionsByScope.set(scopeKey, session);
  }
  session.ports.add(port);

  port.onMessage.addListener(async (msg) => {
    if (!msg || !msg.cmd) return;

    if (msg.cmd === "ping") {
      return;
    }

    if (msg.cmd === "start") {
      const settings = await getSettings();
      if (!settings.apiKey || !settings.apiKey.trim()) {
        session.broadcast({
          direction: "system",
          event: "error",
          message: "请先在扩展设置里填写 Gemini / Vertex API Key。",
        });
        return;
      }

      const wantInbound = msg.inbound ?? settings.inboundEnabled;
      const wantOutbound = msg.outbound ?? settings.outboundEnabled;

      if (wantInbound && (!session.inbound || session.inbound.fatalError)) {
        session.inbound?.close();
        session.inbound = new GeminiChannel(session, "inbound", { ...settings });
        session.inbound.connect();
      }
      if (wantOutbound && (!session.outbound || session.outbound.fatalError)) {
        session.outbound?.close();
        session.outbound = new GeminiChannel(session, "outbound", { ...settings });
        session.outbound.connect();
      }
      return;
    }

    if (msg.cmd === "stop") {
      const target = msg.direction;
      if (!target || target === "inbound") {
        session.inbound?.close();
        session.inbound = null;
      }
      if (!target || target === "outbound") {
        session.outbound?.close();
        session.outbound = null;
      }
      return;
    }

    if (msg.cmd === "audio") {
      const ch = msg.direction === "inbound" ? session.inbound : session.outbound;
      ch?.sendAudio(msg.data);
      return;
    }

    if (msg.cmd === "streamEnd") {
      const ch = msg.direction === "inbound" ? session.inbound : session.outbound;
      ch?.sendStreamEnd();
    }
  });

  port.onDisconnect.addListener(() => {
    session.ports.delete(port);
    if (session.ports.size === 0) {
      session.stopAll();
      sessionsByScope.delete(scopeKey);
    }
  });
});

function probeDirectionConnection({ url, direction, model, voiceName, customGlossary, apiKey, vertexLocation, vertexProjectId }) {
  return new Promise((resolve) => {
    let settled = false;
    let sawError = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close(1000, "test complete");
      } catch {
        // Ignore
      }
      resolve(result);
    };

    const ws = new WebSocket(url);
    const timer = setTimeout(() => {
      finish({ ok: false, message: "连接超时（10 秒内未收到握手响应，请检查网络代理是否能连通 Google API）。" });
    }, 10000);

    ws.onopen = () => {
      try {
        const setup = buildSetupMessage({
          direction,
          model,
          voiceName,
          customGlossary,
          apiKey,
          vertexLocation,
          vertexProjectId,
        });
        ws.send(JSON.stringify(setup));
      } catch (err) {
        finish({ ok: false, message: err.message });
      }
    };

    ws.onmessage = async (event) => {
      try {
        const raw = await decodeWsData(event.data);
        const parsed = parseServerMessage(raw);
        if (parsed.type === "setupComplete") {
          finish({ ok: true });
        } else if (parsed.type === "error") {
          finish({ ok: false, message: `API 返回错误: ${parsed.message}` });
        }
      } catch (err) {
        finish({ ok: false, message: `消息解析失败: ${err.message}` });
      }
    };

    ws.onerror = () => {
      sawError = true;
    };

    ws.onclose = (event) => {
      if (!settled) {
        finish({
          ok: false,
          message: `测试连接被关闭：${explainWsClose(event.code, event.reason, sawError)}`,
        });
      }
    };
  });
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg) return false;
  if (msg.type === "openOptions") {
    chrome.runtime.openOptionsPage();
    sendResponse({ ok: true });
    return false;
  }
  if (msg.type !== "testApiConnection") return false;

  (async () => {
    const settings = await getSettings();
    const apiKey = (msg.apiKey ?? settings.apiKey).trim();
    const savedKey = (settings.apiKey || "").trim();
    const model = msg.model || settings.model || "auto";
    const effectiveModel = resolveEffectiveModel(model, apiKey);
    const vertexLocation = msg.vertexLocation || settings.vertexLocation || "us-central1";
    const voiceName = msg.voiceName || settings.voiceName;
    const customGlossary = msg.customGlossary ?? settings.customGlossary ?? "";

    let url;
    let vertexProjectId = "";
    try {
      if (isVertexExpressKey(apiKey)) {
        // Only cache vertexProjectId when testing the currently saved API key,
        // so unsaved test keys in popup never overwrite the saved key's project ID.
        const persistProjectId = apiKey === savedKey;
        vertexProjectId = await resolveVertexProjectId(apiKey, "", persistProjectId);
      }
      url = buildWsUrl(apiKey, vertexLocation, model);
    } catch (err) {
      sendResponse({ ok: false, message: err.message });
      return;
    }

    // Verify both inbound (caller -> ZH) and outbound (user -> EN) setups together.
    const [inRes, outRes] = await Promise.all([
      probeDirectionConnection({
        url,
        direction: "inbound",
        model,
        voiceName,
        customGlossary,
        apiKey,
        vertexLocation,
        vertexProjectId,
      }),
      probeDirectionConnection({
        url,
        direction: "outbound",
        model,
        voiceName,
        customGlossary,
        apiKey,
        vertexLocation,
        vertexProjectId,
      }),
    ]);

    if (!inRes.ok) {
      sendResponse({ ok: false, message: `入站通道（对方→中文）测试失败：${inRes.message}` });
      return;
    }
    if (!outRes.ok) {
      sendResponse({ ok: false, message: `出站通道（我方→英文）测试失败：${outRes.message}` });
      return;
    }

    const regionLabel = effectiveModel === "gemini-4-live-translate" ? "global" : vertexLocation;
    const modeLabel = isVertexExpressKey(apiKey)
      ? `Vertex AI (${regionLabel}, 项目 ${vertexProjectId})`
      : "Google AI Studio";
    sendResponse({
      ok: true,
      message: `双向连通成功！通道：${modeLabel} · 模型：${effectiveModel}（入站/出站均已就绪）。`,
    });
  })();

  return true;
});
