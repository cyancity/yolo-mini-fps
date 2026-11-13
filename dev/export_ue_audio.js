// 把网页版的程序合成音效离线渲染成 WAV，连同播放规则导出给 UE5 工程（~/workspace/yolo-project/dock-zero-ue5）。
// 起 vite.export.config.js 的开发服务器（npm run dev -- --config vite.export.config.js --port 5186 --strictPort），
// 打开 /dev/export_ue_audio.html，页面自己跑完，摘要在 window.__export；跑完再在控制台调 await __exportAudio.verify() 做验收。
// 产物写到 dev/out/ue/audio/：
//   <音名>_<变体号>.wav、<音名>_<材质>_<变体号>.wav   一次性音的随机变体（打击音的预渲染变体，和游戏里实际播放的是同一批）
//   droneRotor.wav lampHum.wav droneSpark.wav         能无缝循环的循环音
//   amb_base / rain / roof / day / night / room.wav   环境声分层循环（UE 里按雨量、时段、室内程度各自开闸）
//   ir/reverb_yard / room / hall.wav                  三套混响脉冲
//   audio.json                                        规则表（字段说明见 UE 工程 docs/audio-table.md）
// 总线增益、距离衰减、遮挡低通、室内混响、闷音这些播放时才算的东西不烤进 WAV，写在 audio.json 里。
import { SOUNDS, LOOPS } from '../src/audio/table.js';
import { createResources, Builder } from '../src/audio/synth.js';
import { bake } from '../src/audio/bake.js';
import { startAmbient } from '../src/audio/ambient.js';
import { SPATIAL, SPATIAL_PARENT } from './export_ue_audio_events.js';
import { soundEntry, loopEntry, globalRules, LOOP_CONTROLS } from './export_ue_audio_rules.js';
import { PEAK_TARGET, peakOf, toWav, mixDown, loopify, saveFiles, seeded } from './export_ue_audio_wav.js';
import { collectLamps } from './export_ue_audio_lamps.js';
import { verify } from './export_ue_audio_verify.js';

const SR = 48000; // 同 dev/audio.js 的离线渲染默认值；游戏里预渲染用的是设备的 AudioContext 采样率（Windows 上通常也是 48000）
const statusEl = document.getElementById('status');
const log = (...a) => { console.log('[export]', ...a); statusEl.textContent += `${a.join(' ')}\n`; };
const chansOf = (buf) => Array.from({ length: buf.numberOfChannels }, (_, c) => buf.getChannelData(c));

// 变体份数：表里的 n 是网页版为预渲染内存定的，直接沿用；表里 n 为 0（现合成）的偶发音，按合成里的随机程度定：
// 雷（滚动次数、间隔都随机）5 份，船笛（音高四选一、单双声）4 份，吊装声（基频、分音随机）4 份，滴水（两种音色、频率随机）6 份，
// 海鸥、旗绳（叫声数、音高、间隔都随机）5 份，烟雾起爆（噪声加随机分音）3 份。
// 脚步跟着玩家一路响（每秒 2 到 3 次），UE 没有网页版的内存顾虑，份数提到 6，配合 ±3% 变调不容易听出重复。
// 另外导出时逐份比对，整组完全相同的（没有随机成分的）只留一份。
const N_ZERO = { ambThunder: 5, ambHorn: 4, ambClang: 4, ambDrip: 6, ambGull: 5, ambHalyard: 5, smokeBurst: 3 };
const N_UP = { footstep: 6, npcStep: 6 };
// 表里 len 是预渲染的截断长度；n 为 0 的音表里没认真给，这里按合成实际长度放宽（超出的静音渲染完会被切掉）
const LEN = { ambThunder: 8, ambHorn: 5, ambClang: 4, ambDrip: 0.5, ambGull: 3.5, ambHalyard: 4.5, smokeBurst: 2.6 };
// 循环音：start 跳过起始的滤波器预热；search 在 len ± search 秒里找接缝；fade 是接缝处交叉淡化的长度
const LOOP_SPEC = {
  droneRotor: { start: 0.5, len: 6, search: 0.4, fade: 0.8 },
  lampHum: { start: 0.5, len: 4, search: 0.4, fade: 0.6 },
  droneSpark: { start: 0.5, len: 6, search: 0.4, fade: 0.8 },
};
const AMB_SPEC = { start: 0.5, len: 12, search: 0.5, fade: 1.5 };

const files = [];            // [相对路径, 字节]
export const store = new Map(); // 相对路径 → 字节，验收时读回来用

function put(rel, bytes) {
  files.push([rel, bytes]);
  store.set(rel, bytes);
}

const same = (a, b) => a.length === b.length && a.every((ch, c) => {
  const x = ch, y = b[c];
  for (let i = 0; i < x.length; i++) if (Math.abs(x[i] - y[i]) > 1e-6) return false;
  return true;
});

