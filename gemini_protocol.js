export const DEFAULT_SETTINGS = {
  apiKey: "",
  model: "auto", // "auto" | "gemini-4-live-translate" | "gemini-live-1"
  voiceName: "Kore",
  vertexLocation: "us-central1",
  vertexProjectId: "",
  outboundMode: "auto", // "auto" | "ptt" | "bypass"
  playInboundAudio: false,
  customGlossary: "",
  inboundEnabled: true,
  outboundEnabled: true,
};

export const SUPPORTED_MODELS = [
  "auto",
  "gemini-4-live-translate",
  "gemini-live-1",
];

export function isVertexExpressKey(apiKey) {
  return String(apiKey || "").trim().startsWith("AQ.");
}

export function resolveEffectiveModel(model, apiKey) {
  const isVertex = isVertexExpressKey(apiKey);
  if (isVertex) {
    return "gemini-4-live-translate";
  }
  if (model === "gemini-live-1") return "gemini-live-1";
  // "auto", "gemini-4-live-translate", and any removed legacy model names route to gemini-4-live-translate
  return "gemini-4-live-translate";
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

export function buildTranslateInstruction(direction, customGlossary = "") {
  const glossaryNote =
    customGlossary && customGlossary.trim()
      ? `\nFollow this terminology glossary strictly:\n${customGlossary.trim()}`
      : "";

  if (direction === "inbound") {
    return (
      "You are translating a live customer service phone call (telecom, banking, or account support) into natural Simplified Chinese. " +
      "Translate accurately and completely without omitting details. " +
      "Preserve all numbers, dollar amounts, dates, confirmation codes, account numbers, names, and spelled-out letters accurately. " +
      "Keep brand names, product names, and spelled-out letters or codes intact." +
      glossaryNote
    );
  }

  return (
    "You are translating a caller's speech on a live customer service phone call into clear, polite, natural American English in first-person point of view. " +
    "Translate accurately and completely without omitting details. " +
    "Preserve all numbers, dollar amounts, dates, confirmation codes, names, and spelled-out letters accurately; " +
    "read account numbers, phone numbers, and verification codes clearly digit by digit. " +
    "Keep brand names and product names intact." +
    glossaryNote
  );
}

export function buildInterpreterInstruction(direction, customGlossary = "") {
  const glossaryNote =
    customGlossary && customGlossary.trim()
      ? `\nTerminology / glossary hints (follow strictly):\n${customGlossary.trim()}`
      : "";

  if (direction === "inbound") {
    return (
      "You are a real-time English-to-Simplified-Chinese phone call interpreter for customer service calls (telecom, banking, and support). " +
      "Listen to the caller's English speech and output ONLY the accurate, complete, natural Simplified Chinese translation without omitting any details. " +
      "Preserve all numbers, dollar amounts, dates, confirmation codes, account numbers, names, and spelled-out letters accurately. " +
      "If the audio is silence, static, hold music, or unintelligible noise, remain completely silent and output nothing. " +
      "Never answer questions, never converse with the speaker, never add prefixes like 'Translation:', and never explain." +
      glossaryNote
    );
  }

  return (
    "You are a real-time Simplified-Chinese-to-English phone call voice interpreter for customer service calls (telecom, banking, and support). " +
    "Immediately translate every spoken Chinese phrase from the user into clear, polite, natural American English speech in first-person point of view without omitting any details. " +
    "If the user speaks English words, letters, or numbers directly (such as 'Yes', 'OK', names, emails, or codes), repeat them clearly in English. " +
    "Preserve all numbers, dollar amounts, dates, confirmation codes, and spelled-out letters accurately; read account numbers, phone numbers, and verification codes clearly digit by digit. " +
    "If the audio is silence or background noise, remain completely silent. " +
    "Speak ONLY the English translation for the customer service agent to hear. Never answer the user's questions, never act as a conversational assistant, never explain, and never speak Chinese." +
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
    const targetLanguageCode = direction === "inbound" ? "zh-Hans" : "en";
    const generationConfig = {
      responseModalities: ["AUDIO"],
      translationConfig: {
        targetLanguageCode,
        // Outbound mic is muted in auto/ptt mode, so echo English words/letters/digits spoken by the user.
        // Inbound caller audio is already heard directly, so disable echo to avoid noise/music artifacts.
        echoTargetLanguage: direction === "outbound",
      },
    };
    if (direction === "outbound" && voiceName && voiceName !== "auto") {
      generationConfig.speechConfig = {
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName: VERTEX_VOICES.has(voiceName) ? voiceName : "Kore",
          },
        },
      };
    }
    return {
      setup: {
        model: `projects/${vertexProjectId}/locations/global/publishers/google/models/gemini-4-live-translate`,
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        generationConfig,
        systemInstruction: {
          parts: [
            {
              text: buildTranslateInstruction(direction, customGlossary),
            },
          ],
        },
      },
    };
  }

  if (selectedModel === "gemini-4-live-translate") {
    const targetLanguageCode = direction === "inbound" ? "zh-Hans" : "en";
    const generationConfig = {
      responseModalities: ["AUDIO"],
      translationConfig: {
        targetLanguageCode,
        echoTargetLanguage: direction === "outbound",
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

    return {
      setup: {
        model: `models/${selectedModel}`,
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        generationConfig,
        systemInstruction: {
          parts: [
            {
              text: buildTranslateInstruction(direction, customGlossary),
            },
          ],
        },
      },
    };
  }

  // Native audio conversational model (gemini-live-1):
  // - Must use responseModalities: ["AUDIO"] for both directions (TEXT-only is rejected by native audio models);
  //   inbound subtitles come from outputAudioTranscription.
  // - Use NO_INTERRUPTION so follow-up speech does not cut off translated output mid-sentence.
  // - Enable slidingWindow context compression to avoid the ~15-minute audio session cap on long hold queues.
  const chosenVoice = voiceName && voiceName !== "auto" ? voiceName : "Kore";
  const generationConfig = {
    responseModalities: ["AUDIO"],
    speechConfig: {
      voiceConfig: {
        prebuiltVoiceConfig: {
          voiceName: chosenVoice,
        },
      },
    },
  };

  return {
    setup: {
      model: `models/${selectedModel}`,
      generationConfig,
      systemInstruction: {
        parts: [
          {
            text: buildInterpreterInstruction(direction, customGlossary),
          },
        ],
      },
      realtimeInputConfig: {
        activityHandling: "NO_INTERRUPTION",
      },
      contextWindowCompression: {
        slidingWindow: {},
      },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
    },
  };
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
