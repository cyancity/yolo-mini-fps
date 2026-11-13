// UE 版无人机和靶子的差分验收：在游戏页里吃一条输入时间线，按固定 1/60 秒推进，导出逐帧的玩家、无人机、弹丸、靶子轨迹。
// UE 那边的无头命令行 DZSimTest 吃同一条时间线、写同一种格式，两份轨迹用 dock-zero-ue5/scripts/sim_diff.py 逐帧比。
// 玩家部分的列、事件格式和 dev/ue_trace.js 一样（本文件只借它的 COLS 和 physHash，不改它）。
//
// 用法（要用 export-ue 那个开发服务器，5186 端口，才有存文件的接口）：
//   游戏页 http://localhost:5186/?lite 里：await import('/dev/ue_trace_drones.js?v=' + Date.now())
//   await __uetd.runAll()     读 dev/out/ue/timelines_drones/index.json 列的时间线，逐条跑，轨迹存到 dev/out/ue/trace/<名字>.json
//   __uetd.run(timeline)      只跑一条，返回轨迹对象（不存文件）；__uetd.brief(trace) 给一行摘要
//
// 时间线（sim_diff.py gen 生成，UE 那边的字段说明见 Test/DZSimTestEnemies.h）：
//   在 dev/ue_trace.js 的字段之外多：seed、health、invulnerable、enemies: ['drones', 'targets']，
//   events 里多 spawnFor、spawnWave、shoot、hitDrone、setPlayer。
// 随机数：只在无人机和靶子的 update / hit / spawn / reset 里把 Math.random 换成和 UE 的 FRandomStream 一样的线性同余
//   （种子 s，每次 s = s × 196314165 + 907633515 mod 2^32，取 s >> 9 除以 2^23），其余代码照常用原来的 Math.random。
// 无人机和靶子的 audio 换成记录器（原来 audio?.play?.(...) 在没有 audio 时不求值参数，换了才和 UE 一样每次都取随机数），fx 置空。
const { COLS, physHash } = (window.__uet || (await import('/dev/ue_trace.js?v=' + Date.now()), window.__uet));

