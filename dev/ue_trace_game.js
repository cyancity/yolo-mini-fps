// UE 版玩法循环的差分验收（玩法线）：在游戏页里吃一条带局级动作的时间线，按固定 1/60 秒推进，导出逐帧的局状态。
// UE 那边的无头命令行 DZSimTest 吃同一条时间线（"game": true）、写同一种格式，两份轨迹用 dock-zero-ue5/scripts/sim_diff.py 逐帧比。
// 和 dev/ue_trace.js（玩家移动）分开：那份不能改，列也不一样。
//
// 用法（要用 export-ue 那个开发服务器，5186 端口，才有存文件的接口）：
//   游戏页 http://localhost:5186/?lite 里：await import('/dev/ue_trace_game.js?v=' + Date.now())
//   await __uetg.runAll()     读 dev/out/ue/timelines_game/index.json 列的时间线，逐条跑，轨迹存到 dev/out/ue/trace_game/<名字>.json
//   __uetg.run(timeline)      只跑一条，返回轨迹对象（不存文件）；__uetg.brief(trace) 给一行摘要
//
// 时间线（sim_diff.py gen 生成）：{ name, game: true, frames, events: [{ f, act: [...], press, release, dx, dy, n }] }
//   act 的每一项：start（mode: waves | range）、pause、resume、teleport（x, y, z）、hurt（amount, x, z, kind：在敌人更新的位置扣血）、
//   kill（kind, headshot, dist）、shot（n）、hit（n）、god（on）。
//   每帧：先按 act 的先后执行，再改输入，再 game.update(1/60, true)，记一行，最后 input.endFrame()。
// 敌人线在 UE 的玩法线分支里没有：士兵和无人机桩成「刷驻守成功、存活数 0」，目标出现 1 秒后就肃清，两边一致。
// 排行榜上报也桩掉（不发请求）。事件 [帧, 名字, 字符串, A, B] 的内容和 UE 的 Sim/Game/DZGameEvents.h 对应。
const { objectiveAt, ROUTE } = await import('/src/world/plan.js');

const D = window.__dbg, DT = 1 / 60;
const COLS = ['f', 'state', 'time', 'mode', 'wave', 'zone', 'routeI', 'cleared', 'kills', 'score',
  'nextAt', 'rN', 'rTime', 'rPen', 'rShots', 'rHits', 'rHeads', 'rKills', 'rDmg', 'doneN',
  'shots', 'hits', 'heads', 'deadAt', 'health', 'dfx', 'fade', 'low',
  'here', 'remain', 'goal', 'px', 'py', 'pz', 'ex', 'ey', 'ez', 'pitch', 'yaw', 'fov', 'flags'];
const DEG = Math.PI / 180;
const STATE = { menu: 0, playing: 1, paused: 2, dying: 3, dead: 4 };
const smooth = (x) => { x = Math.min(1, Math.max(0, x)); return x * x * (3 - 2 * x); };
const zoneCol = (z) => (z ? ROUTE.indexOf(z) + 1 : 0);

// 碰撞体的校验和，和 dev/export_ue_data.js 的 physHash 是同一个算法
function physHash(phys) {
  const f = new Float64Array(1), u = new Uint32Array(f.buffer);
  let h = 0x811c9dc5;
  const put = (x) => {
    f[0] = x === 0 ? 0 : x;
    h = Math.imul(h ^ u[0], 0x01000193) >>> 0;
    h = Math.imul(h ^ u[1], 0x01000193) >>> 0;
  };
  for (const b of phys.boxes) { for (const k of ['cx', 'cy', 'cz', 'hx', 'hy', 'hz', 'c', 's']) put(b[k]); put(b.playerOnly ? 1 : 0); }
  for (const c of phys.cyls) for (const k of ['x', 'z', 'r', 'y0', 'y1']) put(c[k]);
  return h.toString(16).padStart(8, '0');
}

