// 把出生场景（出生点看得到的整张图：堆场、各分区、远景、地面）导出给 UE5 验证工程（~/workspace/lab/dock-zero-ue5）。
// 起 .claude/launch.json 的 export-ue（5186 端口），打开 /dev/export_ue.html，页面自己跑完，结果摘要在 window.__export。
// 产物写到 dev/out/ue/：
//   scene.glb       只有几何（位置、法线、UV），材质槽名就是 materials.json 里的 id
//   materials.json  每个材质的种类（paint、floor、ground……）、参数和用到的贴图
//   scene.json      出生点、时段参数（太阳、天空、雾、曝光），以及没导出的网格
//   tex/*.png       贴图。PNG 第一行对应 v = 0（和 UV 原样配对，UE 里不用再翻）
// 坐标一律是 three.js 的：米，y 向上，x 向东，z 向南。换轴在 UE 那边做
import * as THREE from 'three';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { mergeGeometries, mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { TexGen } from '../src/gfx/texgen.js';
import { Materials } from '../src/gfx/materials.js';
import { Sky } from '../src/gfx/sky.js';
import { buildLevel, SPAWN } from '../src/world/level.js';
import { PRESETS } from '../src/world/timeofday_presets.js';
import { GROUND_SIZE, PAINT } from '../src/world/ground.js';
import { MAP } from '../src/world/plan.js';
import { makeLog, save, textureRegistry, namedTextures, materialDescriber, toJSON, saveTextures } from './export_ue_common.js';

// 出生点看得到楼顶招牌、城市天际线、办公楼和街道门面，所以分区全建
const ZONES = ['warehouse', 'office', 'rooftop', 'street'];
const TIME = 'afternoon';    // 游戏默认时段
const EYE = 1.64;            // 站姿眼高（player.js）
const FOV_Y = 72;            // 游戏相机的竖直视角（main.js）
// 合批出来的网格一个材质横跨整张图，图内按 16 米见方切开：UE 的剔除、距离场和 Lumen 都按网格算，太大就太粗。
// 图外的远景（城市、岸桥、海边的箱垛）三角形很少，切开只会多出几千个碎块，每个材质并成一块
const CELL = 16;
const KNOWN = new Set(['wpos', 'wet', 'paint', 'paintD', 'floorset', 'ground']);

const log = makeLog(document.getElementById('status'));

// 三角形按质心落在哪个格子分组，返回不带索引的几何体（同材质同格子的之后再并成一块）
function splitByCell(geo) {
  const g = geo.index ? geo.toNonIndexed() : geo;
  if (!g.attributes.normal) g.computeVertexNormals();
  if (!g.attributes.uv) g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(g.attributes.position.count * 2), 2));
  const pos = g.attributes.position, buckets = new Map();
  for (let t = 0; t < pos.count / 3; t++) {
    const i = t * 3;
    const cx = (pos.getX(i) + pos.getX(i + 1) + pos.getX(i + 2)) / 3, cz = (pos.getZ(i) + pos.getZ(i + 1) + pos.getZ(i + 2)) / 3;
    const inside = cx > MAP.x0 && cx < MAP.x1 && cz > MAP.z0 && cz < MAP.z1;
    const key = inside ? `x${Math.floor(cx / CELL)}z${Math.floor(cz / CELL)}`.replaceAll('-', 'm') : 'far';
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(t);
  }
  const out = [];
  for (const [cell, tris] of buckets) {
    const part = new THREE.BufferGeometry();
    for (const name of ['position', 'normal', 'uv']) {
      const a = g.attributes[name];
      if (!a) continue;
      const n = a.itemSize, arr = new Float32Array(tris.length * 3 * n);
      tris.forEach((t, k) => arr.set(a.array.subarray(t * 3 * n, (t + 1) * 3 * n), k * 3 * n));
      part.setAttribute(name, new THREE.BufferAttribute(arr, n));
    }
    out.push({ cell, geo: part, tris: tris.length });
  }
  return out;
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
  const scene = new THREE.Scene();
  const level = await buildLevel({ scene, mats, sky, only: ZONES });
  scene.updateMatrixWorld(true);
  log(`场景建好 ${((performance.now() - t0) / 1000).toFixed(1)} 秒`);

  // 贴图命名：能在 mats.tex 里找到的用它的名字，其余按出现顺序编号
  const texNames = namedTextures(mats);
  const ground = level.ground;
  texNames.set(ground.uniforms.tPaint.value, 'groundPaint');
  if (level.atlas.material.map) texNames.set(level.atlas.material.map, 'labels');
  const { texRef, textures } = textureRegistry(texNames);
  const pre = PRESETS[TIME];
  const describe = materialDescriber({
    mats, texRef, pre, known: KNOWN,
    ground: { mesh: ground.mesh, uniforms: ground.uniforms, size: GROUND_SIZE, paintArea: PAINT },
  });

  // 收网格：只要标准材质的普通网格；天空、海面这类自写着色器的跳过并记下来
  // 同一个材质会出现在几个合批网格里（堆场一份、每个分区一份），落在同一格的并成一块，名字才不重
  const materials = new Map(), groups = new Map(), skipped = [];
  scene.traverse((o) => {
    if (!o.isMesh) return;
    const m = o.material, tris = (o.geometry.index ? o.geometry.index.count : o.geometry.attributes.position.count) / 3;
    if (o.isInstancedMesh || Array.isArray(m) || !m.isMeshStandardMaterial || !o.visible) {
      skipped.push({ name: o.name, type: o.isInstancedMesh ? 'instanced' : Array.isArray(m) ? 'multi' : m.type, visible: o.visible, tris });
      return;
    }
    if (!materials.has(m)) materials.set(m, describe(m, `M${String(materials.size).padStart(2, '0')}`));
    const d = materials.get(m);
    const geo = o.geometry.clone().applyMatrix4(o.matrixWorld);
    const parts = d.kind === 'ground' ? [{ cell: 'all', geo, tris }] : splitByCell(geo);
    for (const p of parts) {
      const name = `${d.id}_${d.kind}_${p.cell}`;
      if (!groups.has(name)) groups.set(name, { id: d.id, name, geos: [], tris: 0 });
      const g = groups.get(name);
      g.geos.push(p.geo);
      g.tris += p.tris;
    }
  });
  // 自发光贴图（远景楼的亮窗、街边招牌）放到最后编号：没名字的贴图按出现顺序叫 texN，插在前面会让已有的文件改名
  for (const [m, d] of materials) d.tex.emissive = texRef(m.emissiveMap);
  const pieces = [...groups.values()].map((g) => {
    const merged = g.geos.length === 1 ? g.geos[0] : mergeGeometries(g.geos.map((x) => (x.index ? x.toNonIndexed() : x)), false);
    if (!merged) throw new Error(`合并失败：${g.name}`);
    return { id: g.id, name: g.name, tris: g.tris, geo: merged.index ? merged : mergeVertices(merged, 1e-4) };
  });
  log(`材质 ${materials.size} 个，网格切成 ${pieces.length} 块，跳过 ${skipped.length} 个`);

  // 几何：材质换成只带名字和底色的占位，贴图不进 GLB
  const proxies = new Map();
  const out = new THREE.Scene();
  for (const p of pieces) {
    if (!proxies.has(p.id)) {
      const d = [...materials.values()].find((x) => x.id === p.id);
      proxies.set(p.id, new THREE.MeshStandardMaterial({ name: p.id, color: new THREE.Color().fromArray(d.color) }));
    }
    const mesh = new THREE.Mesh(p.geo, proxies.get(p.id));
    mesh.name = p.name;
    out.add(mesh);
  }
  const glb = await new GLTFExporter().parseAsync(out, { binary: true });
  await save('scene.glb', new Blob([glb]));
  log(`scene.glb ${(glb.byteLength / 1048576).toFixed(1)} MB`);

  const texList = await saveTextures(renderer, textures, 'tex', log);
  log(`贴图 ${texList.length} 张`);

  const json = toJSON;
  await save('materials.json', json({ materials: [...materials.values()], textures: texList }));
  const info = {
    frame: 'three.js：米，y 向上，x 向东，z 向南',
    time: TIME,
    spawn: { x: SPAWN.x, y: 0, z: SPAWN.z, yaw: SPAWN.yaw, eye: EYE, note: 'yaw 0 朝北（-z），正值左转' },
    fovY: FOV_Y,
    preset: pre,
    // box：包围盒 [minX, minY, minZ, maxX, maxY, maxZ]，UE 那边拿它核对导入时怎么换的轴
    meshes: pieces.map((p) => {
      p.geo.computeBoundingBox();
      const b = p.geo.boundingBox;
      return { name: p.name, material: p.id, tris: p.tris, box: [...b.min.toArray(), ...b.max.toArray()].map((v) => +v.toFixed(4)) };
    }),
    skipped,
  };
  await save('scene.json', json(info));
  const tris = pieces.reduce((s, p) => s + p.tris, 0);
  window.__export = { ok: true, materials: materials.size, textures: texList.length, pieces: pieces.length, tris, skipped: skipped.length, seconds: +((performance.now() - t0) / 1000).toFixed(1) };
  log('完成', JSON.stringify(window.__export));
}

run().catch((e) => {
  window.__export = { ok: false, error: String(e?.stack || e) };
  log('出错', String(e?.stack || e));
});
