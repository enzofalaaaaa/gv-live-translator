export const DEFAULT_SETTINGS = {
  apiKey: "",
  model: "auto", // "auto" | "gemini-3.8-live" | "gemini-live-1" | "gemini-4-live-translate" | "gemini-live-2.5-flash-native-audio"
  voiceName: "Kore",
  vertexLocation: "us-central1",
  vertexProjectId: "",
  outboundMode: "auto", // "auto" | "ptt" | "bypass"
  playInboundAudio: false, // Only applies when using audio-output models
  customGlossary: "",
  inboundEnabled: true,
  outboundEnabled: true,
};

export const SUPPORTED_MODELS = [
  "auto",
  "gemini-live-1",
  "gemini-4-live-translate",
  "gemini-3.8-live",
  "gemini-live-2.5-flash-native-audio",
];

export function isVertexExpressKey(apiKey) {
  return String(apiKey || "").trim().startsWith("AQ.");
}

export function resolveEffectiveModel(model, apiKey) {
  const isVertex = isVertexExpressKey(apiKey);
  if (isVertex) {
    if (model === "gemini-3.8-live") return "gemini-3.8-live";
    if (model === "gemini-live-2.5-flash-native-audio") return "gemini-live-2.5-flash-native-audio";
    return "gemini-4-live-translate";
  }
  if (model === "gemini-4-live-translate") return "gemini-4-live-translate";
  if (model === "gemini-3.8-live") return "gemini-3.8-live";
  return "gemini-live-1";
}

export function buildWsUrl(apiKey, location = "us-central1", model = "auto") {
  const cleanKey = String(apiKey || "").trim();
  if (!cleanKey) {
    throw new Error("缺少 Gemini API Key，请先在扩展设置中填写。");
  }
  if (isVertexExpressKey(cleanKey)) {
    const effective = resolveEffectiveModel(model, cleanKey);
    if (effective === "gemini-4-live-translate") {
      return `wss://aiplatform.googleapis.com/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent?key=${encodeURIComponent(cleanKey)}`;
    }
    const loc = String(location || "us-central1").trim();
    return `wss://${loc}-aiplatform.googleapis.com/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent?key=${encodeURIComponent(cleanKey)}`;
  }
  return `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(cleanKey)}`;
}

export function extractVertexProjectIdFromText(text) {
  const m = String(text || "").match(/projects\/(\d+)\//);
  return m ? m[1] : "";
}

export function buildInterpreterInstruction(direction, customGlossary = "") {
  const glossaryNote = customGlossary && customGlossary.trim()
    ? `\nTerminology / glossary hints (follow strictly):\n${customGlossary.trim()}`
    : "";

  if (direction === "inbound") {
    return (
      "You are a silent real-time English-to-Simplified-Chinese phone call interpreter. " +
      "Listen to the caller's English speech and output ONLY the concise, natural Simplified Chinese translation. " +
      "If the audio is silence, static, hold music, or unintelligible noise, output nothing at all. " +
      "Do not answer questions, do not converse with the speaker, do not add prefixes like 'Translation:', and do not explain." +
      glossaryNote
    );
  }

  return (
    "You are a real-time Simplified-Chinese-to-English phone call voice interpreter. " +
    "Immediately translate every spoken Chinese phrase from the user into natural, clear, conversational American English speech, preserving first-person point of view. " +
    "If the audio is silence or background noise, remain completely silent. " +
    "Speak ONLY the English translation for the caller to hear. Never reply to the user, never explain, and never speak Chinese." +
    glossaryNote
  );
}

export function buildSetupMessage({
  direction,
  model = "auto",
  voiceName = "Kore",
  customGlossary = "",
  apiKey = "",
  vertexLocation = "us-central1",
  vertexProjectId = "",
}) {
  const isVertex = isVertexExpressKey(apiKey);
  const selectedModel = resolveEffectiveModel(model, apiKey);

  if (isVertex) {
    if (!vertexProjectId) {
      throw new Error("未能获取 Vertex AI 项目编号，请点击“测试连通”自动探测。");
    }
    const VERTEX_VOICES = new Set(["Kore", "Aoede", "Puck", "Charon"]);
    if (selectedModel === "gemini-4-live-translate") {
      const targetLanguageCode = direction === "inbound" ? "zh-Hans" : "en";
      const generationConfig = {
        responseModalities: ["AUDIO"],
        translationConfig: {
          targetLanguageCode,
          echoTargetLanguage: false,
        },
      };
      if (direction === "outbound" && voiceName !== "auto") {
        generationConfig.speechConfig = {
          voiceConfig: {
            prebuiltVoiceConfig: {
              voiceName: VERTEX_VOICES.has(voiceName) ? voiceName : "Kore",
            },
          },
        };
      }
      const setup = {
        model: `projects/${vertexProjectId}/locations/global/publishers/google/models/gemini-4-live-translate`,
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        generationConfig,
      };
      if (customGlossary && customGlossary.trim()) {
        setup.systemInstruction = {
          parts: [
            {
              text:
                direction === "inbound"
                  ? `Translate spoken English into natural Simplified Chinese. Follow this glossary:\n${customGlossary.trim()}`
                  : `Translate spoken Chinese into natural American English. Follow this glossary:\n${customGlossary.trim()}`,
            },
          ],
        };
      }
      return { setup };
    }

    const loc = String(vertexLocation || "us-central1").trim();
    const chosenVoice = VERTEX_VOICES.has(voiceName) ? voiceName : "Kore";
    return {
      setup: {
        model: `projects/${vertexProjectId}/locations/${loc}/publishers/google/models/${selectedModel}`,
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: {
                voiceName: chosenVoice,
              },
            },
          },
        },
        systemInstruction: {
          parts: [
            {
              text: buildInterpreterInstruction(direction, customGlossary),
            },
          ],
        },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
      },
    };
  }

  if (selectedModel === "gemini-4-live-translate") {
    const targetLanguageCode = direction === "inbound" ? "zh-Hans" : "en";
    const generationConfig = {
      responseModalities: ["AUDIO"],
      translationConfig: {
        targetLanguageCode,
        echoTargetLanguage: false,
      },
    };
    if (direction === "outbound" && voiceName && voiceName !== "auto") {
      generationConfig.speechConfig = {
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName,
          },
        },
      };
    }

    const setup = {
      model: `models/${selectedModel}`,
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      generationConfig,
    };

    if (customGlossary && customGlossary.trim()) {
      setup.systemInstruction = {
        parts: [
          {
            text:
              direction === "inbound"
                ? `Translate spoken English into natural Simplified Chinese. Follow this glossary:\n${customGlossary.trim()}`
                : `Translate spoken Chinese into natural American English. Follow this glossary:\n${customGlossary.trim()}`,
          },
        ],
      };
    }
    return { setup };
  }

  const generationConfig =
    direction === "inbound"
      ? {
          responseModalities: ["TEXT"],
        }
      : {
          responseModalities: ["AUDIO"],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: {
                voiceName: voiceName && voiceName !== "auto" ? voiceName : "Kore",
              },
            },
          },
        };

  const setup = {
    model: `models/${selectedModel}`,
    generationConfig,
    systemInstruction: {
      parts: [
        {
          text: buildInterpreterInstruction(direction, customGlossary),
        },
      ],
    },
    inputAudioTranscription: {},
  };

  if (direction === "outbound") {
    setup.outputAudioTranscription = {};
  }

  return { setup };
}

