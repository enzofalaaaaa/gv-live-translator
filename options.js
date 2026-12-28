import { DEFAULT_SETTINGS, SUPPORTED_MODELS } from "./gemini_protocol.js";

const apiKeyEl = document.getElementById("apiKey");
const toggleKeyBtn = document.getElementById("toggleKeyBtn");
const modelEl = document.getElementById("model");
const voiceNameEl = document.getElementById("voiceName");
const glossaryEl = document.getElementById("customGlossary");
const inboundEnabledEl = document.getElementById("inboundEnabled");
const outboundEnabledEl = document.getElementById("outboundEnabled");
const playInboundAudioEl = document.getElementById("playInboundAudio");
const saveMsgEl = document.getElementById("saveMsg");

const loopbackBtn = document.getElementById("loopbackBtn");
const flushBtn = document.getElementById("flushBtn");
const micMeterEl = document.getElementById("micMeter");
const loopbackStatusEl = document.getElementById("loopbackStatus");
const loopbackLogEl = document.getElementById("loopbackLog");

function showMsg(el, text, kind = "") {
  el.textContent = text;
  el.className = `msg ${kind}`.trim();
}

let loadedApiKey = "";

function getFormValues() {
  const apiKey = apiKeyEl.value.trim();
  const values = {
    apiKey,
    model: modelEl.value,
    voiceName: voiceNameEl.value,
    customGlossary: glossaryEl.value.trim(),
    inboundEnabled: inboundEnabledEl.checked,
    outboundEnabled: outboundEnabledEl.checked,
    playInboundAudio: playInboundAudioEl.checked,
  };
  if (apiKey !== loadedApiKey) {
    values.vertexProjectId = "";
  }
  return values;
}

chrome.storage.local.get(DEFAULT_SETTINGS, (stored) => {
  loadedApiKey = (stored.apiKey || "").trim();
  apiKeyEl.value = stored.apiKey || "";
  modelEl.value = SUPPORTED_MODELS.includes(stored.model) ? stored.model : "auto";
  voiceNameEl.value = stored.voiceName || "Kore";
  glossaryEl.value = stored.customGlossary || "";
  inboundEnabledEl.checked = stored.inboundEnabled !== false;
  outboundEnabledEl.checked = stored.outboundEnabled !== false;
  playInboundAudioEl.checked = Boolean(stored.playInboundAudio);
});

toggleKeyBtn.addEventListener("click", () => {
  const hidden = apiKeyEl.type === "password";
  apiKeyEl.type = hidden ? "text" : "password";
  toggleKeyBtn.textContent = hidden ? "隐藏" : "显示";
});

document.getElementById("saveBtn").addEventListener("click", () => {
  const values = getFormValues();
  chrome.storage.local.set(values, () => {
    loadedApiKey = values.apiKey;
    showMsg(saveMsgEl, "设置已保存。", "ok");
  });
});

document.getElementById("testApiBtn").addEventListener("click", () => {
  const values = getFormValues();
  chrome.storage.local.set(values, () => {
    loadedApiKey = values.apiKey;
    showMsg(saveMsgEl, "正在测试与 Gemini Live API 的连接...");
    chrome.runtime.sendMessage(
      {
        type: "testApiConnection",
        apiKey: values.apiKey,
        model: values.model,
        voiceName: values.voiceName,
        customGlossary: values.customGlossary,
      },
      (res) => {
        if (chrome.runtime.lastError) {
          showMsg(saveMsgEl, `测试失败: ${chrome.runtime.lastError.message}`, "err");
          return;
        }
        showMsg(saveMsgEl, res?.message || "未知响应", res?.ok ? "ok" : "err");
      }
    );
  });
});

// Local headset loopback test
let testPort = null;
let testKeepaliveTimer = null;
let audioCtx = null;
let micStream = null;
let micSource = null;
let micProc = null;
let micZeroGain = null;
let nextPlayTime = 0;
let activeSources = new Set();
let pcmBuf = [];
let pcmBufLen = 0;

function stopLoopback() {
  loopbackBtn.textContent = "开始耳麦试讲";
  loopbackBtn.classList.remove("danger");
  flushBtn.disabled = true;
  micMeterEl.style.width = "0%";

  if (testKeepaliveTimer) {
    clearInterval(testKeepaliveTimer);
    testKeepaliveTimer = null;
  }

  for (const s of activeSources) {
    try { s.stop(); } catch {}
  }
  activeSources.clear();
  nextPlayTime = 0;

  if (micProc) {
    try { micProc.disconnect(); } catch {}
    micProc = null;
  }
  if (micZeroGain) {
    try { micZeroGain.disconnect(); } catch {}
    micZeroGain = null;
  }
  if (micSource) {
    try { micSource.disconnect(); } catch {}
    micSource = null;
  }
  if (micStream) {
    micStream.getTracks().forEach((t) => t.stop());
    micStream = null;
  }
  if (testPort) {
    try {
      testPort.postMessage({ cmd: "stop" });
      testPort.disconnect();
    } catch {}
    testPort = null;
  }
}

