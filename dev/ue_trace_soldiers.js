// UE 版武装人员的差分验收：在游戏页里吃一条时间线，按固定 1/60 秒推进，导出逐帧的玩家和士兵轨迹，外加寻路网格本身。
// UE 那边的无头命令行 DZSimTest 吃同一条时间线、写同一种格式，两份用 dock-zero-ue5/scripts/sim_diff.py soldiers 逐帧比。
// 玩家部分的列、事件格式和 dev/ue_trace.js 一样（本文件只借它的 COLS 和 physHash，不改它）。
//
// 用法（要用 export-ue 那个开发服务器，5186 端口，才有存文件的接口）：
//   游戏页 http://localhost:5186/?lite&standin 里：await import('/dev/ue_trace_soldiers.js?v=' + Date.now())
//   await __uets.runAll()     读 dev/out/ue/timelines_soldiers/index.json 列的时间线，逐条跑，轨迹存到 dev/out/ue/trace_soldiers/<名字>.json
//   await __uets.run(timeline) 只跑一条，返回轨迹对象（不存文件）；__uets.brief(trace) 给一行摘要，调时间线时用
//   await __uets.run(timeline, { real: true }) 身体换回游戏里的骨骼模型（地址栏不能带 ?standin），量简化身体带来的差别用
//
// 和游戏里不一样的三处（UE 那边照这个来）：
//   1. 身体用 soldiers_body.js 的胶囊小人（StandInRig）。UE 版不移植程序化骨骼，AI 用的眼睛、枪口、受击体都按胶囊小人算。
//   2. 每条时间线新建一个 SoldierManager（记录里上一局用剩的值不带进来），游戏自己的那个清空不用。
//   3. 随机数：只在士兵管理器的调用里把 Math.random 换成和 UE 的 FRandomStream 一样的线性同余
//      （种子 s，每次 s = s × 196314165 + 907633515 mod 2^32，取 s >> 9 除以 2^23），其余代码照常用原来的 Math.random。
//   audio、fx 换成记录器：原来的 audio?.play?.(...) 在没有 audio 时不求值参数，换了才和 UE 一样每次都取随机数。
//
// 时间线在 dev/ue_trace.js 的字段之外多：soldiers（记前几个士兵）、seed、invulnerable、navDump，events 里多带 op 的项：
//   spawnAt、garrison、wave、shootAt、smoke、clearSmoke、hear、setPlayer。字段说明见 UE 那边的 Test/DZSimTestSoldiers.h。
// 游戏状态照 UE 的 FDZGame 来：玩家阵亡后再推进 1.6 秒就停（网页版的阵亡流程不走，回调只记录不执行）。
const THREE = await import('three');
const { SoldierManager } = await import('/src/enemies/soldiers.js');
const { standIn } = await import('/src/enemies/soldiers_body.js');
const { COLS, physHash } = (window.__uet || (await import('/dev/ue_trace.js?v=' + Date.now()), window.__uet));

