// 模型导出页（export_ue_models.js）的材质上下文：把网页版的材质登记成 materials.json 的一项（格式同场景导出），
// 贴图按名字登记。网页版里自己写着色器或不是标准材质的，换成等价的标准材质描述，并在 note 里写明差在哪。
import * as THREE from 'three';
import { namedTextures, textureRegistry, materialDescriber } from './export_ue_common.js';
import { PRESETS } from '../src/world/timeofday_presets.js';

const KNOWN = new Set(['wpos', 'wet', 'paint', 'paintD', 'floorset', 'ground']);
const SLOTS = ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'alphaMap', 'emissiveMap'];

export function makeMaterialContext(mats, gear) {
  const texNames = namedTextures(mats);
  const { texRef, textures } = textureRegistry(texNames);
  const describe = materialDescriber({ mats, texRef, pre: PRESETS.afternoon, known: KNOWN });
  const done = new Map();        // three 材质 → 描述
  const list = [];               // 描述，按登记顺序
  const wanted = new Map();      // three 材质 → 希望叫的名字
  const shims = new Map();       // 非标准材质 → 等价的标准材质
  const used = new Set();

  for (const [k, m] of Object.entries(gear)) if (m?.isMaterial) wanted.set(m, `gear_${k}`);
  for (const k of ['steelDark', 'plasticBlack', 'glassDark', 'galv', 'concrete']) if (mats[k]) wanted.set(mats[k], k);

  const uniq = (hint) => {
    const base = hint.replace(/[^A-Za-z0-9_]/g, '_');
    let id = base, i = 1;
    while (used.has(id)) id = `${base}_${i++}`;
    used.add(id);
    return id;
  };

  // MeshBasicMaterial 这类：只取颜色、贴图、透明度
  const standardOf = (m) => {
    if (m.isMeshStandardMaterial) return m;
    if (!shims.has(m)) {
      const s = new THREE.MeshStandardMaterial({
        color: m.color, map: m.map, transparent: m.transparent, opacity: m.opacity, side: m.side, roughness: 1, metalness: 0,
      });
      shims.set(m, s);
    }
    return shims.get(m);
  };

  function finish(m, id, note) {
    for (const slot of SLOTS) if (m[slot]?.isTexture && !texNames.has(m[slot])) texNames.set(m[slot], `${id}_${slot}`);
    const d = describe(m, id);
    d.tex.emissive = texRef(m.emissiveMap);
    if (d.unknownPatches.length) note = `${note ? `${note}；` : ''}网页版着色器补丁 ${d.unknownPatches.join('、')} 没有对应，按普通材质导出`;
    if (note) d.note = note;
    list.push(d);
    return d;
  }

  // 没有现成名字的材质按用途起名：<前缀>_<paint | decal | glass | glow | tex | mat>
  const roleOf = (m) => {
    if ((m.userData.patches || []).some((p) => p.key === 'paint' || p.key === 'paintD')) return 'paint';
    if (m.transparent && m.map) return 'decal';
    if (m.transparent) return 'glass';
    if (!m.map && m.emissiveIntensity > 0 && m.emissive?.getHex()) return 'glow';
    return m.map ? 'tex' : 'mat';
  };

  const api = {
    textures, list, texRef,
    // 网页版材质 → 材质 id（第一次见到时登记）。prefix：没有现成名字时的名字前缀，exact = true 时就用 prefix 当名字
    id(m, prefix = 'mat', note = null, exact = false) {
      if (!done.has(m)) done.set(m, finish(standardOf(m), uniq(wanted.get(m) || (exact ? prefix : `${prefix}_${roleOf(standardOf(m))}`)), note || (m.isMeshStandardMaterial ? null : `网页版是 ${m.type}（不受光），按标准材质导出`)));
      return done.get(m).id;
    },
    // 合成材质：id 固定，props 是 MeshStandardMaterial 的参数；patches 里写 'wet' 表示和网页版一样吃雨后潮湿
    synth(id, props, { note = null, wet = false } = {}) {
      if (used.has(id)) return id;
      used.add(id);
      const m = new THREE.MeshStandardMaterial(props);
      if (wet) m.userData.patches = [{ key: 'wet' }];
      finish(m, id, note);
      return id;
    },
    desc: (id) => list.find((d) => d.id === id),
  };
  return api;
}
