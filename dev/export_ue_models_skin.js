// 蒙皮模型：第一人称手臂（左右各一）、武装人员（三种外观）。
// 导出的 GLB 是带骨骼的单个 SkinnedMesh，骨骼名和绑定姿势同网页版；顶点按材质分组，每组一个材质槽（槽名 = materials.json 的 id）。
import * as THREE from 'three';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { localTRS, boxOf } from './export_ue_common.js';
import { buildArm } from '../src/weapons/hands.js';
import { FINGERS, POSES, HOLDS, PALM_AT } from '../src/weapons/hands_poses.js';
import { buildSoldierAsset, VARIANTS } from '../src/enemies/soldier_mesh.js';
import { BONES, createBones, WEAPON_BIND, GRIP_HOLE, LEN, SHOULDER, HIP, ANKLE_H, FOOT } from '../src/enemies/soldier_skeleton.js';
import { VOLUMES } from '../src/enemies/soldier_hit.js';
import { GUN } from '../src/enemies/soldier_gun.js';
import { SOLDIER } from '../src/enemies/soldier_rig.js';

// parts = [{ geo, mat, bone?, indices? }]：
//   geo 带 skinIndex/skinWeight 就用它的，否则整块跟 bone 这根骨；indices 给了就只用这些顶点索引（不给用 geo 自己的索引）。
//   共用同一份顶点缓冲（同一个 position 属性对象）的只收一次。remap 把网页版的骨索引换成新骨架里的
// 返回 { geo, mats }：一个 BufferGeometry，每种材质一个分组，mats 是分组顺序的材质 id
export function combineSkinned(parts, remap = (i) => i) {
  const pos = [], nor = [], uv = [], sIdx = [], sW = [], base = new Map(), byMat = new Map();
  let count = 0;
  for (const p of parts) {
    const g = p.geo, P = g.attributes.position;
    let b = base.get(P);
    if (b === undefined) {
      b = count;
      base.set(P, b);
      if (!g.attributes.normal) g.computeVertexNormals();
      const N = g.attributes.normal, U = g.attributes.uv, I = g.attributes.skinIndex, W = g.attributes.skinWeight;
      for (let i = 0; i < P.count; i++) {
        pos.push(P.getX(i), P.getY(i), P.getZ(i));
        nor.push(N.getX(i), N.getY(i), N.getZ(i));
        uv.push(U ? U.getX(i) : 0, U ? U.getY(i) : 0);
        if (I) for (let k = 0; k < 4; k++) { sIdx.push(W.getComponent(i, k) > 0 ? remap(I.getComponent(i, k)) : 0); sW.push(W.getComponent(i, k)); }
        else sIdx.push(p.bone, 0, 0, 0), sW.push(1, 0, 0, 0);
      }
      count += P.count;
    }
    const src = p.indices || (g.index ? g.index.array : null);
    if (!byMat.has(p.mat)) byMat.set(p.mat, []);
    const list = byMat.get(p.mat);
    if (src) for (let i = 0; i < src.length; i++) list.push(src[i] + b);
    else for (let i = 0; i < P.count; i++) list.push(i + b);
  }
  const geo = new THREE.BufferGeometry(), index = [], mats = [];
  for (const [mat, list] of byMat) {
    geo.addGroup(index.length, list.length, mats.length);
    mats.push(mat);
    for (const v of list) index.push(v);
  }
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(sIdx, 4));
  geo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(sW, 4));
  geo.setIndex(new THREE.BufferAttribute(new Uint32Array(index), 1));
  return { geo, mats };
}

// 一个带骨骼的 GLB：rootNode 是骨架的根（下面挂着所有关节），joints 是关节顺序（和 skinIndex 对应）
async function skinnedGLB(rootNode, joints, { geo, mats }, name) {
  const scene = new THREE.Scene();
  scene.add(rootNode);
  scene.updateMatrixWorld(true);
  const proxies = new Map();
  const mesh = new THREE.SkinnedMesh(geo, mats.map((id) => {
    if (!proxies.has(id)) proxies.set(id, new THREE.MeshStandardMaterial({ name: id }));
    return proxies.get(id);
  }));
  mesh.name = name;
  scene.add(mesh);
  mesh.bind(new THREE.Skeleton(joints), new THREE.Matrix4());
  return new Blob([await new GLTFExporter().parseAsync(scene, { binary: true, trs: true })]);
}

const nodeRec = (o, parent) => ({ name: o.name, parent, ...localTRS(o) });
const FINGER_NAMES = ['thumb', 'index', 'middle', 'ring', 'pinky'];

