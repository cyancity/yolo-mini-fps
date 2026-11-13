// 导出声音给 UE5 用的小工具：16 位 WAV 编码、循环接缝、/__save 存文件、混音取样。
// 只依赖浏览器和 Float32Array，不碰音频引擎

export const PEAK_TARGET = 0.891; // -1 dBFS：整组声音按最响的那份归一到这里，倍数写进规则表（wavScale）

// 一组声音（若干份变体，每份若干声道）里最大的绝对采样值
export function peakOf(groups) {
  let p = 0;
  for (const chans of groups) for (const d of chans) for (let i = 0; i < d.length; i++) { const a = Math.abs(d[i]); if (a > p) p = a; }
  return p;
}

// chans：Float32Array[]（1 或 2 条），scale：归一倍数。返回完整的 .wav 字节（16 位 PCM）
export function toWav(chans, sr, scale) {
  const n = chans[0].length, ch = chans.length, bytes = n * ch * 2, out = new Uint8Array(44 + bytes), v = new DataView(out.buffer);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) out[o + i] = s.charCodeAt(i); };
  str(0, 'RIFF'); v.setUint32(4, 36 + bytes, true); str(8, 'WAVE'); str(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, ch, true); v.setUint32(24, sr, true);
  v.setUint32(28, sr * ch * 2, true); v.setUint16(32, ch * 2, true); v.setUint16(34, 16, true); str(36, 'data'); v.setUint32(40, bytes, true);
  let o = 44;
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < ch; c++) {
      const x = Math.max(-1, Math.min(1, chans[c][i] * scale));
      v.setInt16(o, Math.round(x < 0 ? x * 32768 : x * 32767), true);
      o += 2;
    }
  }
  return out;
}

// 把 toWav 编出来的字节读回 Float32Array[]（验收用，和 UE 读到的一样）
export function fromWav(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), ch = v.getUint16(22, true), n = (bytes.byteLength - 44) / (2 * ch);
  const chans = Array.from({ length: ch }, () => new Float32Array(n));
  let o = 44;
  for (let i = 0; i < n; i++) for (let c = 0; c < ch; c++) { const s = v.getInt16(o, true); chans[c][i] = s < 0 ? s / 32768 : s / 32767; o += 2; }
  return chans;
}

export const mixDown = (chans) => {
  if (chans.length === 1) return chans[0];
  const m = new Float32Array(chans[0].length);
  for (let i = 0; i < m.length; i++) m[i] = (chans[0][i] + chans[1][i]) * 0.5;
  return m;
};

const rms = (a, from, to) => {
  let e = 0;
  for (let i = from; i < to; i++) e += a[i] * a[i];
  return Math.sqrt(e / Math.max(1, to - from));
};

// 把一段长渲染做成能无缝循环的：从 start 起取约 len 秒，在 ±search 秒里找一个长度 L，使开头一小段和 start+L 处的波形最像
// （有音高的成分相位对得上），再把 [start+L, start+L+fade) 的内容交叉淡入到开头。循环播放时 out[L-1] 后面接 out[0]，
// out[0] 就是 x[start+L]，接的正好是原波形的下一个采样。
// 渲染长度至少要 start + len + search + fade + 窗口。返回 { chans, L, corr, dipDb, seamDb }：
//   corr 是最佳长度处窗口的归一化相关；dipDb / baseDipDb 是淡入区 / 其余部分里 100 ms 滑窗 RMS 比整段 RMS 低多少（取最大）；seamDb 是接缝处 40 ms 的 RMS 比整段低多少
export function loopify(chans, sr, { start, len, search, fade }) {
  const m = mixDown(chans), W = Math.round(0.15 * sr), s0 = Math.round(start * sr);
  const lo = Math.round((len - search) * sr), hi = Math.round((len + search) * sr);
  if (s0 + hi + Math.round(fade * sr) + W > m.length) throw new Error('渲染长度不够做循环');
  const pre = new Float64Array(m.length + 1);
  for (let i = 0; i < m.length; i++) pre[i + 1] = pre[i] + m[i] * m[i];
  const e1 = pre[s0 + W] - pre[s0];
  let best = -2, bestL = lo + (hi - lo >> 1);
  for (let L = lo; L <= hi; L++) {
    let dot = 0;
    for (let i = 0; i < W; i++) dot += m[s0 + i] * m[s0 + L + i];
    const e2 = pre[s0 + L + W] - pre[s0 + L], c = dot / Math.sqrt(e1 * e2 + 1e-30);
    if (c > best) { best = c; bestL = L; }
  }
  const L = bestL, C = Math.round(fade * sr), lin = best > 0.5;
  const out = chans.map((x) => {
    const o = new Float32Array(L);
    o.set(x.subarray(s0, s0 + L));
    for (let i = 0; i < C; i++) {
      const t = i / C, wa = lin ? t : Math.sin(t * Math.PI / 2), wb = lin ? 1 - t : Math.cos(t * Math.PI / 2);
      o[i] = x[s0 + i] * wa + x[s0 + L + i] * wb;
    }
    return o;
  });
  // 整段的 100 ms 滑窗 RMS 本来就会起伏（电火花、车流、风），所以淡入区的最低点要和“其余部分的最低点”比：dipDb 是淡入区的，baseDipDb 是其余部分的
  const om = mixDown(out), total = rms(om, 0, L), win = Math.round(0.1 * sr), half = Math.round(0.02 * sr);
  const worst = (from, to) => {
    let w = 0;
    for (let i = from; i + win <= to; i += win >> 2) w = Math.max(w, 20 * Math.log10(total / Math.max(1e-9, rms(om, i, i + win))));
    return w;
  };
  const seam = new Float32Array(2 * half);
  seam.set(om.subarray(L - half), 0);
  seam.set(om.subarray(0, half), half);
  return {
    chans: out, L, corr: best, dipDb: worst(0, C), baseDipDb: worst(C, L), seamDb: 20 * Math.log10(total / Math.max(1e-9, rms(seam, 0, seam.length))),
  };
}

// 写到 dev/out/ue/audio/<rel>（vite.export.config.js 的 /__save）。并发 conc 个，失败就抛
export async function saveFiles(files, conc = 8) {
  let next = 0;
  const worker = async () => {
    while (next < files.length) {
      const [rel, body] = files[next++];
      const r = await fetch(`/__save?path=${encodeURIComponent(`ue/audio/${rel}`)}`, { method: 'POST', body });
      if (!r.ok) throw new Error(`保存 ${rel} 失败：${r.status}（要用 export-ue 那个开发服务器，--config vite.export.config.js）`);
    }
  };
  await Promise.all(Array.from({ length: conc }, worker));
}

// 带种子的随机数（mulberry32）。环境声分层渲染要几遍结果完全一致，渲染期间拿它顶替 Math.random
export function seeded(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