(() => {
  const D = window.__dbg, DT = 1 / 60, DEG = Math.PI / 180;
  const DRONE_COLS = ['st', 'px', 'py', 'pz', 'vx', 'vy', 'vz', 'rx', 'ry', 'rz', 'yaw', 'tx', 'tz', 'gy', 'gp', 'thr', 'hp', 'dist', 'fp', 'fs', 'eg',
    'ax', 'ay', 'az', 'rot0', 'rot3', 'sees'];
  const TARGET_COLS = ['st', 'al', 'hp', 'tilt', 'rock', 'twist', 's', 'v', 'cx', 'cy', 'cz', 'fl', 'bx', 'by', 'bz', 'yaw'];
  const DRONE_SLOTS = 2, SHOT_SLOTS = 3, TARGETS = 14;
  const STATE = { enter: 2, engage: 3, dive: 4, leave: 5, wreck: 6 };
  const PHASE = { idle: 0, warn: 1, burst: 2 };
  const TSTATE = { up: 0, fall: 1, down: 2, rise: 3 };
  // drones.js 的 HOME
  const HOME = {
    yard: { x: 0, z: 0.5, rx: 14, rz: 10, alt: 8, m: 18 },
    rooftop: { x: -4, z: -30, rx: 18, rz: 6, alt: 12.5, m: 16 },
    street: { x: 35.6, z: -13, rx: 3, rz: 22, alt: 8, m: 14 },
  };
  const HIT_Y = -0.04;

  function enemyCols(kinds) {
    const cols = [];
    if (kinds.includes('drones')) {
      for (let k = 0; k < DRONE_SLOTS; k++) for (const c of DRONE_COLS) cols.push(`d${k}_${c}`);
      cols.push('nshots');
      for (let j = 0; j < SHOT_SLOTS; j++) for (const c of ['x', 'y', 'z', 't']) cols.push(`s${j}_${c}`);
      for (let l = 0; l < 3; l++) cols.push(`lamp${l}`);
    }
    if (kinds.includes('targets')) {
      for (let i = 0; i < TARGETS; i++) for (const c of TARGET_COLS) cols.push(`t${i}_${c}`);
      cols.push('thits', 'tkills', 'theads');
    }
    return cols;
  }

  // UE 的 FRandomStream：Seed = Seed * 196314165 + 907633515（uint32），取 Seed >> 9 当 [1, 2) 的浮点小数部分
  function seeded(seed) {
    let s = seed >>> 0;
    return () => {
      s = (Math.imul(s, 196314165) + 907633515) >>> 0;
      return (s >>> 9) / 8388608;
    };
  }

  // 玩家摆回和 UE 那边「新建一个玩家再 respawn」一样的状态（同 dev/ue_trace.js 的 reset，血量和无敌从时间线读）
  function resetWorld(tl, kinds) {
    const { game, input, level } = D, p = game.player;
    D.play(kinds.includes('targets') ? 'range' : 'waves');
    game.frozen = true;
    game.nextWaveAt = Infinity;
    game.soldiers.clear();
    const dm = game.drones;
    dm.clear();
    dm.time = 0; dm.waveT = -100; dm.nextFireT = 0; dm.lightT = 0; dm.firing = dm.divers = 0; dm.attackers = 1;
    dm.shared.pos.set(0, 0, 0); dm.shared.t = -100;
    if (game.targets) { game.targets.time = 0; game.targets.player = null; }
    p.invulnerable = !!tl.invulnerable;
    input.fake = true;
    for (const k of [...input.keys]) input.release(k);
    input.endFrame();
    p.sprintMode = tl.sprintMode === 'hold' ? 'hold' : 'toggle';
    p.sensitivity = 0.0021;
    p.adsScale = 0.55;
    p.baseFov = 72;
    p.motion = 1;
    const s = tl.start || {};
    const sp = level.spawn;
    p.respawn({ x: s.x ?? sp.x, y: s.y ?? (sp.y || 0), z: s.z ?? sp.z, yaw: tl.start ? (s.yawDeg || 0) * DEG : (sp.yaw || 0) });
    if (tl.start) p.pitch = (s.pitchDeg || 0) * DEG;
    p.time = 0;
    p.lastDamage = -10;
    p.stride = p.moveAmount = p.stepSmooth = p.landImpulse = 0;
    p.noFwdT = p.slideT = p.slideCool = p.dashT = p.landSpeed = 0;
    p.dashF = p.dashS = p.dashX = p.dashZ = 0;
    p.surface = 'asphalt';
    p.look.dx = p.look.dy = 0;
    p.speedScale = 1;
    p.canSprint = true;
    if (tl.health != null) p.health = tl.health;
  }

  function run(tl) {
    const { game, input, camera, level } = D, p = game.player;
    const kinds = tl.enemies || [];
    const drones = game.drones, targets = game.targets;
    resetWorld(tl, kinds);
    const rng = seeded(tl.seed ?? 1);
    const withRand = (fn) => {
      const orig = Math.random;
      Math.random = rng;
      try { return fn(); } finally { Math.random = orig; }
    };
    const frames = tl.frames | 0;
    const inputs = Array.from({ length: frames }, () => ({ press: [], release: [], dx: 0, dy: 0 }));
    const actions = Array.from({ length: frames }, () => []);
    for (const e of tl.events || []) {
      if (e.f < 0 || e.f >= frames) continue;
      for (const k of e.press || []) inputs[e.f].press.push(k);
      for (const k of e.release || []) inputs[e.f].release.push(k);
      if (e.dx || e.dy) for (let i = e.f; i < Math.min(frames, e.f + (e.n ?? 1)); i++) { inputs[i].dx += e.dx || 0; inputs[i].dy += e.dy || 0; }
      if (e.spawnFor || e.spawnWave || e.shoot || e.hitDrone || e.setPlayer) actions[e.f].push(e);
    }

    // 事件：玩家的回调和无人机、靶子的声音都记下来，跑完还原
    const events = [];
    let frame = 0;
    const names = { onStep: 'step', onJump: 'jump', onLand: 'land', onSlide: 'slide', onSlideEnd: 'slideEnd', onDash: 'dash', onDamage: 'damage', onDeath: 'death', onCrouch: 'crouch', onLean: 'lean', onRegen: 'regen' };
    const pack = {
      step: (surface, ratio) => [surface, ratio, 0],
      land: (impact) => [p.surface, impact, 0],
      slide: (surface) => [surface, 0, 0],
      dash: (f, s) => ['', f, s],
      damage: (angle, amount) => ['drone', angle, amount],
      crouch: (down) => ['', down ? 1 : 0, 0],
      lean: (dir) => ['', dir, 0],
      regen: (hp) => ['', hp, 0],
    };
    const savedPlayer = {};
    for (const [cb, name] of Object.entries(names)) {
      savedPlayer[cb] = p[cb];
      // 只记录，不调原来的回调：onDamage 里有 Math.random 的屏幕抖动、onDeath 会让游戏进入阵亡流程，都不是要比的东西
      p[cb] = (...a) => { events.push([frame, name, ...(pack[name] ? pack[name](...a) : ['', 0, 0])]); };
    }
    const loopNames = { droneRotor: 'droneRotor', droneSpark: 'droneSpark' };
    const audio = {
      play(name, o = {}) {
        if (name.startsWith('impact')) events.push([frame, 'impact', name.slice(6).toLowerCase(), 0, o.volume ?? 0]);
        else events.push([frame, name, '', o.pitch ?? 0, o.volume ?? 0]);
      },
      loop(name, o = {}) {
        events.push([frame, `${loopNames[name] || name}Start`, '', o.pitch ?? 0, o.volume ?? 0]);
        return { set() {}, stop() { events.push([frame, `${loopNames[name] || name}Stop`, '', 0, 0]); } };
      },
    };
    const saved = {
      dAudio: drones.audio, dFx: drones.fx, dKill: drones.onKill,
      dUpdate: drones.update, dHit: drones.hit, dFor: drones.spawnFor, dWave: drones.spawnWave,
    };
    drones.audio = audio;
    drones.fx = null;
    drones.onKill = () => events.push([frame, 'droneKill', '', 0, 0]);
    for (const m of ['update', 'hit', 'spawnFor', 'spawnWave']) { const f = drones[m]; drones[m] = (...a) => withRand(() => f.apply(drones, a)); }
    if (targets) {
      Object.assign(saved, { tAudio: targets.audio, tFx: targets.fx, tKill: targets.onKill, tUpdate: targets.update, tHit: targets.hit, tReset: targets.reset });
      targets.audio = audio;
      targets.fx = null;
      targets.onKill = (t, info) => events.push([frame, 'targetKill', '', info.headshot ? 1 : 0, info.dist]);
      for (const m of ['update', 'hit', 'reset']) { const f = targets[m]; targets[m] = (...a) => withRand(() => f.apply(targets, a)); }
      if (kinds.includes('targets')) targets.reset();
    }

    const slots = []; // 无人机按出现的先后编号，和 UE 的 Id 一致
    const rotBase = new Map(); // 池子里的模型带着上一次用完的旋翼角度，记下刚出现时的角度，轨迹里只记增量（UE 的旋翼从 0 起）
    const alive = (d) => d && drones.drones.includes(d);
    const track = () => {
      for (const d of drones.drones) {
        if (slots.includes(d)) continue;
        slots.push(d);
        rotBase.set(d, [d.rotors[0].rotation.y, d.rotors[3].rotation.y]);
      }
    };

    function shoot(spec) {
      const eye = p.eye.clone();
      const [kind, idx, part] = (spec.aim || '').split(':');
      const off = spec.off || [0, 0, 0];
      let pt = eye.clone().add({ x: 0, y: 0, z: -1 });
      if (kind === 'drone') {
        const d = slots[+idx];
        if (alive(d)) { const c = d.root.position; pt = eye.clone().set(c.x + off[0], c.y + HIT_Y + off[1], c.z + off[2]); }
      } else if (kind === 'target') {
        const t = targets.targets[+idx];
        if (t) pt = eye.clone().set(off[0], (part === 'head' ? 1.632 : 1.15) + off[1], off[2]).applyMatrix4(t.mat);
      }
      const dir = pt.clone().sub(eye).normalize();
      const world = level.phys.raycast(eye, dir, 500);
      let dist = world ? world.dist : 500, best = null, owner = null;
      for (const g of [drones, targets]) {
        const h = g.raycast(eye, dir, dist);
        if (h && h.dist <= dist) { dist = h.dist; best = h; owner = g; }
      }
      if (owner) owner.hit(best.target || best.drone, spec.dmg ?? 26, best.point, dir, best.part || 'body');
    }

    function act(e) {
      if (e.spawnFor) drones.spawnFor(e.spawnFor.level, e.spawnFor.zone ?? 'yard');
      if (e.spawnWave) {
        const w = e.spawnWave;
        drones.spawnWave(w.count ?? 1, w.level ?? 1, w.zone ? HOME[w.zone] : null);
      }
      track();
      if (e.shoot) shoot(e.shoot);
      if (e.hitDrone) {
        const d = slots[e.hitDrone.idx ?? 0], dir = e.hitDrone.dir || [0, 0, -1];
        if (alive(d)) drones.hit(d, e.hitDrone.dmg ?? 26, d.position.clone(), d.position.clone().set(dir[0], dir[1], dir[2]), 'body');
      }
      if (e.setPlayer) {
        const s = e.setPlayer, q = p.position;
        p.position.set(s.x ?? q.x, s.y ?? q.y, s.z ?? q.z);
        p.velocity.set(0, 0, 0);
      }
    }

    function droneRow(row, d) {
      if (!alive(d)) { for (let i = 0; i < DRONE_COLS.length; i++) row.push(0); return; }
      const st = d.alive && d.delay > 0 ? 1 : (STATE[d.state] || 6);
      const q = d.position, v = d.velocity, r = d.root.position;
      row.push(st, q.x, q.y, q.z, v.x, v.y, v.z, r.x, r.y, r.z, d.yaw, d.tiltX, d.tiltZ, d.gy, d.gp, d.throttle, d.hp, d.dist,
        PHASE[d.fire.phase], d.fire.shots, d.eyeGlow, d.aimPt.x, d.aimPt.y, d.aimPt.z,
        d.rotors[0].rotation.y - rotBase.get(d)[0], d.rotors[3].rotation.y - rotBase.get(d)[1], d.sees ? 1 : 0);
    }

    function enemyRow(row) {
      if (kinds.includes('drones')) {
        track();
        for (let k = 0; k < DRONE_SLOTS; k++) droneRow(row, slots[k]);
        const sh = drones.shots;
        row.push(sh.length);
        for (let j = 0; j < SHOT_SLOTS; j++) {
          const s = sh[j];
          if (s) row.push(s.o.x + s.d.x * s.t, s.o.y + s.d.y * s.t, s.o.z + s.d.z * s.t, s.t);
          else row.push(0, 0, 0, 0);
        }
        for (let l = 0; l < 3; l++) row.push(drones.slots[l].k);
      }
      if (kinds.includes('targets')) {
        for (let i = 0; i < TARGETS; i++) {
          const t = targets.targets[i];
          if (!t) { for (let c = 0; c < TARGET_COLS.length; c++) row.push(0); continue; }
          row.push(TSTATE[t.state], t.alive ? 1 : 0, t.hp, t.tilt, t.rock, t.twist, t.s, t.v, t.center.x, t.center.y, t.center.z, t.flash,
            t.base.x, t.base.y, t.base.z, t.yaw);
        }
        row.push(targets.stats.hits, targets.stats.kills, targets.stats.headshots);
      }
    }

    const rows = [];
    const weapon = { ok: true, first: -1, note: '' };
    try {
      for (frame = 0; frame < frames; frame++) {
        const inp = inputs[frame];
        for (const k of inp.press) input.press(k);
        for (const k of inp.release) input.release(k);
        input.dx += inp.dx;
        input.dy += inp.dy;
        for (const e of actions[frame]) act(e);
        game.update(DT, true);
        const q = p.position, v = p.velocity, c = camera.position, r = camera.rotation;
        const flags = (p.grounded ? 1 : 0) | (p.sprinting ? 2 : 0) | (p.sliding ? 4 : 0) | (p.dashing ? 8 : 0)
          | (p.crouchLatch ? 16 : 0) | (p.sprintLatch ? 32 : 0) | (p.alive ? 64 : 0) | (p.regenning ? 128 : 0);
        const row = [frame, q.x, q.y, q.z, v.x, v.y, v.z, c.x, c.y, c.z, c.y - q.y, r.x, r.y, r.z, camera.fov,
          p.health, p.crouch, p.slide, p.lean, p.leanX, p.dash, p.dashCool, p.stride, p.moveAmount, p.stepSmooth, p.land.x, flags];
        enemyRow(row);
        rows.push(row);
        if (weapon.ok && (p.ads !== 0 || p.speedScale !== 1 || !p.canSprint || p.sprintBlock || p.kick.pitch !== 0 || p.kick.yaw !== 0)) {
          weapon.ok = false;
          weapon.first = frame;
          weapon.note = `ads ${p.ads} speedScale ${p.speedScale} canSprint ${p.canSprint} sprintBlock ${p.sprintBlock} kick ${p.kick.pitch},${p.kick.yaw}`;
        }
        input.endFrame();
      }
    } finally {
      for (const cb of Object.keys(names)) p[cb] = savedPlayer[cb];
      drones.audio = saved.dAudio; drones.fx = saved.dFx; drones.onKill = saved.dKill;
      drones.update = saved.dUpdate; drones.hit = saved.dHit; drones.spawnFor = saved.dFor; drones.spawnWave = saved.dWave;
      if (targets) {
        targets.audio = saved.tAudio; targets.fx = saved.tFx; targets.onKill = saved.tKill;
        targets.update = saved.tUpdate; targets.hit = saved.tHit; targets.reset = saved.tReset;
      }
      for (const k of [...input.keys]) input.release(k);
      input.endFrame();
    }
    return { name: tl.name, source: 'web', dt: DT, hash: physHash(D.level.phys), cols: COLS.concat(enemyCols(kinds)), rows, events, weapon };
  }

  // 一行摘要：各无人机的终态、开火次数、玩家血量、靶子计数
  function brief(tr) {
    const col = Object.fromEntries(tr.cols.map((c, i) => [c, i]));
    const last = tr.rows[tr.rows.length - 1], n = {};
    for (const e of tr.events) n[e[1]] = (n[e[1]] || 0) + 1;
    const out = { name: tr.name, frames: tr.rows.length, health: +last[col.health].toFixed(2), events: n };
    if ('d0_st' in col) out.drones = [0, 1].map((k) => ({ st: last[col[`d${k}_st`]], hp: last[col[`d${k}_hp`]] }));
    if ('thits' in col) out.targets = { hits: last[col.thits], kills: last[col.tkills], heads: last[col.theads] };
    return out;
  }

  async function save(rel, body) {
    const r = await fetch(`/__save?path=${encodeURIComponent(`ue/${rel}`)}`, { method: 'POST', body });
    if (!r.ok) throw new Error(`保存 ${rel} 失败：${r.status}（要用 export-ue 那个开发服务器，5186 端口）`);
  }

  async function runAll(only) {
    const index = await (await fetch(`/dev/out/ue/timelines_drones/index.json?v=${Date.now()}`)).json();
    const out = [];
    for (const name of index) {
      if (only && !only.includes(name)) continue;
      const tl = await (await fetch(`/dev/out/ue/timelines_drones/${name}.json?v=${Date.now()}`)).json();
      const tr = run(tl);
      await save(`trace/${name}.json`, JSON.stringify(tr));
      out.push(brief(tr));
    }
    return out;
  }

  window.__uetd = { run, runAll, brief, enemyCols };
})();
