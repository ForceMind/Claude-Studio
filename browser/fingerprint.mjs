// Deterministic per-account browser device fingerprint profile and page init script generator.
// Pure ES module with zero Node-only imports so it runs in Node, Electron main/worker, and renderer UI.

const HARDWARE_CONCURRENCY_POOL = [4, 6, 8, 12, 16];
const DEVICE_MEMORY_POOL = [4, 8];
const SCREEN_POOL = [
  { width: 1920, height: 1080, dpr: 1 },
  { width: 1920, height: 1080, dpr: 1.25 },
  { width: 2560, height: 1440, dpr: 1.25 },
  { width: 2560, height: 1440, dpr: 1.5 },
  { width: 1680, height: 1050, dpr: 1 },
  { width: 1536, height: 864, dpr: 1.25 },
  { width: 1440, height: 900, dpr: 1 },
  { width: 1920, height: 1200, dpr: 1 }
];

const GPU_POOL = [
  {
    vendor: 'Google Inc. (NVIDIA)',
    renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 (0x00002504) Direct3D11 vs_5_0 ps_5_0, D3D11)'
  },
  {
    vendor: 'Google Inc. (NVIDIA)',
    renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 (0x00002882) Direct3D11 vs_5_0 ps_5_0, D3D11)'
  },
  {
    vendor: 'Google Inc. (NVIDIA)',
    renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3070 (0x00002484) Direct3D11 vs_5_0 ps_5_0, D3D11)'
  },
  {
    vendor: 'Google Inc. (NVIDIA)',
    renderer: 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 Ti (0x00002182) Direct3D11 vs_5_0 ps_5_0, D3D11)'
  },
  {
    vendor: 'Google Inc. (Intel)',
    renderer: 'ANGLE (Intel, Intel(R) Iris(R) Xe Graphics (0x00009A49) Direct3D11 vs_5_0 ps_5_0, D3D11)'
  },
  {
    vendor: 'Google Inc. (Intel)',
    renderer: 'ANGLE (Intel, Intel(R) UHD Graphics 770 (0x00004680) Direct3D11 vs_5_0 ps_5_0, D3D11)'
  },
  {
    vendor: 'Google Inc. (AMD)',
    renderer: 'ANGLE (AMD, AMD Radeon RX 6600 (0x000073FF) Direct3D11 vs_5_0 ps_5_0, D3D11)'
  },
  {
    vendor: 'Google Inc. (AMD)',
    renderer: 'ANGLE (AMD, AMD Radeon RX 7600 (0x00007480) Direct3D11 vs_5_0 ps_5_0, D3D11)'
  }
];

