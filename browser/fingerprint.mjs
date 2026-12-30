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

export function buildFingerprintInitScript(fp, { nativeCpu = false } = {}) {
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
    audioNoise: fp.audioNoise
  });
  return `(() => {
  const FLAG = Symbol.for('__cb_fp_v1__');
  if (globalThis[FLAG]) return;
  Object.defineProperty(globalThis, FLAG, { value: true, configurable: false, enumerable: false, writable: false });
  const cfg = ${payload};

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

  // 1. Hardware & Screen
  ${nativeCpu ? '' : "defineGetter(Navigator.prototype, 'hardwareConcurrency', function() { return cfg.hardwareConcurrency; });"}
  defineGetter(Navigator.prototype, 'deviceMemory', function() { return cfg.deviceMemory; });
  defineGetter(Screen.prototype, 'width', function() { return cfg.screenWidth; });
  defineGetter(Screen.prototype, 'availWidth', function() { return cfg.screenWidth; });
  defineGetter(Screen.prototype, 'height', function() { return cfg.screenHeight; });
  defineGetter(Screen.prototype, 'availHeight', function() { return Math.max(cfg.screenHeight - 40, 480); });
  defineGetter(Screen.prototype, 'colorDepth', function() { return 24; });
  defineGetter(Screen.prototype, 'pixelDepth', function() { return 24; });
  try {
    const dprGetter = markNative(function() { return cfg.devicePixelRatio; }, 'get devicePixelRatio');
    Object.defineProperty(window, 'devicePixelRatio', { get: dprGetter, configurable: true, enumerable: true });
  } catch {}

  // Deterministic PRNG seeded by account fingerprint seed.
  let baseSeed = 0x811c9dc5;
  for (let i = 0; i < cfg.seed.length; i++) {
    baseSeed ^= cfg.seed.charCodeAt(i);
    baseSeed = Math.imul(baseSeed, 0x01000193) >>> 0;
  }
  const nextRand = (salt) => {
    let a = (baseSeed ^ (salt >>> 0)) >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };

  // 2. WebGL Vendor & Renderer
  const patchWebGL = (Ctor) => {
    if (!Ctor || !Ctor.prototype || typeof Ctor.prototype.getParameter !== 'function') return;
    const origGetParameter = Ctor.prototype.getParameter;
    const wrapped = markNative(function getParameter(pname) {
      if (pname === 37445) return cfg.webglVendor;
      if (pname === 37446) return cfg.webglRenderer;
      return origGetParameter.apply(this, arguments);
    }, 'getParameter');
    try {
      Object.defineProperty(Ctor.prototype, 'getParameter', {
        value: wrapped, writable: true, configurable: true
      });
    } catch {}
  };
  patchWebGL(globalThis.WebGLRenderingContext);
  patchWebGL(globalThis.WebGL2RenderingContext);

  // 3. Deterministic Canvas 2D micro-perturbation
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

  // 4. Deterministic AudioBuffer & AnalyserNode micro-perturbation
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
    if (globalThis.AnalyserNode && typeof AnalyserNode.prototype.getFloatFrequencyData === 'function') {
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
  }

  // 5. MediaDevices topology normalization (prevent exposing host hardware count when ungranted)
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

  // 6. Standardize webdriver flag
  try {
    if (navigator.webdriver === true) {
      defineGetter(Navigator.prototype, 'webdriver', function() { return false; });
    }
  } catch {}
})();`;
}

export function buildWorkerFingerprintScript(fp) {
  const payload = JSON.stringify({
    seed: fp.seed,
    hardwareConcurrency: fp.hardwareConcurrency,
    deviceMemory: fp.deviceMemory,
    webglVendor: fp.webglVendor,
    webglRenderer: fp.webglRenderer,
    canvasNoise: fp.canvasNoise
  });
  return `(() => {
  const FLAG = Symbol.for('__cb_wfp_v1__');
  if (globalThis[FLAG]) return;
  Object.defineProperty(globalThis, FLAG, { value: true, configurable: false, enumerable: false, writable: false });
  const cfg = ${payload};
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

  // 2. Worker WebGL Vendor & Renderer (matches main document)
  const patchWebGL = (Ctor) => {
    if (!Ctor || !Ctor.prototype || typeof Ctor.prototype.getParameter !== 'function') return;
    const origGetParameter = Ctor.prototype.getParameter;
    const wrapped = markNative(function getParameter(pname) {
      if (pname === 37445) return cfg.webglVendor;
      if (pname === 37446) return cfg.webglRenderer;
      return origGetParameter.apply(this, arguments);
    }, 'getParameter');
    try {
      Object.defineProperty(Ctor.prototype, 'getParameter', {
        value: wrapped, writable: true, configurable: true
      });
    } catch {}
  };
  patchWebGL(globalThis.WebGLRenderingContext);
  patchWebGL(globalThis.WebGL2RenderingContext);

  // 3. Deterministic OffscreenCanvas 2D micro-perturbation (same seed PRNG as main document)
  if (cfg.canvasNoise && cfg.seed && globalThis.OffscreenCanvasRenderingContext2D) {
    let baseSeed = 0x811c9dc5;
    for (let i = 0; i < cfg.seed.length; i++) {
      baseSeed ^= cfg.seed.charCodeAt(i);
      baseSeed = Math.imul(baseSeed, 0x01000193) >>> 0;
    }
    const nextRand = (salt) => {
      let a = (baseSeed ^ (salt >>> 0)) >>> 0;
      return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    };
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
})();`;
}
