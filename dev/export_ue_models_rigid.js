// 刚体分件的模型：步枪、掉落弹匣、弹壳、爪刀、烟雾罐、无人机、靶子。
// 每个函数收导出上下文 ctx（材质 ctx.mat、网页版 gear、mats），返回 { name, nodes, meshes, extra }，
// 由 export_ue_models.js 写 GLB 和 JSON。节点名和网页版代码里的名字一致，web 字段写网页版里怎么拿到它。
import * as THREE from 'three';
import { rigidTree, splitTris } from './export_ue_common.js';
import { buildRifle } from '../src/weapons/rifle_model.js';
import { EYE_RELIEF, OPTIC } from '../src/weapons/rifle_optics.js';
import { buildKarambit } from '../src/weapons/knife_model.js';
import { makeCanister, CAN } from '../src/game/smoke_model.js';
import { buildDrone, DRONE_RADIUS } from '../src/enemies/drone_model.js';
import { buildPlateGeometry, buildBaseGeometry, HINGE_Y, HINGE_Z, PLATE_T, TILT_DOWN, TORSO, HEAD } from '../src/enemies/target_model.js';
import { Shells } from '../src/fx/shells.js';

const N = (name, web) => ({ name, web });

// 默认的材质回调：整块网格一种材质
const plain = (ctx, model) => (m, mesh, geo) => [{ geo, mat: ctx.mat.id(m, model) }];

export function rifleModel(ctx) {
  const rifle = buildRifle(ctx.gear), { root, parts, anchors } = rifle;
  const named = new Map([
    [root, N('rifle', 'rifle.root')],
    [root.getObjectByName('rifle.body'), N('body', "rifle.root.getObjectByName('rifle.body')")],
    [root.getObjectByName('rifle.stock'), N('stock', "rifle.root.getObjectByName('rifle.stock')  // setAim 动的 rear.group")],
  ]);
  for (const k of Object.keys(parts)) named.set(parts[k], N(k, `rifle.parts.${k}`));
  for (const k of Object.keys(anchors)) named.set(anchors[k], N(k, `rifle.anchors.${k}`));
  const tree = rigidTree('rifle', root, { named, matId: plain(ctx, 'rifle') });
  return {
    name: 'rifle', ...tree,
    extra: {
      note: '枪口朝 -Z，+Y 向上，+X 是抛壳口一侧；原点在枪管轴线上、上机匣后端面。mag 沿自身 -Y 抽出，chargingHandle 后拉 +Z 0.07，'
        + 'bolt 后坐 +Z 0.08，trigger 绕自身 X 转约 -0.2，selector 的 rotation.x：0 AUTO、1.2 SEMI、2.4 SAFE。'
        + 'setAim(ads)：t = smoothstep((ads - 0.7) / 0.28)，stock 节点 z 平移 aimBack × t，t = 1 时隐藏。',
      aimBack: 0.14, eyeRelief: EYE_RELIEF, sight: { pos: rifle.sight.pos }, optic: { hw: OPTIC.hw, glass: OPTIC.glass },
      muzzleZ: anchors.muzzle.position.z,
    },
  };
}

// 掉落弹匣：第一人称弹匣里的匣体和底板（polymer、black），和 rifle_magdrop.js 的 magShape 取的一样
export function magDropModel(ctx) {
  const rifle = buildRifle(ctx.gear), mag = rifle.parts.mag, keep = new Set([ctx.gear.polymer, ctx.gear.black]);
  const tree = rigidTree('magdrop', mag, {
    named: new Map([[mag, N('mag', 'magShape(rifle.parts.mag, [gear.polymer, gear.black])')]]),
    skip: (o) => o !== mag && (!o.isMesh || !keep.has(o.material)),
    matId: plain(ctx, 'magdrop'),
  });
  return { name: 'magdrop', ...tree, extra: { note: '原点在匣口顶面中心，-Y 是抽出方向（src/fx/mags.js）。' } };
}

// 5.56 弹壳（src/fx/shells.js 的 casingGeometry）：轴线沿本地 Z，壳口朝 -Z，原点在壳体中段
export function shellModel(ctx) {
  const shells = new Shells(new THREE.Scene(), null, 1), root = new THREE.Group();
  root.name = 'shell';
  root.add(new THREE.Mesh(shells.mesh.geometry, shells.mesh.material));
  const tree = rigidTree('shell', root, {
    named: new Map([[root, N('shell', 'new Shells(scene, phys).mesh（InstancedMesh 的单个实例）')]]),
    matId: (m, mesh, geo) => [{ geo, mat: ctx.mat.id(m, 'shell', null, true) }],
  });
  return { name: 'shell', ...tree, extra: { note: '实例矩阵 = 位置 × 旋转（四元数）× 缩放 1（落稳后缩没时用缩放）。' } };
}

