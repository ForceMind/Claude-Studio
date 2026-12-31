// Serialized into the synthetic HTTPS page. No clipboard, microphone or output device access.
async function checkContent() {
  const check = (condition, name) => { if (!condition) throw new Error('Compatibility: ' + name); };
  const ac = new OfflineAudioContext(2, 256, 44100);
  const buffer = ac.createBuffer(2, 256, 44100);
  const samples = Float32Array.from({ length: 256 }, (_, i) => (i - 128) / 128);
  const read = buffer.getChannelData(0);
  check(read.every(v => v === 0), 'silence');
  read.set(samples);
  for (const offset of [0, 1, 73, 255]) {
    const copy = new Float32Array(265).fill(3);
    buffer.copyFromChannel(copy, 0, offset);
    check(copy.every((v, i) => v === (samples[offset + i] ?? 3)), 'copy offset ' + offset);
    check(buffer.getChannelData(0).every((v, i) => v === samples[i]), 'source unchanged');
  }
  buffer.copyToChannel(samples.subarray(8), 1, 8);
  check(buffer.getChannelData(1).every((v, i) => v === (i < 8 ? 0 : samples[i])), 'channel write');
  check(read.every((v, i) => v === samples[i]), 'channels independent');

  const sample = document.createElement('canvas');
  sample.width = 160;
  sample.height = 40;
  const context = sample.getContext('2d');
  context.fillStyle = '#204060';
  context.fillRect(0, 0, sample.width, sample.height);
  const pixels = (ctx, label) => {
    const raw = ctx.getImageData(0, 0, sample.width, sample.height).data;
    check(raw.every((v, i) => v === [32, 64, 96, 255][i % 4]), label);
  };
  pixels(context, 'RGBA source');
  const offscreen = new OffscreenCanvas(sample.width, sample.height);
  const copy = offscreen.getContext('2d');
  copy.drawImage(sample, 0, 0);
  const png = sample.toDataURL('image/png');
  check(png.startsWith('data:image/png;base64,'), 'PNG URL');
  const bytes = Uint8Array.from(atob(png.split(',')[1]), c => c.charCodeAt(0));
  const exports = [
    new Blob([bytes], { type: 'image/png' }),
    await new Promise(resolve => sample.toBlob(resolve, 'image/png')),
    await offscreen.convertToBlob({ type: 'image/png' })
  ];
  for (const [index, blob] of exports.entries()) {
    check(blob?.type === 'image/png' && blob.size > 0, 'blob ' + index);
    const image = await createImageBitmap(blob);
    check(image.width === sample.width && image.height === sample.height, 'PNG dimensions');
    copy.clearRect(0, 0, sample.width, sample.height);
    copy.drawImage(image, 0, 0);
    image.close();
    pixels(copy, 'decoded PNG ' + index);
  }
  pixels(context, 'unmodified source after export');

  const edit = document.createElement('div');
  edit.contentEditable = 'true';
  edit.style.cssText = 'position:fixed;inset:0 auto auto 0;font:16px sans-serif;white-space:pre-wrap;width:320px;';
  document.body.append(edit);
  const text = '简体中文，繁體中文。ABC 123 🎨 👩‍💻';
  const selection = getSelection();
  try {
    for (const zoom of [1, 1.25, 1.5, 2]) {
      edit.style.zoom = String(zoom);
      edit.textContent = text;
      edit.focus();
      const select = (start, end) => {
        const r = document.createRange();
        r.setStart(edit.firstChild, start);
        r.setEnd(edit.firstChild, end);
        selection.removeAllRanges();
        selection.addRange(r);
        return r;
      };
      const range = select(0, 4);
      check(selection.toString() === '简体中文', 'selection');
      const rect = range.getBoundingClientRect(), fragment = range.getClientRects()[0];
      check(fragment && rect.width > 0 && rect.height > 0 &&
        ['x', 'y', 'width', 'height'].every(k => rect[k] === fragment[k]), 'selection geometry ' + zoom);
      check(document.execCommand('insertText', false, '编辑完成'), 'replace selection');
      check(edit.textContent === '编辑完成' + text.slice(4) && selection.isCollapsed, 'mixed text replacement');
      const paragraph = '中文标点，English、繁體。🙂'.repeat(120);
      select(4, 4);
      check(document.execCommand('insertText', false, paragraph), 'long insert');
      check(edit.textContent === '编辑完成' + paragraph + text.slice(4) && selection.isCollapsed, 'long edit');
      check(document.execCommand('insertText', false, '终'), 'caret insert');
      check(edit.textContent === '编辑完成' + paragraph + '终' + text.slice(4), 'caret location');
      const metric = context.measureText(text);
      check(metric instanceof TextMetrics && metric.width > 0 && metric.width === context.measureText(text).width, 'text metrics');
    }
  } finally {
    selection.removeAllRanges();
    edit.remove();
  }
  const synth = window.speechSynthesis;
  const utterance = new SpeechSynthesisUtterance('中文语音');
  if (!synth.getVoices().length) await new Promise(resolve => {
    const done = () => { clearTimeout(timer); synth.removeEventListener('voiceschanged', done); resolve(); };
    const timer = setTimeout(done, 1500);
    synth.addEventListener('voiceschanged', done);
  });
  const voices = synth.getVoices();
  for (const voice of voices) {
    check(voice instanceof SpeechSynthesisVoice, 'native speech voice');
    utterance.voice = voice;
    check(utterance.voice === voice, 'assign speech voice');
  }
  utterance.voice = null;
  check(utterance.voice === null, 'default voice');
  return { voices: voices.length, zooms: 4, png: exports.length, offsets: 4 };
}
export const contentProbe = '(' + checkContent.toString() + ')()';
