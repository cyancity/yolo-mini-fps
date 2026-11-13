// lampHum 要挂在灯上：建一遍关卡，取仓库和办公楼里所有灯的位置（和 src/game/game_audio.js 的 wireAudio 同一个口径）。
// 只给导出页用，建关卡要 WebGL 和一份材质（和 dev/export_ue_data.js 一样）
import * as THREE from 'three';
import { TexGen } from '../src/gfx/texgen.js';
import { Materials } from '../src/gfx/materials.js';
import { Sky } from '../src/gfx/sky.js';
import { buildLevel } from '../src/world/level.js';

const LAMP_ZONES = ['warehouse', 'office'];

export async function collectLamps() {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  const renderer = new THREE.WebGLRenderer({ canvas });
  try {
    const mats = new Materials(new TexGen(renderer), { vmProjection: { value: new THREE.Matrix4() } });
    await mats.build();
    const sky = new Sky();
    sky.bakeEnvironment(renderer, new THREE.Scene());
    const level = await buildLevel({ scene: new THREE.Scene(), mats, sky, only: LAMP_ZONES });
    return (level.zones || []).filter((z) => LAMP_ZONES.includes(z.name))
      .flatMap((z) => z.lights.map((l) => ({ zone: z.name, x: l.pos[0], y: l.pos[1], z: l.pos[2] })));
  } finally {
    renderer.dispose();
    renderer.forceContextLoss?.();
  }
}