// 爪刀：root 原点在握柄中心；spin 原点在指环中心，所有网格都挂在它下面，绕它的 X 轴转就是转刀
export function knifeModel(ctx) {
  const knife = buildKarambit(ctx.gear), { root, spin, anchors, gem } = knife;
  const named = new Map([[root, N('knife', 'knife.root')], [spin, N('spin', 'knife.spin')]]);
  for (const k of Object.keys(anchors)) named.set(anchors[k], N(k, `knife.anchors.${k}`));
  const emerald = ctx.mat.synth('knife_emerald', {
    color: 0x1f9e55, roughness: 0.15, metalness: 0.8, emissive: 0x0b3a1a, emissiveIntensity: 1,
  }, { note: '网页版是整把刀一块自写着色器的祖母绿（折射、刻面闪点、流光），UE 里先用深绿金属材质代替' });
  const tree = rigidTree('knife', root, {
    named,
    tagOf: (o) => (o.material === gem.material ? 'emerald' : o.material.map && o.material.transparent ? 'mark' : null),
    matId: (m, mesh, geo) => [{ geo, mat: m === gem.material ? emerald : ctx.mat.id(m, 'knife') }],
  });
  const skins = { steel: [], emerald: [] };
  for (const m of tree.meshes) {
    if (m.tag !== 'emerald') skins.steel.push(m.name);
    if (m.tag === 'emerald' || m.tag === 'mark') skins.emerald.push(m.name);
  }
  return {
    name: 'knife', ...tree,
    extra: {
      note: "setSkin('steel') 显示 skins.steel 里的网格，setSkin('emerald') 显示 skins.emerald；刀根的蚀刻标记（名字带 _mark）两套都画。",
      skins, ringRadius: knife.ringRadius, emitters: knife.emitters.map((p) => [...p]),
      emeraldMaterial: emerald,
    },
  };
}

// 烟雾罐：原点在罐体中心，罐轴沿 +Y
export function smokeModel(ctx) {
  const can = makeCanister(ctx.mats);
  can.visible = true;
  const tree = rigidTree('smoke', can, {
    named: new Map([[can, N('smokeGrenade', 'makeCanister(mats)')]]),
    matId: (m, mesh, geo) => [{ geo, mat: ctx.mat.id(m, 'smoke') }],
  });
  return { name: 'smoke', ...tree, extra: { can: CAN, note: '罐轴沿 +Y，原点在罐体中心；三块：罐身、色环、金属件（引信座和保险握片）。' } };
}

// 无人机：机头朝 -Z，+Y 向上，原点在机身中心
const ROTOR_NAMES = ['rotor_FL', 'rotor_FR', 'rotor_RR', 'rotor_RL']; // 对应 MOTORS 的顺序：左前、右前、右后、左后
export function droneModel(ctx) {
  const d = buildDrone(ctx.mats), { root } = d;
  const named = new Map([
    [root, N('drone', 'buildDrone(mats).root')], [d.gimbal, N('gimbal', 'drone.gimbal')], [d.pitch, N('pitch', 'drone.pitch')],
    [d.muzzle, N('muzzle', 'drone.muzzle')], [d.lamp, N('lamp', 'drone.lamp')], [d.discs, N('discs', 'drone.discs')],
  ]);
  d.rotors.forEach((r, i) => named.set(r, N(ROTOR_NAMES[i], `drone.rotors[${i}]`)));
  // 眼和探照灯罩单独成网格：它们的亮度每帧变（预警闪、探照灯开关）
  d.pitch.children.forEach((o) => {
    if (o.isMesh && o.material === d.eye) named.set(o, N('eye', 'drone.eye（材质）所在的网格'));
    if (o.isMesh && o.material === d.lampMat) named.set(o, N('lampLens', 'drone.lampMat（材质）所在的网格'));
  });
  const HOT = new Map(); // 航行灯颜色 → 材质 id
  const light = (rgb) => {
    const k = rgb.map((v) => v.toFixed(2)).join(',');
    if (!HOT.has(k)) {
      const peak = Math.max(...rgb);
      HOT.set(k, ctx.mat.synth(`drone_light_${HOT.size}`, {
        color: 0x000000, emissive: new THREE.Color().setRGB(...rgb.map((v) => v / peak), THREE.LinearSRGBColorSpace), emissiveIntensity: peak, roughness: 0.4,
      }, { note: `网页版是不受光的顶点色小灯，颜色 ${k}（线性，超过 1 交给泛光）` }));
    }
    return HOT.get(k);
  };
  const tree = rigidTree('drone', root, {
    named,
    matId: (m, mesh, geo) => {
      if (m.isMeshBasicMaterial && geo.attributes.color && !m.map) {
        const parts = [];
        for (const g of splitTris(geo, (x, i) => [0, 1, 2].map((c) => x.attributes.color.getComponent(i, c).toFixed(2)).join(',')).values()) {
          const c = g.attributes.color;
          g.deleteAttribute('color');
          parts.push({ geo: g, mat: light([c.getX(0), c.getY(0), c.getZ(0)]) });
        }
        return parts;
      }
      const exact = m === d.eye ? 'drone_eye' : m === d.lampMat ? 'drone_lamp' : m.isMeshBasicMaterial && m.map ? 'drone_rotor_disc' : null;
      return [{ geo, mat: ctx.mat.id(m, exact || 'drone', null, !!exact) }];
    },
  });
  return {
    name: 'drone', ...tree,
    extra: {
      radius: DRONE_RADIUS,
      note: '四个 rotor_* 节点绕自身 +Y 转（相邻两个互为镜像网格）；gimbal 绕 Y 偏航，pitch 绕 X 俯仰；'
        + 'eye 和 lampLens 的自发光每架各自变（预警时眼灯闪，探照灯开关）；discs 是压暗的半透明桨盘，转速高时显示。',
    },
  };
}