function play24kChunk(b64) {
  if (!audioCtx) return;
  const samples = window.GVAudioUtils.base64Pcm16ToFloat32(b64);
  if (samples.length === 0) return;

  const buf = audioCtx.createBuffer(1, samples.length, 24000);
  buf.copyToChannel(samples, 0);
  const src = audioCtx.createBufferSource();
  src.buffer = buf;
  src.connect(audioCtx.destination);

  const now = audioCtx.currentTime;
  if (nextPlayTime < now + 0.02) nextPlayTime = now + 0.04;
  const startAt = nextPlayTime;
  nextPlayTime = startAt + buf.duration;
  activeSources.add(src);
  src.onended = () => activeSources.delete(src);
  src.start(startAt);
}

loopbackBtn.addEventListener("click", async () => {
  if (testPort) {
    stopLoopback();
    showMsg(loopbackStatusEl, "试讲已停止。");
    return;
  }

  const values = getFormValues();
  if (!values.apiKey) {
    showMsg(loopbackStatusEl, "请先在上方填写并保存 Gemini API Key。", "err");
    return;
  }
  await chrome.storage.local.set(values);
  loadedApiKey = values.apiKey;

  try {
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch (err) {
    showMsg(loopbackStatusEl, `无法打开麦克风: ${err.message}`, "err");
    return;
  }

  audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)({ latencyHint: "interactive" });
  if (audioCtx.state === "suspended") await audioCtx.resume();

  loopbackLogEl.textContent = "";
  let currentIn = "";
  let currentOut = "";

  const appendLogLine = (line) => {
    loopbackLogEl.textContent += `${line}\n`;
    loopbackLogEl.scrollTop = loopbackLogEl.scrollHeight;
  };

  testPort = chrome.runtime.connect({ name: "gv-translator" });
  testPort.onMessage.addListener((msg) => {
    if (msg.event === "status") {
      if (msg.status === "connected") {
        showMsg(loopbackStatusEl, "连接就绪！请对着耳机用中文说话。", "ok");
      } else if (msg.status === "standby") {
        showMsg(loopbackStatusEl, "通道空闲待机，继续说话将自动恢复。");
      } else if (msg.detail) {
        showMsg(loopbackStatusEl, msg.detail);
      }
    } else if (msg.event === "error") {
      showMsg(loopbackStatusEl, msg.message, "err");
    } else if (msg.event === "data") {
      if (msg.inputText) currentIn += msg.inputText;
      if (msg.outputText) currentOut += msg.outputText;
      if (Array.isArray(msg.audioChunks)) {
        for (const c of msg.audioChunks) {
          play24kChunk(c.data);
        }
      }
      if (msg.interrupted) {
        for (const s of activeSources) { try { s.stop(); } catch {} }
        activeSources.clear();
        nextPlayTime = 0;
      }
      if (msg.turnComplete || msg.generationComplete) {
        if (currentIn) appendLogLine(`你说(中): ${currentIn}`);
        if (currentOut) appendLogLine(`译出(英): ${currentOut}`);
        currentIn = "";
        currentOut = "";
      }
    }
  });

  testPort.postMessage({ cmd: "start", inbound: false, outbound: true });
  testKeepaliveTimer = setInterval(() => {
    if (testPort) {
      try {
        testPort.postMessage({ cmd: "ping" });
      } catch {}
    }
  }, 20000);

  micSource = audioCtx.createMediaStreamSource(micStream);
  micProc = audioCtx.createScriptProcessor(2048, 1, 1);
  micZeroGain = audioCtx.createGain();
  micZeroGain.gain.value = 0;
  micSource.connect(micProc);
  micProc.connect(micZeroGain);
  micZeroGain.connect(audioCtx.destination);

  pcmBuf = [];
  pcmBufLen = 0;
  const targetSamples = Math.round(audioCtx.sampleRate * 0.1);

  micProc.onaudioprocess = (ev) => {
    const ch = ev.inputBuffer.getChannelData(0);
    pcmBuf.push(new Float32Array(ch));
    pcmBufLen += ch.length;
    if (pcmBufLen >= targetSamples && testPort) {
      const merged = new Float32Array(pcmBufLen);
      let off = 0;
      for (const c of pcmBuf) {
        merged.set(c, off);
        off += c.length;
      }
      pcmBuf = [];
      pcmBufLen = 0;

      const rms = window.GVAudioUtils.computeRms(merged);
      micMeterEl.style.width = `${Math.min(100, Math.round(rms * 500))}%`;

      const b64 = window.GVAudioUtils.downsampleTo16kPcmBase64(merged, audioCtx.sampleRate);
      testPort.postMessage({ cmd: "audio", direction: "outbound", data: b64 });
    }
  };

  loopbackBtn.textContent = "停止试讲";
  loopbackBtn.classList.add("danger");
  flushBtn.disabled = false;
  showMsg(loopbackStatusEl, "正在连接 Gemini Live API...");
});

flushBtn.addEventListener("click", () => {
  if (testPort) {
    testPort.postMessage({ cmd: "streamEnd", direction: "outbound" });
  }
});
