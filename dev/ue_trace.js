// UE 版模拟层的差分验收：在游戏页里吃一条输入时间线，按固定 1/60 秒推进，导出逐帧的玩家轨迹。
// UE 那边的无头命令行 DZSimTest 吃同一条时间线、写同一种格式，两份轨迹用 dock-zero-ue5/scripts/sim_diff.py 逐帧比。
//
// 用法（要用 export-ue 那个开发服务器，5186 端口，才有存文件的接口）：
//   游戏页 http://localhost:5186/?lite 里：await import('/dev/ue_trace.js?v=' + Date.now())
//   await __uet.runAll()      读 dev/out/ue/timelines/index.json 列的时间线，逐条跑，轨迹存到 dev/out/ue/trace/<名字>.json
//   __uet.run(timeline)       只跑一条，返回轨迹对象（不存文件）；__uet.brief(trace) 给一行摘要，调时间线时用
//
// 时间线（sim_diff.py gen 生成）：
//   { name, frames, start: { x, y, z, yawDeg, pitchDeg }, sprintMode: 'toggle' | 'hold',
//     events: [{ f, press: [code], release: [code], dx, dy, n }] }
//   每帧：先按 events 里 f 等于这一帧的项改输入（同一项里先 press 后 release；dx、dy 是鼠标位移像素，连续 n 帧），
//   再 game.update(1/60, true)，记一行，最后 input.endFrame()。
// 轨迹：{ name, source: 'web', dt, hash, cols, rows, events: [[帧, 事件名, 材质名, a, b]], weapon }
//   flags 的位：1 着地，2 冲刺，4 滑铲，8 喷气，16 下蹲开关，32 冲刺开关，64 活着，128 回血中。
//   weapon：武器系统写进玩家的字段（ads、speedScale、canSprint、sprintBlock、kick）有没有离开过默认值。
//   UE 那边武器还没接，这些字段一直是默认值，离开过的话这条轨迹就不能拿来比。
(() => {
  const D = window.__dbg, DT = 1 / 60;
  const COLS = ['f', 'px', 'py', 'pz', 'vx', 'vy', 'vz', 'ex', 'ey', 'ez', 'eyeH', 'pitch', 'yaw', 'roll', 'fov',
    'health', 'crouch', 'slide', 'lean', 'leanX', 'dash', 'dashCool', 'stride', 'moveAmount', 'stepSmooth', 'land', 'flags'];
  const DEG = Math.PI / 180;

  // 碰撞体的校验和，和 dev/export_ue_data.js 的 physHash 是同一个算法
  function physHash(phys) {
    const f = new Float64Array(1), u = new Uint32Array(f.buffer);
    let h = 0x811c9dc5;
    const put = (x) => {
      f[0] = x === 0 ? 0 : x; // -0 写成 JSON 就是 0，校验和里也当 0
      h = Math.imul(h ^ u[0], 0x01000193) >>> 0;
      h = Math.imul(h ^ u[1], 0x01000193) >>> 0;
    };
    for (const b of phys.boxes) { for (const k of ['cx', 'cy', 'cz', 'hx', 'hy', 'hz', 'c', 's']) put(b[k]); put(b.playerOnly ? 1 : 0); }
    for (const c of phys.cyls) for (const k of ['x', 'z', 'r', 'y0', 'y1']) put(c[k]);
    return h.toString(16).padStart(8, '0');
  }

  // 把玩家摆回和 UE 那边「新建一个玩家再 respawn」一样的状态：respawn 不清的字段也清掉
  function reset(tl) {
    const { game, input, level } = D, p = game.player;
    if (game.state !== 'playing') D.play('waves');
    game.frozen = true;          // 页面自己的每帧循环不再推进游戏，只有这里的 update(dt, true) 推进
    game.nextWaveAt = Infinity;  // 不出敌人
    game.drones.clear();
    game.soldiers.clear();
    p.invulnerable = true;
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
  }

  function run(tl) {
    const { game, input, camera } = D, p = game.player;
    reset(tl);
    const frames = tl.frames | 0;
    const inputs = Array.from({ length: frames }, () => ({ press: [], release: [], dx: 0, dy: 0 }));
    for (const e of tl.events || []) {
      if (e.f < 0 || e.f >= frames) continue;
      for (const k of e.press || []) inputs[e.f].press.push(k);
      for (const k of e.release || []) inputs[e.f].release.push(k);
      for (let i = e.f; i < Math.min(frames, e.f + (e.n ?? 1)); i++) { inputs[i].dx += e.dx || 0; inputs[i].dy += e.dy || 0; }
    }
    // 事件：把玩家的回调包一层记下来，跑完还原（原来接着的音效照常响）
    const events = [];
    let frame = 0;
    const names = { onStep: 'step', onJump: 'jump', onLand: 'land', onSlide: 'slide', onSlideEnd: 'slideEnd', onDash: 'dash', onDamage: 'damage', onDeath: 'death', onCrouch: 'crouch', onLean: 'lean', onRegen: 'regen' };
    const saved = {};
    const pack = {
      step: (surface, ratio) => [surface, ratio, 0],
      land: (impact) => [p.surface, impact, 0],
      slide: (surface) => [surface, 0, 0],
      dash: (f, s) => ['', f, s],
      crouch: (down) => ['', down ? 1 : 0, 0],
      lean: (dir) => ['', dir, 0],
      regen: (hp) => ['', hp, 0],
    };
    for (const [cb, name] of Object.entries(names)) {
      saved[cb] = p[cb];
      p[cb] = (...a) => {
        events.push([frame, name, ...(pack[name] ? pack[name](...a) : ['', 0, 0])]);
        saved[cb]?.(...a);
      };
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
        game.update(DT, true);
        const q = p.position, v = p.velocity, c = camera.position, r = camera.rotation;
        const flags = (p.grounded ? 1 : 0) | (p.sprinting ? 2 : 0) | (p.sliding ? 4 : 0) | (p.dashing ? 8 : 0)
          | (p.crouchLatch ? 16 : 0) | (p.sprintLatch ? 32 : 0) | (p.alive ? 64 : 0) | (p.regenning ? 128 : 0);
        rows.push([frame, q.x, q.y, q.z, v.x, v.y, v.z, c.x, c.y, c.z, c.y - q.y, r.x, r.y, r.z, camera.fov,
          p.health, p.crouch, p.slide, p.lean, p.leanX, p.dash, p.dashCool, p.stride, p.moveAmount, p.stepSmooth, p.land.x, flags]);
        if (weapon.ok && (p.ads !== 0 || p.speedScale !== 1 || !p.canSprint || p.sprintBlock || p.kick.pitch !== 0 || p.kick.yaw !== 0)) {
          weapon.ok = false;
          weapon.first = frame;
          weapon.note = `ads ${p.ads} speedScale ${p.speedScale} canSprint ${p.canSprint} sprintBlock ${p.sprintBlock} kick ${p.kick.pitch},${p.kick.yaw}`;
        }
        input.endFrame();
      }
    } finally {
      for (const cb of Object.keys(names)) p[cb] = saved[cb];
      for (const k of [...input.keys]) input.release(k);
      input.endFrame();
    }
    return { name: tl.name, source: 'web', dt: DT, hash: physHash(D.level.phys), cols: COLS, rows, events, weapon };
  }

  // 一行摘要：终点、站到过的最高台面、脚底到过的最高点、各事件次数
  function brief(tr) {
    let maxG = -1, maxY = -1;
    for (const r of tr.rows) { if (r[26] & 1) maxG = Math.max(maxG, r[2]); maxY = Math.max(maxY, r[2]); }
    const last = tr.rows[tr.rows.length - 1], n = {};
    for (const e of tr.events) n[e[1]] = (n[e[1]] || 0) + 1;
    const r2 = (x) => +x.toFixed(3);
    return { name: tr.name, end: [r2(last[1]), r2(last[2]), r2(last[3])], maxG: r2(maxG), maxY: r2(maxY), leanX: r2(last[19]), events: n, weapon: tr.weapon.ok ? 'default' : `第 ${tr.weapon.first} 帧起 ${tr.weapon.note}` };
  }

  async function save(rel, body) {
    const r = await fetch(`/__save?path=${encodeURIComponent(`ue/${rel}`)}`, { method: 'POST', body });
    if (!r.ok) throw new Error(`保存 ${rel} 失败：${r.status}（要用 export-ue 那个开发服务器，5186 端口）`);
  }

  async function runAll(only) {
    const index = await (await fetch(`/dev/out/ue/timelines/index.json?v=${Date.now()}`)).json();
    const out = [];
    for (const name of index) {
      if (only && !only.includes(name)) continue;
      const tl = await (await fetch(`/dev/out/ue/timelines/${name}.json?v=${Date.now()}`)).json();
      const tr = run(tl);
      await save(`trace/${name}.json`, JSON.stringify(tr));
      out.push(brief(tr));
    }
    return out;
  }

  window.__uet = { run, runAll, brief, physHash, COLS };
})();