export function buildAudioInputMessage(base64Pcm16k) {
  return {
    realtimeInput: {
      audio: {
        data: base64Pcm16k,
        mimeType: "audio/pcm;rate=16000",
      },
    },
  };
}

export function buildAudioStreamEndMessage() {
  return {
    realtimeInput: {
      audioStreamEnd: true,
    },
  };
}

export function isTrivialZeroPcmBase64(b64) {
  if (!b64 || typeof b64 !== "string") return true;
  if (b64.length <= 8 && /^A*=*$/.test(b64)) return true;
  return false;
}

export function parseServerMessage(raw) {
  if (!raw || typeof raw !== "object") {
    return { type: "unknown" };
  }

  if (raw.error) {
    return {
      type: "error",
      code: raw.error.code || "",
      message: raw.error.message || JSON.stringify(raw.error),
    };
  }

  if (raw.setupComplete !== undefined) {
    return { type: "setupComplete" };
  }

  if (raw.goAway) {
    return {
      type: "goAway",
      timeLeft: raw.goAway.timeLeft || "",
    };
  }

  const sc = raw.serverContent;
  if (!sc) {
    return { type: "noop" };
  }

  const textParts = [];
  const audioChunks = [];

  if (sc.modelTurn && Array.isArray(sc.modelTurn.parts)) {
    for (const part of sc.modelTurn.parts) {
      if (typeof part.text === "string" && part.text.length > 0 && !part.thought) {
        textParts.push(part.text);
      }
      if (part.inlineData && typeof part.inlineData.data === "string") {
        const mime = String(part.inlineData.mimeType || "");
        if (!mime || mime.startsWith("audio/")) {
          if (!isTrivialZeroPcmBase64(part.inlineData.data)) {
            audioChunks.push({
              data: part.inlineData.data,
              mimeType: mime || "audio/pcm;rate=24000",
            });
          }
        }
      }
    }
  }

  return {
    type: "serverContent",
    inputText: sc.inputTranscription?.text || "",
    outputText: sc.outputTranscription?.text || "",
    modelText: textParts.join(""),
    audioChunks,
    turnComplete: Boolean(sc.turnComplete),
    generationComplete: Boolean(sc.generationComplete),
    interrupted: Boolean(sc.interrupted),
  };
}
