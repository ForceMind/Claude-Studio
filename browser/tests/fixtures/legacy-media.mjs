// Frozen media-only excerpts from 5b00d35 for the old differential assertions.
// Imported only by tests, never by the product or packaging entry points.
const pixels = `    if (cfg.canvasNoise && typeof Ctor.prototype.readPixels === 'function') {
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
    }`;

const documentMedia = `  // 3. Deterministic Canvas 2D micro-perturbation & font measureText isolation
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
`;

const speech = `  // 8. SpeechSynthesis.getVoices() language-matched voices (prevents leaking host Windows UI language)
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
`;

const workerMedia = `  // 3. Deterministic OffscreenCanvas 2D micro-perturbation & measureText (same seed PRNG as main document)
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
`;

export function legacyMediaSource(source) {
  const replace = (marker, block, count = 1) => {
    if (source.split(marker).length !== count + 1) throw new Error('Unexpected media fixture source');
    source = source.replaceAll(marker, () => block);
  };
  replace('    // Preserve native pixel readback.', pixels, 2);
  replace('  // Preserve native canvas, text selection geometry and audio samples.', documentMedia);
  replace('  // Speech synthesis must return native voice handles.', speech);
  replace('  // Worker images and text use the same native semantics as documents.', workerMedia);
  return source;
}
