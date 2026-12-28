(function () {
  "use strict";

  if (window.__gvPageHookInstalled) return;
  window.__gvPageHookInstalled = true;

  const CHANNEL = "__gv_live_translator__";
  const TARGET_ORIGIN = window.location.origin;
  const Utils = window.GVAudioUtils;

  const VAD_RMS_THRESHOLD = 0.0015;
  const OUTBOUND_VAD_HANGOVER_MS = 850;
  const INBOUND_VAD_HANGOVER_MS = 1800;
  const VAD_PREROLL_CHUNKS = 2; // ~200ms pre-roll so the first syllable of a sentence is never clipped
  const PC_DISCONNECT_GRACE_MS = 3000;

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
    inboundActiveSources: new Set(),
    virtualMicBuses: new Set(), // { realStream, realMicGain, comfortGain, dest, virtualTrack, micBuf, micBufLen, micPreRoll, micProc }
    remoteTracks: new Map(), // trackId -> { track, pc, source, onEnded }
    remoteMixerGain: null,
    remoteProc: null,
    remoteBuf: [],
    remoteBufLen: 0,
    remotePreRoll: [],
    micGateOpenUntil: 0,
    micSentSinceEnd: false,
    remoteGateOpenUntil: 0,
    remoteSentSinceEnd: false,
  };

  function postToBridge(type, data = {}) {
    window.postMessage({ channel: CHANNEL, from: "page", type, ...data }, TARGET_ORIGIN);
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

  function getActiveMicBus() {
    let latest = null;
    for (const bus of state.virtualMicBuses) {
      latest = bus;
    }
    return latest;
  }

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

  function flushMicBuffer(bus, sampleRate, force = false) {
    if (!bus) return;
    // Send ~100ms chunks (at 48kHz, 4800 samples)
    const targetChunkSamples = Math.round(sampleRate * 0.1);
    if (!force && bus.micBufLen < targetChunkSamples) return;
    if (bus.micBufLen === 0) return;

    const merged = new Float32Array(bus.micBufLen);
    let offset = 0;
    for (const chunk of bus.micBuf) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    bus.micBuf = [];
    bus.micBufLen = 0;

    const rms = Utils.computeRms(merged);
    postToBridge("micLevel", { level: rms });

    if (!state.active || !state.outboundEnabled || state.outboundMode === "bypass") return;
    if (state.outboundMode === "ptt") {
      bus.micPreRoll = [];
      if (!state.pttPressed) return;
      state.micSentSinceEnd = true;
      const b64 = Utils.downsampleTo16kPcmBase64(merged, sampleRate);
      postToBridge("audioChunk", { direction: "outbound", data: b64 });
      return;
    }

    const now = Date.now();
    const wasGateOpen = now <= state.micGateOpenUntil;
    if (rms >= VAD_RMS_THRESHOLD) {
      state.micGateOpenUntil = now + OUTBOUND_VAD_HANGOVER_MS;
    }
    if (now <= state.micGateOpenUntil) {
      if (!wasGateOpen && bus.micPreRoll.length > 0) {
        for (const preChunk of bus.micPreRoll) {
          const preB64 = Utils.downsampleTo16kPcmBase64(preChunk, sampleRate);
          postToBridge("audioChunk", { direction: "outbound", data: preB64 });
        }
        bus.micPreRoll = [];
      }
      state.micSentSinceEnd = true;
      const b64 = Utils.downsampleTo16kPcmBase64(merged, sampleRate);
      postToBridge("audioChunk", { direction: "outbound", data: b64 });
    } else {
      if (state.micSentSinceEnd) {
        state.micSentSinceEnd = false;
        postToBridge("streamEnd", { direction: "outbound" });
      }
      bus.micPreRoll.push(merged);
      if (bus.micPreRoll.length > VAD_PREROLL_CHUNKS) {
        bus.micPreRoll.shift();
      }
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
    const wasGateOpen = now <= state.remoteGateOpenUntil;
    if (rms >= VAD_RMS_THRESHOLD) {
      state.remoteGateOpenUntil = now + INBOUND_VAD_HANGOVER_MS;
    }
    if (now <= state.remoteGateOpenUntil) {
      if (!wasGateOpen && state.remotePreRoll.length > 0) {
        for (const preChunk of state.remotePreRoll) {
          const preB64 = Utils.downsampleTo16kPcmBase64(preChunk, sampleRate);
          postToBridge("audioChunk", { direction: "inbound", data: preB64 });
        }
        state.remotePreRoll = [];
      }
      state.remoteSentSinceEnd = true;
      const b64 = Utils.downsampleTo16kPcmBase64(merged, sampleRate);
      postToBridge("audioChunk", { direction: "inbound", data: b64 });
    } else {
      if (state.remoteSentSinceEnd) {
        state.remoteSentSinceEnd = false;
        postToBridge("streamEnd", { direction: "inbound" });
      }
      state.remotePreRoll.push(merged);
      if (state.remotePreRoll.length > VAD_PREROLL_CHUNKS) {
        state.remotePreRoll.shift();
      }
    }
  }

  function attachMicCapture(ctx, realSource, bus) {
    const proc = ctx.createScriptProcessor(2048, 1, 1);
    proc.onaudioprocess = (ev) => {
      // Only capture from the newest active virtual mic bus to avoid interleaving buffers across multiple getUserMedia calls
      if (getActiveMicBus() !== bus) {
        bus.micBuf = [];
        bus.micBufLen = 0;
        return;
      }
      const input = ev.inputBuffer.getChannelData(0);
      bus.micBuf.push(new Float32Array(input));
      bus.micBufLen += input.length;
      flushMicBuffer(bus, ctx.sampleRate, false);
    };
    realSource.connect(proc);
    proc.connect(state.zeroGain);
    return proc;
  }

  function ensureRemotePipeline(ctx) {
    if (!state.remoteMixerGain) {
      state.remoteMixerGain = ctx.createGain();
      state.remoteMixerGain.gain.value = 1;
    }
    if (!state.remoteProc) {
      const proc = ctx.createScriptProcessor(2048, 1, 1);
      proc.onaudioprocess = (ev) => {
        if (state.remoteTracks.size === 0) return;
        const input = ev.inputBuffer.getChannelData(0);
        state.remoteBuf.push(new Float32Array(input));
        state.remoteBufLen += input.length;
        flushRemoteBuffer(ctx.sampleRate, false);
      };
      state.remoteMixerGain.connect(proc);
      proc.connect(state.zeroGain);
      state.remoteProc = proc;
    }
  }

  function teardownRemotePipelineIfEmpty() {
    if (state.remoteTracks.size > 0) return;
    if (state.remoteProc) {
      try {
        state.remoteProc.onaudioprocess = null;
        state.remoteProc.disconnect();
      } catch {
        // Ignore
      }
      state.remoteProc = null;
    }
    if (state.remoteMixerGain) {
      try {
        state.remoteMixerGain.disconnect();
      } catch {
        // Ignore
      }
      state.remoteMixerGain = null;
    }
    state.remoteBuf = [];
    state.remoteBufLen = 0;
    state.remotePreRoll = [];
    state.remoteGateOpenUntil = 0;
    if (state.remoteSentSinceEnd) {
      state.remoteSentSinceEnd = false;
      postToBridge("streamEnd", { direction: "inbound" });
    }
    postToBridge("remoteLevel", { level: 0 });
  }

  function detachRemoteTrack(trackId) {
    const entry = state.remoteTracks.get(trackId);
    if (!entry) return;
    state.remoteTracks.delete(trackId);
    try {
      entry.track.removeEventListener("ended", entry.onEnded);
    } catch {
      // Ignore
    }
    try {
      entry.source.disconnect();
    } catch {
      // Ignore
    }
    teardownRemotePipelineIfEmpty();
    postToBridge("remoteTrackState", { active: state.remoteTracks.size > 0 });
  }

  function detachTracksForPc(pc) {
    const ids = [];
    for (const [trackId, entry] of state.remoteTracks.entries()) {
      if (entry.pc === pc) {
        ids.push(trackId);
      }
    }
    for (const trackId of ids) {
      detachRemoteTrack(trackId);
    }
  }

  function attachRemoteTrack(track, pc) {
    if (!track || track.kind !== "audio" || track.readyState === "ended" || state.remoteTracks.has(track.id)) {
      return;
    }

    const ctx = ensureAudioContext();
    ensureRemotePipeline(ctx);

    const remoteStream = new MediaStream([track]);
    const source = ctx.createMediaStreamSource(remoteStream);
    source.connect(state.remoteMixerGain);

    const onEnded = () => detachRemoteTrack(track.id);
    track.addEventListener("ended", onEnded);

    state.remoteTracks.set(track.id, { track, pc, source, onEnded });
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

  function stopQueuedInboundAudio() {
    for (const src of state.inboundActiveSources) {
      try {
        src.stop();
        src.disconnect();
      } catch {
        // Ignore
      }
    }
    state.inboundActiveSources.clear();
    state.inboundNextPlaybackTime = 0;
  }

  function playTtsPcm24k(base64Data, toLocalMonitor = false) {
    const hasMicBus = state.virtualMicBuses.size > 0;
    const shouldMonitor = Boolean(toLocalMonitor);
    if (!hasMicBus && !shouldMonitor) return;

    const ctx = ensureAudioContext();
    const samples = Utils.base64Pcm16ToFloat32(base64Data);
    if (samples.length === 0) return;

    const buffer = ctx.createBuffer(1, samples.length, 24000);
    buffer.copyToChannel(samples, 0);

    const src = ctx.createBufferSource();
    src.buffer = buffer;
    if (hasMicBus) {
      src.connect(state.ttsGain);
    }
    if (shouldMonitor) {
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

          const bus = {
            realStream,
            realMicGain,
            comfortGain,
            dest,
            virtualTrack: virtualAudioTrack,
            micBuf: [],
            micBufLen: 0,
            micPreRoll: [],
            micProc: null,
            cleaned: false,
          };
          bus.micProc = attachMicCapture(ctx, realSource, bus);
          state.virtualMicBuses.add(bus);

          const cleanupBus = () => {
            if (bus.cleaned) return;
            bus.cleaned = true;
            state.virtualMicBuses.delete(bus);
            bus.micBuf = [];
            bus.micBufLen = 0;
            bus.micPreRoll = [];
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
              if (bus.micProc) {
                bus.micProc.onaudioprocess = null;
                bus.micProc.disconnect();
              }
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
            if (state.virtualMicBuses.size === 0) {
              if (state.micSentSinceEnd) {
                state.micSentSinceEnd = false;
                postToBridge("streamEnd", { direction: "outbound" });
              }
              postToBridge("micLevel", { level: 0 });
            }
            postToBridge("micHookState", { hooked: state.virtualMicBuses.size > 0 });
          };

          const origStop = virtualAudioTrack.stop.bind(virtualAudioTrack);
          virtualAudioTrack.stop = function () {
            cleanupBus();
            return origStop();
          };
          if (realAudioTrack) {
            realAudioTrack.addEventListener("ended", cleanupBus, { once: true });
          }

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

  // 2. Intercept RTCPeerConnection to capture incoming caller English audio track cleanly and detect hangups reliably
  if (window.RTCPeerConnection) {
    const OrigPC = window.RTCPeerConnection;
    function WrappedRTCPeerConnection(...args) {
      const pc = new OrigPC(...args);
      let disconnectTimer = null;

      const clearDisconnectTimer = () => {
        if (disconnectTimer) {
          clearTimeout(disconnectTimer);
          disconnectTimer = null;
        }
      };

      const checkPcState = () => {
        const connState = pc.connectionState;
        const iceState = pc.iceConnectionState;
        if (connState === "closed" || connState === "failed" || iceState === "closed" || iceState === "failed") {
          clearDisconnectTimer();
          detachTracksForPc(pc);
          return;
        }
        if (connState === "disconnected" || iceState === "disconnected") {
          if (!disconnectTimer) {
            disconnectTimer = setTimeout(() => {
              disconnectTimer = null;
              if (
                pc.connectionState === "disconnected" ||
                pc.connectionState === "closed" ||
                pc.connectionState === "failed" ||
                pc.iceConnectionState === "disconnected" ||
                pc.iceConnectionState === "closed" ||
                pc.iceConnectionState === "failed"
              ) {
                detachTracksForPc(pc);
              }
            }, PC_DISCONNECT_GRACE_MS);
          }
        } else {
          clearDisconnectTimer();
        }
      };

      pc.addEventListener("track", (event) => {
        if (event.track && event.track.kind === "audio") {
          attachRemoteTrack(event.track, pc);
        }
        if (Array.isArray(event.streams)) {
          for (const s of event.streams) {
            if (!s || s.__gvRemoveBound) continue;
            s.__gvRemoveBound = true;
            s.addEventListener("removetrack", (rev) => {
              if (rev.track && rev.track.kind === "audio") {
                detachRemoteTrack(rev.track.id);
              }
            });
          }
        }
      });

      pc.addEventListener("connectionstatechange", checkPcState);
      pc.addEventListener("iceconnectionstatechange", checkPcState);

      // Programmatic pc.close() does NOT fire track "ended" events per WebRTC spec; clean up explicitly here.
      const origClose = pc.close.bind(pc);
      pc.close = function () {
        clearDisconnectTimer();
        detachTracksForPc(pc);
        return origClose();
      };

      return pc;
    }
    WrappedRTCPeerConnection.prototype = OrigPC.prototype;
    Object.setPrototypeOf(WrappedRTCPeerConnection, OrigPC);
    window.RTCPeerConnection = WrappedRTCPeerConnection;
    if (window.webkitRTCPeerConnection) {
      window.webkitRTCPeerConnection = WrappedRTCPeerConnection;
    }
  }

  // 3. Control messages from content script (ISOLATED world)
  window.addEventListener("message", (event) => {
    if (
      event.source !== window ||
      event.origin !== TARGET_ORIGIN ||
      !event.data ||
      event.data.channel !== CHANNEL ||
      event.data.from !== "bridge"
    ) {
      return;
    }
    const msg = event.data;

    if (msg.type === "setState") {
      const wasOutboundLive = state.active && state.outboundEnabled && state.outboundMode !== "bypass";
      const nextActive = Boolean(msg.active);
      const nextInboundEnabled =
        typeof msg.inboundEnabled === "boolean" ? msg.inboundEnabled : state.inboundEnabled;
      const nextOutboundEnabled =
        typeof msg.outboundEnabled === "boolean" ? msg.outboundEnabled : state.outboundEnabled;
      const nextOutboundMode = msg.outboundMode || state.outboundMode;
      const willOutboundBeLive = nextActive && nextOutboundEnabled && nextOutboundMode !== "bypass";

      // If transitioning out of live outbound translation (e.g., switching to bypass or disabling outbound),
      // flush the in-flight utterance BEFORE changing mode and immediately stop queued TTS so it won't overlap raw speech.
      if (wasOutboundLive && !willOutboundBeLive) {
        const activeBus = getActiveMicBus();
        if (nextActive && activeBus && state.audioCtx && (state.micSentSinceEnd || state.pttPressed)) {
          flushMicBuffer(activeBus, state.audioCtx.sampleRate, true);
          postToBridge("streamEnd", { direction: "outbound" });
        }
        stopQueuedTtsAudio();
        for (const bus of state.virtualMicBuses) {
          bus.micPreRoll = [];
        }
        state.micSentSinceEnd = false;
        state.micGateOpenUntil = 0;
        state.pttPressed = false;
      }

      state.active = nextActive;
      state.inboundEnabled = nextInboundEnabled;
      state.outboundEnabled = nextOutboundEnabled;
      state.outboundMode = nextOutboundMode;

      if (state.active) {
        ensureAudioContext();
        if (!state.inboundEnabled) {
          stopQueuedInboundAudio();
        }
      } else {
        stopQueuedTtsAudio();
        stopQueuedInboundAudio();
        for (const bus of state.virtualMicBuses) {
          bus.micBuf = [];
          bus.micBufLen = 0;
          bus.micPreRoll = [];
        }
        state.remoteBuf = [];
        state.remoteBufLen = 0;
        state.remotePreRoll = [];
        state.micGateOpenUntil = 0;
        state.remoteGateOpenUntil = 0;
        state.micSentSinceEnd = false;
        state.remoteSentSinceEnd = false;
        state.pttPressed = false;
      }
      updateMicRouting();
      return;
    }

    if (msg.type === "setPtt") {
      const next = Boolean(msg.pressed);
      if (state.pttPressed && !next && state.audioCtx) {
        const activeBus = getActiveMicBus();
        if (activeBus) {
          flushMicBuffer(activeBus, state.audioCtx.sampleRate, true);
        }
        state.micSentSinceEnd = false;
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
          state.inboundActiveSources.add(src);
          src.onended = () => {
            state.inboundActiveSources.delete(src);
          };
          src.start(startAt);
        }
      }
      return;
    }

    if (msg.type === "interruptTts") {
      stopQueuedTtsAudio();
      return;
    }

    if (msg.type === "interruptInbound") {
      stopQueuedInboundAudio();
    }
  });
})();
