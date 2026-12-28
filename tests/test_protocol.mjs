import * as protocol from "../gemini_protocol.js";

const log = typeof print === "function" ? print : console.log;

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

// 2. Check auto and legacy model routing
assert(
  protocol.resolveEffectiveModel("auto", "AIzaTest") === "gemini-4-live-translate",
  "AI Studio auto should route to gemini-4-live-translate"
);
assert(
  protocol.resolveEffectiveModel("auto", "AQ.DummyVertexExpressKey") === "gemini-4-live-translate",
  "Vertex auto should route to gemini-4-live-translate"
);
assert(
  protocol.resolveEffectiveModel("gemini-live-1", "AIzaTest") === "gemini-live-1",
  "AI Studio explicit gemini-live-1 should stay gemini-live-1"
);
assert(
  protocol.resolveEffectiveModel("gemini-3.8-live", "AIzaTest") === "gemini-4-live-translate",
  "Legacy model should fall back to gemini-4-live-translate"
);
assert(
  protocol.resolveEffectiveModel("gemini-live-2.5-flash-native-audio", "AQ.DummyVertexExpressKey") ===
    "gemini-4-live-translate",
  "Legacy Vertex model should fall back to gemini-4-live-translate"
);

// 3. Check gemini-live-1 inbound & outbound setup (native audio requires AUDIO modality + outputAudioTranscription + NO_INTERRUPTION + slidingWindow)
const inLive1 = protocol.buildSetupMessage({
  direction: "inbound",
  model: "gemini-live-1",
  customGlossary: "Chase, Red Pocket",
});
assert(inLive1.setup.model === "models/gemini-live-1", "inbound model mismatch");
assert(
  JSON.stringify(inLive1.setup.generationConfig.responseModalities) === '["AUDIO"]',
  "inbound gemini-live-1 must request AUDIO (native audio model)"
);
assert(
  Boolean(inLive1.setup.outputAudioTranscription),
  "inbound gemini-live-1 must enable outputAudioTranscription for Chinese subtitles"
);
assert(
  inLive1.setup.realtimeInputConfig?.activityHandling === "NO_INTERRUPTION",
  "gemini-live-1 should use NO_INTERRUPTION to prevent truncating translations"
);
assert(
  Boolean(inLive1.setup.contextWindowCompression?.slidingWindow),
  "gemini-live-1 should enable slidingWindow compression for long calls"
);
assert(
  inLive1.setup.systemInstruction.parts[0].text.includes("Chase, Red Pocket"),
  "custom glossary should be included"
);
assert(
  !inLive1.setup.systemInstruction.parts[0].text.includes("concise"),
  "inbound prompt should not ask for concise translation that might omit details"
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
assert(
  outLive1.setup.realtimeInputConfig?.activityHandling === "NO_INTERRUPTION",
  "outbound gemini-live-1 should use NO_INTERRUPTION"
);

// 4. Check gemini-4-live-translate setup
const inTranslate = protocol.buildSetupMessage({
  direction: "inbound",
  model: "gemini-4-live-translate",
});
assert(
  inTranslate.setup.generationConfig.translationConfig.targetLanguageCode === "zh-Hans",
  "inbound translate targetLanguageCode should be zh-Hans"
);
assert(
  inTranslate.setup.generationConfig.translationConfig.echoTargetLanguage === false,
  "inbound translate should keep echoTargetLanguage=false"
);
assert(
  Boolean(inTranslate.setup.systemInstruction?.parts?.[0]?.text),
  "inbound translate should always include customer-service systemInstruction"
);
assert(
  !inTranslate.setup.realtimeInputConfig && !inTranslate.setup.contextWindowCompression,
  "gemini-4-live-translate should not send unsupported conversational config fields"
);

const outTranslate = protocol.buildSetupMessage({
  direction: "outbound",
  model: "gemini-4-live-translate",
  voiceName: "auto",
  customGlossary: "SSN, Chase",
});
assert(
  outTranslate.setup.generationConfig.translationConfig.targetLanguageCode === "en",
  "outbound translate targetLanguageCode should be en"
);
assert(
  outTranslate.setup.generationConfig.translationConfig.echoTargetLanguage === true,
  "outbound translate must set echoTargetLanguage=true so user-spoken English passes through"
);
assert(
  !outTranslate.setup.generationConfig.speechConfig,
  "auto voice should omit speechConfig for voice replication"
);
assert(
  outTranslate.setup.systemInstruction.parts[0].text.includes("SSN, Chase"),
  "outbound translate should append custom glossary"
);

// 5. Check realtimeInput message
const audioMsg = protocol.buildAudioInputMessage("AQID");
assert(
  audioMsg.realtimeInput.audio.mimeType === "audio/pcm;rate=16000" &&
    audioMsg.realtimeInput.audio.data === "AQID",
  "realtimeInput.audio format mismatch"
);

// 6. Check parseServerMessage filtering tiny zero PCM chunks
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

// 7. Check Vertex Express Mode (AQ. key)
assert(protocol.isVertexExpressKey("AQ.DummyVertexExpressKeyForTest") === true, "AQ. key should be detected as Vertex");
assert(protocol.isVertexExpressKey("AIzaTest") === false, "AIza key should not be detected as Vertex");

const vertexTranslateUrl = protocol.buildWsUrl("AQ.DummyVertexExpressKey", "us-central1", "auto");
assert(
  vertexTranslateUrl ===
    "wss://aiplatform.googleapis.com/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent?key=AQ.DummyVertexExpressKey",
  `Unexpected Vertex global translate WS URL: ${vertexTranslateUrl}`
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
assert(
  vertexTranslateIn.setup.generationConfig.translationConfig.echoTargetLanguage === false,
  "Vertex inbound should set echoTargetLanguage=false"
);

const vertexTranslateOut = protocol.buildSetupMessage({
  direction: "outbound",
  model: "auto",
  voiceName: "Fola",
  apiKey: "AQ.DummyVertexExpressKey",
  vertexLocation: "us-central1",
  vertexProjectId: "123456789012",
});
assert(
  vertexTranslateOut.setup.generationConfig.translationConfig.echoTargetLanguage === true,
  "Vertex outbound should set echoTargetLanguage=true"
);
assert(
  vertexTranslateOut.setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName === "Kore",
  "Vertex setup should fallback Fola to Kore"
);

log("protocol_tests_passed");
