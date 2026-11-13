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
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import { TexGen } from '../src/gfx/texgen.js';
import { Materials } from '../src/gfx/materials.js';
import { Sky } from '../src/gfx/sky.js';
import { buildLevel, SPAWN } from '../src/world/level.js';
import { PRESETS } from '../src/world/timeofday_presets.js';
import { GROUND_SIZE, PAINT } from '../src/world/ground.js';
import { MAP } from '../src/world/plan.js';

// 出生点看得到楼顶招牌、城市天际线、办公楼和街道门面，所以分区全建
const ZONES = ['warehouse', 'office', 'rooftop', 'street'];
const TIME = 'afternoon';    // 游戏默认时段
const EYE = 1.64;            // 站姿眼高（player.js）
const FOV_Y = 72;            // 游戏相机的竖直视角（main.js）
// 合批出来的网格一个材质横跨整张图，图内按 16 米见方切开：UE 的剔除、距离场和 Lumen 都按网格算，太大就太粗。
// 图外的远景（城市、岸桥、海边的箱垛）三角形很少，切开只会多出几千个碎块，每个材质并成一块
const CELL = 16;
const KNOWN = new Set(['wpos', 'wet', 'paint', 'paintD', 'floorset', 'ground']);

const statusEl = document.getElementById('status');
const log = (...a) => { console.log('[export]', ...a); statusEl.textContent += `${a.join(' ')}\n`; };

async function save(rel, body) {
  const r = await fetch(`/__save?path=${encodeURIComponent(`ue/${rel}`)}`, { method: 'POST', body });
  if (!r.ok) throw new Error(`保存 ${rel} 失败：${r.status}（要用 export-ue 那个开发服务器）`);
}

// ---- PNG 编码：不经过 canvas。canvas 会预乘 alpha，alpha 里存数据的贴图（磨损遮罩、照片混凝土的粗糙度）RGB 会被吃掉
const CRC = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length), dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}
async function encodePNG(w, h, rgba) {
  const stride = w * 4 + 1, raw = new Uint8Array(stride * h);
  for (let y = 0; y < h; y++) raw.set(rgba.subarray(y * w * 4, (y + 1) * w * 4), y * stride + 1);
  const z = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer());
  const ihdr = new Uint8Array(13), dv = new DataView(ihdr.buffer);
  dv.setUint32(0, w);
  dv.setUint32(4, h);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  return new Blob([sig, chunk('IHDR', ihdr), chunk('IDAT', z), chunk('IEND', new Uint8Array(0))], { type: 'image/png' });
}

