// 验收：挑有代表性的声音，把导出的 WAV（读回来、乘 ueGain，等于“网页版过总线之前”的电平）和网页版实时合成的结果
// 用同一套指标（dev/audio_dsp.js 的 analyze，__audio.measureSound 用的也是它）比一遍：峰值、最响 50 ms、A 计权、时长、频谱重心。
// 网页版一侧走 raw 总线（跳过压缩、限幅、闷音，只剩表里的 gain），把混响发送关掉（WAV 里没有混响，混响是播放时才加的），
// 多次渲染取平均，量的是现合成而不是预渲染的变体；3D 的音（WAV 是单声道）把网页版的立体声渲染下混成单声道再量，
// 不带 HRTF：Chrome 的 HRTF 在正前方也会削掉不少高频（实测 npcShot 重心掉一半），那是空间化的效果，由 UE 的空间化插件负责，不是导出的误差。
// 峰值也取平均：每份变体的随机分音幅度不同，逐次取最大值的话两边的随机波动会被放大。
// 用法：await __exportAudio.verify()；names 可以给一个子集，元素是音名或 '音名:材质'
import { Builder, createResources } from '../src/audio/synth.js';
import { LOOPS } from '../src/audio/table.js';
import { renderOffline } from '../src/audio/audio.js';
import { analyze } from './audio_dsp.js';
import { measure } from './audio_measure.js';
import { LONG } from './audio_common.js';
import { fromWav, mixDown } from './export_ue_audio_wav.js';

const DEFAULT = ['rifleShot', 'footstep:concrete', 'dash', 'magIn', 'smokeBurst', 'droneExplode', 'hurt', 'heartbeat', 'loop:droneRotor', 'ambient:0', 'ambient:1', 'npcShot'];
const db = (a, b) => 20 * Math.log10(Math.max(a, 1e-9) / Math.max(b, 1e-9));
const KEYS = ['peak', 'loud', 'loudA', 'dur', 'centroid'];

// analyze 只用 sampleRate、numberOfChannels、getChannelData，拿普通对象顶替 AudioBuffer
const asBuf = (chans, sr, gain = 1) => ({
  sampleRate: sr, numberOfChannels: chans.length, length: chans[0].length,
  getChannelData: (c) => (gain === 1 ? chans[c] : chans[c].map((v) => v * gain)),
});
const pick = (r) => Object.fromEntries(KEYS.map((k) => [k, r[k]]));
const mean = (rows) => Object.fromEntries(KEYS.map((k) => [k, rows.reduce((s, r) => s + r[k], 0) / rows.length]));
const RUNS = 12;
async function liveMean(fn, runs = RUNS) {
  const rows = [];
  for (let i = 0; i < runs; i++) rows.push(pick(await fn()));
  return mean(rows);
}

function compare(live, wav) {
  return {
    peakDb: +db(wav.peak, live.peak).toFixed(2), loudDb: +db(wav.loud, live.loud).toFixed(2), loudADb: +db(wav.loudA, live.loudA).toFixed(2),
    durS: +(wav.dur - live.dur).toFixed(3), centroidPct: +(((wav.centroid - live.centroid) / live.centroid) * 100).toFixed(1),
  };
}

const wavChans = (store, rel) => fromWav(store.get(rel));

async function renderLive(fn, seconds, SR) {
  const ctx = new OfflineAudioContext(2, Math.ceil(seconds * SR), SR);
  const out = ctx.createGain();
  fn(new Builder(ctx, createResources(ctx), out, 0, { pitch: 1 }));
  out.connect(ctx.destination);
  const buf = await ctx.startRendering();
  return [buf.getChannelData(0), buf.getChannelData(1)];
}