// ---------- 一次性音 ----------
async function bakeOneShots() {
  const table = {};
  for (const [name, d] of Object.entries(SOUNDS)) {
    table[name] = {
      ...d, n: N_UP[name] ?? (d.n || N_ZERO[name] || 1), len: LEN[name] ?? d.len,
      mono: d.mono || SPATIAL.has(name) || SPATIAL_PARENT.has(name) || undefined,
    };
  }
  const ctx = new OfflineAudioContext(2, 1, SR);
  const engine = { ctx, res: createResources(ctx), bank: new Map(), _warn: (key, msg) => log('警告', msg) };
  await bake(engine, 3, table);
  const byName = new Map(); // 音名 → { 键: [Float32Array[]] }
  for (const [key, list] of engine.bank) {
    const [name, surface] = key.split(':');
    let variants = list.map(chansOf);
    if (variants.length > 1 && variants.every((v) => same(v, variants[0]))) variants = [variants[0]];
    if (!byName.has(name)) byName.set(name, new Map());
    byName.get(name).set(surface || '', variants);
  }
  const sounds = {};
  for (const [name, d] of Object.entries(SOUNDS)) {
    const groups = byName.get(name);
    if (!groups) throw new Error(`没烤出 ${name}`);
    const peak = peakOf([...groups.values()].flat());
    const scale = PEAK_TARGET / Math.max(peak, 1e-6);
    const lens = [], names = d.surfaces ? {} : [];
    let channels = 1;
    for (const [surface, variants] of groups) {
      const list = d.surfaces ? (names[surface] = []) : names;
      variants.forEach((chans, i) => {
        const rel = surface ? `${name}_${surface}_${i}.wav` : `${name}_${i}.wav`;
        put(rel, toWav(chans, SR, scale));
        list.push(rel);
        lens.push(chans[0].length / SR);
        channels = Math.max(channels, chans.length);
      });
    }
    sounds[name] = soundEntry(name, d, { files: names, channels, seconds: [Math.min(...lens), Math.max(...lens)], wavScale: scale });
  }
  return { sounds, res: engine.res };
}

// ---------- 循环音 ----------
async function renderBuilder(fn, seconds) {
  const ctx = new OfflineAudioContext(2, Math.ceil(seconds * SR), SR);
  const out = ctx.createGain();
  fn(new Builder(ctx, createResources(ctx), out, 0, { pitch: 1 }));
  out.connect(ctx.destination);
  return chansOf(await ctx.startRendering());
}

function loopFile(rel, chans, spec, note) {
  const r = loopify(chans, SR, spec);
  const scale = PEAK_TARGET / Math.max(peakOf([r.chans]), 1e-6);
  put(rel, toWav(r.chans, SR, scale));
  log(`循环 ${rel}：${(r.L / SR).toFixed(3)} s，接缝相关 ${r.corr.toFixed(2)}，淡入区最低 ${r.dipDb.toFixed(1)} dB（其余部分最低 ${r.baseDipDb.toFixed(1)} dB），接缝 ${r.seamDb.toFixed(1)} dB`);
  return { file: rel, channels: r.chans.length, seconds: +(r.L / SR).toFixed(3), wavScale: scale, loopNote: note, loop: { corr: +r.corr.toFixed(3), dipDb: +r.dipDb.toFixed(2), baseDipDb: +r.baseDipDb.toFixed(2), seamDb: +r.seamDb.toFixed(2) } };
}

async function renderLoops() {
  const out = {};
  for (const [name, spec] of Object.entries(LOOP_SPEC)) {
    const d = LOOPS[name], secs = spec.start + spec.len + spec.search + spec.fade + 0.3;
    const chans = await renderBuilder((b) => d.fn(b), secs);
    const info = loopFile(`${name}.wav`, [mixDown(chans)], spec, `${spec.len} s 附近找接缝，接缝处 ${spec.fade} s 交叉淡化`);
    out[name] = loopEntry(name, d, info, LOOP_CONTROLS[name]);
  }
  return out;
}

// ---------- 环境声分层 ----------
// startAmbient 把所有层接在同一个 amb 总线上，开度靠 b.rain / b.day / b.night 三组闸门。
// 换一套闸门渲染一遍，渲染期间用同一个种子顶替 Math.random，每遍的声底完全一致，相减就得到被闸门控制的那一层。
async function ambientPass(gates, seconds) {
  const real = Math.random;
  Math.random = seeded(20261114);
  try {
    const ctx = new OfflineAudioContext(6, Math.ceil(seconds * SR), SR);
    const res = createResources(ctx);
    const buses = [ctx.createGain(), ctx.createGain(), ctx.createGain()]; // amb、roof、tone，各占两个声道
    const merger = ctx.createChannelMerger(6);
    buses.forEach((g, k) => {
      const sp = ctx.createChannelSplitter(2);
      g.connect(sp);
      sp.connect(merger, 0, 2 * k);
      sp.connect(merger, 1, 2 * k + 1);
    });
    merger.connect(ctx.destination);
    const b = startAmbient(ctx, res, buses[0], buses[1], 0, buses[2]);
    b.rain[0].value = gates.rain;
    b.rain[1].value = gates.rain;
    b.day[0].value = gates.day;
    b.night[0].value = gates.night;
    return chansOf(await ctx.startRendering());
  } finally {
    Math.random = real;
  }
}

