// Synthetic document only. Compare in memory, never print raw device readings in CI.
export const probeCode = `(() => {
  const canvas = document.createElement('canvas');
  canvas.width = 240;
  canvas.height = 60;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#f60';
  ctx.fillRect(10, 10, 120, 30);
  ctx.fillStyle = '#069';
  ctx.font = '16px sans-serif';
  ctx.fillText('ClaudeStudioFP-0.11', 14, 34);
  const dataUrl1 = canvas.toDataURL();
  const dataUrl2 = canvas.toDataURL();

  let webglVendor = null;
  let webglRenderer = null;
  const glCanvas = document.createElement('canvas');
  const gl = glCanvas.getContext('webgl') || glCanvas.getContext('experimental-webgl');
  if (gl) {
    webglVendor = gl.getParameter(37445);
    webglRenderer = gl.getParameter(37446);
  }

  let audioSum1 = null;
  let audioSum2 = null;
  try {
    const ac = new OfflineAudioContext(1, 512, 44100);
    const buf = ac.createBuffer(1, 512, 44100);
    const ch1 = buf.getChannelData(0);
    const ch2 = buf.getChannelData(0);
    audioSum1 = ch1.reduce((acc, v) => acc + v, 0);
    audioSum2 = ch2.reduce((acc, v) => acc + v, 0);
  } catch {}

  return {
    hardwareConcurrency: navigator.hardwareConcurrency,
    deviceMemory: navigator.deviceMemory,
    screenWidth: screen.width,
    screenHeight: screen.height,
    availHeight: screen.availHeight,
    dpr: window.devicePixelRatio,
    webglVendor,
    webglRenderer,
    canvasStable: dataUrl1 === dataUrl2,
    canvasDataUrl: dataUrl1,
    audioStable: audioSum1 === audioSum2,
    audioSum: audioSum1,
    toStringLooksNative: Function.prototype.toString.call(HTMLCanvasElement.prototype.toDataURL).includes('[native code]')
  };
})()`;
