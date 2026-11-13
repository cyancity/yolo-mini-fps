// 规则表 audio.json 的拼装：每个音的条目由 src/audio/table.js 的配平表加上 export_ue_audio_events.js 的触发事件拼出来，
// 全局规则（总线、压缩器、闷音、心跳、室内、遮挡、脚步材质、环境声）照 src/audio/*.js 和 src/game/game_audio.js 抄成数据。
// 字段说明在 UE 工程的 docs/audio-table.md
import { SOUNDS, LOOPS, SURFACES, surfaceOf, impactSound, knifeHitSound } from '../src/audio/table.js';
import { EVENTS, IMPACT_EVENT, SPATIAL, SPATIAL_PARENT, MIN_INTERVAL } from './export_ue_audio_events.js';

const round = (x, n = 4) => +x.toFixed(n);
const IMPACTS = new Set(['impactMetal', 'impactConcrete', 'impactWood', 'impactAsphalt', 'impactGlass', 'impactSoft', 'impactGravel']);
const UI_BUS = new Set(['ui']);

// info：{ files, channels, seconds: [最短, 最长], wavScale, variants }；files 是文件名数组，按材质分的是 { 材质: 数组 }
export function soundEntry(name, d, info) {
  const spatial = SPATIAL.has(name) ? true : SPATIAL_PARENT.has(name) ? 'parent' : false;
  const ue = {
    kind: 'oneshot',
    files: info.files,
    bySurface: d.surfaces ? true : undefined,
    channels: info.channels,
    seconds: info.seconds.map((s) => round(s, 3)),
    gain: d.gain, wavScale: round(info.wavScale, 6), ueGain: round(d.gain / info.wavScale, 6),
    bus: d.bus,
    spatial,
    reverbSend: d.send,
    voice: { prio: d.prio, maxVoices: d.max || 8, choke: d.choke, gainJitter: d.jitter || 0, detune: d.detune || 0 },
    events: IMPACTS.has(name) ? [IMPACT_EVENT] : EVENTS[name] || [],
  };
  if (spatial) {
    ue.attenuation = { model: 'inverse', ref: d.ref || 3.5, rolloff: 1, air: d.air || 45 };
    ue.occlusion = { enabled: d.bus === 'sfx' && d.occ !== false, force: d.prio >= 6 };
    if (d.sonic) ue.sonic = true;
  }
  if (MIN_INTERVAL[name]) ue.minInterval = MIN_INTERVAL[name];
  if (d.tail) ue.tail = { startSec: d.tail, note: '文件里烤进了室外回声和远场尾巴，室内时从这一秒起压低（global.indoor.tailCut）' };
  if (d.splash) ue.splash = { sound: d.splash[0], scale: d.splash[1] };
  if (d.bySurface) ue.replaceBySurface = d.bySurface;
  if (d.pump) ue.pump = d.pump;
  if (UI_BUS.has(d.bus)) ue.ignoresPauseAndMuffle = true;
  return JSON.parse(JSON.stringify(ue));
}

// 循环音：旋翼、灯具嗡声、残骸短路。info 同上，file 是单个文件
export function loopEntry(name, d, info, controls) {
  return JSON.parse(JSON.stringify({
    kind: 'loop', file: info.file, loop: true, channels: info.channels, seconds: round(info.seconds, 3),
    gain: d.gain, wavScale: round(info.wavScale, 6), ueGain: round(d.gain / info.wavScale, 6),
    bus: d.bus, spatial: true, reverbSend: d.send,
    attenuation: { model: 'inverse', ref: d.ref, rolloff: 1, air: 45 },
    occlusion: { enabled: true, force: false, lift: d.lift ?? 0.3, note: '遮挡射线的声源点抬高 lift 米（灯具贴顶棚，往下挪 0.35）；每 0.2 s 重算一次，参数平滑过渡' },
    controls,
    loopNote: info.loopNote,
  }));
}

export const LOOP_CONTROLS = {
  droneRotor: {
    start: '无人机进场开始，volume 0.7，位置 = 机体',
    perFrame: 'volume = 0.55 + 0.3 × 油门，pitch = 0.82 + 0.4 × 油门（src/enemies/drones.js），位置跟机体',
    stop: '击毁立即停；撤离 0.3 s 淡出',
    pitchNote: '网页版是直接改振荡器频率（连带桨频调幅和低通截止按 √pitch），UE 用 PitchMultiplier 变速播放这份循环，音色随速度整体偏移，听感接近',
    smoothing: '音量按时间常数 0.06 s 逼近 volume × gain',
  },
  lampHum: {
    start: '仓库和办公楼的灯里，挑听者 14 m 内最近的两盏各挂一个，pitch 0.995 到 1.005 随机，位置 = 灯位',
    perFrame: '每 0.2 s 重选最近两盏；换灯时先淡出（本跳），下一跳再挪位置并淡入，避免声像跳变',
    stop: '没有灯在 14 m 内时 volume 0',
  },
  droneSpark: {
    start: '残骸落稳后开始，volume 0.8，位置 = 残骸',
    stop: '6 s 后 0.4 s 淡出；清场时也停',
  },
};

