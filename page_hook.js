(function () {
  "use strict";

  if (window.__gvPageHookInstalled) return;
  window.__gvPageHookInstalled = true;

  const CHANNEL = "__gv_live_translator__";
  const Utils = window.GVAudioUtils;

  const VAD_RMS_THRESHOLD = 0.0015;
  const VAD_HANGOVER_MS = 2000;

  const state = {
    active: false,
    inboundEnabled: true,
    outboundEnabled: true,
    outboundMode: "auto", // "auto" | "ptt" | "bypass"
    pttPressed: false,
    audioCtx: null,
    zeroGain: null,
    ttsGain: null,
    comfortNoiseBuffer: null,
    nextPlaybackTime: 0,
    inboundNextPlaybackTime: 0,
    activeSources: new Set(),
    virtualMicBuses: new Set(), // { realStream, realMicGain, dest, virtualTrack }
    remoteTrackIds: new Set(),
    micBuf: [],
    micBufLen: 0,
    remoteBuf: [],
    remoteBufLen: 0,
    micGateOpenUntil: 0,
    micSentSinceEnd: false,
    remoteGateOpenUntil: 0,
    remoteSentSinceEnd: false,
  };

  function postToBridge(type, data = {}) {
    window.postMessage({ channel: CHANNEL, from: "page", type, ...data }, "*");
  }

  function ensureAudioContext() {
    if (!state.audioCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      state.audioCtx = new Ctx({ latencyHint: "interactive" });
      state.zeroGain = state.audioCtx.createGain();
      state.zeroGain.gain.value = 0;
      state.zeroGain.connect(state.audioCtx.destination);

      state.ttsGain = state.audioCtx.createGain();
      state.ttsGain.gain.value = 1;

      // Subtle -68 dBFS comfort noise so WebRTC voice activity monitors don't report a dead mic
      const noiseBuf = state.audioCtx.createBuffer(1, state.audioCtx.sampleRate, state.audioCtx.sampleRate);
      const ch = noiseBuf.getChannelData(0);
      for (let i = 0; i < ch.length; i++) {
        ch[i] = (Math.random() * 2 - 1) * 0.00025;
      }
      state.comfortNoiseBuffer = noiseBuf;
    }
    if (state.audioCtx.state === "suspended") {
      state.audioCtx.resume().catch(() => {});
    }
    return state.audioCtx;
  }

  // Resume AudioContext on first user gesture on the page
  ["pointerdown", "keydown"].forEach((evt) => {
    window.addEventListener(
      evt,
      () => {
        if (state.audioCtx && state.audioCtx.state === "suspended") {
          state.audioCtx.resume().catch(() => {});
        }
      },
      { capture: true, passive: true }
    );
  });

  function updateMicRouting() {
    const bypass = !state.active || !state.outboundEnabled || state.outboundMode === "bypass";
    const gainVal = bypass ? 1 : 0;
    for (const bus of state.virtualMicBuses) {
      if (bus.realMicGain) {
        bus.realMicGain.gain.value = gainVal;
      }
      if (bus.comfortGain) {
        bus.comfortGain.gain.value = bypass ? 0 : 1;
      }
    }
  }

  function flushMicBuffer(sampleRate, force = false) {
    // Send ~100ms chunks (at 48kHz, 4800 samples)
    const targetChunkSamples = Math.round(sampleRate * 0.1);
    if (!force && state.micBufLen < targetChunkSamples) return;
    if (state.micBufLen === 0) return;

    const merged = new Float32Array(state.micBufLen);
    let offset = 0;
    for (const chunk of state.micBuf) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    state.micBuf = [];
    state.micBufLen = 0;

    const rms = Utils.computeRms(merged);
    postToBridge("micLevel", { level: rms });

    if (!state.active || !state.outboundEnabled || state.outboundMode === "bypass") return;
    if (state.outboundMode === "ptt") {
      if (!state.pttPressed) return;
      const b64 = Utils.downsampleTo16kPcmBase64(merged, sampleRate);
      postToBridge("audioChunk", { direction: "outbound", data: b64 });
      return;
    }

    const now = Date.now();
    if (rms >= VAD_RMS_THRESHOLD) {
      state.micGateOpenUntil = now + VAD_HANGOVER_MS;
    }
    if (now <= state.micGateOpenUntil) {
      state.micSentSinceEnd = true;
      const b64 = Utils.downsampleTo16kPcmBase64(merged, sampleRate);
      postToBridge("audioChunk", { direction: "outbound", data: b64 });
    } else if (state.micSentSinceEnd) {
      state.micSentSinceEnd = false;
      postToBridge("streamEnd", { direction: "outbound" });
    }
  }

  function flushRemoteBuffer(sampleRate, force = false) {
    const targetChunkSamples = Math.round(sampleRate * 0.1);
    if (!force && state.remoteBufLen < targetChunkSamples) return;
    if (state.remoteBufLen === 0) return;

    const merged = new Float32Array(state.remoteBufLen);
    let offset = 0;
    for (const chunk of state.remoteBuf) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    state.remoteBuf = [];
    state.remoteBufLen = 0;

    const rms = Utils.computeRms(merged);
    postToBridge("remoteLevel", { level: rms });

    if (!state.active || !state.inboundEnabled) return;

    const now = Date.now();
    if (rms >= VAD_RMS_THRESHOLD) {
      state.remoteGateOpenUntil = now + VAD_HANGOVER_MS;
    }
    if (now <= state.remoteGateOpenUntil) {
      state.remoteSentSinceEnd = true;
      const b64 = Utils.downsampleTo16kPcmBase64(merged, sampleRate);
      postToBridge("audioChunk", { direction: "inbound", data: b64 });
    } else if (state.remoteSentSinceEnd) {
      state.remoteSentSinceEnd = false;
      postToBridge("streamEnd", { direction: "inbound" });
    }
  }

  function attachMicCapture(ctx, realSource) {
    const proc = ctx.createScriptProcessor(2048, 1, 1);
    proc.onaudioprocess = (ev) => {
      const input = ev.inputBuffer.getChannelData(0);
      state.micBuf.push(new Float32Array(input));
      state.micBufLen += input.length;
      flushMicBuffer(ctx.sampleRate, false);
    };
    realSource.connect(proc);
    proc.connect(state.zeroGain);
    return proc;
  }

  function attachRemoteTrack(track) {
    if (!track || track.kind !== "audio" || state.remoteTrackIds.has(track.id)) return;
    state.remoteTrackIds.add(track.id);

    const ctx = ensureAudioContext();
    const remoteStream = new MediaStream([track]);
    const source = ctx.createMediaStreamSource(remoteStream);
    const proc = ctx.createScriptProcessor(2048, 1, 1);

    proc.onaudioprocess = (ev) => {
      const input = ev.inputBuffer.getChannelData(0);
      state.remoteBuf.push(new Float32Array(input));
      state.remoteBufLen += input.length;
      flushRemoteBuffer(ctx.sampleRate, false);
    };

    source.connect(proc);
    proc.connect(state.zeroGain);

    track.addEventListener("ended", () => {
      try {
        source.disconnect();
        proc.disconnect();
      } catch {
        // Ignore
      }
      state.remoteTrackIds.delete(track.id);
      postToBridge("remoteTrackState", { active: state.remoteTrackIds.size > 0 });
    });

    postToBridge("remoteTrackState", { active: true });
  }

  function stopQueuedTtsAudio() {
    for (const src of state.activeSources) {
      try {
        src.stop();
        src.disconnect();
      } catch {
        // Ignore
      }
    }
    state.activeSources.clear();
    state.nextPlaybackTime = 0;
  }

  function playTtsPcm24k(base64Data, toLocalMonitor = false) {
    const ctx = ensureAudioContext();
    const samples = Utils.base64Pcm16ToFloat32(base64Data);
    if (samples.length === 0) return;

    const buffer = ctx.createBuffer(1, samples.length, 24000);
    buffer.copyToChannel(samples, 0);

    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(state.ttsGain);
    if (toLocalMonitor) {
      src.connect(ctx.destination);
    }

    const now = ctx.currentTime;
    if (state.nextPlaybackTime < now + 0.02) {
      state.nextPlaybackTime = now + 0.04;
    }

    const startAt = state.nextPlaybackTime;
    state.nextPlaybackTime = startAt + buffer.duration;
    state.activeSources.add(src);
    src.onended = () => {
      state.activeSources.delete(src);
    };
    src.start(startAt);
  }

  // 1. Intercept navigator.mediaDevices.getUserMedia to inject translated English voice into Google Voice mic
  if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
    const origGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);

    navigator.mediaDevices.getUserMedia = async function (constraints) {
      const realStream = await origGetUserMedia(constraints);
      if (!constraints || !constraints.audio) {
        return realStream;
      }

      try {
        const ctx = ensureAudioContext();
        const realSource = ctx.createMediaStreamSource(realStream);
        const realMicGain = ctx.createGain();
        const comfortGain = ctx.createGain();
        const dest = ctx.createMediaStreamDestination();

        const bypass = !state.active || !state.outboundEnabled || state.outboundMode === "bypass";
        realMicGain.gain.value = bypass ? 1 : 0;
        comfortGain.gain.value = bypass ? 0 : 1;

        const comfortSrc = ctx.createBufferSource();
        comfortSrc.buffer = state.comfortNoiseBuffer;
        comfortSrc.loop = true;
        comfortSrc.connect(comfortGain);
        comfortGain.connect(dest);
        comfortSrc.start();

        realSource.connect(realMicGain);
        realMicGain.connect(dest);
        state.ttsGain.connect(dest);

        const micProc = attachMicCapture(ctx, realSource);

        // Preserve any video tracks if requested alongside audio
        const outStream = new MediaStream();
        const realAudioTrack = realStream.getAudioTracks()[0];
        const virtualAudioTrack = dest.stream.getAudioTracks()[0];
        if (virtualAudioTrack) {
          if (realAudioTrack) {
            ["getSettings", "getConstraints", "getCapabilities"].forEach((fn) => {
              if (typeof realAudioTrack[fn] === "function") {
                try {
                  virtualAudioTrack[fn] = () => realAudioTrack[fn]();
                } catch {}
              }
            });
          }

          const origStop = virtualAudioTrack.stop.bind(virtualAudioTrack);
          const bus = { realStream, realMicGain, comfortGain, dest, virtualTrack: virtualAudioTrack };
          state.virtualMicBuses.add(bus);

          virtualAudioTrack.stop = function () {
            state.virtualMicBuses.delete(bus);
            try {
              state.ttsGain.disconnect(dest);
            } catch {
              // Ignore
            }
            try {
              comfortSrc.stop();
              comfortSrc.disconnect();
              comfortGain.disconnect();
            } catch {
              // Ignore
            }
            try {
              realSource.disconnect();
              realMicGain.disconnect();
              micProc.disconnect();
            } catch {
              // Ignore
            }
            realStream.getAudioTracks().forEach((t) => {
              try {
                t.stop();
              } catch {
                // Ignore
              }
            });
            postToBridge("micHookState", { hooked: state.virtualMicBuses.size > 0 });
            return origStop();
          };

          outStream.addTrack(virtualAudioTrack);
        }

        realStream.getVideoTracks().forEach((t) => outStream.addTrack(t));
        postToBridge("micHookState", { hooked: true });
        return outStream;
      } catch (err) {
        postToBridge("hookWarning", { message: `麦克风接管失败，已回退原声: ${err.message}` });
        return realStream;
      }
    };
  }

  // 2. Intercept RTCPeerConnection to capture incoming caller English audio track cleanly
  if (window.RTCPeerConnection) {
    const OrigPC = window.RTCPeerConnection;
    function WrappedRTCPeerConnection(...args) {
      const pc = new OrigPC(...args);
      pc.addEventListener("track", (event) => {
        if (event.track && event.track.kind === "audio") {
          attachRemoteTrack(event.track);
        }
      });
      return pc;
    }
    WrappedRTCPeerConnection.prototype = OrigPC.prototype;
    Object.setPrototypeOf(WrappedRTCPeerConnection, OrigPC);
    window.RTCPeerConnection = WrappedRTCPeerConnection;
  }

  // 3. Control messages from content script (ISOLATED world)
  window.addEventListener("message", (event) => {
    if (event.source !== window || !event.data || event.data.channel !== CHANNEL || event.data.from !== "bridge") {
      return;
    }
    const msg = event.data;

    if (msg.type === "setState") {
      state.active = Boolean(msg.active);
      if (typeof msg.inboundEnabled === "boolean") state.inboundEnabled = msg.inboundEnabled;
      if (typeof msg.outboundEnabled === "boolean") state.outboundEnabled = msg.outboundEnabled;
      if (msg.outboundMode) state.outboundMode = msg.outboundMode;
      if (state.active) {
        ensureAudioContext();
      } else {
        stopQueuedTtsAudio();
        state.micBuf = [];
        state.micBufLen = 0;
        state.remoteBuf = [];
        state.remoteBufLen = 0;
        state.micGateOpenUntil = 0;
        state.remoteGateOpenUntil = 0;
        state.micSentSinceEnd = false;
        state.remoteSentSinceEnd = false;
      }
      updateMicRouting();
      return;
    }

    if (msg.type === "setPtt") {
      const next = Boolean(msg.pressed);
      if (state.pttPressed && !next && state.audioCtx) {
        flushMicBuffer(state.audioCtx.sampleRate, true);
        postToBridge("streamEnd", { direction: "outbound" });
      }
      state.pttPressed = next;
      return;
    }

    if (msg.type === "playTts") {
      if (state.active && state.outboundEnabled && state.outboundMode !== "bypass") {
        playTtsPcm24k(msg.data, Boolean(msg.localMonitor));
      }
      return;
    }

    if (msg.type === "playInboundMonitor") {
      if (state.active && state.inboundEnabled) {
        const ctx = ensureAudioContext();
        const samples = Utils.base64Pcm16ToFloat32(msg.data);
        if (samples.length > 0) {
          const buffer = ctx.createBuffer(1, samples.length, 24000);
          buffer.copyToChannel(samples, 0);
          const src = ctx.createBufferSource();
          src.buffer = buffer;
          src.connect(ctx.destination);
          const now = ctx.currentTime;
          if (state.inboundNextPlaybackTime < now + 0.02) {
            state.inboundNextPlaybackTime = now + 0.04;
          }
          const startAt = state.inboundNextPlaybackTime;
          state.inboundNextPlaybackTime = startAt + buffer.duration;
          src.start(startAt);
        }
      }
      return;
    }

    if (msg.type === "interruptTts") {
      stopQueuedTtsAudio();
    }
  });
})();