function fnv1a(input, offset = 0x811c9dc5) {
  let hash = offset >>> 0;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function mulberry32(seed32) {
  let a = seed32 >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function deriveSeedHex(input) {
  const h1 = fnv1a('cb-fp-v1:' + input, 0x811c9dc5).toString(16).padStart(8, '0');
  const h2 = fnv1a('cb-fp-v1-hi:' + input, 0x9e3779b9).toString(16).padStart(8, '0');
  return h1 + h2;
}

export function randomDeviceSeed() {
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  return [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
}

export function generateDeviceFingerprint(seed = randomDeviceSeed()) {
  const normalizedSeed = /^[0-9a-f]{16}$/.test(seed) ? seed : deriveSeedHex(String(seed));
  const next = mulberry32(fnv1a(normalizedSeed));
  const pick = list => list[Math.floor(next() * list.length)];
  const screen = pick(SCREEN_POOL);
  const gpu = pick(GPU_POOL);
  return {
    seed: normalizedSeed,
    hardwareConcurrency: pick(HARDWARE_CONCURRENCY_POOL),
    deviceMemory: pick(DEVICE_MEMORY_POOL),
    screenWidth: screen.width,
    screenHeight: screen.height,
    devicePixelRatio: screen.dpr,
    webglVendor: gpu.vendor,
    webglRenderer: gpu.renderer,
    canvasNoise: true,
    audioNoise: true
  };
}

export function resolveDeviceFingerprint(accountId, profile) {
  if (profile?.fingerprint?.device) return profile.fingerprint.device;
  return generateDeviceFingerprint(deriveSeedHex('account:' + accountId));
}

export function checkDeviceFingerprint(device) {
  if (!device || typeof device !== 'object') throw new Error('设备指纹配置格式无效。');
  const {
    seed, hardwareConcurrency, deviceMemory, screenWidth, screenHeight,
    devicePixelRatio, webglVendor, webglRenderer, canvasNoise, audioNoise
  } = device;
  if (typeof seed !== 'string' || !/^[0-9a-f]{16}$/.test(seed)) {
    throw new Error('设备指纹种子格式无效。');
  }
  if (!Number.isInteger(hardwareConcurrency) || hardwareConcurrency < 2 || hardwareConcurrency > 64) {
    throw new Error('CPU 核心数配置无效。');
  }
  if (![2, 4, 8, 16, 32].includes(deviceMemory)) {
    throw new Error('设备内存配置无效。');
  }
  if (!Number.isInteger(screenWidth) || screenWidth < 800 || screenWidth > 7680 ||
      !Number.isInteger(screenHeight) || screenHeight < 600 || screenHeight > 4320) {
    throw new Error('屏幕分辨率配置无效。');
  }
  if (typeof devicePixelRatio !== 'number' || !Number.isFinite(devicePixelRatio) ||
      devicePixelRatio < 1 || devicePixelRatio > 4) {
    throw new Error('屏幕缩放比例配置无效。');
  }
  if (typeof webglVendor !== 'string' || !webglVendor.trim() || webglVendor.length > 160 ||
      typeof webglRenderer !== 'string' || !webglRenderer.trim() || webglRenderer.length > 240) {
    throw new Error('WebGL 显卡信息配置无效。');
  }
  if (typeof canvasNoise !== 'boolean' || typeof audioNoise !== 'boolean') {
    throw new Error('Canvas/Audio 指纹开关格式无效。');
  }
  return {
    seed,
    hardwareConcurrency,
    deviceMemory,
    screenWidth,
    screenHeight,
    devicePixelRatio,
    webglVendor: webglVendor.trim(),
    webglRenderer: webglRenderer.trim(),
    canvasNoise,
    audioNoise
  };
}

export function shortGpuName(renderer) {
  if (typeof renderer !== 'string' || !renderer) return '默认显卡';
  const match = /ANGLE\s*\([^,]+,\s*([^(]+?)(?:\s*\(0x|\s*Direct3D|\s*,)/i.exec(renderer);
  return (match ? match[1] : renderer).replace(/\(R\)|\(TM\)/gi, '').replace(/\s+/g, ' ').trim();
}

export function sameDeviceFingerprint(a, b) {
  if (!a || !b) return false;
  return a.seed === b.seed &&
    a.hardwareConcurrency === b.hardwareConcurrency &&
    a.deviceMemory === b.deviceMemory &&
    a.screenWidth === b.screenWidth &&
    a.screenHeight === b.screenHeight &&
    a.devicePixelRatio === b.devicePixelRatio &&
    a.webglVendor === b.webglVendor &&
    a.webglRenderer === b.webglRenderer &&
    a.canvasNoise === b.canvasNoise &&
    a.audioNoise === b.audioNoise;
}

const WINDOWS_BUILDS = ['10.0.0', '14.0.0', '15.0.0', '19.0.0'];
const DISK_QUOTA_BUCKETS = [
  256 * 1024 * 1024 * 1024,   // ~256 GiB quota tier (~512GB drive)
  512 * 1024 * 1024 * 1024,   // ~512 GiB quota tier (~1TB drive)
  614 * 1024 * 1024 * 1024,   // ~614 GiB quota tier (~1TB drive)
  920 * 1024 * 1024 * 1024,   // ~920 GiB quota tier (~1.5TB drive)
  1228 * 1024 * 1024 * 1024   // ~1.2 TiB quota tier (~2TB drive)
];

const VOICE_PROFILES = {
  en: [
    { name: 'Microsoft David - English (United States)', lang: 'en-US', default: true },
    { name: 'Microsoft Zira - English (United States)', lang: 'en-US', default: false },
    { name: 'Microsoft Mark - English (United States)', lang: 'en-US', default: false }
  ],
  ja: [
    { name: 'Microsoft Haruka - Japanese (Japan)', lang: 'ja-JP', default: true },
    { name: 'Microsoft Ayumi - Japanese (Japan)', lang: 'ja-JP', default: false },
    { name: 'Microsoft Ichiro - Japanese (Japan)', lang: 'ja-JP', default: false }
  ],
  zh: [
    { name: 'Microsoft Huihui - Chinese (Simplified, PRC)', lang: 'zh-CN', default: true },
    { name: 'Microsoft Kangkang - Chinese (Simplified, PRC)', lang: 'zh-CN', default: false },
    { name: 'Microsoft Yaoyao - Chinese (Simplified, PRC)', lang: 'zh-CN', default: false }
  ],
  de: [
    { name: 'Microsoft Hedda - German (Germany)', lang: 'de-DE', default: true },
    { name: 'Microsoft Stefan - German (Germany)', lang: 'de-DE', default: false }
  ],
  fr: [
    { name: 'Microsoft Hortense - French (France)', lang: 'fr-FR', default: true },
    { name: 'Microsoft Paul - French (France)', lang: 'fr-FR', default: false }
  ],
  ko: [
    { name: 'Microsoft Heami - Korean (Korea)', lang: 'ko-KR', default: true }
  ]
};

export function deriveHardwareProfile(fp, language = 'en-US') {
  const next = mulberry32(fnv1a('hw-v2:' + fp.seed));
  const pick = list => list[Math.floor(next() * list.length)];
  const renderer = String(fp.webglRenderer || '');
  const isNvidia = /nvidia|geforce/i.test(renderer);
  const isAmd = /amd|radeon/i.test(renderer);
  // Realistic D3D11 ANGLE WebGL parameter tables per GPU family.
  const gpuCaps = isNvidia ? {
    maxTextureSize: 16384,
    maxRenderbufferSize: 16384,
    maxCubeMapSize: 16384,
    maxViewportDim: 32767,
    maxVertexAttribs: 16,
    maxVertexUniformVectors: 4096,
    maxFragmentUniformVectors: 1024,
    maxVaryingVectors: 30,
    maxTextureImageUnits: 16,
    maxCombinedTextureImageUnits: 32,
    maxPointSize: 1024
  } : isAmd ? {
    maxTextureSize: 16384,
    maxRenderbufferSize: 16384,
    maxCubeMapSize: 16384,
    maxViewportDim: 16384,
    maxVertexAttribs: 16,
    maxVertexUniformVectors: 4096,
    maxFragmentUniformVectors: 1024,
    maxVaryingVectors: 32,
    maxTextureImageUnits: 16,
    maxCombinedTextureImageUnits: 32,
    maxPointSize: 1024
  } : {
    maxTextureSize: 16384,
    maxRenderbufferSize: 16384,
    maxCubeMapSize: 16384,
    maxViewportDim: 16384,
    maxVertexAttribs: 16,
    maxVertexUniformVectors: 4096,
    maxFragmentUniformVectors: 1024,
    maxVaryingVectors: 31,
    maxTextureImageUnits: 16,
    maxCombinedTextureImageUnits: 32,
    maxPointSize: 256
  };
  const platformVersion = pick(WINDOWS_BUILDS);
  const quotaBase = pick(DISK_QUOTA_BUCKETS);
  const quotaJitter = Math.floor(next() * 48) * 1024 * 1024 * 1024;
  const isLaptop = !isNvidia && (fp.screenWidth <= 1920 || fp.devicePixelRatio >= 1.25);
  const battery = isLaptop
    ? {
        charging: next() > 0.45,
        chargingTime: next() > 0.45 ? 0 : Math.floor(1200 + next() * 3600),
        dischargingTime: Math.floor(7200 + next() * 14400),
        level: Number((0.48 + next() * 0.49).toFixed(2))
      }
    : { charging: true, chargingTime: 0, dischargingTime: Infinity, level: 1 };
  const maxTouchPoints = isLaptop && next() > 0.5 ? 10 : 0;
  const audioMaxChannels = next() > 0.65 ? 6 : 2;
  const audioBaseLatency = Number((0.005 + next() * 0.011).toFixed(5));
  const langPrefix = String(language || 'en-US').toLowerCase().split('-')[0];
  const voices = VOICE_PROFILES[langPrefix] || VOICE_PROFILES.en;
  return {
    gpuCaps,
    platformVersion,
    storageQuota: quotaBase + quotaJitter,
    battery,
    maxTouchPoints,
    audioMaxChannels,
    audioBaseLatency,
    voices
  };
}

export function buildFingerprintInitScript(fp, { nativeCpu = false, language = 'en-US' } = {}) {
  const hw = deriveHardwareProfile(fp, language);
  const payload = JSON.stringify({
    seed: fp.seed,
    hardwareConcurrency: nativeCpu ? undefined : fp.hardwareConcurrency,
    deviceMemory: fp.deviceMemory,
    screenWidth: fp.screenWidth,
    screenHeight: fp.screenHeight,
    devicePixelRatio: fp.devicePixelRatio,
    webglVendor: fp.webglVendor,
    webglRenderer: fp.webglRenderer,
    canvasNoise: fp.canvasNoise,
    audioNoise: fp.audioNoise,
    hw
  });
  return `(() => {
  const FLAG = Symbol.for('__cb_fp_v1__');
  if (globalThis[FLAG]) return;
  Object.defineProperty(globalThis, FLAG, { value: true, configurable: false, enumerable: false, writable: false });
  const cfg = ${payload};
  const hw = cfg.hw;

  const nativeStrings = new WeakMap();
  const origToString = Function.prototype.toString;
  const patchedToString = function toString() {
    if (nativeStrings.has(this)) return nativeStrings.get(this);
    return origToString.call(this);
  };
  nativeStrings.set(patchedToString, 'function toString() { [native code] }');
  try {
    Object.defineProperty(Function.prototype, 'toString', {
      value: patchedToString, writable: true, configurable: true
    });
  } catch {}

  const markNative = (fn, name) => {
    nativeStrings.set(fn, 'function ' + name + '() { [native code] }');
    return fn;
  };

  const defineGetter = (proto, prop, getter) => {
    if (!proto) return;
    try {
      markNative(getter, 'get ' + prop);
      Object.defineProperty(proto, prop, { get: getter, configurable: true, enumerable: true });
    } catch {}
  };

  // 1. Hardware, Screen, Outer Geometry & matchMedia self-consistency
  ${nativeCpu ? '' : "defineGetter(Navigator.prototype, 'hardwareConcurrency', function() { return cfg.hardwareConcurrency; });"}
  defineGetter(Navigator.prototype, 'deviceMemory', function() { return cfg.deviceMemory; });
  defineGetter(Navigator.prototype, 'maxTouchPoints', function() { return hw.maxTouchPoints; });
  defineGetter(Screen.prototype, 'width', function() { return cfg.screenWidth; });
  defineGetter(Screen.prototype, 'availWidth', function() { return cfg.screenWidth; });
  defineGetter(Screen.prototype, 'height', function() { return cfg.screenHeight; });
  defineGetter(Screen.prototype, 'availHeight', function() { return Math.max(cfg.screenHeight - 40, 480); });
  defineGetter(Screen.prototype, 'colorDepth', function() { return 24; });
  defineGetter(Screen.prototype, 'pixelDepth', function() { return 24; });
  try {
    if (globalThis.ScreenOrientation && ScreenOrientation.prototype) {
      defineGetter(ScreenOrientation.prototype, 'type', function() {
        return cfg.screenWidth >= cfg.screenHeight ? 'landscape-primary' : 'portrait-primary';
      });
      defineGetter(ScreenOrientation.prototype, 'angle', function() { return 0; });
    }
  } catch {}
  try {
    const dprGetter = markNative(function() { return cfg.devicePixelRatio; }, 'get devicePixelRatio');
    Object.defineProperty(window, 'devicePixelRatio', { get: dprGetter, configurable: true, enumerable: true });
    const origOuterW = Object.getOwnPropertyDescriptor(window, 'outerWidth')?.get;
    const origOuterH = Object.getOwnPropertyDescriptor(window, 'outerHeight')?.get;
    if (origOuterW) {
      const owGetter = markNative(function() { return Math.min(origOuterW.call(window), cfg.screenWidth); }, 'get outerWidth');
      Object.defineProperty(window, 'outerWidth', { get: owGetter, configurable: true, enumerable: true });
    }
    if (origOuterH) {
      const ohGetter = markNative(function() { return Math.min(origOuterH.call(window), cfg.screenHeight); }, 'get outerHeight');
      Object.defineProperty(window, 'outerHeight', { get: ohGetter, configurable: true, enumerable: true });
    }
  } catch {}

  // Keep matchMedia resolution / device-pixel-ratio / device-width aligned with account screen & DPR.
  if (typeof window.matchMedia === 'function') {
    const origMatchMedia = window.matchMedia.bind(window);
    const evalSyntheticMedia = (query) => {
      if (typeof query !== 'string') return null;
      const q = query.trim().toLowerCase();
      let m = /^\\(\\s*(min-|max-)?(?:-webkit-)?device-pixel-ratio\\s*:\\s*([\\d.]+)\\s*\\)$/.exec(q);
      if (m) {
        const val = parseFloat(m[2]);
        if (m[1] === 'min-') return cfg.devicePixelRatio >= val;
        if (m[1] === 'max-') return cfg.devicePixelRatio <= val;
        return Math.abs(cfg.devicePixelRatio - val) < 0.01;
      }
      m = /^\\(\\s*(min-|max-)?resolution\\s*:\\s*([\\d.]+)(dppx|dpi|x)\\s*\\)$/.exec(q);
      if (m) {
        const raw = parseFloat(m[2]);
        const val = m[3] === 'dpi' ? raw / 96 : raw;
        if (m[1] === 'min-') return cfg.devicePixelRatio >= val - 0.005;
        if (m[1] === 'max-') return cfg.devicePixelRatio <= val + 0.005;
        return Math.abs(cfg.devicePixelRatio - val) < 0.01;
      }
      m = /^\\(\\s*(min-|max-)?device-width\\s*:\\s*([\\d.]+)px\\s*\\)$/.exec(q);
      if (m) {
        const val = parseFloat(m[2]);
        if (m[1] === 'min-') return cfg.screenWidth >= val;
        if (m[1] === 'max-') return cfg.screenWidth <= val;
        return cfg.screenWidth === val;
      }
      m = /^\\(\\s*(min-|max-)?device-height\\s*:\\s*([\\d.]+)px\\s*\\)$/.exec(q);
      if (m) {
        const val = parseFloat(m[2]);
        if (m[1] === 'min-') return cfg.screenHeight >= val;
        if (m[1] === 'max-') return cfg.screenHeight <= val;
        return cfg.screenHeight === val;
      }
      return null;
    };
    const wrappedMatchMedia = markNative(function matchMedia(query) {
      const mql = origMatchMedia(query);
      const override = evalSyntheticMedia(query);
      if (override === null) return mql;
      try {
        return new Proxy(mql, {
          get(target, prop) {
            if (prop === 'matches') return override;
            const value = Reflect.get(target, prop, target);
            return typeof value === 'function' ? value.bind(target) : value;
          }
        });
      } catch {
        return mql;
      }
    }, 'matchMedia');
    try {
      Object.defineProperty(window, 'matchMedia', { value: wrappedMatchMedia, writable: true, configurable: true });
    } catch {}
  }

  // Deterministic PRNG seeded by account fingerprint seed.
  let baseSeed = 0x811c9dc5;
  for (let i = 0; i < cfg.seed.length; i++) {
    baseSeed ^= cfg.seed.charCodeAt(i);
    baseSeed = Math.imul(baseSeed, 0x01000193) >>> 0;
  }
  const hashStr = (str) => {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h >>> 0;
  };
  const nextRand = (salt) => {
    let a = (baseSeed ^ (salt >>> 0)) >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };

  // 2. WebGL Vendor, Renderer, GPU Capability Table & 3D readPixels micro-perturbation
  const patchWebGL = (Ctor) => {
    if (!Ctor || !Ctor.prototype || typeof Ctor.prototype.getParameter !== 'function') return;
    const origGetParameter = Ctor.prototype.getParameter;
    const wrapped = markNative(function getParameter(pname) {
      if (pname === 37445) return cfg.webglVendor;
      if (pname === 37446) return cfg.webglRenderer;
      if (pname === 3379) return hw.gpuCaps.maxTextureSize;
      if (pname === 34024) return hw.gpuCaps.maxRenderbufferSize;
      if (pname === 34076) return hw.gpuCaps.maxCubeMapSize;
      if (pname === 3386) return new Int32Array([hw.gpuCaps.maxViewportDim, hw.gpuCaps.maxViewportDim]);
      if (pname === 34921) return hw.gpuCaps.maxVertexAttribs;
      if (pname === 36347) return hw.gpuCaps.maxVertexUniformVectors;
      if (pname === 36349) return hw.gpuCaps.maxFragmentUniformVectors;
      if (pname === 36348) return hw.gpuCaps.maxVaryingVectors;
      if (pname === 34930) return hw.gpuCaps.maxTextureImageUnits;
      if (pname === 35661) return hw.gpuCaps.maxCombinedTextureImageUnits;
      if (pname === 33901) return new Float32Array([1, hw.gpuCaps.maxPointSize]);
      return origGetParameter.apply(this, arguments);
    }, 'getParameter');
    try {
      Object.defineProperty(Ctor.prototype, 'getParameter', {
        value: wrapped, writable: true, configurable: true
      });
    } catch {}
    if (cfg.canvasNoise && typeof Ctor.prototype.readPixels === 'function') {
      const origReadPixels = Ctor.prototype.readPixels;
      const wrappedReadPixels = markNative(function readPixels(x, y, width, height, format, type, pixels) {
        const res = origReadPixels.apply(this, arguments);
        try {
          if (pixels && pixels instanceof Uint8Array && pixels.length >= 16 && width > 0 && height > 0) {
            const rand = nextRand((width * 19349663) ^ (height * 83492791) ^ 0x57474c31);
            const pixelCount = Math.floor(pixels.length / 4);
            const taps = Math.min(4, pixelCount);
            for (let i = 0; i < taps; i++) {
              const idx = Math.floor(rand() * pixelCount) * 4;
              const channel = Math.floor(rand() * 3);
              const delta = rand() < 0.5 ? -1 : 1;
              const cur = pixels[idx + channel];
              pixels[idx + channel] = cur === 0 ? 1 : cur === 255 ? 254 : cur + delta;
            }
          }
        } catch {}
        return res;
      }, 'readPixels');
      try {
        Object.defineProperty(Ctor.prototype, 'readPixels', {
          value: wrappedReadPixels, writable: true, configurable: true
        });
      } catch {}
    }
  };
  patchWebGL(globalThis.WebGLRenderingContext);
  patchWebGL(globalThis.WebGL2RenderingContext);

  // 3. Deterministic Canvas 2D micro-perturbation & font measureText isolation
  if (cfg.canvasNoise && globalThis.HTMLCanvasElement && globalThis.CanvasRenderingContext2D) {
    const perturbImageData = (imageData, width, height) => {
      const data = imageData && imageData.data;
      if (!data || data.length < 16 || width <= 0 || height <= 0) return;
      const rand = nextRand((width * 73856093) ^ (height * 19349663));
      const pixelCount = Math.floor(data.length / 4);
      const taps = Math.min(4, pixelCount);
      for (let i = 0; i < taps; i++) {
        const idx = Math.floor(rand() * pixelCount) * 4;
        const channel = Math.floor(rand() * 3);
        const delta = rand() < 0.5 ? -1 : 1;
        const cur = data[idx + channel];
        data[idx + channel] = cur === 0 ? 1 : cur === 255 ? 254 : cur + delta;
      }
    };

    const origGetImageData = CanvasRenderingContext2D.prototype.getImageData;
    const wrappedGetImageData = markNative(function getImageData(sx, sy, sw, sh) {
      const result = origGetImageData.apply(this, arguments);
      try { perturbImageData(result, result.width, result.height); } catch {}
      return result;
    }, 'getImageData');
    try {
      Object.defineProperty(CanvasRenderingContext2D.prototype, 'getImageData', {
        value: wrappedGetImageData, writable: true, configurable: true
      });
    } catch {}

    const origMeasureText = CanvasRenderingContext2D.prototype.measureText;
    if (typeof origMeasureText === 'function') {
      const wrappedMeasureText = markNative(function measureText(text) {
        const metrics = origMeasureText.apply(this, arguments);
        try {
          const str = String(text ?? '');
          if (str.length > 0 && metrics && typeof metrics.width === 'number') {
            const r = nextRand(hashStr((this.font || '') + '|' + str.slice(0, 64)));
            const delta = (r() - 0.5) * 0.04; // sub-pixel <= 0.02px, visually imperceptible
            return new Proxy(metrics, {
              get(target, prop) {
                if (prop === 'width') return target.width + delta;
                if (prop === 'actualBoundingBoxRight' && typeof target.actualBoundingBoxRight === 'number') {
                  return target.actualBoundingBoxRight + delta;
                }
                const val = Reflect.get(target, prop, target);
                return typeof val === 'function' ? val.bind(target) : val;
              }
            });
          }
        } catch {}
        return metrics;
      }, 'measureText');
      try {
        Object.defineProperty(CanvasRenderingContext2D.prototype, 'measureText', {
          value: wrappedMeasureText, writable: true, configurable: true
        });
      } catch {}
    }

    const clonePerturbedCanvas = (canvas) => {
      if (!canvas || !canvas.width || !canvas.height) return null;
      try {
        const copy = document.createElement('canvas');
        copy.width = canvas.width;
        copy.height = canvas.height;
        const ctx = copy.getContext('2d');
        if (!ctx) return null;
        ctx.drawImage(canvas, 0, 0);
        const img = origGetImageData.call(ctx, 0, 0, copy.width, copy.height);
        perturbImageData(img, copy.width, copy.height);
        ctx.putImageData(img, 0, 0);
        return copy;
      } catch {
        return null;
      }
    };

    const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
    const wrappedToDataURL = markNative(function toDataURL() {
      const copy = clonePerturbedCanvas(this);
      return origToDataURL.apply(copy || this, arguments);
    }, 'toDataURL');
    try {
      Object.defineProperty(HTMLCanvasElement.prototype, 'toDataURL', {
        value: wrappedToDataURL, writable: true, configurable: true
      });
    } catch {}

    const origToBlob = HTMLCanvasElement.prototype.toBlob;
    if (typeof origToBlob === 'function') {
      const wrappedToBlob = markNative(function toBlob() {
        const copy = clonePerturbedCanvas(this);
        return origToBlob.apply(copy || this, arguments);
      }, 'toBlob');
      try {
        Object.defineProperty(HTMLCanvasElement.prototype, 'toBlob', {
          value: wrappedToBlob, writable: true, configurable: true
        });
      } catch {}
    }
  }

  // 3b. Range DOMRect sub-pixel isolation (separates font ClientRects probes without affecting page layout)
  if (cfg.canvasNoise && globalThis.Range && typeof Range.prototype.getBoundingClientRect === 'function') {
    const jitterRect = (rect, salt) => {
      if (!rect || !rect.width || !rect.height) return rect;
      const r = nextRand(salt);
      const dw = (r() - 0.5) * 0.02;
      const dh = (r() - 0.5) * 0.02;
      return new DOMRect(rect.x, rect.y, rect.width + dw, rect.height + dh);
    };
    const origRangeRect = Range.prototype.getBoundingClientRect;
    const wrappedRangeRect = markNative(function getBoundingClientRect() {
      const rect = origRangeRect.apply(this, arguments);
      try {
        const text = this.toString ? this.toString().slice(0, 48) : '';
        return jitterRect(rect, hashStr('range:' + text));
      } catch {
        return rect;
      }
    }, 'getBoundingClientRect');
    try {
      Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
        value: wrappedRangeRect, writable: true, configurable: true
      });
    } catch {}
  }

  // 4. Deterministic AudioBuffer, AudioContext hardware traits & AnalyserNode isolation
  if (cfg.audioNoise) {
    if (globalThis.AudioContext && AudioContext.prototype) {
      defineGetter(AudioContext.prototype, 'baseLatency', function() { return hw.audioBaseLatency; });
    }
    if (globalThis.AudioDestinationNode && AudioDestinationNode.prototype) {
      defineGetter(AudioDestinationNode.prototype, 'maxChannelCount', function() { return hw.audioMaxChannels; });
    }
  }
  if (cfg.audioNoise && globalThis.AudioBuffer && typeof AudioBuffer.prototype.getChannelData === 'function') {
    const origGetChannelData = AudioBuffer.prototype.getChannelData;
    const touched = new WeakSet();
    const perturbSamples = (data, salt) => {
      if (!data || data.length < 16) return;
      const rand = nextRand(salt);
      for (let i = 0; i < 4; i++) {
        const idx = Math.floor(rand() * data.length);
        const delta = (rand() - 0.5) * 2e-7;
        data[idx] = data[idx] + delta;
      }
    };
    const wrappedGetChannelData = markNative(function getChannelData(channel) {
      const data = origGetChannelData.apply(this, arguments);
      if (data && data.length >= 16 && !touched.has(data)) {
        touched.add(data);
        perturbSamples(data, (data.length * 83492791) ^ ((channel | 0) * 2654435761));
      }
      return data;
    }, 'getChannelData');
    try {
      Object.defineProperty(AudioBuffer.prototype, 'getChannelData', {
        value: wrappedGetChannelData, writable: true, configurable: true
      });
    } catch {}
    if (typeof AudioBuffer.prototype.copyFromChannel === 'function') {
      const origCopyFromChannel = AudioBuffer.prototype.copyFromChannel;
      const wrappedCopy = markNative(function copyFromChannel(destination, channelNumber, bufferOffset) {
        origCopyFromChannel.apply(this, arguments);
        try {
          const offset = (bufferOffset | 0) || 0;
          perturbSamples(destination, (destination.length * 83492791) ^ ((channelNumber | 0) * 2654435761) ^ offset);
        } catch {}
      }, 'copyFromChannel');
      try {
        Object.defineProperty(AudioBuffer.prototype, 'copyFromChannel', {
          value: wrappedCopy, writable: true, configurable: true
        });
      } catch {}
    }
    if (globalThis.AnalyserNode && AnalyserNode.prototype) {
      if (typeof AnalyserNode.prototype.getFloatFrequencyData === 'function') {
        const origGetFloat = AnalyserNode.prototype.getFloatFrequencyData;
        const wrappedGetFloat = markNative(function getFloatFrequencyData(array) {
          origGetFloat.apply(this, arguments);
          try {
            if (array && array.length >= 16) {
              const rand = nextRand(array.length * 2246822519);
              const idx = Math.floor(rand() * array.length);
              if (Number.isFinite(array[idx])) array[idx] = array[idx] + (rand() - 0.5) * 1e-4;
            }
          } catch {}
        }, 'getFloatFrequencyData');
        try {
          Object.defineProperty(AnalyserNode.prototype, 'getFloatFrequencyData', {
            value: wrappedGetFloat, writable: true, configurable: true
          });
        } catch {}
      }
      if (typeof AnalyserNode.prototype.getByteFrequencyData === 'function') {
        const origGetByte = AnalyserNode.prototype.getByteFrequencyData;
        const wrappedGetByte = markNative(function getByteFrequencyData(array) {
          origGetByte.apply(this, arguments);
          try {
            if (array && array.length >= 16) {
              const rand = nextRand(array.length * 3266489917);
              const idx = Math.floor(rand() * array.length);
              const cur = array[idx];
              if (cur > 0 && cur < 255) array[idx] = cur + (rand() < 0.5 ? -1 : 1);
            }
          } catch {}
        }, 'getByteFrequencyData');
        try {
          Object.defineProperty(AnalyserNode.prototype, 'getByteFrequencyData', {
            value: wrappedGetByte, writable: true, configurable: true
          });
        } catch {}
      }
    }
  }

  // 5. MediaDevices topology normalization
  if (globalThis.navigator && navigator.mediaDevices && typeof navigator.mediaDevices.enumerateDevices === 'function') {
    const origEnumerate = navigator.mediaDevices.enumerateDevices.bind(navigator.mediaDevices);
    const makeId = (tag) => {
      const r = nextRand(tag);
      let hex = '';
      for (let i = 0; i < 16; i++) hex += Math.floor(r() * 0x10000).toString(16).padStart(4, '0');
      return hex;
    };
    const syntheticGroup = makeId(0x6d656431);
    const wrappedEnumerate = markNative(function enumerateDevices() {
      return origEnumerate().then(list => {
        if (Array.isArray(list) && list.some(d => d && typeof d.label === 'string' && d.label.length > 0)) {
          return list;
        }
        const stub = (kind, deviceId) => Object.freeze({
          deviceId,
          kind,
          label: '',
          groupId: syntheticGroup,
          toJSON() { return { deviceId, kind, label: '', groupId: syntheticGroup }; }
        });
        return [
          stub('audioinput', 'default'),
          stub('audiooutput', 'default')
        ];
      });
    }, 'enumerateDevices');
    try {
      Object.defineProperty(MediaDevices.prototype, 'enumerateDevices', {
        value: wrappedEnumerate, writable: true, configurable: true
      });
    } catch {}
  }

  // 6. Battery API per-account hardware isolation (eliminates exact-second laptop battery correlation)
  if (globalThis.Navigator && typeof Navigator.prototype.getBattery === 'function') {
    const batteryObj = Object.freeze({
      charging: hw.battery.charging,
      chargingTime: hw.battery.chargingTime,
      dischargingTime: hw.battery.dischargingTime,
      level: hw.battery.level,
      onchargingchange: null,
      onchargingtimechange: null,
      ondischargingtimechange: null,
      onlevelchange: null,
      addEventListener: markNative(function addEventListener() {}, 'addEventListener'),
      removeEventListener: markNative(function removeEventListener() {}, 'removeEventListener'),
      dispatchEvent: markNative(function dispatchEvent() { return true; }, 'dispatchEvent')
    });
    const wrappedBattery = markNative(function getBattery() {
      return Promise.resolve(batteryObj);
    }, 'getBattery');
    try {
      Object.defineProperty(Navigator.prototype, 'getBattery', {
        value: wrappedBattery, writable: true, configurable: true
      });
    } catch {}
  }

  // 7. StorageManager.estimate() disk-size quota isolation (eliminates exact physical SSD byte correlation)
  const storageProto = (globalThis.StorageManager && StorageManager.prototype) ||
    (globalThis.navigator && navigator.storage && Object.getPrototypeOf(navigator.storage));
  if (storageProto && typeof storageProto.estimate === 'function') {
    const origEstimate = storageProto.estimate;
    const wrappedEstimate = markNative(function estimate() {
      return origEstimate.apply(this, arguments).then(est => {
        const usage = typeof est?.usage === 'number' ? est.usage : 0;
        const quota = Math.max(hw.storageQuota, usage + 10 * 1024 * 1024 * 1024);
        return { ...est, quota };
      });
    }, 'estimate');
    try {
      Object.defineProperty(storageProto, 'estimate', {
        value: wrappedEstimate, writable: true, configurable: true
      });
    } catch {}
  }

  // 8. SpeechSynthesis.getVoices() language-matched voices (prevents leaking host Windows UI language)
  if (globalThis.SpeechSynthesis && typeof SpeechSynthesis.prototype.getVoices === 'function') {
    const syntheticVoices = hw.voices.map(v => Object.freeze({
      voiceURI: v.name,
      name: v.name,
      lang: v.lang,
      localService: true,
      default: v.default
    }));
    const wrappedVoices = markNative(function getVoices() {
      return syntheticVoices.slice();
    }, 'getVoices');
    try {
      Object.defineProperty(SpeechSynthesis.prototype, 'getVoices', {
        value: wrappedVoices, writable: true, configurable: true
      });
    } catch {}
  }

  // 9. Per-account Windows platformVersion in standard (unrestricted) UA Client Hints
  // Only rewrites when Chromium actually exposed a non-empty platformVersion, preserving strict restriction mode.
  if (globalThis.NavigatorUAData && typeof NavigatorUAData.prototype.getHighEntropyValues === 'function') {
    const origHighEntropy = NavigatorUAData.prototype.getHighEntropyValues;
    const wrappedHighEntropy = markNative(function getHighEntropyValues(hints) {
      return origHighEntropy.apply(this, arguments).then(result => {
        if (result && typeof result.platformVersion === 'string' && result.platformVersion.length > 0) {
          return { ...result, platformVersion: hw.platformVersion };
        }
        return result;
      });
    }, 'getHighEntropyValues');
    try {
      Object.defineProperty(NavigatorUAData.prototype, 'getHighEntropyValues', {
        value: wrappedHighEntropy, writable: true, configurable: true
      });
    } catch {}
  }

  // 10. Standardize webdriver flag
  try {
    if (navigator.webdriver === true) {
      defineGetter(Navigator.prototype, 'webdriver', function() { return false; });
    }
  } catch {}
})();`;
}

export function buildWorkerFingerprintScript(fp, { language = 'en-US' } = {}) {
  const hw = deriveHardwareProfile(fp, language);
  const payload = JSON.stringify({
    seed: fp.seed,
    hardwareConcurrency: fp.hardwareConcurrency,
    deviceMemory: fp.deviceMemory,
    webglVendor: fp.webglVendor,
    webglRenderer: fp.webglRenderer,
    canvasNoise: fp.canvasNoise,
    hw
  });
  return `(() => {
  const FLAG = Symbol.for('__cb_wfp_v1__');
  if (globalThis[FLAG]) return;
  Object.defineProperty(globalThis, FLAG, { value: true, configurable: false, enumerable: false, writable: false });
  const cfg = ${payload};
  const hw = cfg.hw;
  const nativeStrings = new WeakMap();
  const origToString = Function.prototype.toString;
  const patchedToString = function toString() {
    if (nativeStrings.has(this)) return nativeStrings.get(this);
    return origToString.call(this);
  };
  nativeStrings.set(patchedToString, 'function toString() { [native code] }');
  try {
    Object.defineProperty(Function.prototype, 'toString', {
      value: patchedToString, writable: true, configurable: true
    });
  } catch {}
  const markNative = (fn, name) => {
    nativeStrings.set(fn, 'function ' + name + '() { [native code] }');
    return fn;
  };

  let baseSeed = 0x811c9dc5;
  for (let i = 0; i < (cfg.seed || '').length; i++) {
    baseSeed ^= cfg.seed.charCodeAt(i);
    baseSeed = Math.imul(baseSeed, 0x01000193) >>> 0;
  }
  const hashStr = (str) => {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h >>> 0;
  };
  const nextRand = (salt) => {
    let a = (baseSeed ^ (salt >>> 0)) >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };

  // 1. WorkerNavigator hardwareConcurrency & deviceMemory
  const proto = globalThis.WorkerNavigator && globalThis.WorkerNavigator.prototype;
  if (proto) {
    for (const [prop, val] of [['hardwareConcurrency', cfg.hardwareConcurrency], ['deviceMemory', cfg.deviceMemory]]) {
      try {
        const getter = markNative(function() { return val; }, 'get ' + prop);
        Object.defineProperty(proto, prop, { get: getter, configurable: true, enumerable: true });
      } catch {}
    }
  }

  // 2. Worker WebGL Vendor, Renderer, GPU Capability Table & 3D readPixels (matches main document)
  const patchWebGL = (Ctor) => {
    if (!Ctor || !Ctor.prototype || typeof Ctor.prototype.getParameter !== 'function') return;
    const origGetParameter = Ctor.prototype.getParameter;
    const wrapped = markNative(function getParameter(pname) {
      if (pname === 37445) return cfg.webglVendor;
      if (pname === 37446) return cfg.webglRenderer;
      if (pname === 3379) return hw.gpuCaps.maxTextureSize;
      if (pname === 34024) return hw.gpuCaps.maxRenderbufferSize;
      if (pname === 34076) return hw.gpuCaps.maxCubeMapSize;
      if (pname === 3386) return new Int32Array([hw.gpuCaps.maxViewportDim, hw.gpuCaps.maxViewportDim]);
      if (pname === 34921) return hw.gpuCaps.maxVertexAttribs;
      if (pname === 36347) return hw.gpuCaps.maxVertexUniformVectors;
      if (pname === 36349) return hw.gpuCaps.maxFragmentUniformVectors;
      if (pname === 36348) return hw.gpuCaps.maxVaryingVectors;
      if (pname === 34930) return hw.gpuCaps.maxTextureImageUnits;
      if (pname === 35661) return hw.gpuCaps.maxCombinedTextureImageUnits;
      if (pname === 33901) return new Float32Array([1, hw.gpuCaps.maxPointSize]);
      return origGetParameter.apply(this, arguments);
    }, 'getParameter');
    try {
      Object.defineProperty(Ctor.prototype, 'getParameter', {
        value: wrapped, writable: true, configurable: true
      });
    } catch {}
    if (cfg.canvasNoise && typeof Ctor.prototype.readPixels === 'function') {
      const origReadPixels = Ctor.prototype.readPixels;
      const wrappedReadPixels = markNative(function readPixels(x, y, width, height, format, type, pixels) {
        const res = origReadPixels.apply(this, arguments);
        try {
          if (pixels && pixels instanceof Uint8Array && pixels.length >= 16 && width > 0 && height > 0) {
            const rand = nextRand((width * 19349663) ^ (height * 83492791) ^ 0x57474c31);
            const pixelCount = Math.floor(pixels.length / 4);
            const taps = Math.min(4, pixelCount);
            for (let i = 0; i < taps; i++) {
              const idx = Math.floor(rand() * pixelCount) * 4;
              const channel = Math.floor(rand() * 3);
              const delta = rand() < 0.5 ? -1 : 1;
              const cur = pixels[idx + channel];
              pixels[idx + channel] = cur === 0 ? 1 : cur === 255 ? 254 : cur + delta;
            }
          }
        } catch {}
        return res;
      }, 'readPixels');
      try {
        Object.defineProperty(Ctor.prototype, 'readPixels', {
          value: wrappedReadPixels, writable: true, configurable: true
        });
      } catch {}
    }
  };
  patchWebGL(globalThis.WebGLRenderingContext);
  patchWebGL(globalThis.WebGL2RenderingContext);

  // 3. Deterministic OffscreenCanvas 2D micro-perturbation & measureText (same seed PRNG as main document)
  if (cfg.canvasNoise && cfg.seed && globalThis.OffscreenCanvasRenderingContext2D) {
    const perturbImageData = (imageData, width, height) => {
      const data = imageData && imageData.data;
      if (!data || data.length < 16 || width <= 0 || height <= 0) return;
      const rand = nextRand((width * 73856093) ^ (height * 19349663));
      const pixelCount = Math.floor(data.length / 4);
      const taps = Math.min(4, pixelCount);
      for (let i = 0; i < taps; i++) {
        const idx = Math.floor(rand() * pixelCount) * 4;
        const channel = Math.floor(rand() * 3);
        const delta = rand() < 0.5 ? -1 : 1;
        const cur = data[idx + channel];
        data[idx + channel] = cur === 0 ? 1 : cur === 255 ? 254 : cur + delta;
      }
    };
    const origGetImageData = OffscreenCanvasRenderingContext2D.prototype.getImageData;
    if (typeof origGetImageData === 'function') {
      const wrappedGetImageData = markNative(function getImageData(sx, sy, sw, sh) {
        const result = origGetImageData.apply(this, arguments);
        try { perturbImageData(result, result.width, result.height); } catch {}
        return result;
      }, 'getImageData');
      try {
        Object.defineProperty(OffscreenCanvasRenderingContext2D.prototype, 'getImageData', {
          value: wrappedGetImageData, writable: true, configurable: true
        });
      } catch {}
    }
    const origMeasureText = OffscreenCanvasRenderingContext2D.prototype.measureText;
    if (typeof origMeasureText === 'function') {
      const wrappedMeasureText = markNative(function measureText(text) {
        const metrics = origMeasureText.apply(this, arguments);
        try {
          const str = String(text ?? '');
          if (str.length > 0 && metrics && typeof metrics.width === 'number') {
            const r = nextRand(hashStr((this.font || '') + '|' + str.slice(0, 64)));
            const delta = (r() - 0.5) * 0.04;
            return new Proxy(metrics, {
              get(target, prop) {
                if (prop === 'width') return target.width + delta;
                if (prop === 'actualBoundingBoxRight' && typeof target.actualBoundingBoxRight === 'number') {
                  return target.actualBoundingBoxRight + delta;
                }
                const val = Reflect.get(target, prop, target);
                return typeof val === 'function' ? val.bind(target) : val;
              }
            });
          }
        } catch {}
        return metrics;
      }, 'measureText');
      try {
        Object.defineProperty(OffscreenCanvasRenderingContext2D.prototype, 'measureText', {
          value: wrappedMeasureText, writable: true, configurable: true
        });
      } catch {}
    }
    if (globalThis.OffscreenCanvas && typeof OffscreenCanvas.prototype.convertToBlob === 'function') {
      const origConvertToBlob = OffscreenCanvas.prototype.convertToBlob;
      const wrappedConvert = markNative(function convertToBlob() {
        try {
          if (this.width > 0 && this.height > 0 && typeof origGetImageData === 'function') {
            const copy = new OffscreenCanvas(this.width, this.height);
            const ctx = copy.getContext('2d');
            if (ctx) {
              ctx.drawImage(this, 0, 0);
              const img = origGetImageData.call(ctx, 0, 0, copy.width, copy.height);
              perturbImageData(img, copy.width, copy.height);
              ctx.putImageData(img, 0, 0);
              return origConvertToBlob.apply(copy, arguments);
            }
          }
        } catch {}
        return origConvertToBlob.apply(this, arguments);
      }, 'convertToBlob');
      try {
        Object.defineProperty(OffscreenCanvas.prototype, 'convertToBlob', {
          value: wrappedConvert, writable: true, configurable: true
        });
      } catch {}
    }
  }

  // 4. Worker StorageManager.estimate() & NavigatorUAData platformVersion consistency
  const wStorageProto = (globalThis.StorageManager && StorageManager.prototype) ||
    (globalThis.navigator && navigator.storage && Object.getPrototypeOf(navigator.storage));
  if (wStorageProto && typeof wStorageProto.estimate === 'function') {
    const origEstimate = wStorageProto.estimate;
    const wrappedEstimate = markNative(function estimate() {
      return origEstimate.apply(this, arguments).then(est => {
        const usage = typeof est?.usage === 'number' ? est.usage : 0;
        const quota = Math.max(hw.storageQuota, usage + 10 * 1024 * 1024 * 1024);
        return { ...est, quota };
      });
    }, 'estimate');
    try {
      Object.defineProperty(wStorageProto, 'estimate', {
        value: wrappedEstimate, writable: true, configurable: true
      });
    } catch {}
  }
  const wUaProto = (globalThis.NavigatorUAData && NavigatorUAData.prototype) ||
    (globalThis.navigator && navigator.userAgentData && Object.getPrototypeOf(navigator.userAgentData));
  if (wUaProto && typeof wUaProto.getHighEntropyValues === 'function') {
    const origHighEntropy = wUaProto.getHighEntropyValues;
    const wrappedHighEntropy = markNative(function getHighEntropyValues(hints) {
      return origHighEntropy.apply(this, arguments).then(result => {
        if (result && typeof result.platformVersion === 'string' && result.platformVersion.length > 0) {
          return { ...result, platformVersion: hw.platformVersion };
        }
        return result;
      });
    }, 'getHighEntropyValues');
    try {
      Object.defineProperty(wUaProto, 'getHighEntropyValues', {
        value: wrappedHighEntropy, writable: true, configurable: true
      });
    } catch {}
  }
})();`;
}
