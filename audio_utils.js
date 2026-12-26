(function (root) {
  "use strict";

  function floatTo16BitPcmBytes(float32Array) {
    const out = new Int16Array(float32Array.length);
    for (let i = 0; i < float32Array.length; i++) {
      let s = float32Array[i];
      if (s > 1) s = 1;
      else if (s < -1) s = -1;
      out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
    }
    return new Uint8Array(out.buffer);
  }

  function downsampleFloat32(input, sourceSampleRate, targetSampleRate = 16000) {
    if (!input || input.length === 0) {
      return new Float32Array(0);
    }
    if (!sourceSampleRate || sourceSampleRate === targetSampleRate) {
      return new Float32Array(input);
    }
    if (sourceSampleRate < targetSampleRate) {
      // Linear upsample if source rate is lower
      const ratio = sourceSampleRate / targetSampleRate;
      const outLen = Math.max(1, Math.round(input.length / ratio));
      const out = new Float32Array(outLen);
      for (let i = 0; i < outLen; i++) {
        const pos = i * ratio;
        const idx = Math.floor(pos);
        const frac = pos - idx;
        const a = input[idx] || 0;
        const b = input[Math.min(idx + 1, input.length - 1)] || a;
        out[i] = a + (b - a) * frac;
      }
      return out;
    }

    const ratio = sourceSampleRate / targetSampleRate;
    const outLen = Math.max(1, Math.floor(input.length / ratio));
    const out = new Float32Array(outLen);

    for (let i = 0; i < outLen; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.min(input.length, Math.floor((i + 1) * ratio));
      let sum = 0;
      let count = 0;
      for (let j = start; j < end; j++) {
        sum += input[j];
        count++;
      }
      out[i] = count > 0 ? sum / count : input[Math.min(start, input.length - 1)] || 0;
    }
    return out;
  }

  function bytesToBase64(uint8Array) {
    if (typeof Buffer !== "undefined") {
      return Buffer.from(uint8Array.buffer, uint8Array.byteOffset, uint8Array.byteLength).toString("base64");
    }
    let binary = "";
    const chunkSize = 0x8000;
    for (let i = 0; i < uint8Array.length; i += chunkSize) {
      const slice = uint8Array.subarray(i, i + chunkSize);
      binary += String.fromCharCode.apply(null, slice);
    }
    return btoa(binary);
  }

  function base64ToBytes(base64) {
    if (typeof Buffer !== "undefined") {
      const buf = Buffer.from(base64, "base64");
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  function downsampleTo16kPcmBase64(float32Samples, sourceSampleRate) {
    const downsampled = downsampleFloat32(float32Samples, sourceSampleRate, 16000);
    const pcmBytes = floatTo16BitPcmBytes(downsampled);
    return bytesToBase64(pcmBytes);
  }

  function base64Pcm16ToFloat32(base64) {
    const bytes = base64ToBytes(base64);
    const sampleCount = Math.floor(bytes.byteLength / 2);
    const view = new DataView(bytes.buffer, bytes.byteOffset, sampleCount * 2);
    const out = new Float32Array(sampleCount);
    for (let i = 0; i < sampleCount; i++) {
      out[i] = view.getInt16(i * 2, true) / 32768;
    }
    return out;
  }

  function computeRms(float32Samples) {
    if (!float32Samples || float32Samples.length === 0) return 0;
    let sumSq = 0;
    for (let i = 0; i < float32Samples.length; i++) {
      const v = float32Samples[i];
      sumSq += v * v;
    }
    return Math.sqrt(sumSq / float32Samples.length);
  }

  const api = {
    downsampleFloat32,
    floatTo16BitPcmBytes,
    bytesToBase64,
    base64ToBytes,
    downsampleTo16kPcmBase64,
    base64Pcm16ToFloat32,
    computeRms,
  };

  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.GVAudioUtils = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : window);