(() => {
  const D = window.__dbg, DT = 1 / 60, DEG = Math.PI / 180;
  const S_COLS = ['al', 'st', 'tac', 'pk', 'role', 'px', 'py', 'pz', 'vx', 'vy', 'vz', 'yaw', 'cr', 'ay', 'ap', 'aim', 'hp', 'fl', 'seeT', 'lostT', 'react',
    'kx', 'ky', 'kz', 'knownT', 'mag', 'burst', 'bursts', 'reload', 'cool', 'pn', 'pi', 'gx', 'gy', 'gz', 'post', 'peek', 'ex', 'ey', 'ez',
    'mx', 'my', 'mz', 'holdT', 'eng'];
  const M_COLS = ['m_time', 'm_shoot', 'm_max', 'm_bodies', 'm_alive', 'm_nodes', 'm_seed'];
  const STATE = { patrol: 0, investigate: 1, search: 2, combat: 3, dead: 4 };
  const TAC = { none: 0, move: 1, hold: 2 };
  const POST = { '': 0, post: 1, shift: 2, cover: 3, advance: 4, flank: 5, fallback: 6, approach: 7 };
  const ROLE = { support: 0, assault: 1 };

  // UE 的 FRandomStream：Seed = Seed * 196314165 + 907633515（uint32），取 Seed >> 9 当 [1, 2) 的浮点小数部分
  function seeded(seed) {
    let s = seed >>> 0;
    const f = () => {
      s = (Math.imul(s, 196314165) + 907633515) >>> 0;
      return (s >>> 9) / 8388608;
    };
    f.state = () => s;
    return f;
  }

  // 玩家摆回和 UE 那边「新建一个玩家再 respawn」一样的状态（同 dev/ue_trace.js 的 reset）
  function resetWorld(tl) {
    const { game, input, level } = D, p = game.player;
    if (game.state !== 'playing') D.play('waves');
    game.frozen = true;
    game.nextWaveAt = Infinity;
    game.drones.clear();
    game.soldiers.clear();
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
  }

  // 新建一个只用胶囊小人的管理器。audio、fx 是记录器，往 ctx.events 里写
  async function makeManager(ctx, real) {
    const audio = {
      play(name, o = {}) {
        if (name.startsWith('impact')) { ctx.events.push([ctx.frame, 'impactSound', ctx.surface, o.volume ?? 1, 1]); return; }
        ctx.events.push([ctx.frame, name, o.surface || '', o.volume ?? 1, o.pitch ?? 1]);
        // UE 那边曳光事件紧跟在枪声后面
        if (name === 'npcShot' && ctx.tracer) { ctx.tracer = false; ctx.events.push([ctx.frame, 'npcTracer', '', 0, 0]); }
      },
    };
    const fx = {
      muzzleFlash() {},
      tracer() { ctx.tracer = true; },
      impact(point, n, surface) {
        if (surface === 'flesh') {
          // 法线是子弹方向取反；UE 的事件里带的是子弹飞行方向
          ctx.events.push([ctx.frame, 'soldierHit', ctx.part, Math.atan2(-n.x, -n.z), Math.asin(Math.max(-1, Math.min(1, -n.y)))]);
          return;
        }
        ctx.surface = surface;
        ctx.events.push([ctx.frame, 'npcImpact', surface, Math.atan2(n.x, n.z), Math.asin(Math.max(-1, Math.min(1, n.y)))]);
      },
    };
    const m = new SoldierManager({ scene: new THREE.Scene(), phys: D.level.phys, mats: real ? D.game.soldiers.mats : null, fx, audio, level: D.level });
    await m.loading;
    // real：留着游戏里的骨骼模型不换（只用来量胶囊小人和它差多少，不拿来和 UE 比）
    if (!real || !m.body.real) m.makePool(standIn());
    m.onKill = (s, info) => {
      const d = ctx.dir;
      ctx.events.push([ctx.frame, 'soldierKill', info.part, Math.atan2(d.x, d.z), Math.asin(Math.max(-1, Math.min(1, d.y)))]);
    };
    return m;
  }

  function navDump(tl, m) {
    const nav = m.nav, rows = [];
    for (let n = 0; n < nav.nodes; n++) {
      const r = [nav.nCol[n], nav.nY[n], nav.cover[n], nav.low[n]];
      for (let d = 0; d < 8; d++) r.push(nav.links[n * 8 + d]);
      rows.push(r);
    }
    return { name: tl.name, source: 'web', hash: physHash(D.level.phys), nodes: nav.nodes, walkable: nav.walkable, nx: nav.nx, nz: nav.nz, x0: nav.x0, z0: nav.z0, nav: rows };
  }

  async function run(tl, { real = false } = {}) {
    const { game, input, camera, level } = D, p = game.player, phys = level.phys;
    resetWorld(tl);
    const ctx = { events: [], frame: 0, tracer: false, surface: '', part: 'torso', dir: new THREE.Vector3(0, 0, 1) };
    const m = await makeManager(ctx, real);
    const rng = seeded(tl.seed ?? 1);
    const withRand = (fn) => {
      const orig = Math.random;
      Math.random = rng;
      try { return fn(); } finally { Math.random = orig; }
    };
    withRand(() => m.clear()); // UE 的 NewRun → Soldiers.Clear()：这里建寻路网格
    if (tl.navDump) return navDump(tl, m);

    const slots = tl.soldiers | 0, frames = tl.frames | 0;
    const inputs = Array.from({ length: frames }, () => ({ press: [], release: [], dx: 0, dy: 0, ops: [] }));
    for (const e of tl.events || []) {
      if (e.f < 0 || e.f >= frames) continue;
      for (const k of e.press || []) inputs[e.f].press.push(k);
      for (const k of e.release || []) inputs[e.f].release.push(k);
      if (e.dx || e.dy) for (let i = e.f; i < Math.min(frames, e.f + (e.n ?? 1)); i++) { inputs[i].dx += e.dx || 0; inputs[i].dy += e.dy || 0; }
      if (e.op) inputs[e.f].ops.push(e);
    }
    const events = ctx.events;
    const names = { onStep: 'step', onJump: 'jump', onLand: 'land', onSlide: 'slide', onSlideEnd: 'slideEnd', onDash: 'dash', onDamage: 'damage', onDeath: 'death', onCrouch: 'crouch', onLean: 'lean', onRegen: 'regen' };
    const pack = {
      step: (surface, ratio) => [surface, ratio, 0],
      land: (impact) => [p.surface, impact, 0],
      slide: (surface) => [surface, 0, 0],
      dash: (f, s) => ['', f, s],
      damage: (angle, amount) => ['soldier', angle, amount],
      crouch: (down) => ['', down ? 1 : 0, 0],
      lean: (dir) => ['', dir, 0],
      regen: (hp) => ['', hp, 0],
    };
    const saved = {};
    for (const [cb, name] of Object.entries(names)) {
      saved[cb] = p[cb];
      // 只记录，不调原来的回调：onDamage 里有 Math.random 的屏幕抖动、onDeath 会让游戏进入阵亡流程
      p[cb] = (...a) => { events.push([ctx.frame, name, ...(pack[name] ? pack[name](...a) : ['', 0, 0])]); };
    }
    const smokes = [];
    const notes = [];
    const _o = new THREE.Vector3(), _t = new THREE.Vector3();
    const doOp = (e) => {
      const lv = e.level ?? 1;
      if (e.op === 'spawnAt') m.spawnAt(e.x, e.y, e.z, lv);
      else if (e.op === 'garrison') m.spawnGarrison(e.zone, e.count ?? 1, lv, p);
      else if (e.op === 'wave') m.spawnWave(e.count ?? 1, lv, p);
      else if (e.op === 'smoke') { const s = { x: e.x, y: e.y, z: e.z, r: e.r ?? 3 }; smokes.push(s); phys.smokes.push(s); }
      else if (e.op === 'clearSmoke') { for (const s of smokes.splice(0)) phys.smokes.splice(phys.smokes.indexOf(s), 1); }
      else if (e.op === 'hear') m.hear(new THREE.Vector3(e.x, e.y, e.z), e.radius ?? 30);
      else if (e.op === 'setPlayer') {
        p.position.set(e.x, e.y, e.z);
        p.velocity.set(0, 0, 0);
        if (e.yawDeg != null) p.yaw = e.yawDeg * DEG;
      } else if (e.op === 'shootAt') {
        const s = m.records[Math.max(0, Math.min(9, e.slot | 0))];
        if (e.part === 'head') _t.copy(s.eye); else if (e.part === 'limb') _t.set(s.pos.x, s.pos.y + 0.45, s.pos.z); else _t.copy(s.chest);
        _o.copy(p.eye);
        const d = ctx.dir.copy(_t).sub(_o).normalize();
        const h = m.raycast(_o, d, 500);
        if (h) {
          ctx.part = h.part;
          const r = m.hit(h.target, e.damage ?? 30, h.point, d, h.part);
          events.push([ctx.frame, 'shot', h.part, h.dist, (r.killed ? 1 : 0) + (r.headshot ? 2 : 0)]);
        } else events.push([ctx.frame, 'shot', '', -1, 0]);
      }
    };
    const rows = [];
    // UE 的 FDZGame：playing / dying 时推进，阵亡 1.6 秒后进 dead 不再推进
    let state = 'playing', time = 0, deadAt = 0;
    try {
      for (ctx.frame = 0; ctx.frame < frames; ctx.frame++) {
        const inp = inputs[ctx.frame];
        for (const k of inp.press) input.press(k);
        for (const k of inp.release) input.release(k);
        input.dx += inp.dx;
        input.dy += inp.dy;
        withRand(() => { for (const e of inp.ops) doOp(e); });
        if (state !== 'dead') {
          time += DT;
          const wasAlive = p.alive;
          game.update(DT, true);
          withRand(() => m.update(DT, p));
          if (wasAlive && !p.alive) { deadAt = time; state = 'dying'; }
        }
        if (state === 'dying' && time - deadAt > 1.6) state = 'dead';
        if (!notes.length && (game.soldiers.active.length || game.drones.aliveCount)) notes.push(`第 ${ctx.frame} 帧游戏自己刷了敌人`);
        const q = p.position, v = p.velocity, c = camera.position, r = camera.rotation;
        const flags = (p.grounded ? 1 : 0) | (p.sprinting ? 2 : 0) | (p.sliding ? 4 : 0) | (p.dashing ? 8 : 0)
          | (p.crouchLatch ? 16 : 0) | (p.sprintLatch ? 32 : 0) | (p.alive ? 64 : 0) | (p.regenning ? 128 : 0);
        const row = [ctx.frame, q.x, q.y, q.z, v.x, v.y, v.z, c.x, c.y, c.z, c.y - q.y, r.x, r.y, r.z, camera.fov,
          p.health, p.crouch, p.slide, p.lean, p.leanX, p.dash, p.dashCool, p.stride, p.moveAmount, p.stepSmooth, p.land.x, flags];
        for (let k = 0; k < slots; k++) {
          const s = m.records[k], g = s.gun, mz = s.rig.getMuzzle(_o);
          const fl = (s.sees ? 1 : 0) | (s.visEye ? 2 : 0) | (s.visChest ? 4 : 0) | (s.token ? 8 : 0) | (s.aimed ? 16 : 0) | (s.wantFire ? 32 : 0)
            | (s.grounded ? 64 : 0) | (s.postCover ? 128 : 0) | (s.blind ? 256 : 0) | (s.arrived ? 512 : 0) | (s.needPath ? 1024 : 0)
            | (s.friendBlock ? 2048 : 0) | (s.hunter ? 4096 : 0);
          row.push(s.alive ? 1 : 0, STATE[s.state], TAC[s.tac], POST[s.postKind], ROLE[s.role], s.pos.x, s.pos.y, s.pos.z, s.vel.x, s.vy, s.vel.z,
            s.yaw, s.crouch, s.aimYaw, s.aimPitch, s.aim, s.hp, fl, s.seeT, s.lostT, s.reaction,
            s.lastKnown.x, s.lastKnown.y, s.lastKnown.z, s.knownT, g.mag, g.burst, g.bursts, g.reloadT, g.cool,
            s.pathN, s.pathI, s.goal.x, s.goal.y, s.goal.z, s.postNode, s.peekNode, s.eye.x, s.eye.y, s.eye.z, mz.x, mz.y, mz.z, s.holdT, s.engage);
        }
        row.push(m.time, m.shooters, m.maxShooters, m.bodies, m.aliveCount, m.nav.nodes, rng.state());
        rows.push(row);
        input.endFrame();
      }
    } finally {
      for (const cb of Object.keys(names)) p[cb] = saved[cb];
      for (const s of smokes) { const i = phys.smokes.indexOf(s); if (i >= 0) phys.smokes.splice(i, 1); }
      for (const k of [...input.keys]) input.release(k);
      input.endFrame();
      p.alive = true;
      p.health = 100;
      p.invulnerable = true;
    }
    const cols = [...COLS];
    for (let k = 0; k < slots; k++) for (const c of S_COLS) cols.push(`s${k}_${c}`);
    cols.push(...M_COLS);
    return { name: tl.name, source: 'web', dt: DT, hash: physHash(phys), cols, rows, events, notes };
  }

  // 一行摘要：每个士兵最后的状态、位置，各事件次数
  function brief(tr) {
    if (tr.nav) return { name: tr.name, nodes: tr.nodes, walkable: tr.walkable };
    const col = Object.fromEntries(tr.cols.map((c, i) => [c, i]));
    const last = tr.rows[tr.rows.length - 1], n = {}, r2 = (x) => +x.toFixed(2);
    for (const e of tr.events) n[e[1]] = (n[e[1]] || 0) + 1;
    const sol = [];
    for (let k = 0; `s${k}_al` in col; k++) {
      const g = (c) => last[col[`s${k}_${c}`]];
      const states = [...new Set(tr.rows.map((r) => r[col[`s${k}_st`]]))].join('>');
      sol.push({ al: g('al'), st: g('st'), states, tac: g('tac'), pk: g('pk'), role: g('role'), pos: [r2(g('px')), r2(g('py')), r2(g('pz'))], hp: r2(g('hp')), bursts: g('bursts') });
    }
    return { name: tr.name, health: r2(last[col.health]), alive: last[col.m_alive], sol, events: n, notes: tr.notes };
  }

  async function save(rel, body) {
    const r = await fetch(`/__save?path=${encodeURIComponent(`ue/${rel}`)}`, { method: 'POST', body });
    if (!r.ok) throw new Error(`保存 ${rel} 失败：${r.status}（要用 export-ue 那个开发服务器，5186 端口）`);
  }

  async function runAll(only) {
    const index = await (await fetch(`/dev/out/ue/timelines_soldiers/index.json?v=${Date.now()}`)).json();
    const out = [];
    for (const name of index) {
      if (only && !only.includes(name)) continue;
      const tl = await (await fetch(`/dev/out/ue/timelines_soldiers/${name}.json?v=${Date.now()}`)).json();
      const tr = await run(tl);
      await save(`trace_soldiers/${name}.json`, JSON.stringify(tr));
      out.push(brief(tr));
    }
    return out;
  }

  window.__uets = { run, runAll, brief, seeded };
})();
