// UE 版武器线的差分验收：和 dev/ue_trace.js 同一套时间线格式，轨迹在玩家那 27 列后面再接武器、视图模型、烟雾弹的状态。
// UE 那边是 DZSimTest（Test/DZSimTestWeapons.cpp 的 Collect，列的顺序和这里一致），两份轨迹用
// dock-zero-ue5/scripts/sim_diff_weapons.py 逐帧比。
//
// 用法（5186 端口的开发服务器）：游戏页 http://localhost:5186/?lite 里
//   await import('/dev/ue_trace.js'); await import('/dev/ue_trace_weapons.js?v=' + Date.now())
//   await __uetw.runAll()     读 dev/out/ue/timelines/index.json 里写了 weapons: true 的时间线，轨迹存到 dev/out/ue/trace/
//   __uetw.run(timeline)      只跑一条，返回轨迹对象
//
// 随机数：时间线的 seed（默认 1）。weapons.update、smoke.update 里的 Math.random 换成和 UE 的 FRandomStream 同一个算法，
// 特效、音效、HUD 里取的随机数不走这条流（UE 的模拟层里没有它们）。
(() => {
  const D = window.__dbg, U = window.__uet, DT = 1 / 60, DEG = Math.PI / 180;
  if (!U) throw new Error('先 import /dev/ue_trace.js');

  // ---- FRandomStream：Seed = Seed * 196314165 + 907633515；GetFraction 取高 23 位拼成 [1, 2) 的单精度再减 1
  const f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
  const rng = { seed: 1, on: 0, native: Math.random };
  function frand() {
    rng.seed = (Math.imul(rng.seed, 196314165) + 907633515) >>> 0;
    u32[0] = 0x3f800000 | (rng.seed >>> 9);
    return f32[0] - 1;
  }
  const random = () => (rng.on > 0 ? frand() : rng.native.call(Math));
  // 包一层：进这个函数时打开（+1）或关掉（记下再清零）种子流
  function wrap(obj, key, seeded, saved, tap) {
    const fn = obj?.[key];
    if (typeof fn !== 'function') return;
    saved.push([obj, key, Object.prototype.hasOwnProperty.call(obj, key), fn]);
    obj[key] = function (...a) {
      const was = rng.on;
      rng.on = seeded ? was + 1 : 0;
      let done;
      try {
        done = tap?.(...a);
        return fn.apply(this, a);
      } finally { rng.on = was; if (typeof done === 'function') done(); }
    };
  }
  function unwrap(saved) {
    for (const [obj, key, own, fn] of saved.reverse()) { if (own) obj[key] = fn; else delete obj[key]; }
  }

  const MOVES = ['slashA', 'slashB', 'heavy', 'inspect'];
  const AUDIO = {
    rifleShot: 'shot', rifleDry: 'dryFire', selector: 'selector', weaponRaise: 'weaponRaise', weaponSwitch: 'weaponSwitch',
    knifeDraw: 'knifeDraw', knifeSpin: 'knifeSpin', knifeSwing: 'knifeSwing', ricochet: 'ricochet', hitmarker: 'hitmarker', headshot: 'headshot',
    smokeThrow: 'smokeThrow', smokeBurst: 'smokeBurst',
  };

  function reset(tl) {
    const { game, input, level } = D, p = game.player, w = game.weapons, vm = w.vm, r = w.rifle, k = w.knife;
    if (game.state !== 'playing') D.play('waves');
    game.frozen = true;
    game.nextWaveAt = Infinity;
    game.drones.clear();
    game.soldiers.clear();
    p.invulnerable = true;
    input.fake = true;
    for (const key of [...input.keys]) input.release(key);
    input.endFrame();
    p.sprintMode = tl.sprintMode === 'hold' ? 'hold' : 'toggle';
    p.sensitivity = 0.0021;
    p.adsScale = 0.55;
    p.baseFov = 72;
    p.motion = 1;
    // UE 那边是先 NewRun（按出生点 respawn、武器 reset），再按时间线的起点 respawn 一次
    const sp = level.spawn, s = tl.start || {};
    const clear = () => {
      p.time = 0;
      p.lastDamage = -10;
      p.stride = p.moveAmount = p.stepSmooth = p.landImpulse = 0;
      p.noFwdT = p.slideT = p.slideCool = p.dashT = p.landSpeed = 0;
      p.dashF = p.dashS = p.dashX = p.dashZ = 0;
      p.surface = 'asphalt';
      p.look.dx = p.look.dy = 0;
      p.speedScale = 1;
      p.canSprint = true;
      p.sprintBlock = false;
      p.ads = 0;
      p.kick.pitch = p.kick.yaw = 0;
    };
    p.respawn({ x: sp.x, y: sp.y || 0, z: sp.z, yaw: sp.yaw || 0 });
    clear();
    // 视图模型和两把武器：reset() 不清的字段也清掉，和新建出来的一样
    vm.time = 0;
    vm.lag.reset();
    vm.bobAmp = 0;
    vm.swayScale = 1;
    for (const f of [vm.dashY, vm.dashZ, vm.dashX, vm.side]) f.x = f.v = 0;
    vm.root.position.set(0, 0, 0); vm.root.quaternion.identity();
    vm.kick.position.set(0, 0, 0); vm.kick.quaternion.identity();
    r.auto = true;
    r.sideKeys.fill(0);
    r.carry.pose.fill(0);
    const rig = r.rig;
    rig.fade = 0; rig.reloadT = 0; rig.kind = 'tactical';
    rig.poseL = 'foregrip'; r.armL.setPose('foregrip');
    rig.poseR = 'pistolGrip'; r.armR.setPose('pistolGrip');
    k.carry.fill(0);
    for (const o of [k.holder, k.toss.arm.root, k.toss.arm.forearm]) { o.position.set(0, 0, 0); o.quaternion.identity(); }
    k.clock = 0;
    w.wasDash = false;
    w.lastMag = 0;
    w.throwRelease = w.throwTotal = 0;
    w.switchT = 0;
    game.smoke.clear();
    for (const g of game.smoke.slots) {
      g.t = 0; g.contacts = 0;
      g.pos.set(0, 0, 0); g.vel.set(0, 0, 0); g.spin.set(0, 0, 0);
      g.mesh.quaternion.identity();
      g.cloud.x = g.cloud.y = g.cloud.z = g.cloud.t = 0;
    }
    game.smokeWant = 0;
    D.game.fx.clear?.();
    w.reset();
    w.setVisible(true);
    if (tl.start) {
      p.respawn({ x: s.x ?? sp.x, y: s.y ?? (sp.y || 0), z: s.z ?? sp.z, yaw: (s.yawDeg || 0) * DEG });
      p.pitch = (s.pitchDeg || 0) * DEG;
      clear();
    }
  }

  function run(tl) {
    const { game, input, camera } = D, p = game.player, w = game.weapons, vm = w.vm, r = w.rifle, k = w.knife, smoke = game.smoke, fx = game.fx;
    const frames = tl.frames | 0;
    const inputs = Array.from({ length: frames }, () => ({ press: [], release: [], dx: 0, dy: 0, wheel: 0 }));
    for (const e of tl.events || []) {
      if (e.f < 0 || e.f >= frames) continue;
      for (const key of e.press || []) inputs[e.f].press.push(key);
      for (const key of e.release || []) inputs[e.f].release.push(key);
      inputs[e.f].wheel += e.wheel || 0;
      for (let i = e.f; i < Math.min(frames, e.f + (e.n ?? 1)); i++) { inputs[i].dx += e.dx || 0; inputs[i].dy += e.dy || 0; }
    }
    const events = [];
    let frame = 0;
    const saved = [];
    const acc = { shotN: 0, dir: [0, 0, 0], end: [0, 0, 0], muzzle: [0, 0, 0], shellPos: [0, 0, 0], shellVel: [0, 0, 0],
      magN: 0, magPos: [0, 0, 0], magQuat: [0, 0, 0, 1], magVel: [0, 0, 0], magSpin: [0, 0, 0], surface: '', ctx: '' };
    const v3 = (v) => [v.x, v.y, v.z];
    Math.random = random;
    try {
      reset(tl);
      // 玩家的事件（和 ue_trace.js 一样）
      const names = { onStep: 'step', onJump: 'jump', onLand: 'land', onSlide: 'slide', onSlideEnd: 'slideEnd', onDash: 'dash', onDamage: 'damage', onDeath: 'death', onCrouch: 'crouch', onLean: 'lean', onRegen: 'regen' };
      const pack = {
        step: (surface, ratio) => [surface, ratio, 0], land: (impact) => [p.surface, impact, 0], slide: (surface) => [surface, 0, 0],
        dash: (f, s) => ['', f, s], crouch: (down) => ['', down ? 1 : 0, 0], lean: (dir) => ['', dir, 0], regen: (hp) => ['', hp, 0],
      };
      for (const [cb, name] of Object.entries(names)) {
        wrap(p, cb, false, saved, (...a) => void events.push([frame, name, ...(pack[name] ? pack[name](...a) : ['', 0, 0])]));
        if (!p[cb]) { saved.push([p, cb, true, undefined]); p[cb] = (...a) => events.push([frame, name, ...(pack[name] ? pack[name](...a) : ['', 0, 0])]); }
      }
      // 种子流只在这两处开着
      wrap(w, 'update', true, saved);
      wrap(smoke, 'update', true, saved);
      wrap(r, 'stepReload', true, saved, () => { acc.ctx = 'reloadCue'; return () => { acc.ctx = ''; }; });
      wrap(r, 'stepInspect', true, saved, () => { acc.ctx = 'inspectCue'; return () => { acc.ctx = ''; }; });
      // 特效、音效、HUD：不走种子流；顺带把开火、掉匣的明细和声音事件记下来
      wrap(fx, 'muzzleFlash', false, saved, (pos, dir) => { acc.shotN++; acc.muzzle = v3(pos); acc.dir = v3(dir); });
      wrap(fx, 'tracer', false, saved, (from, to) => { acc.end = v3(to); });
      wrap(fx, 'shell', false, saved, (pos, vel) => { acc.shellPos = v3(pos); acc.shellVel = v3(vel); });
      wrap(fx, 'impact', false, saved, (point, normal, surface) => { acc.surface = surface; });
      wrap(fx, 'slash', false, saved, (point, normal, surface) => { acc.surface = surface; });
      for (const key of ['sparks', 'smoke', 'smokeCloud']) wrap(fx, key, false, saved);
      wrap(fx.mags, 'spawn', false, saved, (pos, q, vel, spin) => {
        acc.magN++; acc.magPos = v3(pos); acc.magQuat = [q.x, q.y, q.z, q.w]; acc.magVel = v3(vel); acc.magSpin = v3(spin);
        events.push([frame, 'magEject', '', 1, 1]);
      });
      for (const key of ['burst', 'swing', 'update', 'clear']) wrap(k.fx, key, false, saved);
      wrap(r.laser, 'update', false, saved);
      wrap(r.reticle, 'update', false, saved);
      const hudProto = Object.getPrototypeOf(game.hud);
      for (const key of hudProto === Object.prototype ? Object.keys(game.hud) : Object.getOwnPropertyNames(hudProto)) if (key !== 'constructor') wrap(game.hud, key, false, saved);
      wrap(game.audio, 'play', false, saved, (name, o = {}) => {
        const vol = o.volume ?? 1, pitch = o.pitch ?? 1;
        const inStep = acc.ctx;
        if (name === 'boltRelease') events.push([frame, inStep === 'reloadCue' ? 'reloadCue' : 'boltRelease', inStep === 'reloadCue' ? 'boltrelease' : '', vol, pitch]);
        else if (AUDIO[name]) events.push([frame, AUDIO[name], '', vol, pitch]);
        else if (name.startsWith('impact')) events.push([frame, 'impact', acc.surface, vol, pitch]);
        else if (name === 'knifeHitMetal' || name === 'knifeHitDull' || name === 'knifeHitHard') events.push([frame, 'knifeHit', acc.surface, vol, pitch]);
        else if (name === 'smokeBounce') events.push([frame, 'smokeBounce', o.surface || '', vol, pitch]);
        else if (inStep) events.push([frame, inStep, name.toLowerCase(), vol, pitch]);
      });
      rng.seed = (tl.seed ?? 1) >>> 0;

      const rows = [];
      const cols = [...U.COLS];
      for (frame = 0; frame < frames; frame++) {
        const inp = inputs[frame];
        for (const key of inp.press) input.press(key);
        for (const key of inp.release) input.release(key);
        input.dx += inp.dx;
        input.dy += inp.dy;
        input.wheel += inp.wheel;
        acc.ctx = '';
        game.update(DT, true);
        const q = p.position, v = p.velocity, c = camera.position, e = camera.rotation;
        const flags = (p.grounded ? 1 : 0) | (p.sprinting ? 2 : 0) | (p.sliding ? 4 : 0) | (p.dashing ? 8 : 0)
          | (p.crouchLatch ? 16 : 0) | (p.sprintLatch ? 32 : 0) | (p.alive ? 64 : 0) | (p.regenning ? 128 : 0);
        const row = [frame, q.x, q.y, q.z, v.x, v.y, v.z, c.x, c.y, c.z, c.y - q.y, e.x, e.y, e.z, camera.fov,
          p.health, p.crouch, p.slide, p.lean, p.leanX, p.dash, p.dashCool, p.stride, p.moveAmount, p.stepSmooth, p.land.x, flags];
        const first = frame === 0;
        const num = (name, x) => { if (first) cols.push(name); row.push(+x); };
        const vec = (name, a) => { num(name + '.x', a.x ?? a[0]); num(name + '.y', a.y ?? a[1]); num(name + '.z', a.z ?? a[2]); };
        const quat = (name, a) => { num(name + '.qx', a.x ?? a[0]); num(name + '.qy', a.y ?? a[1]); num(name + '.qz', a.z ?? a[2]); num(name + '.qw', a.w ?? a[3]); };
        const xf = (name, o) => { vec(name, o.position); quat(name, o.quaternion); };
        const fingers = (name, arm, from, to) => { const cur = arm.root.userData.rig.cur; for (let i = from; i < to; i++) num(`${name}.${i}`, cur[(i / 5) | 0][i % 5]); };
        // ---- 武器栏
        num('w.rng', rng.seed | 0);
        num('w.slot', w.current.slot);
        num('w.next', w.next ? w.next.slot : 0);
        num('w.switchT', w.switchT);
        num('w.tuck', w.state.tuck);
        num('w.tuckT', w.tuckT);
        num('w.throwT', w.throwT);
        num('w.queued', w.queued);
        num('w.vk0', w.viewKick.x[0]); num('w.vk1', w.viewKick.x[1]);
        num('w.sk0', w.shotKick.x[0]); num('w.sk1', w.shotKick.x[1]);
        num('p.ads', p.ads);
        num('p.speedScale', p.speedScale);
        num('p.flags', (p.canSprint ? 1 : 0) | (p.sprintBlock ? 2 : 0));
        num('p.kickPitch', p.kick.pitch);
        num('p.kickYaw', p.kick.yaw);
        num('p.pitchRaw', p.pitch);
        // ---- 步枪
        const rig = r.rig, parts = r.model.parts, stock = r.model.root.getObjectByName('rifle.stock');
        num('r.mag', r.mag); num('r.reserve', r.reserve); num('r.ads', r.ads); num('r.cooldown', r.cooldown); num('r.shots', r.shots);
        num('r.sinceShot', r.sinceShot); num('r.bloom', r.bloom); num('r.moveSpread', r.moveSpread); num('r.spreadRad', r.spreadRad());
        num('r.down', r.down.x); num('r.downV', r.down.v); num('r.raiseW', r.raiseW.x); num('r.tuck', r.tuck.x);
        num('r.runW', r.run.w.x); num('r.runPhase', r.run.phase); num('r.runK', r.runK.x);
        num('r.inspectT', r.inspectT); num('r.reloadT', r.reloadT); num('r.boltT', r.boltT); num('r.boltDrop', r.boltDrop); num('r.selT', r.selT);
        num('r.bufR', r.buf.r); num('r.bufB', r.buf.b); num('r.bufFire', r.buf.fire); num('r.freeDip', r.freeDip);
        num('r.carryW', r.carry.weight); num('r.offT', r.offhand.t); num('r.fade', rig.fade);
        num('r.flags', (r.auto ? 1 : 0) | (r.reloading ? 2 : 0) | (r.locked ? 4 : 0) | (r.magGone ? 8 : 0) | (r.reloadEmpty ? 16 : 0)
          | (r.holder.visible ? 32 : 0) | (r.crosshair ? 64 : 0) | (parts.mag.visible ? 128 : 0) | (stock.visible ? 256 : 0)
          | (r.offhand.can.visible ? 512 : 0) | (r.quick ? 1024 : 0));
        // ---- 爪刀
        num('k.drawT', k.drawT); num('k.down', k.down.x); num('k.downV', k.down.v); num('k.moveT', k.moveT);
        num('k.move', k.move ? MOVES.indexOf(k.moveName) + 1 : 0); num('k.next', k.next === 'slashA' ? 0 : 1);
        num('k.heavyBuf', k.heavyBuf); num('k.sprintT', k.sprintT); num('k.runPhase', k.runPhase); num('k.tuck', k.tuck.x);
        num('k.carryT', k.carryT); num('k.ghostT', k.ghostT); num('k.spin', k.spin); num('k.open', k.open); num('k.tossT', k.toss.act.t);
        num('k.flags', (k.holder.visible ? 1 : 0) | (k.crosshair ? 2 : 0) | (k.toss.arm.root.visible ? 4 : 0) | (k.didHit ? 8 : 0)
          | (k.didSound ? 16 : 0) | (k.spinCue ? 32 : 0) | (k.toss.act.can.visible ? 64 : 0));
        // ---- 视图模型
        num('vm.time', vm.time); num('vm.bobAmp', vm.bobAmp);
        for (let i = 0; i < 4; i++) num(`vm.lag${i}`, vm.lag.x[i]);
        for (let i = 0; i < 5; i++) num(`vm.rc${i}`, vm.recoil.x[i]);
        for (let i = 0; i < 2; i++) num(`vm.fm${i}`, vm.fireMove.x[i]);
        for (let i = 0; i < 3; i++) num(`vm.ft${i}`, vm.fireTurn.x[i]);
        xf('vm.root', vm.root); xf('vm.kick', vm.kick);
        // ---- 步枪各节点
        xf('r.holder', r.holder); xf('r.magNode', parts.mag);
        num('r.boltZ', parts.bolt.position.z); num('r.triggerX', parts.trigger.rotation.x); num('r.selectorX', parts.selector.rotation.x);
        num('r.stockZ', stock.position.z);
        xf('r.armL', r.armL.root); quat('r.wristL', r.armL.forearm.quaternion); xf('r.armR', r.armR.root);
        fingers('r.fingL', r.armL, 0, 25); fingers('r.fingR', r.armR, 5, 10);
        // ---- 爪刀各节点
        xf('k.holder', k.holder); xf('k.toss', k.toss.arm.root); quat('k.tossWrist', k.toss.arm.forearm.quaternion);
        fingers('k.fing', k.arm, 0, 25);
        // ---- 烟雾弹
        num('s.cool', smoke.cool); num('s.ready', smoke.ready); num('s.want', game.smokeWant);
        smoke.slots.forEach((g, i) => {
          const n = `s${i}`;
          num(n + '.state', g.state); num(n + '.t', g.t); num(n + '.contacts', g.contacts);
          vec(n + '.pos', g.pos); vec(n + '.vel', g.vel); quat(n + '.rot', g.mesh.quaternion);
          num(n + '.cloudT', g.cloud.t); vec(n + '.cloud', g.cloud); num(n + '.r', g.smoke.r);
        });
        // ---- 最近一枪、最近一个掉落的弹匣
        num('shot.n', acc.shotN); vec('shot.dir', acc.dir); vec('shot.end', acc.end); vec('shot.muzzle', acc.muzzle);
        vec('shot.shellPos', acc.shellPos); vec('shot.shellVel', acc.shellVel);
        num('magdrop.n', acc.magN); vec('magdrop.pos', acc.magPos); quat('magdrop.rot', acc.magQuat);
        vec('magdrop.vel', acc.magVel); vec('magdrop.spin', acc.magSpin);
        rows.push(row);
        input.endFrame();
      }
      return { name: tl.name, source: 'web', dt: DT, hash: U.physHash(D.level.phys), cols, rows, events };
    } finally {
      Math.random = rng.native;
      rng.on = 0;
      unwrap(saved);
      for (const key of [...input.keys]) input.release(key);
      input.endFrame();
    }
  }

  async function runAll(only) {
    const index = await (await fetch(`/dev/out/ue/timelines/index.json?v=${Date.now()}`)).json();
    const out = [];
    for (const name of index) {
      if (only && !only.includes(name)) continue;
      const tl = await (await fetch(`/dev/out/ue/timelines/${name}.json?v=${Date.now()}`)).json();
      if (!tl.weapons) continue;
      const tr = run(tl);
      const r = await fetch(`/__save?path=${encodeURIComponent(`ue/trace/${name}.json`)}`, { method: 'POST', body: JSON.stringify(tr) });
      if (!r.ok) throw new Error(`保存 ${name} 失败：${r.status}`);
      const n = {};
      for (const e of tr.events) n[e[1]] = (n[e[1]] || 0) + 1;
      out.push({ name, frames: tr.rows.length, cols: tr.cols.length, events: n });
    }
    return out;
  }

  window.__uetw = { run, runAll, rng };
})();