const TOD = { night: { rain: 1, day: 0, night: 1, wet: 1 }, afternoon: { rain: 0, day: 0.6, night: 0, wet: 0.9 }, day: { rain: 0, day: 1, night: 0, wet: 0.3 } };

export function globalRules(sr) {
  const surfaceMap = (fn, extra = []) => Object.fromEntries(['unknown', ...SURFACES, ...extra].map((s) => [s, fn(s === 'unknown' ? undefined : s)]));
  return {
    sampleRate: sr,
    format: '16-bit PCM WAV，每组声音按最响的一份归一到 -1 dBFS，倍数 wavScale；最终增益用 ueGain = gain / wavScale',
    units: '距离米；时间秒；增益是线性倍数',
    voices: {
      max: 32,
      rule: '满了按 score = prio + level × 剩余比例（0 到 1，播了多少）挤掉最低的，30 ms 淡出；新音的 prio + level 比最低还小就丢掉新音；level = volume × 距离衰减 × 遮挡增益',
      sameNameDefaultMax: 8, sameNameRule: '同名达到上限时淡出最老的一个（30 ms）',
      choke: { groups: ['rifle', 'knife', 'switch', 'steel'], rule: '同组新音一来，旧音增益 ×0.5（时间常数 12 ms 过渡）；压到 0.2 以下 60 ms 淡出收掉' },
    },
    gain: { formula: 'final = ueGain × volume × (1 ± gainJitter 随机) × 遮挡增益 × 距离衰减（3D）；pitch = 事件 pitch × (1 ± detune 随机)；变体随机挑，避开最近 floor(n/2) 份' },
    buses: {
      structure: [
        'sfx ────────────────────────────────────────→ world(暂停闸门) → muffle(低通 Q 0.5) → 压缩器 → ×(0.655/4) → 软限幅 → master',
        'amb → env(低通，室内时下压) → envLevel → ambOut(0.45) → ambDuck → ambPump ─→ world',
        'roof(增益 = 室内程度) → ambOut；tone(增益 = 室内程度) → ambOut',
        'reverb → yardIn / roomIn / hallIn → 三套卷积 → wet(高通 120 Hz) ─→ world',
        'far → farLP(低通，室内时下压) → farLevel → 堆场卷积',
        'ui → 直接进压缩器（不受暂停闸门和闷音影响）',
      ],
      gains: { ambOut: 0.45, masterTimeConstant: 0.03, worldGateTimeConstant: 0.02, muffleTimeConstant: 0.1, ambDuckTimeConstant: 0.3 },
      ueSuggestion: '建 4 个 SoundClass / Submix：sfx、amb（含 roof、tone）、ui、reverb；world 闸门 = 暂停时 sfx、amb、reverb 淡出（时间常数 0.02 s），ui 不动',
    },
    compressor: { thresholdDb: -14, kneeDb: 8, ratio: 2.5, attackSec: 0.03, releaseSec: 0.25, makeup: 0.655, note: 'makeup 抵消浏览器压缩器的自动补偿；UE 用 Dynamics 处理器 + 手动 makeup，起音要慢，瞬态留给后面的软限幅' },
    limiter: { rule: '|x| < 0.5 线性；以上 0.5 + 0.48 × tanh((|x| - 0.5) / 0.48)，封顶 0.98', preGain: '压缩器后乘 0.655 / 4，软限幅按 ±4 的输入范围画曲线' },
    master: { volume: '设置项 volume，0 到 1，默认 1，时间常数 0.03 s' },
    reverbs: {
      sends: 'reverbSend 乘 wet 进 reverb 总线（挡住 occlusion ≥ 1 时进 far）；wet = 2D 声音 1；3D 声音 SP.wet = w + (1 - w) × 室内程度，w = (1 + min(dist/40, 1)) / sqrt(att)，att = 距离衰减',
      yard: { file: 'ir/reverb_yard.wav', seconds: 1.8, note: '堆场，早期反射 8 下（21 到 262 ms）' },
      room: { file: 'ir/reverb_room.wav', seconds: 0.8, note: '房间（办公楼、楼梯间），含 196 到 589 Hz 六条驻波' },
      hall: { file: 'ir/reverb_hall.wav', seconds: 2.2, note: '大厅（仓库），每 36 ms 一下的颤动回声' },
      inputGains: 'turn = indoor × π/2，h = (大厅 ? 1 : 0) × π/2；yardIn = cos(turn)，roomIn = 1.4 × sin(turn) × cos(h)，hallIn = 1.1 × sin(turn) × sin(h)；输出过 120 Hz 高通；过渡时间常数 0.4 s',
      irNote: 'IR 文件已按各自的 wavScale 放大，使用时乘 1/wavScale 还原到单位能量（网页版 ConvolverNode normalize = false）',
    },
    attenuation: {
      model: 'inverse', refDefault: 3.5, rolloff: 1,
      direct: 'att = dist > ref ? ref / dist : 1（和 PannerNode inverse 一致）',
      airAbsorption: { cutoffHz: 'clamp(20000 × exp(-dist / air), 1200, 20000)，再取 ≤ 0.45 × 采样率', airDefault: 45, filter: '一阶以上低通，Q 0.5', combine: '实际低通 = min(空气吸收, 遮挡档位上限)' },
      sonic: '表里 sonic: true 的音（targetHit、targetDown、targetReset）按距离 / 343 m/s 晚到',
      spatialization: '带位置的音强制单声道；HRTF（UE 用 Binaural 或 Stereo Panning 均可）；不带位置的音（玩家自己的枪、脚步、拟音、界面音）不空间化',
    },
    occlusion: {
      method: '声源抬高 0.3 m 打一条射线到听者（不算烟，只算墙、楼板、集装箱）；被挡再抬 0.8 m 打一条',
      tiers: { 0: { lowpassHz: 20000, gain: 1, note: '没挡' }, 0.5: { lowpassHz: 2600, gain: 0.7, note: '只挡下半截，抬高 0.8 m 后通了' }, 1: { lowpassHz: 1100, gain: 0.45, note: '隔墙' }, 2: { lowpassHz: 650, gain: 0.3, note: '隔楼板：上下差 > 2.5 m' } },
      budget: '每 16 ms 最多 16 条射线（一次判定两条），超出返回 -1：单发的音当没挡，循环音沿用上次结果；voice.prio ≥ 6 的音（枪声、爆炸）不受预算限制',
      cache: '缓存 12 条、250 ms；声源和听者都在 1.5 m 内算同一处',
      effects: '低通上限 = tier.lowpassHz；增益 × tier.gain；挡住（tier ≥ 1）时混响发送改进 far（只进堆场混响，室内时先过低通）',
      disabledFor: 'bus 不是 sfx 的音；occlusion.enabled 为 false 的音（贴身小声音：弹壳、弹匣落地、水声、bulletWhiz）',
    },
    indoor: {
      interval: 0.2,
      formula: 'cover = 头顶净空（ceilingHeight(眼位, 0.4, 眼高) - 眼高）；仓库里 cover < 14 → 大厅 indoor 1；cover < 6 → 办公楼 1，其他分区 0.6；6 ≤ cover < 14 → 0.6；其余 0；开始菜单时 0',
      kind: '大厅 = 仓库且 cover < 14；其余 room',
      smoothing: '所有参数按时间常数 0.4 s 逼近',
      effects: {
        env: '室外环境声（amb 总线）低通 detune = -1200 × 5.2 × indoor 音分（20 kHz 往下 5.2 个八度，最里面约 540 Hz），电平 0.5^indoor',
        roof: 'roof 层（屋面雨点）增益 = indoor', tone: 'tone 层（房间底噪）增益 = indoor',
        far: '墙外混响低通 detune = -1200 × 4.4 × indoor，电平 0.5^indoor',
        reverb: 'yard / room / hall 三套等功率交叉，见 reverbs.inputGains',
      },
      tailCut: { room: 0.75, hall: 0.4, rule: '表里有 tail 的音（rifleShot 0.05 s、npcShot 0.06 s）：播放时若 indoor > 0.02，从起音后 tail 秒起，增益在 50 ms 时间常数内压到 1 - tailCut × indoor' },
      drips: '室内时滴水、海鸥、旗绳按概率跳过：random() < indoor 就不触发',
    },
    lowHealth: {
      low: 'playing ? max(0, 1 - hp / 45) : 0',
      muffle: { amount: 'playing 时 = low × 0.7；阵亡时 1', cutoffHz: 'min(20000 × (320 / 20000) ^ amount, 0.45 × 采样率)', timeConstant: 0.1, examples: 'hp 36 约 11.2 kHz，hp 0 约 1.1 kHz，阵亡 320 Hz', scope: 'world 闸门之后、压缩器之前，作用于 sfx、amb、reverb；ui 总线不受影响' },
      ambDuck: { formula: '1 - 0.45 × min(1, amount / 0.7)', timeConstant: 0.3, note: '环境声让位约 -4.5 dB（amount 0.7 时）' },
      heartbeat: { sound: 'heartbeat', condition: '在玩、活着、low > 0.2（hp < 36）', volume: '0.35 + 0.5 × low', nextInterval: '1.05 - 0.35 × low 秒（以游戏时间计）', bus: 'ui', pump: { to: 0.68, attackTimeConstant: 0.012, releaseAfter: 0.16, releaseTimeConstant: 0.18, note: '每下把 ambPump 按到 0.68 再放回 1' } },
      death: '阵亡：setMuffle(1)，放 playerDeath；1.6 s 后世界声停（world 闸门关）',
    },
    pause: { rule: '暂停：world 闸门时间常数 0.02 s 降到 0，界面声照常；切到别的标签页整个音频挂起（UE 里对应窗口失焦的行为由引擎管）' },
    surface: {
      list: SURFACES, alias: { fabric: 'carpet', glass: 'concrete' }, default: 'asphalt',
      rule: '脚步、落地、滑铲、弹匣落地、士兵脚步按地面材质挑文件（files 是 { 材质: [...] }）；材质名先归一：认得的六种原样，fabric → carpet，glass → concrete，其他（rubber、flesh、未知）→ asphalt',
      impactBy: surfaceMap(impactSound, ['fabric', 'glass']),
      knifeHitBy: surfaceMap(knifeHitSound, ['fabric']),
      footstepFile: 'footstep 的 files[归一材质][随机一份]；land、slide、npcStep、magDrop 同',
      wetSplash: {
        rule: '落点（或脚下）归一材质是 asphalt 且地面湿度 > 0.05 时，叠一份表里 splash 指定的水声，和本音走同一个出口（同样的声像、遮挡、路数）',
        level: '飞溅层最终 = 事件音量 × 遮挡增益 × splash.scale × 地面湿度 × 飞溅音自己的 ueGain × (1 ± 飞溅音 gainJitter)，不乘父音的 gain',
        wetness: { night: 1, afternoon: 0.9, day: 0.3 },
      },
    },
    timeOfDay: {
      table: TOD, gateTimeConstant: 1.5,
      note: 'rain 来自 timeofday_presets 的 rain（夜 1，下午 0，白天 0）；day、night 是环境层开度；wet 是地面湿度；切时段时 rain / day / night 按 1.5 s 时间常数过渡，wet 立即生效',
    },
    ambient: {
      layers: {
        base: { file: 'amb_base.wav', bus: 'amb', gate: 1, note: '港口低频（棕噪 + 46 到 93 Hz 正弦）、风、箱缝风声，常开' },
        rain: { file: 'amb_rain.wav', bus: 'amb', gate: 'rain', note: '室外细雨' },
        roof: { file: 'amb_roof.wav', bus: 'roof', gate: 'rain × indoor', note: '屋面雨点；roof 总线增益 = 室内程度，雨量 rain 另乘' },
        day: { file: 'amb_day.wav', bus: 'amb', gate: 'day', note: '远处车流' },
        night: { file: 'amb_night.wav', bus: 'amb', gate: 'night', note: '高杆灯 100 Hz 嗡声' },
        room: { file: 'amb_room.wav', bus: 'tone', gate: 'indoor', note: '房间底噪（通风低频 + 轻微高频嘶声）' },
      },
      start: '开场 ambOut 从 0 用 2.5 s 线性升到 0.45',
      chain: 'amb 层：层增益 → env 低通（室内下压）→ envLevel → ×0.45 → ambDuck → ambPump → world；roof、tone 层不过 env，直接 ×0.45',
      events: {
        interval: '每 0.2 s 检查，暂停时不触发',
        initialDelay: { drip: [2, 4], thunderHornClang: [12, 30], gull: [4, 10], halyard: [5, 12] },
        drip: { sound: 'ambDrip', when: 'rain > 0.05 且 random() >= indoor', volume: 'rnd(0.3, 1) × rain', delay: 'rnd(0, 0.2)', nextInterval: [0.4, 2.6] },
        thunderHornClang: { when: '每次到点必触发', volume: 'rnd(0.6, 1)', nextInterval: [25, 70], pick: 'r = random() × (rain > 0.3 ? 1 : 0.55) + (rain > 0.3 ? 0 : 0.45)；r < 0.45 ambThunder，r < 0.8 ambHorn，否则 ambClang（下雨时 45/35/20%，不下雨时 0/63.6/36.4%）' },
        gull: { sound: 'ambGull', when: 'day > 0.05 且 random() >= indoor', volume: 'rnd(0.4, 1) × day × (1 - 0.6 × rain)', nextInterval: [6, 18] },
        halyard: { sound: 'ambHalyard', when: 'random() >= indoor', volume: 'rnd(0.5, 1) × (0.5 + 0.5 × day)', nextInterval: [9, 24] },
        bus: 'amb（不带位置、不空间化）；reverbSend 送 far（只进堆场混响）',
      },
    },
  };
}

export { LOOPS, SOUNDS };
