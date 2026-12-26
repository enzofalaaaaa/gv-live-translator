import * as protocol from "../gemini_protocol.js";

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${msg}`);
  }
}

// 1. Check buildWsUrl
const url = protocol.buildWsUrl(" AIzaTestKey+1 ");
assert(
  url ===
    "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=AIzaTestKey%2B1",
  `Unexpected WS URL: ${url}`
);

let threwEmpty = false;
try {
  protocol.buildWsUrl("   ");
} catch {
  threwEmpty = true;
}
assert(threwEmpty, "Empty API key should throw");

// 2. Check gemini-live-1 inbound & outbound setup
const inLive1 = protocol.buildSetupMessage({
  direction: "inbound",
  model: "gemini-live-1",
  customGlossary: "Chase, Red Pocket",
});
assert(inLive1.setup.model === "models/gemini-live-1", "inbound model mismatch");
assert(
  JSON.stringify(inLive1.setup.generationConfig.responseModalities) === '["TEXT"]',
  "inbound gemini-live-1 should request TEXT"
);
assert(
  inLive1.setup.systemInstruction.parts[0].text.includes("Chase, Red Pocket"),
  "custom glossary should be included"
);

const outLive1 = protocol.buildSetupMessage({
  direction: "outbound",
  model: "gemini-live-1",
  voiceName: "Kore",
});
assert(
  JSON.stringify(outLive1.setup.generationConfig.responseModalities) === '["AUDIO"]',
  "outbound gemini-live-1 should request AUDIO"
);
assert(
  outLive1.setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName === "Kore",
  "voiceName should be Kore"
);

// 3. Check gemini-4-live-translate setup
const inTranslate = protocol.buildSetupMessage({
  direction: "inbound",
  model: "gemini-4-live-translate",
});
assert(
  inTranslate.setup.generationConfig.translationConfig.targetLanguageCode === "zh-Hans",
  "inbound translate targetLanguageCode should be zh-Hans"
);

const outTranslate = protocol.buildSetupMessage({
  direction: "outbound",
  model: "gemini-4-live-translate",
  voiceName: "auto",
});
assert(
  outTranslate.setup.generationConfig.translationConfig.targetLanguageCode === "en",
  "outbound translate targetLanguageCode should be en"
);
assert(
  !outTranslate.setup.generationConfig.speechConfig,
  "auto voice should omit speechConfig for voice replication"
);

// 4. Check realtimeInput message
const audioMsg = protocol.buildAudioInputMessage("AQID");
assert(
  audioMsg.realtimeInput.audio.mimeType === "audio/pcm;rate=16000" &&
    audioMsg.realtimeInput.audio.data === "AQID",
  "realtimeInput.audio format mismatch"
);

// 5. Check parseServerMessage filtering tiny zero PCM chunks
const parsed = protocol.parseServerMessage({
  serverContent: {
    inputTranscription: { text: "Hello " },
    outputTranscription: { text: "你好" },
    modelTurn: {
      parts: [
        { thought: true, text: "internal thinking should be ignored" },
        { text: "你好" },
        { inlineData: { mimeType: "audio/pcm;rate=24000", data: "AAAA" } },
        { inlineData: { mimeType: "audio/pcm;rate=24000", data: "AQIDBAUGBwg=" } },
      ],
    },
    turnComplete: true,
  },
});
assert(parsed.type === "serverContent", "parsed type mismatch");
assert(parsed.inputText === "Hello ", "inputText mismatch");
assert(parsed.outputText === "你好", "outputText mismatch");
assert(parsed.modelText === "你好", "modelText mismatch");
assert(parsed.audioChunks.length === 1, `expected 1 valid audio chunk, got ${parsed.audioChunks.length}`);
assert(parsed.turnComplete === true, "turnComplete mismatch");

// 6. Check Vertex Express Mode (AQ. key)
assert(protocol.isVertexExpressKey("AQ.DummyVertexExpressKeyForTest") === true, "AQ. key should be detected as Vertex");
assert(protocol.isVertexExpressKey("AIzaTest") === false, "AIza key should not be detected as Vertex");

const vertexTranslateUrl = protocol.buildWsUrl("AQ.DummyVertexExpressKey", "us-central1", "auto");
assert(
  vertexTranslateUrl ===
    "wss://aiplatform.googleapis.com/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent?key=AQ.DummyVertexExpressKey",
  `Unexpected Vertex global translate WS URL: ${vertexTranslateUrl}`
);

const vertexLiveUrl = protocol.buildWsUrl("AQ.DummyVertexExpressKey", "us-central1", "gemini-3.8-live");
assert(
  vertexLiveUrl ===
    "wss://us-central1-aiplatform.googleapis.com/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent?key=AQ.DummyVertexExpressKey",
  `Unexpected Vertex regional live WS URL: ${vertexLiveUrl}`
);

const parsedProj = protocol.extractVertexProjectIdFromText(
  "Publisher model `projects/123456789012/locations/asia-southeast1/publishers/google/models/x` not found"
);
assert(parsedProj === "123456789012", `Unexpected projectId: ${parsedProj}`);

const vertexTranslateIn = protocol.buildSetupMessage({
  direction: "inbound",
  model: "auto",
  voiceName: "Fola",
  apiKey: "AQ.DummyVertexExpressKey",
  vertexLocation: "us-central1",
  vertexProjectId: "123456789012",
});
assert(
  vertexTranslateIn.setup.model ===
    "projects/123456789012/locations/global/publishers/google/models/gemini-4-live-translate",
  `Unexpected Vertex translate model: ${vertexTranslateIn.setup.model}`
);
assert(
  vertexTranslateIn.setup.generationConfig.translationConfig.targetLanguageCode === "zh-Hans",
  "Inbound translate targetLanguageCode should be zh-Hans"
);

const vertexLiveOut = protocol.buildSetupMessage({
  direction: "outbound",
  model: "gemini-3.8-live",
  voiceName: "Fola",
  apiKey: "AQ.DummyVertexExpressKey",
  vertexLocation: "us-central1",
  vertexProjectId: "123456789012",
});
assert(
  vertexLiveOut.setup.model ===
    "projects/123456789012/locations/us-central1/publishers/google/models/gemini-3.8-live",
  `Unexpected Vertex 3.8 model: ${vertexLiveOut.setup.model}`
);
assert(
  vertexLiveOut.setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName === "Kore",
  "Vertex setup should fallback Fola to Kore"
);
assert(
  JSON.stringify(vertexLiveOut.setup.generationConfig.responseModalities) === '["AUDIO"]',
  "Vertex Live setup must use AUDIO modality"
);

print("protocol_tests_passed");