async function oneShot(id, { store, rules, SR }) {
  const [name, surface] = id.split(':'), e = rules.sounds[name];
  const files = surface ? e.files[surface] : e.files;
  const rows = files.map((rel) => analyze(asBuf(wavChans(store, rel), SR, e.ueGain)));
  const mono = e.channels === 1 && e.spatial, seconds = LONG[name] || 2.5;
  const dry = (a) => { a.bus.reverb.gain.value = 0; a.bus.far.gain.value = 0; a.play(name, { surface }); };
  const once = async () => {
    const buf = await renderOffline(dry, { seconds, raw: true, sampleRate: SR });
    return analyze(mono ? asBuf([mixDown([buf.getChannelData(0), buf.getChannelData(1)])], SR) : buf);
  };
  const wav = mean(rows), live = await liveMean(once);
  const loudSample = wav.loud / e.ueGain;
  return {
    id, kind: mono ? '一次性音（3D，WAV 单声道）' : '一次性音', variants: files.length, live, wav, err: compare(live, wav),
    variantSpreadLoudDb: +(db(Math.max(...rows.map((r) => r.loud)), Math.min(...rows.map((r) => r.loud)))).toFixed(2),
    quantSnrDb: +(20 * Math.log10(loudSample / (1 / 32768 / Math.sqrt(12)))).toFixed(1),
  };
}

async function loop(id, { store, rules, SR }) {
  const name = id.slice(5), e = rules.loops[name], lead = Math.round(0.5 * SR);
  const raw = await renderLive((b) => LOOPS[name].fn(b), 6.5, SR);
  let live = null;
  const rows = [];
  for (let i = 0; i < RUNS; i++) {
    const r = i ? await renderLive((b) => LOOPS[name].fn(b), 6.5, SR) : raw;
    rows.push(pick(analyze(asBuf(r.map((c) => c.map((v) => v * LOOPS[name].gain).subarray(lead)), SR))));
  }
  live = mean(rows);
  const chans = wavChans(store, e.file);
  const wav = pick(analyze(asBuf(chans, SR, e.ueGain)));
  return { id, kind: '循环音', variants: 1, live, wav, err: compare(live, wav), loop: e.loop };
}

// 环境声：把分层的 WAV 按网页版 bus.js 的接法混回去（室外层过 env 低通和 envLevel，屋顶层、房间层直接进 ambOut），和引擎的实时结果比
async function ambient(id, { store, rules, SR }) {
  const indoor = +id.split(':')[1], seconds = 12, layers = rules.global.ambient.layers;
  const ctx = new OfflineAudioContext(2, Math.ceil(seconds * SR), SR);
  const ambOut = ctx.createGain(), env = ctx.createBiquadFilter(), envLevel = ctx.createGain();
  ambOut.gain.value = 0.45;
  env.type = 'lowpass';
  env.frequency.value = 20000;
  env.Q.value = -3;
  env.detune.value = -1200 * 5.2 * indoor;
  envLevel.gain.value = 0.5 ** indoor;
  env.connect(envLevel).connect(ambOut);
  ambOut.connect(ctx.destination);
  const gate = { base: [env, 1], rain: [env, 1], day: [env, 0], night: [env, 1], roof: [ambOut, indoor], room: [ambOut, indoor] }; // 夜里：rain 1、day 0、night 1
  for (const [lid, l] of Object.entries(layers)) {
    const [dest, g] = gate[lid];
    if (!g) continue;
    const chans = wavChans(store, l.file), buf = ctx.createBuffer(chans.length, chans[0].length, SR);
    chans.forEach((c, i) => buf.getChannelData(i).set(c));
    const src = ctx.createBufferSource(), gn = ctx.createGain();
    src.buffer = buf;
    src.loop = true;
    gn.gain.value = g * l.ueGain;
    src.connect(gn).connect(dest);
    src.start();
  }
  const mixed = await ctx.startRendering();
  const wav = pick(analyze(mixed)), live = await liveMean(() => measure(() => {}, { n: 1, seconds, ambient: true, raw: true, indoor }), 4);
  return { id: `环境声底（夜，室内 ${indoor}）`, kind: '环境声分层混回去', variants: 1, live, wav, err: compare(live, wav) };
}

export async function verify({ store, rules, SR, names = DEFAULT }) {
  const out = [];
  for (const id of names) {
    const ctx = { store, rules, SR };
    out.push(await (id.startsWith('loop:') ? loop(id, ctx) : id.startsWith('ambient:') ? ambient(id, ctx) : oneShot(id, ctx)));
  }
  window.__verify = out;
  return out;
}