// 把整个游戏摆回「刚启动、在菜单里」的状态，和 UE 那边新建一个 FDZGame 再 Respawn 一样
function reset() {
  const { game, input, level } = D, p = game.player;
  game.frozen = true;
  input.fake = true;
  for (const k of [...input.keys]) input.release(k);
  input.endFrame();
  game.state = 'menu';
  game.want = null;
  game.wantMode = null;
  game.mode = 'waves';
  game.time = 0;
  game.menuTime = 0;
  game.wave = 0;
  game.zone = '';
  game.routeI = 0;
  game.cleared = 0;
  game.kills = 0;
  game.score = 0;
  game.nextWaveAt = Infinity;
  game.waveActive = false;
  game.waveAt = 0;
  game.deadAt = 0;
  game.damageFx = 0;
  game.fadeT = 1;
  game.smokeWant = 0;
  game.leadRound = 1;
  game.cheated = false;
  game.run.reset(0);
  game.rounds.reset(0);
  game.rounds.now = { round: 1, time: 0, penalty: 0, shots: 0, hits: 0, headshots: 0, kills: 0, damage: 0 };
  game.drones.clear();
  game.soldiers.clear();
  p.invulnerable = false;
  p.sprintMode = 'toggle';
  p.sensitivity = 0.0021;
  p.adsScale = 0.55;
  p.baseFov = 72;
  p.motion = 1;
  p.respawn(level.spawn);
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
  const { game, input, camera, hud, audio } = D, p = game.player;
  reset();
  const frames = tl.frames | 0;
  const inputs = Array.from({ length: frames }, () => ({ acts: [], press: [], release: [], dx: 0, dy: 0 }));
  for (const e of tl.events || []) {
    if (e.f < 0 || e.f >= frames) continue;
    for (const a of e.act || []) inputs[e.f].acts.push(a);
    for (const k of e.press || []) inputs[e.f].press.push(k);
    for (const k of e.release || []) inputs[e.f].release.push(k);
    for (let i = e.f; i < Math.min(frames, e.f + (e.n ?? 1)); i++) { inputs[i].dx += e.dx || 0; inputs[i].dy += e.dy || 0; }
  }

  // 桩和记录：改的都是实例上的属性，跑完还原
  const events = [];
  let frame = 0, goal = null, remain = 0;
  const pendingHurt = [];
  const undo = [];
  const set = (obj, key, value) => { const had = Object.prototype.hasOwnProperty.call(obj, key), old = obj[key]; obj[key] = value; undo.push(() => { if (had) obj[key] = old; else delete obj[key]; }); };
  const origDronesUpdate = game.drones.update.bind(game.drones);
  Object.defineProperty(game.soldiers, 'aliveCount', { get: () => 0, configurable: true });
  Object.defineProperty(game.drones, 'aliveCount', { get: () => 0, configurable: true });
  undo.push(() => { delete game.soldiers.aliveCount; delete game.drones.aliveCount; });
  set(game.soldiers, 'spawnGarrison', () => 1);
  set(game.drones, 'spawnFor', () => 0);
  set(game.board, 'begin', () => {});
  set(game.board, 'report', () => {});
  // 受伤和敌人开火在同一步：到敌人更新的位置再扣
  set(game.drones, 'update', (dt, pl) => {
    for (const h of pendingHurt) p.takeDamage(h.amount, h.x === undefined ? null : { x: h.x, y: h.y || 0, z: h.z }, h.kind);
    pendingHurt.length = 0;
    origDronesUpdate(dt, pl);
  });
  const wrap = (obj, key, fn) => { const saved = obj[key]; set(obj, key, (...a) => { fn(...a); return saved?.apply(obj, a); }); };
  wrap(p, 'onDamage', (angle, amount) => events.push([frame, 'damage', '', angle, amount]));
  wrap(p, 'onDeath', () => events.push([frame, 'death', '', 0, 0]));
  wrap(p, 'onRegen', (hp) => events.push([frame, 'regen', '', hp, 0]));
  wrap(hud, 'notice', (text, ms, variant) => events.push([frame, 'notice', text, ms, variant === 'wave' ? 1 : 0]));
  wrap(hud, 'kill', (info) => events.push([frame, 'kill', info.kind, info.points, info.bonus]));
  wrap(hud, 'resetRun', () => { events.push([frame, 'newRun', '', 0, 0]); goal = null; });
  wrap(hud, 'setObjective', (name, n) => { remain = n; });
  wrap(hud, 'setCompassGoal', (deg) => { goal = deg; });
  // hud.roundDone 自己会再发一条横幅；UE 那边由 HUD 看 roundDone 事件自己出，所以这里只记事件，不调原函数
  set(hud, 'roundDone', (r) => events.push([frame, 'roundDone', '', r.round, r.time]));
  wrap(audio, 'play', (name, o) => {
    if (name === 'waveStart' || name === 'waveClear' || name === 'killConfirm' || name === 'killHeadshot') events.push([frame, name, '', o?.volume ?? 0, 0]);
  });

  const rows = [];
  const weapon = { ok: true, first: -1, note: '' };
  try {
    for (frame = 0; frame < frames; frame++) {
      const inp = inputs[frame];
      for (const a of inp.acts) {
        if (a.do === 'start') game.request('start', a.mode || 'waves');
        else if (a.do === 'resume') game.request('resume');
        else if (a.do === 'pause') game.pause();
        else if (a.do === 'teleport') { p.position.set(a.x, a.y, a.z); p.velocity.set(0, 0, 0); }
        else if (a.do === 'hurt') pendingHurt.push(a);
        else if (a.do === 'kill') game.killFeedback(a.kind, { headshot: !!a.headshot, dist: a.dist >= 0 ? a.dist : undefined });
        else if (a.do === 'shot') for (let i = 0; i < (a.n ?? 1); i++) game.weapons.onShot();
        else if (a.do === 'hit') for (let i = 0; i < (a.n ?? 1); i++) game.weapons.onHit({ kind: 'target' });
        else if (a.do === 'god') p.invulnerable = a.on !== false;
      }
      for (const k of inp.press) input.press(k);
      for (const k of inp.release) input.release(k);
      input.dx += inp.dx;
      input.dy += inp.dy;
      game.update(DT, true);

      const q = p.position, c = camera.position, r = camera.rotation, R = game.rounds.now;
      const playing = game.state === 'playing';
      const low = playing ? Math.max(0, 1 - p.health / 45) : 0;
      const dead = game.state === 'dying' || game.state === 'dead';
      const dim = dead ? 0.35 * smooth((game.time - game.deadAt) / 1.6) : 0;
      const fade = game.state === 'menu' ? 1 : smooth(game.fadeT / 0.35) * (1 - dim);
      const flags = (game.cheated ? 1 : 0) | (game.waveActive ? 2 : 0) | (goal != null ? 4 : 0) | (p.alive ? 8 : 0);
      rows.push([frame, STATE[game.state], game.time, game.mode === 'range' ? 1 : 0, game.wave, zoneCol(game.zone), game.routeI, game.cleared, game.kills, game.score,
        Number.isFinite(game.nextWaveAt) ? game.nextWaveAt : -1, game.rounds.n, R.time, R.penalty, R.shots, R.hits, R.headshots, R.kills, R.damage, game.rounds.done.length,
        game.run.shots, game.run.hits, game.run.headshots, game.deadAt, p.health, game.damageFx, fade, low,
        zoneCol(objectiveAt(q.x, q.y, q.z)), remain, goal != null ? goal : -999, q.x, q.y, q.z, c.x, c.y, c.z, r.x, r.y, camera.fov, flags]);
      if (weapon.ok && (p.ads !== 0 || p.speedScale !== 1 || !p.canSprint || p.sprintBlock || p.kick.pitch !== 0 || p.kick.yaw !== 0)) {
        weapon.ok = false;
        weapon.first = frame;
        weapon.note = `ads ${p.ads} speedScale ${p.speedScale} canSprint ${p.canSprint} sprintBlock ${p.sprintBlock} kick ${p.kick.pitch},${p.kick.yaw}`;
      }
      input.endFrame();
    }
  } finally {
    for (const f of undo.reverse()) f();
    for (const k of [...input.keys]) input.release(k);
    input.endFrame();
  }
  return { name: tl.name, source: 'web', kind: 'game', dt: DT, hash: physHash(D.level.phys), cols: COLS, rows, events, weapon };
}

