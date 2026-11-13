// 把关卡的碰撞体和玩法要用的平面数据导出给 UE5 工程（~/workspace/yolo-project/dock-zero-ue5）的模拟层。
// 起 .claude/launch.json 的 export-ue（5186 端口），打开 /dev/export_ue_data.html，页面自己跑完，摘要在 window.__export。
// 产物：dev/out/ue/data/collision.json
//   boxes   phys.boxes 原样（顺序不变，推出碰撞的结果和顺序有关）：cx cy cz hx hy hz c s yaw surface top bottom，
//           以及建关卡时挂上去的其他字段（playerOnly 等）
//   cyls    phys.cyls 原样：x z r y0 y1 surface
//   spawn   玩家出生点；spawns 敌人出生点；bounds 堆场范围
//   plan    plan.js 里能直接写成 JSON 的常量（MAP、Y、ZONE、PORTAL、RESERVED、ROUTE……）
//   hash    盒子和圆柱数值的校验和，dev/ue_trace.js 拿游戏页里的 phys 再算一遍，对不上说明两边不是同一份碰撞
// 坐标一律是 three.js 的：米，y 向上，x 向东，z 向南。数值不取整（差分验收要逐位一致）
import * as THREE from 'three';
import { TexGen } from '../src/gfx/texgen.js';
import { Materials } from '../src/gfx/materials.js';
import { Sky } from '../src/gfx/sky.js';
import { buildLevel, SPAWN, BOUNDS } from '../src/world/level.js';
import * as PLAN from '../src/world/plan.js';

const ZONES = ['warehouse', 'office', 'rooftop', 'street'];
const PLAN_KEYS = ['MAP', 'Y', 'WALL', 'ZONE', 'WALLS', 'ROOF', 'PORTAL', 'RESERVED', 'ROUTE', 'ZONE_NAME'];
const statusEl = document.getElementById('status');
const log = (...a) => { console.log('[export]', ...a); statusEl.textContent += `${a.join(' ')}\n`; };

async function save(rel, body) {
  const r = await fetch(`/__save?path=${encodeURIComponent(`ue/${rel}`)}`, { method: 'POST', body });
  if (!r.ok) throw new Error(`保存 ${rel} 失败：${r.status}（要用 export-ue 那个开发服务器）`);
}

// 碰撞体的校验和：按顺序把每个数的 64 位表示揉进一个 32 位 FNV。ue_trace.js 里有同一个函数
export function physHash(phys) {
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

async function run() {
  const t0 = performance.now();
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  const renderer = new THREE.WebGLRenderer({ canvas });
  const mats = new Materials(new TexGen(renderer), { vmProjection: { value: new THREE.Matrix4() } });
  await mats.build();
  const sky = new Sky();
  sky.bakeEnvironment(renderer, new THREE.Scene());
  const level = await buildLevel({ scene: new THREE.Scene(), mats, sky, only: ZONES });
  const phys = level.phys;
  log(`关卡建好 ${((performance.now() - t0) / 1000).toFixed(1)} 秒，盒子 ${phys.boxes.length}，圆柱 ${phys.cyls.length}`);

  // q 是空间索引的查询戳，不是数据
  const boxes = phys.boxes.map((b) => {
    const { q, ...rest } = b;
    return { ...rest, yaw: Math.atan2(b.s, b.c) };
  });
  const cyls = phys.cyls.map((c) => {
    const { q, ...rest } = c;
    return rest;
  });
  const extra = new Set();
  for (const b of boxes) for (const k of Object.keys(b)) extra.add(k);
  const surfaces = [...new Set([...boxes, ...cyls].map((o) => o.surface))].sort();
  const plan = {};
  for (const k of PLAN_KEYS) plan[k] = PLAN[k];
  const out = {
    version: 1,
    units: 'three.js：米，x 东，y 上，z 南；偏航 0 朝北（-z），正值左转',
    hash: physHash(phys),
    groundSurface: 'asphalt',
    spawn: { x: SPAWN.x, y: SPAWN.y || 0, z: SPAWN.z, yaw: SPAWN.yaw || 0 },
    spawns: level.spawns,
    bounds: BOUNDS,
    plan,
    surfaces,
    boxes,
    cyls,
  };
  await save('data/collision.json', JSON.stringify(out));
  const summary = {
    boxes: boxes.length, cyls: cyls.length, playerOnly: boxes.filter((b) => b.playerOnly).length,
    boxFields: [...extra], surfaces, hash: out.hash, spawns: out.spawns.length,
  };
  window.__export = summary;
  log('完成', JSON.stringify(summary));
}

run().catch((e) => {
  window.__export = { error: String(e?.stack || e) };
  log('失败', String(e?.stack || e));
});