// 靶子：原点是底座落地点，+y 向上，靶面朝 +z，铰链轴沿 x。plate 节点的原点在铰链，靶板绕它先扭（Y）再后仰（X，-(tilt + rock)）
export function targetModel(ctx) {
  const root = new THREE.Group(), plate = new THREE.Group(), pivot = new THREE.Vector3(0, HINGE_Y, HINGE_Z);
  root.name = 'target';
  plate.name = 'plate';
  plate.position.copy(pivot);
  const proxy = new THREE.MeshStandardMaterial();
  root.add(plate);
  const base = new THREE.Mesh(buildBaseGeometry(), proxy);
  base.name = 'base';
  root.add(base);
  const body = new THREE.Mesh(buildPlateGeometry().translate(-pivot.x, -pivot.y, -pivot.z), proxy);
  body.name = 'plateMesh';
  plate.add(body);
  const paints = { static: 0xc8f230, mover: 0xff3d96, popup: 0xf0efe6 };
  const ids = {};
  for (const [k, c] of Object.entries(paints)) {
    ids[k] = ctx.mat.synth(`target_paint_${k}`, { color: c, roughness: 0.58, metalness: 0, emissive: c, emissiveIntensity: 0.22 },
      { note: '网页版漆色、计分环、掉漆点、命中闪光都在着色器里按局部坐标画，这里只导出底漆色（自发光取夜里的 0.22）' });
  }
  const steel = ctx.mat.synth('target_steel', { color: 0x08090a, roughness: 0.6, metalness: 0.3 }, { note: '支架钢，网页版有锈迹，这里是纯色' });
  const tree = rigidTree('target', root, {
    named: new Map([[root, N('target', 'targets.bases 的单个实例')], [plate, N('plate', 'targets.plates 的单个实例，绕 PIVOT 转')], [body, N('plateMesh', 'buildPlateGeometry()')], [base, N('base', 'buildBaseGeometry()')]]),
    matId: (m, mesh, geo) => {
      const out = [];
      for (const [k, g] of splitTris(geo, (x, i) => (x.attributes.aPaint.getX(i) > 0.5 ? 'paint' : 'steel'))) {
        g.deleteAttribute('aPaint');
        out.push({ geo: g, mat: k === 'paint' ? ids.static : steel });
      }
      return out;
    },
  });
  return {
    name: 'target', ...tree,
    extra: {
      hinge: { y: HINGE_Y, z: HINGE_Z }, plateThickness: PLATE_T, tiltDown: TILT_DOWN, torso: TORSO, head: HEAD,
      paintSlot: ids.static, paintVariants: ids,
      note: 'plate 节点转法：先 Y 轴扭 twist，再 X 轴 -(tilt + rock)（src/enemies/targets.js:195-209）；plateMesh 的第一个材质槽 '
        + 'target_paint_static 按靶子类型换成 paintVariants 里的材质（static / mover / popup）。靶板正反两面都能打，板厚 plateThickness。',
    },
  };
}