// 手臂：骨架 arm（根，对应 buildArm 返回的 root）→ hand（0 号骨）→ 五指各三节；arm → forearm（前臂袖子、腕带、手表跟着它转）
// 手套是真蒙皮，前臂网格整块绑在 forearm 骨上
export async function armModel(ctx, side) {
  const arm = buildArm(ctx.gear, side), { root, hand, forearm, anchors } = arm;
  const name = `arm${side}`, chains = root.userData.rig.chains;
  root.name = 'arm';
  hand.name = 'hand';
  forearm.name = 'forearm';
  chains.forEach((c, f) => c.forEach((b, k) => { b.name = `${FINGER_NAMES[f]}_${k + 1}`; }));
  // 取出网格再拆掉：手套的三块蒙皮网格，前臂的刚体网格
  const parts = [];
  for (const m of [...hand.children].filter((o) => o.isSkinnedMesh)) {
    parts.push({ geo: m.geometry, mat: ctx.mat.id(m.material, name) });
    hand.remove(m);
  }
  const FOREARM = 17; // 新骨架里 forearm 的下标（arm 0、hand 1、五指 2 到 16、forearm 17）
  for (const m of [...forearm.children].filter((o) => o.isMesh)) {
    const g = m.geometry.index ? m.geometry.toNonIndexed() : m.geometry;
    parts.push({ geo: g, mat: ctx.mat.id(m.material, name), bone: FOREARM });
    forearm.remove(m);
  }
  // 锚点不进骨架，位置和朝向写进 JSON，UE 里按插槽用
  const sockets = {
    palm: { parent: 'hand', ...localTRS(anchors.palm), web: 'arm.anchors.palm' },
    indexTip: { parent: 'index_3', ...localTRS(anchors.indexTip), web: 'arm.anchors.indexTip' },
  };
  anchors.palm.parent.remove(anchors.palm);
  anchors.indexTip.parent.remove(anchors.indexTip);

  const joints = [root, hand, ...chains.flat(), forearm];
  const built = combineSkinned(parts, (i) => i + 1);
  const bones = joints.map((j, i) => ({ index: i, ...nodeRec(j, j.parent && joints.includes(j.parent) ? j.parent.name : null) }));
  const tris = built.geo.index.count / 3;
  built.geo.computeBoundingBox();
  const glb = await skinnedGLB(root, joints, built, name);
  const sx = side === 'L' ? -1 : 1;
  return {
    name, glbs: { [`${name}.glb`]: glb },
    json: {
      model: name, kind: 'skinned', glb: `${name}.glb`, mesh: name, tris, materials: built.mats, box: boxOf(built.geo), bones, sockets,
      extra: {
        side, note: '右手中立位：腕在原点，四指朝 -Z，掌心朝 -Y，拇指在 -X；左手是沿 X 的镜像，层级里没有负缩放。arm 是 buildArm 的 root（视图模型整体摆它），'
          + 'forearm 的四元数就是网页版的 arm.forearm.quaternion（腕弯），hand 是 0 号骨，手指骨名 <指>_<节>（thumb、index、middle、ring、pinky，节 1 到 3）。',
        fingers: FINGERS, poses: POSES, holds: HOLDS, palmAt: PALM_AT, side_sign: sx,
        applyPose: '对手指 f：cur = [掌指屈, 近节屈, 远节屈, 外展, 自转]（POSES[pose][f]，朝掌心卷为正）。'
          + `<指>_1.quaternion = rest[f] × Euler(-cur[0], cur[3]·sx, cur[4]·sx, 'YXZ')，rest[f] = Euler(F.rest[0], F.rest[1]·sx, F.rest[2]·sx, 'YXZ')；`
          + '<指>_2.rotation.x = -cur[1]；<指>_3.rotation.x = -cur[2]。sx 右手 +1、左手 -1。setPose(name, t) 是每个数从当前值朝目标走 t 的比例。',
      },
    },
  };
}

