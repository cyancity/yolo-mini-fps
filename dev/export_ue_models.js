// 把网页版程序化生成的武器、手臂、敌人、无人机、靶子等模型导出给 UE5（dock-zero-ue5）。
// 起 vite.export.config.js 的开发服务器（5186 端口），打开 /dev/export_ue_models.html，页面自己跑完，摘要在 window.__export。
// 产物写到 dev/out/ue/models/：
//   <模型>.glb          几何。刚体模型每个会动的节点一个网格（顶点在该节点的局部空间），蒙皮模型是带骨骼的单个 SkinnedMesh
//   <模型>.json         刚体：节点树（节点名、父节点、局部变换、用哪个网格和材质）；蒙皮：骨骼列表、绑定姿势、受击体
//   materials.json      所有模型用到的材质（格式同场景导出的 materials.json，kind 能被 dz_materials.py 认）
//   tex/*.png           贴图
//   index.json          模型清单
// 坐标一律是 three.js 的：米，y 向上，x 向东，z 向南（模型自己的坐标：枪口、机头、面朝都是 -Z）。换轴在 UE 那边做
import * as THREE from 'three';
import { TexGen } from '../src/gfx/texgen.js';
import { Materials } from '../src/gfx/materials.js';
import { Sky } from '../src/gfx/sky.js';
import { makeLog, save, toJSON, saveTextures, glbOf, boxOf } from './export_ue_common.js';
import { makeMaterialContext } from './export_ue_models_ctx.js';
import { rifleModel, magDropModel, shellModel, knifeModel, smokeModel, droneModel, targetModel } from './export_ue_models_rigid.js';
import { armModel, soldierModel } from './export_ue_models_skin.js';

const log = makeLog(document.getElementById('status'), '[export-models]');

// 刚体模型的 GLB：每个网格一个顶层节点（变换为单位），材质槽名 = 材质 id
async function rigidGLB(rec) {
  const scene = new THREE.Scene(), proxies = new Map();
  for (const m of rec.meshes) {
    const mats = m.mats.map((id) => {
      if (!proxies.has(id)) proxies.set(id, new THREE.MeshStandardMaterial({ name: id }));
      return proxies.get(id);
    });
    const mesh = new THREE.Mesh(m.geo, mats);
    mesh.name = m.name;
    scene.add(mesh);
  }
  return glbOf(scene);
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
  const gear = mats.gear(false); // 不带第一人称投影补丁，和预览页一样
  const ctx = { mats, gear, mat: makeMaterialContext(mats, gear) };
  log(`材质和贴图建好 ${((performance.now() - t0) / 1000).toFixed(1)} 秒`);

  const summary = [], index = [];
  const rigid = [rifleModel, magDropModel, shellModel, knifeModel, smokeModel, droneModel, targetModel];
  const skinned = [(c) => armModel(c, 'R'), (c) => armModel(c, 'L'), soldierModel];
  for (const build of [...rigid, ...skinned]) {
    const rec = await build(ctx);
    let json, glbs;
    if (rec.meshes) {
      glbs = { [`${rec.name}.glb`]: await rigidGLB(rec) };
      const meshes = rec.meshes.map((m) => ({ name: m.name, node: m.node, tag: m.tag || undefined, tris: m.tris, materials: m.mats, box: boxOf(m.geo) }));
      json = { model: rec.name, kind: 'rigid', glb: `${rec.name}.glb`, nodes: rec.nodes, meshes, extra: rec.extra };
      summary.push({ model: rec.name, kind: 'rigid', nodes: rec.nodes.length, meshes: meshes.length, tris: meshes.reduce((s, m) => s + m.tris, 0), materials: [...new Set(meshes.flatMap((m) => m.materials))].length });
    } else {
      ({ json, glbs } = rec);
      const ids = new Set((json.variants || [json]).flatMap((v) => v.materials));
      summary.push({
        model: rec.name, kind: 'skinned', bones: json.bones.length, tris: (json.variants || [json]).map((v) => v.tris), materials: ids.size,
        hitVolumes: json.hitVolumes?.length,
      });
    }
    for (const [file, blob] of Object.entries(glbs)) {
      await save(`models/${file}`, blob);
      log(`${file} ${(blob.size / 1024).toFixed(0)} KB`);
    }
    await save(`models/${rec.name}.json`, toJSON(json));
    index.push({ model: rec.name, kind: json.kind, json: `${rec.name}.json`, glbs: Object.keys(glbs) });
  }

  const texList = await saveTextures(renderer, ctx.mat.textures, 'models/tex', log, true);
  log(`贴图 ${texList.length} 张，材质 ${ctx.mat.list.length} 个`);
  await save('models/materials.json', toJSON({ materials: ctx.mat.list, textures: texList }));
  await save('models/index.json', toJSON({
    frame: 'three.js：米，y 向上，x 向东，z 向南；模型自己的坐标：枪口、机头、面朝都是 -Z', models: index, summary,
  }));
  window.__export = { ok: true, models: summary, materials: ctx.mat.list.length, textures: texList.length, seconds: +((performance.now() - t0) / 1000).toFixed(1) };
  log('完成', JSON.stringify(window.__export));
}

run().catch((e) => {
  window.__export = { ok: false, error: String(e?.stack || e) };
  log('出错', String(e?.stack || e));
});
