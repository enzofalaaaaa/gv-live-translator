// Minimal base64 shims for JavaScriptCore CLI test environment
(function () {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  if (typeof globalThis.btoa !== "function") {
    globalThis.btoa = function (bin) {
      let out = "";
      for (let i = 0; i < bin.length; i += 3) {
        const a = bin.charCodeAt(i);
        const b = i + 1 < bin.length ? bin.charCodeAt(i + 1) : 0;
        const c = i + 2 < bin.length ? bin.charCodeAt(i + 2) : 0;
        const n = (a << 16) | (b << 8) | c;
        out += chars[(n >> 18) & 63];
        out += chars[(n >> 12) & 63];
        out += i + 1 < bin.length ? chars[(n >> 6) & 63] : "=";
        out += i + 2 < bin.length ? chars[n & 63] : "=";
      }
      return out;
    };
  }
  if (typeof globalThis.atob !== "function") {
    globalThis.atob = function (b64) {
      const clean = b64.replace(/=+$/, "");
      let out = "";
      for (let i = 0; i < clean.length; i += 4) {
        const e1 = chars.indexOf(clean[i]);
        const e2 = chars.indexOf(clean[i + 1]);
        const e3 = i + 2 < clean.length ? chars.indexOf(clean[i + 2]) : -1;
        const e4 = i + 3 < clean.length ? chars.indexOf(clean[i + 3]) : -1;
        const n = (e1 << 18) | (e2 << 12) | ((e3 >= 0 ? e3 : 0) << 6) | (e4 >= 0 ? e4 : 0);
        out += String.fromCharCode((n >> 16) & 255);
        if (e3 >= 0) out += String.fromCharCode((n >> 8) & 255);
        if (e4 >= 0) out += String.fromCharCode(n & 255);
      }
      return out;
    };
  }
})();

load("./audio_utils.js");

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${msg}`);
  }
}

const U = globalThis.GVAudioUtils;
assert(U && typeof U.downsampleTo16kPcmBase64 === "function", "GVAudioUtils missing");

// 1. 4800 samples at 48kHz (100ms) -> 1600 samples at 16kHz -> 3200 PCM bytes
const src48k = new Float32Array(4800);
for (let i = 0; i < src48k.length; i++) {
  src48k[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / 48000);
}
const b64 = U.downsampleTo16kPcmBase64(src48k, 48000);
const decodedBytes = U.base64ToBytes(b64);
assert(decodedBytes.length === 3200, `Expected 3200 PCM bytes, got ${decodedBytes.length}`);

// 2. Round-trip base64Pcm16ToFloat32 stays close to +/- 0.5 amplitude
const recovered = U.base64Pcm16ToFloat32(b64);
assert(recovered.length === 1600, `Expected 1600 samples, got ${recovered.length}`);
let peak = 0;
for (let i = 0; i < recovered.length; i++) {
  const a = Math.abs(recovered[i]);
  if (a > peak) peak = a;
}
assert(peak > 0.45 && peak < 0.55, `Expected peak near 0.5, got ${peak}`);

// 3. RMS checks
assert(U.computeRms(new Float32Array([0, 0, 0, 0])) === 0, "Silence RMS should be 0");
const unit = U.computeRms(new Float32Array([1, -1, 1, -1]));
assert(Math.abs(unit - 1) < 1e-6, `Unit square RMS should be 1, got ${unit}`);

print("audio_utils_tests_passed");
