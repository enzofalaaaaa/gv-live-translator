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
let nextScopeSeq = 1;

async function getSettings() {
  const stored = await chrome.storage.local.get(DEFAULT_SETTINGS);
  return { ...DEFAULT_SETTINGS, ...stored };
}

async function resolveVertexProjectId(apiKey, cachedProjectId = "") {
  if (cachedProjectId) return cachedProjectId;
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
  await chrome.storage.local.set({ vertexProjectId: projectId });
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

function explainWsClose(code, reason) {
  const r = reason ? ` (${reason})` : "";
  if (code === 1000) return "连接已正常关闭";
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
    this.ready = false;
    this.wasReady = false;
    this.closedByClient = false;
    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this.pendingAudio = [];
  }

  post(msg) {
    this.session.broadcast({ direction: this.direction, ...msg });
  }

  async connect() {
    if (this.closedByClient || this.ws) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    let url;
    try {
      if (isVertexExpressKey(this.settings.apiKey) && !this.settings.vertexProjectId) {
        this.post({ event: "status", status: "connecting" });
        this.settings.vertexProjectId = await resolveVertexProjectId(
          this.settings.apiKey,
          this.settings.vertexProjectId
        );
      }
      url = buildWsUrl(this.settings.apiKey, this.settings.vertexLocation, this.settings.model);
    } catch (err) {
      this.post({ event: "error", message: err.message });
      return;
    }

    if (this.closedByClient) return;
    this.post({ event: "status", status: "connecting" });
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.onopen = () => {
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
        this.post({ event: "error", message: err.message });
        ws.close(1000, "setup error");
      }
    };

    ws.onmessage = async (event) => {
      let raw;
      try {
        raw = await decodeWsData(event.data);
      } catch (err) {
        this.post({ event: "error", message: `解析服务端消息失败: ${err.message}` });
        return;
      }

      const parsed = parseServerMessage(raw);
      if (parsed.type === "setupComplete") {
        this.ready = true;
        this.wasReady = true;
        this.reconnectAttempts = 0;
        this.post({ event: "status", status: "connected" });
        while (this.pendingAudio.length > 0) {
          const b64 = this.pendingAudio.shift();
          this.sendAudio(b64);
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
        this.post({
          event: "status",
          status: "reconnecting",
          detail: `会话即将刷新 (${parsed.timeLeft})`,
        });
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
      }
    };

    ws.onerror = () => {
      this.post({
        event: "error",
        message: "WebSocket 连接异常（请确认代理可访问 Google API 且 Key 有效）",
      });
    };

    ws.onclose = (event) => {
      this.ready = false;
      this.ws = null;
      if (this.closedByClient) return;

      if (this.wasReady && event.code !== 1007 && this.reconnectAttempts < 5) {
        this.reconnectAttempts += 1;
        const delayMs = Math.min(3000, 400 * this.reconnectAttempts);
        this.post({
          event: "status",
          status: "reconnecting",
          detail: `${explainWsClose(event.code, event.reason)}，正在自动重连 (${this.reconnectAttempts}/5)...`,
        });
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          if (!this.closedByClient) {
            this.connect();
          }
        }, delayMs);
        return;
      }

      this.post({
        event: "status",
        status: "disconnected",
        detail: explainWsClose(event.code, event.reason),
      });
    };
  }

  sendAudio(base64Pcm16k) {
    if (this.closedByClient) return;
    if (!this.ws && !this.reconnectTimer) {
      this.connect();
    }
    if (!this.ws || !this.ready) {
      if (this.pendingAudio.length > 8) {
        this.pendingAudio.shift();
      }
      this.pendingAudio.push(base64Pcm16k);
      return;
    }
    if (this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(buildAudioInputMessage(base64Pcm16k)));
    }
  }

  sendStreamEnd() {
    if (this.ws && this.ready && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(buildAudioStreamEndMessage()));
    }
  }

  close() {
    this.closedByClient = true;
    this.ready = false;
    this.pendingAudio = [];
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close(1000, "client stop");
      } catch {
        // Ignore
      }
      this.ws = null;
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

      if (wantInbound && !session.inbound) {
        session.inbound = new GeminiChannel(session, "inbound", settings);
        session.inbound.connect();
      }
      if (wantOutbound && !session.outbound) {
        session.outbound = new GeminiChannel(session, "outbound", settings);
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
    const model = msg.model || settings.model || "auto";
    const effectiveModel = resolveEffectiveModel(model, apiKey);
    const vertexLocation = msg.vertexLocation || settings.vertexLocation || "us-central1";

    let url;
    let vertexProjectId = "";
    try {
      if (isVertexExpressKey(apiKey)) {
        vertexProjectId = await resolveVertexProjectId(apiKey, "");
      }
      url = buildWsUrl(apiKey, vertexLocation, model);
    } catch (err) {
      sendResponse({ ok: false, message: err.message });
      return;
    }

    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close(1000, "test complete");
      } catch {
        // Ignore
      }
      sendResponse(result);
    };

    const ws = new WebSocket(url);
    const timer = setTimeout(() => {
      finish({ ok: false, message: "连接超时（10 秒内未收到握手响应，请检查网络代理是否能连通 Google API）。" });
    }, 10000);

    ws.onopen = () => {
      try {
        const setup = buildSetupMessage({
          direction: "outbound",
          model,
          voiceName: msg.voiceName || settings.voiceName,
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
          const regionLabel = effectiveModel === "gemini-4-live-translate" ? "global" : vertexLocation;
          const modeLabel = isVertexExpressKey(apiKey)
            ? `Vertex AI (${regionLabel}, 项目 ${vertexProjectId})`
            : "Google AI Studio";
          finish({
            ok: true,
            message: `连接成功！通道：${modeLabel} · 模型：${effectiveModel}，已就绪。`,
          });
        } else if (parsed.type === "error") {
          finish({ ok: false, message: `API 返回错误: ${parsed.message}` });
        }
      } catch (err) {
        finish({ ok: false, message: `消息解析失败: ${err.message}` });
      }
    };

    ws.onerror = () => {
      // Wait for onclose
    };

    ws.onclose = (event) => {
      if (!settled) {
        finish({
          ok: false,
          message: `测试连接被关闭：${explainWsClose(event.code, event.reason)}`,
        });
      }
    };
  })();

  return true;
});
