import { DEFAULT_SETTINGS, SUPPORTED_MODELS } from "./gemini_protocol.js";

const apiKeyEl = document.getElementById("apiKey");
const modelEl = document.getElementById("model");
const statusEl = document.getElementById("status");

function setStatus(text, kind = "") {
  statusEl.textContent = text;
  statusEl.className = kind;
}

let loadedApiKey = "";

chrome.storage.local.get(DEFAULT_SETTINGS, (stored) => {
  loadedApiKey = (stored.apiKey || "").trim();
  apiKeyEl.value = stored.apiKey || "";
  modelEl.value = SUPPORTED_MODELS.includes(stored.model) ? stored.model : "auto";
  if (stored.apiKey) {
    setStatus("已配置 API Key（保存在本机）。", "ok");
  } else {
    setStatus("尚未填写 API Key，请先粘贴并保存。");
  }
});

document.getElementById("saveBtn").addEventListener("click", () => {
  const apiKey = apiKeyEl.value.trim();
  const model = modelEl.value;
  const payload = { apiKey, model };
  if (apiKey !== loadedApiKey) {
    payload.vertexProjectId = "";
  }
  chrome.storage.local.set(payload, () => {
    loadedApiKey = apiKey;
    setStatus(apiKey ? "已保存 API Key 和模型设置。" : "已清空 API Key。", apiKey ? "ok" : "");
  });
});

document.getElementById("testBtn").addEventListener("click", () => {
  const apiKey = apiKeyEl.value.trim();
  const model = modelEl.value;
  setStatus("正在连接 Gemini Live API...");
  chrome.runtime.sendMessage(
    { type: "testApiConnection", apiKey, model },
    (res) => {
      if (chrome.runtime.lastError) {
        setStatus(`测试失败: ${chrome.runtime.lastError.message}`, "err");
        return;
      }
      setStatus(res?.message || "未知响应", res?.ok ? "ok" : "err");
    }
  );
});

document.getElementById("openGvBtn").addEventListener("click", () => {
  chrome.tabs.create({ url: "https://voice.google.com" });
});

document.getElementById("openOptsBtn").addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
});
