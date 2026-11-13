// 给 UE5 的几个导出页（export_ue.html 场景、export_ue_models.html 模型）共用的部分：
// 存文件、PNG 编码、贴图从显卡读回、贴图登记、材质描述、JSON 输出。
// 场景导出的输出要逐字节不变：这里的函数改了，先在 export_ue.html 上对一遍 dev/out/ue/ 的 md5
import * as THREE from 'three';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { mergeGeometries, mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';

export function makeLog(el, tag = '[export]') {
  return (...a) => { console.log(tag, ...a); el.textContent += `${a.join(' ')}\n`; };
}

// 写到 dev/out/ue/<rel>（vite.export.config.js 的 /__save）
export async function save(rel, body) {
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
export async function encodePNG(w, h, rgba) {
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
// 边长不是 2 的幂的（地面标线 2560）缩到下面一档：UE 不给这种贴图生成 mip，远处会闪。
// up = true 时放大到上面一档（模型的贴花图集，缩小会糊掉小字）
const pow2 = (n, up) => 2 ** (up ? Math.ceil(Math.log2(n)) : Math.floor(Math.log2(n)));
export function pixelsOf(renderer, tex, up = false) {
  let rt = tex.userData.rt, temp = null;
  const w0 = rt?.width || tex.image?.width || tex.userData.size, h0 = rt?.height || tex.image?.height || tex.userData.size;
  if (!w0 || !h0) return null;
  const w = pow2(w0, up), h = pow2(h0, up);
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

// 贴图登记：texNames 里有名字的用它，其余按出现顺序叫 texN。texRef(tex) 返回文件名，textures 是 tex → { file, srgb, wrap, repeat, offset }
export function textureRegistry(texNames) {
  const textures = new Map();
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
  return { texRef, textures };
}

// mats.tex 里的贴图按名字登记：单张的用键名，PBR 三件套是 <键>_map / _normalMap / _ormMap
export function namedTextures(mats, texNames = new Map()) {
  for (const [k, v] of Object.entries(mats.tex)) {
    if (!v) continue;
    if (v.isTexture) { texNames.set(v, k); continue; }
    for (const slot of ['map', 'normalMap', 'ormMap']) if (v[slot]?.isTexture) texNames.set(v[slot], `${k}_${slot}`);
    if (v.floor) {
      texNames.set(v.floor.map, `${k}_floor_map`);
      texNames.set(v.floor.normalMap, `${k}_floor_normalMap`);
    }
  }
  return texNames;
}

// 材质描述（materials.json 的一项）：种类按着色器补丁的 key 判断；涂装的参数从 mats.cache 的 key 里拆出来。
// ground 是关卡的地面（场景导出才有），pre 是时段预设，known 是认得的补丁 key
export function materialDescriber({ mats, texRef, pre, known, ground = null }) {
  const cacheKeyOf = new Map([...mats.cache].map(([k, m]) => [m, k]));
  const keyOf = (m) => {
    if (!cacheKeyOf.has(m)) for (const [k, x] of mats.cache) cacheKeyOf.set(x, k);
    return cacheKeyOf.get(m);
  };
  const setOf = (map) => Object.values(mats.tex).find((s) => s && !s.isTexture && s.map === map);
  return (m, id) => {
    const keys = (m.userData.patches || []).map((p) => p.key);
    const d = {
      id, color: m.color.toArray(), roughness: m.roughness, metalness: m.metalness,
      normalScale: m.normalScale?.x ?? 1, twoSided: m.side === THREE.DoubleSide, opacity: m.opacity,
      emissive: m.emissive.clone().multiplyScalar(m.emissiveIntensity).toArray(),
      wet: keys.includes('wet'), indoor: keys.find((k) => k.startsWith('indoor')) || null,
      tex: { map: texRef(m.map), normal: texRef(m.normalMap), orm: texRef(m.roughnessMap), alpha: texRef(m.alphaMap) },
      unknownPatches: keys.filter((k) => !known.has(k) && !k.startsWith('indoor')),
    };
    if (ground && m === ground.mesh.material) {
      const u = ground.uniforms, a = mats.tex.asphalt;
      d.kind = 'ground';
      d.ground = {
        macro: texRef(u.tMacro.value), paint: texRef(u.tPaint.value), macroSize: u.uMacroSize.value,
        paintRect: u.uPaintRect.value.toArray(), tile: a.tile || 3, normal: a.normal || 0.75,
        wetness: pre.ground.wetness, puddle: pre.ground.puddle, size: ground.size, paintArea: ground.paintArea,
      };
    } else if (keys.includes('paint') || keys.includes('paintD')) {
      const [, wear, dirt, rough] = (keyOf(m) || '').split('|');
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
}

// 写 JSON：Vector3、Vector4、Color 都按数组写
export const toJSON = (v) => JSON.stringify(v, (k, x) => (x?.isVector3 || x?.isVector4 || x?.isColor ? x.toArray() : x), 2);

// 把登记过的贴图读回、编码、存到 <dir>/<file>，返回 materials.json 的 textures 列表
export async function saveTextures(renderer, textures, dir, log, up = false) {
  const texList = [];
  for (const [tex, info] of textures) {
    const px = pixelsOf(renderer, tex, up);
    if (!px) { log(`贴图读不出来，跳过：${info.file}`); continue; }
    await save(`${dir}/${info.file}`, await encodePNG(px.w, px.h, px.rgba));
    texList.push({ ...info, w: px.w, h: px.h });
  }
  return texList;
}

// ---- 模型导出（export_ue_models.js）用：节点树、网格烘焙

const _rel = new THREE.Matrix4(), _p = new THREE.Vector3(), _q = new THREE.Quaternion(), _s = new THREE.Vector3();
const r6 = (v) => Math.round(v * 1e6) / 1e6;
// 局部变换：位置（米）、四元数 [x, y, z, w]、缩放，都是 three.js 的
export function localTRS(o) {
  return { pos: o.position.toArray().map(r6), quat: o.quaternion.toArray().map(r6), scale: o.scale.toArray().map(r6) };
}

// 网格的一段几何（只取 drawRange 那段），只留 keep 里的属性，乘上 rel（网格 → 所属节点）
export function bakePart(mesh, rel, keep = ['position', 'normal', 'uv']) {
  const src = mesh.geometry.index ? mesh.geometry.toNonIndexed() : mesh.geometry;
  const total = src.attributes.position.count, dr = mesh.geometry.drawRange;
  const start = Math.min(dr.start, total), end = Math.min(total, start + dr.count);
  const g = new THREE.BufferGeometry();
  for (const name of keep) {
    const a = src.attributes[name];
    if (!a) continue;
    const n = a.itemSize, arr = new Float32Array((end - start) * n);
    for (let i = start; i < end; i++) for (let k = 0; k < n; k++) arr[(i - start) * n + k] = a.getComponent(i, k);
    g.setAttribute(name, new THREE.BufferAttribute(arr, n));
  }
  if (!g.attributes.normal) g.computeVertexNormals();
  if (!g.attributes.uv && keep.includes('uv')) g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array((end - start) * 2), 2));
  g.applyMatrix4(rel);
  if (rel.determinant() < 0) {
    for (const a of Object.values(g.attributes)) {
      for (let i = 0; i + 2 < a.count; i += 3) for (let k = 0; k < a.itemSize; k++) {
        const t = a.array[(i + 1) * a.itemSize + k];
        a.array[(i + 1) * a.itemSize + k] = a.array[(i + 2) * a.itemSize + k];
        a.array[(i + 2) * a.itemSize + k] = t;
      }
    }
  }
  return g;
}

// parts = [{ geo, mat }]（不带索引）→ 一个带材质分组的几何体，mats 是分组顺序的材质 id。只留 keep 里的属性。
// 每种材质先各自焊接顶点再接起来：mergeVertices 会丢掉分组，所以不能在接起来以后焊
export function mergeByMaterial(parts, keep = ['position', 'normal', 'uv']) {
  const order = [], lists = new Map();
  for (const p of parts) {
    for (const name of Object.keys(p.geo.attributes)) if (!keep.includes(name)) p.geo.deleteAttribute(name);
    if (!lists.has(p.mat)) { lists.set(p.mat, []); order.push(p.mat); }
    lists.get(p.mat).push(p.geo);
  }
  const perMat = order.map((m) => {
    const l = lists.get(m);
    return mergeVertices(l.length > 1 ? mergeGeometries(l, false) : l[0], 1e-6);
  });
  const geo = perMat.length > 1 ? mergeGeometries(perMat, true) : perMat[0];
  if (perMat.length === 1) geo.addGroup(0, geo.index.count, 0);
  return { geo, mats: order, tris: geo.index.count / 3 };
}

// 不带索引的几何体按每个三角形的键拆开：keyOf(geo, 第一个顶点的下标) → 键。返回 Map<键, 不带索引的几何体>
export function splitTris(geo, keyOf) {
  const g = geo.index ? geo.toNonIndexed() : geo, buckets = new Map();
  for (let t = 0; t < g.attributes.position.count / 3; t++) {
    const k = keyOf(g, t * 3);
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k).push(t);
  }
  const out = new Map();
  for (const [k, tris] of buckets) {
    const part = new THREE.BufferGeometry();
    for (const [name, a] of Object.entries(g.attributes)) {
      const n = a.itemSize, arr = new Float32Array(tris.length * 3 * n);
      tris.forEach((t, j) => arr.set(a.array.subarray(t * 3 * n, (t + 1) * 3 * n), j * 3 * n));
      part.setAttribute(name, new THREE.BufferAttribute(arr, n));
    }
    out.set(k, part);
  }
  return out;
}

// 刚体模型的节点树。网格（没有子节点、不在 named 里的）按所属节点和 tagOf 分组，同组的并成一个网格，顶点在节点的局部空间。
// named：Object3D → { name, web }，代码里单独引用的对象（网格也算节点）。
// matId(material, mesh, geo) → [{ geo, mat: 材质 id }]：一般原样返回一份，按顶点色、aPaint 分材质的在这里拆开
// 返回 { nodes, meshes }：meshes = [{ name, node, tag, geo, mats, tris }]
export function rigidTree(model, root, { named = new Map(), tagOf = () => null, matId, skip = () => false }) {
  root.updateMatrixWorld(true);
  const nodes = [], meshes = [], used = new Set(), groups = new Map();
  const uniq = (n) => { let k = n, i = 1; while (used.has(k)) k = `${n}_${i++}`; used.add(k); return k; };
  const walk = (o, parent, idx) => {
    if (skip(o)) return;
    const own = named.get(o);
    if (o.isMesh && !o.children.length && !own && parent) {
      const key = `${parent.name}|${tagOf(o) ?? ''}`;
      if (!groups.has(key)) groups.set(key, { node: parent, tag: tagOf(o), list: [] });
      groups.get(key).list.push(o);
      return;
    }
    const name = uniq(own?.name || o.name || (parent ? `${parent.name}_${idx}` : model));
    const rec = { name, parent: parent?.name ?? null, web: own?.web || (o.name ? `getObjectByName('${o.name}')` : null),
      type: o.isBone ? 'bone' : o.isMesh ? 'mesh' : o.type, ...localTRS(o), visible: o.visible, meshes: [], obj: o };
    nodes.push(rec);
    if (o.isMesh) {
      const key = `${name}|self`;
      groups.set(key, { node: rec, tag: tagOf(o), list: [o], self: true });
    }
    o.children.forEach((c, i) => walk(c, rec, i));
  };
  walk(root, null, 0);
  for (const g of groups.values()) {
    const inv = new THREE.Matrix4().copy(g.node.obj.matrixWorld).invert();
    const parts = [];
    const keep = ['position', 'normal', 'uv', 'color', 'aPaint'];
    for (const mesh of g.list) {
      const rel = g.self ? new THREE.Matrix4() : _rel.multiplyMatrices(inv, mesh.matrixWorld).clone();
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      if (mats.length === 1) { parts.push(...matId(mats[0], mesh, bakePart(mesh, rel, keep))); continue; }
      for (const grp of mesh.geometry.groups) {
        const sub = mesh.clone();
        sub.geometry = mesh.geometry.clone();
        sub.geometry.setDrawRange(grp.start, grp.count);
        parts.push(...matId(mats[grp.materialIndex], mesh, bakePart(sub, rel, keep)));
      }
    }
    if (!parts.length) continue;
    const m = mergeByMaterial(parts);
    const name = `${g.node.name === model ? model : `${model}_${g.node.name}`}${g.tag ? `_${g.tag}` : ''}`.replace(/[^A-Za-z0-9_]/g, '_');
    meshes.push({ name, node: g.node.name, tag: g.tag, ...m });
    g.node.meshes.push({ mesh: name, tag: g.tag, materials: m.mats, tris: m.tris });
  }
  for (const n of nodes) delete n.obj;
  return { nodes, meshes };
}

export async function glbOf(scene) {
  return new Blob([await new GLTFExporter().parseAsync(scene, { binary: true })]);
}

// 几何体的包围盒 [minX, minY, minZ, maxX, maxY, maxZ]（UE 那边拿它核对换轴）
export function boxOf(geo) {
  geo.computeBoundingBox();
  const b = geo.boundingBox;
  return [...b.min.toArray(), ...b.max.toArray()].map((v) => +v.toFixed(5));
}