const sub = (a, b) => a.map((x, c) => x.map((v, i) => v - b[c][i]));
const maxAbs = (chans) => peakOf([chans]);

async function renderAmbient() {
  const secs = AMB_SPEC.start + AMB_SPEC.len + AMB_SPEC.search + AMB_SPEC.fade + 0.3;
  const off = { rain: 0, day: 0, night: 0 };
  const p0 = await ambientPass(off, secs), p1 = await ambientPass({ ...off, rain: 1 }, secs);
  const p2 = await ambientPass({ ...off, day: 1 }, secs), p3 = await ambientPass({ ...off, night: 1 }, secs);
  const dest = (p) => p.slice(0, 2), roof = (p) => p.slice(2, 4), tone = (p) => p.slice(4, 6);
  log(`环境声分层：重复渲染的声底差 ${maxAbs(sub(tone(p1), tone(p0))).toExponential(1)}（0 说明种子生效），屋顶层关闸时残留 ${maxAbs(roof(p0)).toExponential(1)}`);
  const layers = {
    base: dest(p0), rain: sub(dest(p1), dest(p0)), roof: roof(p1), day: sub(dest(p2), dest(p0)), night: sub(dest(p3), dest(p0)), room: tone(p0),
  };
  const out = {};
  for (const [id, chans] of Object.entries(layers)) {
    out[id] = loopFile(`amb_${id}.wav`, chans, AMB_SPEC, `${AMB_SPEC.len} s 附近找接缝，接缝处 ${AMB_SPEC.fade} s 交叉淡化`);
    out[id].ueGain = +(1 / out[id].wavScale).toFixed(6);
    out[id].wavScale = +out[id].wavScale.toFixed(6);
  }
  return out;
}

// ---------- 混响脉冲 ----------
function exportImpulses(res) {
  const out = {};
  for (const [id, buf] of Object.entries({ yard: res.impulse, room: res.room, hall: res.hall })) {
    const chans = chansOf(buf), scale = PEAK_TARGET / peakOf([chans]);
    put(`ir/reverb_${id}.wav`, toWav(chans, SR, scale));
    out[id] = { file: `ir/reverb_${id}.wav`, wavScale: +scale.toFixed(6), seconds: +(buf.length / SR).toFixed(3) };
  }
  return out;
}

async function run() {
  const t0 = performance.now();
  const { sounds, res } = await bakeOneShots();
  log(`一次性音 ${Object.keys(sounds).length} 个，${files.length} 份，${((performance.now() - t0) / 1000).toFixed(1)} 秒`);
  const loops = await renderLoops();
  const layers = await renderAmbient();
  const ir = exportImpulses(res);
  const global = globalRules(SR);
  for (const [id, l] of Object.entries(global.ambient.layers)) Object.assign(l, layers[id]);
  for (const [id, r] of Object.entries(global.reverbs)) if (ir[id]) Object.assign(r, ir[id]);
  let lamps = [];
  try {
    lamps = await collectLamps();
    log(`灯具 ${lamps.length} 盏`);
  } catch (e) {
    log('灯具位置没取到（lampHum 的位置要另外导）：', String(e?.message || e));
  }
  const rules = { version: 1, units: global.units, global, sounds, loops, lamps };
  put('audio.json', new TextEncoder().encode(JSON.stringify(rules, null, 1)));
  await saveFiles(files);
  let bytes = 0;
  for (const [, b] of files) bytes += b.length;
  const wav = files.filter(([r]) => r.endsWith('.wav')).length;
  const summary = {
    oneShots: Object.keys(sounds).length, loops: Object.keys(loops).length, ambientLayers: Object.keys(layers).length, impulses: Object.keys(ir).length,
    wavFiles: wav, totalBytes: bytes, totalMB: +(bytes / 1048576).toFixed(1), lamps: lamps.length, seconds: +((performance.now() - t0) / 1000).toFixed(1),
  };
  window.__export = summary;
  window.__exportAudio = { store, rules, verify: (names) => verify({ store, rules, SR, names }) };
  log('完成', JSON.stringify(summary));
}

run().catch((e) => {
  window.__export = { error: String(e?.stack || e) };
  log('失败', String(e?.stack || e));
});