// 一行摘要：终点状态、各事件次数
function brief(tr) {
  const last = tr.rows[tr.rows.length - 1], n = {}, col = Object.fromEntries(COLS.map((c, i) => [c, i]));
  for (const e of tr.events) n[e[1]] = (n[e[1]] || 0) + 1;
  const r3 = (x) => +x.toFixed(3);
  return {
    name: tr.name, state: last[col.state], time: r3(last[col.time]), wave: last[col.wave], cleared: last[col.cleared], rN: last[col.rN], doneN: last[col.doneN],
    score: last[col.score], kills: last[col.kills], health: r3(last[col.health]), events: n, weapon: tr.weapon.ok ? 'default' : `第 ${tr.weapon.first} 帧起 ${tr.weapon.note}`,
  };
}

async function save(rel, body) {
  const r = await fetch(`/__save?path=${encodeURIComponent(`ue/${rel}`)}`, { method: 'POST', body });
  if (!r.ok) throw new Error(`保存 ${rel} 失败：${r.status}（要用 export-ue 那个开发服务器，5186 端口）`);
}

async function runAll(only) {
  const index = await (await fetch(`/dev/out/ue/timelines_game/index.json?v=${Date.now()}`)).json();
  const out = [];
  for (const name of index) {
    if (only && !only.includes(name)) continue;
    const tl = await (await fetch(`/dev/out/ue/timelines_game/${name}.json?v=${Date.now()}`)).json();
    const tr = run(tl);
    await save(`trace_game/${name}.json`, JSON.stringify(tr));
    out.push(brief(tr));
  }
  return out;
}

window.__uetg = { run, runAll, brief, physHash, COLS };