// 贴图从显卡读回成「第一行 = v 0」的 RGBA。程序化贴图本身就是渲染目标，直接读；
// 其余的（canvas、照片）先按 UV 原样画进一张同尺寸的渲染目标再读：照片传上显卡后解码的图就释放了，
// 而且这样不用管各种来源的 flipY。渲染目标和贴图同色彩空间，sRGB 的写回时硬件再编码回去，字节不变
const blit = new FullScreenQuad(new THREE.ShaderMaterial({
  uniforms: { t: { value: null } },
  vertexShader: 'varying vec2 vUv;\nvoid main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
  fragmentShader: 'uniform sampler2D t;\nvarying vec2 vUv;\nvoid main() { gl_FragColor = texture2D(t, vUv); }',
  depthTest: false,
  depthWrite: false,
}));
// 边长不是 2 的幂的（地面标线 2560）缩到下面一档：UE 不给这种贴图生成 mip，远处会闪
const pow2 = (n) => 2 ** Math.floor(Math.log2(n));
function pixelsOf(renderer, tex) {
  let rt = tex.userData.rt, temp = null;
  const w0 = rt?.width || tex.image?.width || tex.userData.size, h0 = rt?.height || tex.image?.height || tex.userData.size;
  if (!w0 || !h0) return null;
  const w = pow2(w0), h = pow2(h0);
  if (!rt || rt.width !== w || rt.height !== h) {
    rt = temp = new THREE.WebGLRenderTarget(w, h, { depthBuffer: false, colorSpace: tex.colorSpace });
    blit.material.uniforms.t.value = tex;
    renderer.setRenderTarget(rt);
    blit.render(renderer);
    renderer.setRenderTarget(null);
  }
  const buf = new Uint8Array(rt.width * rt.height * 4);
  renderer.readRenderTargetPixels(rt, 0, 0, rt.width, rt.height, buf);
  temp?.dispose();
  return { w: rt.width, h: rt.height, rgba: buf };
}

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
  const texNames = new Map();
  for (const [k, v] of Object.entries(mats.tex)) {
    if (!v) continue;
    if (v.isTexture) { texNames.set(v, k); continue; }
    for (const slot of ['map', 'normalMap', 'ormMap']) if (v[slot]?.isTexture) texNames.set(v[slot], `${k}_${slot}`);
    if (v.floor) {
      texNames.set(v.floor.map, `${k}_floor_map`);
      texNames.set(v.floor.normalMap, `${k}_floor_normalMap`);
    }
  }
  const ground = level.ground;
  texNames.set(ground.uniforms.tPaint.value, 'groundPaint');
  if (level.atlas.material.map) texNames.set(level.atlas.material.map, 'labels');
  const textures = new Map(); // texture → { file, srgb, wrap }
  const texRef = (tex) => {
    if (!tex) return null;
    if (!textures.has(tex)) {
      const name = texNames.get(tex) || `tex${textures.size}`;
      textures.set(tex, {
        file: `${name}.png`, srgb: tex.colorSpace === THREE.SRGBColorSpace,
        wrap: tex.wrapS === THREE.ClampToEdgeWrapping ? 'clamp' : tex.wrapS === THREE.MirroredRepeatWrapping ? 'mirror' : 'repeat',
        // 采样时 UV 先乘 repeat 再加 offset（照片混凝土靠它换算成 3.6 米一张）
        repeat: tex.repeat.toArray(), offset: tex.offset.toArray(),
      });
    }
    return textures.get(tex).file;
  };

  // 材质：种类按着色器补丁的 key 判断；涂装的参数从 mats.cache 的 key 里拆出来
  const cacheKeyOf = new Map([...mats.cache].map(([k, m]) => [m, k]));
  const setOf = (map) => Object.values(mats.tex).find((s) => s && !s.isTexture && s.map === map);
  const pre = PRESETS[TIME];
  const describe = (m, id) => {
    const keys = (m.userData.patches || []).map((p) => p.key);
    const d = {
      id, color: m.color.toArray(), roughness: m.roughness, metalness: m.metalness,
      normalScale: m.normalScale?.x ?? 1, twoSided: m.side === THREE.DoubleSide, opacity: m.opacity,
      emissive: m.emissive.clone().multiplyScalar(m.emissiveIntensity).toArray(),
      wet: keys.includes('wet'), indoor: keys.find((k) => k.startsWith('indoor')) || null,
      tex: { map: texRef(m.map), normal: texRef(m.normalMap), orm: texRef(m.roughnessMap), alpha: texRef(m.alphaMap) },
      unknownPatches: keys.filter((k) => !KNOWN.has(k) && !k.startsWith('indoor')),
    };
    if (m === ground.mesh.material) {
      const u = ground.uniforms, a = mats.tex.asphalt;
      d.kind = 'ground';
      d.ground = {
        macro: texRef(u.tMacro.value), paint: texRef(u.tPaint.value), macroSize: u.uMacroSize.value,
        paintRect: u.uPaintRect.value.toArray(), tile: a.tile || 3, normal: a.normal || 0.75,
        wetness: pre.ground.wetness, puddle: pre.ground.puddle, size: GROUND_SIZE, paintArea: PAINT,
      };
    } else if (keys.includes('paint') || keys.includes('paintD')) {
      const [, wear, dirt, rough] = (cacheKeyOf.get(m) || '').split('|');
      d.kind = 'paint';
      d.paint = { wear: +wear, dirt: +dirt, rough: +rough, detail: keys.includes('paintD') ? texRef(mats.tex.paintDetail) : null };
    } else if (keys.includes('floorset')) {
      const f = setOf(m.map).floor;
      d.kind = 'floor';
      d.floor = { map: texRef(f.map), normal: texRef(f.normalMap), uv: f.uv };
    } else if (!m.map && m.emissiveIntensity > 0 && m.emissive.getHex() !== 0) d.kind = 'emissive';
    else if (m.transparent && m.map) d.kind = 'decal';
    else if (m.alphaHash || m.alphaTest > 0) d.kind = 'masked';
    else if (m.transparent) d.kind = 'glass';
    else d.kind = 'standard';
    return d;
  };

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

  const texList = [];
  for (const [tex, info] of textures) {
    const px = pixelsOf(renderer, tex);
    if (!px) { log(`贴图读不出来，跳过：${info.file}`); continue; }
    await save(`tex/${info.file}`, await encodePNG(px.w, px.h, px.rgba));
    texList.push({ ...info, w: px.w, h: px.h });
  }
  log(`贴图 ${texList.length} 张`);

  const json = (v) => JSON.stringify(v, (k, x) => (x?.isVector3 || x?.isVector4 || x?.isColor ? x.toArray() : x), 2);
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