// 武装人员：三种外观共用一套骨架。每个外观一个 GLB（soldier_v0..2.glb），顶点按「材质种类 + 顶点色 + 表面参数」分组，
// 每组一个材质槽（网页版是 soft、hard 两种材质靠顶点色和 aSurf 区分，UE 的母材质没有顶点色，所以拆成实色材质）
const round = (v) => Math.round(v * 1e4) / 1e4;
export async function soldierModel(ctx) {
  const asset = buildSoldierAsset(ctx.mats), { fabric, polymer } = ctx.mats.tex;
  const glbs = {}, variants = [], combos = new Map(), dead = {};
  // 骨架：多一根 root（原点），pelvis 和 weapon 挂在它下面。UE 的骨架只能有一个根
  const rootBone = new THREE.Bone();
  rootBone.name = 'root';
  const bones = createBones();
  bones.forEach((b, i) => { if (BONES[i].parent < 0) rootBone.add(b); });
  const joints = [rootBone, ...bones];

  const comboMat = (mat, c, s) => {
    const key = `${mat}|${c.map(round).join(',')}|${s.map(round).join(',')}`;
    if (combos.has(key)) return combos.get(key);
    const hex = new THREE.Color(c[0], c[1], c[2]).getHexString();
    const [rough, metal, glow, w] = s, id = `sol_${mat}_${hex}_${combos.size}`;
    const color = new THREE.Color(c[0], c[1], c[2]);
    const props = mat === 'soft'
      ? { color: color.clone().multiplyScalar(1.47), map: fabric.map, normalMap: fabric.normalMap, roughness: rough, metalness: 0 }
      : { color, normalMap: polymer.normalMap, roughness: rough, metalness: metal };
    if (glow > 0) { props.emissive = color.clone(); props.emissiveIntensity = glow; }
    const note = mat === 'soft'
      ? `网页版 soft：顶点色 × 平纹贴图 × 1.47，迷彩强度 ${round(w)}（迷彩贴图叠明暗，这里没有）`
      : `网页版 hard：顶点色，法线强度 ${round(w)}`;
    ctx.mat.synth(id, props, { note, wet: true });
    if (mat === 'hard') ctx.mat.desc(id).normalScale = w;
    else ctx.mat.desc(id).normalScale = 0.7;
    if (glow > 0) {
      // 尸体：同一份材质，自发光关掉（网页版 soldierGlow = 0）
      const did = `${id}_dead`;
      ctx.mat.synth(did, { ...props, emissive: 0x000000, emissiveIntensity: 0 }, { note: '尸体用：没有自发光', wet: true });
      ctx.mat.desc(did).normalScale = ctx.mat.desc(id).normalScale;
      dead[id] = did;
    }
    combos.set(key, id);
    return id;
  };

  for (let v = 0; v < asset.variants.length; v++) {
    const variant = asset.variants[v], parts = [], perVariant = new Map();
    for (const mat of ['soft', 'hard']) {
      const g = variant[mat], C = g.attributes.color, S = g.attributes.aSurf, idx = g.index.array;
      for (let t = 0; t < idx.length; t += 3) {
        const i = idx[t];
        const id = comboMat(mat, [C.getX(i), C.getY(i), C.getZ(i)], [S.getX(i), S.getY(i), S.getZ(i), S.getW(i)]);
        if (!perVariant.has(id)) perVariant.set(id, { geo: g, mat: id, indices: [] });
        perVariant.get(id).indices.push(idx[t], idx[t + 1], idx[t + 2]);
      }
    }
    parts.push(...perVariant.values());
    const built = combineSkinned(parts, (i) => i + 1);
    built.geo.computeBoundingBox();
    const name = `soldier_v${v}`;
    // 每个外观一份骨架（场景里同一个节点不能挂两次）
    const rb = rootBone.clone(true);
    const jv = [];
    rb.traverse((o) => { jv.push(o); });
    const order = ['root', ...BONES.map((b) => b.name)];
    jv.sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name));
    glbs[`${name}.glb`] = await skinnedGLB(rb, jv, built, name);
    variants.push({
      index: v, name: VARIANTS[v].name, head: VARIANTS[v].head, pack: VARIANTS[v].pack, glb: `${name}.glb`, mesh: name,
      tris: built.geo.index.count / 3, materials: built.mats, box: boxOf(built.geo),
    });
  }
  const worldPos = [[0, 0, 0], ...BONES.map((b) => b.pos)];
  return {
    name: 'soldier', glbs,
    json: {
      model: 'soldier', kind: 'skinned', variants,
      bones: joints.map((j, i) => ({
        index: i, ...nodeRec(j, j.parent ? j.parent.name : null), bindPos: worldPos[i],
      })),
      hitVolumes: VOLUMES.map((v, i) => ({
        index: i, part: v.part, bone: BONES[v.bone].name, radius: v.r, leg: v.leg, a: v.a.toArray(), b: v.b.toArray(),
        note: i === 0 ? 'a、b 是骨局部空间的端点（绑定姿势下模型坐标减去骨的绑定位置）；a = b 是球，否则是胶囊。求交取最近，part 倍率见 spec 3.1.3' : undefined,
      })),
      dead: { glowOff: dead, note: '尸体：把这些材质换成对应的 _dead，led 骨缩放设 0（头盔信号灯灭）' },
      attachments: {
        eye: { bone: 'head', offset: [0, 0.065, -0.088], web: 'soldier_rig.js EYE' },
        chest: { bone: 'spine2', offset: [0, 0.09, -0.03], web: 'soldier_rig.js CHEST' },
        weaponBind: WEAPON_BIND, gripHole: GRIP_HOLE, gun: GUN,
      },
      dims: { ...SOLDIER, LEN, SHOULDER, HIP, ankleH: ANKLE_H, foot: FOOT },
      extra: {
        note: '骨架绑定姿势：直立，双臂垂在体侧，所有骨的轴都和模型轴平行（面朝 -Z，+X 是角色自己的右手边，原点在两脚之间的地面），逆绑定矩阵只是平移。'
          + 'root 是为 UE 加的（网页版里是 SoldierRig.root 这个 Group，pelvis 和 weapon 挂在它下面）。weapon 骨在绑定姿势下的位置 = weaponBind，'
          + '枪的几何整个绑在 weapon 骨上。外观 = variants[i]：头盔（0）、软帽 + 背包（1）、头盔 + 背包（2）。',
      },
    },
  };
}
