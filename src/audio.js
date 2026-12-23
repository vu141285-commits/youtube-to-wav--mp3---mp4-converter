export async function decodeAudio(arrayBuffer){
  const Ctx = window.AudioContext || window.webkitAudioContext;
  const ctx = new Ctx();
  try {
    return await ctx.decodeAudioData(arrayBuffer.slice(0));
  } finally {
    if (ctx.close) ctx.close();
  }
}

export async function maybeResample(buffer, outCh, outSR){
  if (outCh === buffer.numberOfChannels && outSR === buffer.sampleRate) return buffer;
  const frames = Math.max(1, Math.ceil(buffer.duration * outSR));
  const ctx = new OfflineAudioContext(outCh, frames, outSR);
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  src.connect(ctx.destination);
  src.start();
  return await ctx.startRendering();
}

export function computePeaks(buffer, cols){
  const ch = buffer.numberOfChannels;
  const len = buffer.length;
  const step = Math.max(1, Math.floor(len / cols));
  const peaks = new Float32Array(cols * 2);
  const planes = [];
  for (let c = 0; c < ch; c++) planes.push(buffer.getChannelData(c));

  for (let x = 0; x < cols; x++){
    const start = x * step;
    const end = Math.min(len, start + step);
    let mn = 1, mx = -1;
    for (let i = start; i < end; i++){
      let sum = 0;
      for (let c = 0; c < ch; c++) sum += planes[c][i];
      const v = sum / ch;
      if (v < mn) mn = v;
      if (v > mx) mx = v;
    }
    if (mn > mx){ mn = 0; mx = 0; }
    peaks[x * 2] = mn;
    peaks[x * 2 + 1] = mx;
  }
  return peaks;
}

export function encodeWav(buffer, bitDepth, normalize){
  const ch = buffer.numberOfChannels;
  const sr = buffer.sampleRate;
  const len = buffer.length;
  const bytesPer = bitDepth / 8;
  const dataSize = len * ch * bytesPer;
  const ab = new ArrayBuffer(44 + dataSize);
  const dv = new DataView(ab);
  const format = bitDepth === 32 ? 3 : 1;

  const ws = (off, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i)); };

  ws(0, "RIFF"); dv.setUint32(4, 36 + dataSize, true); ws(8, "WAVE");
  ws(12, "fmt "); dv.setUint32(16, 16, true);
  dv.setUint16(20, format, true); dv.setUint16(22, ch, true);
  dv.setUint32(24, sr, true); dv.setUint32(28, sr * ch * bytesPer, true);
  dv.setUint16(32, ch * bytesPer, true); dv.setUint16(34, bitDepth, true);
  ws(36, "data"); dv.setUint32(40, dataSize, true);

  const planes = [];
  for (let c = 0; c < ch; c++) planes.push(buffer.getChannelData(c));

  let gain = 1;
  if (normalize){
    let peak = 0;
    for (const p of planes){
      for (let i = 0; i < len; i++){ const a = p[i] < 0 ? -p[i] : p[i]; if (a > peak) peak = a; }
    }
    if (peak > 0) gain = 0.891 / peak;
  }

  const dither = bitDepth === 16 ? 1 / 32768 : bitDepth === 24 ? 1 / 8388608 : 0;

  if (bitDepth === 16){
    const out = new Int16Array(ab, 44, len * ch);
    let k = 0;
    for (let i = 0; i < len; i++){
      for (let c = 0; c < ch; c++){
        let v = planes[c][i] * gain + (Math.random() - Math.random()) * dither;
        v = v < -1 ? -1 : v > 1 ? 1 : v;
        out[k++] = Math.round(v * 32767.5);
      }
    }
  } else if (bitDepth === 32){
    const out = new Float32Array(ab, 44, len * ch);
    let k = 0;
    for (let i = 0; i < len; i++){
      for (let c = 0; c < ch; c++) out[k++] = planes[c][i] * gain;
    }
  } else {
    const out = new Uint8Array(ab, 44, dataSize);
    let k = 0;
    for (let i = 0; i < len; i++){
      for (let c = 0; c < ch; c++){
        let v = planes[c][i] * gain + (Math.random() - Math.random()) * dither;
        v = v < -1 ? -1 : v > 1 ? 1 : v;
        let s = Math.round(v * 8388607);
        if (s < 0) s += 16777216;
        out[k++] = s & 255;
        out[k++] = (s >> 8) & 255;
        out[k++] = (s >> 16) & 255;
      }
    }
  }
  return ab;
}
