// 每个音的触发事件：事件名、音量、音高范围、触发条件，抄自网页版的调用点（src/ 里 audio.play / audio.loop 的地方）。
// 事件名：有网页版回调的（player.onStep 等）用回调名去掉 on 再首字母小写，和 Sim/DZEvents.h 一致；
// 网页版里没有回调、直接 audio.play 的，事件名取触发它的动作名（我起的，C++ 那边要对齐），reloadCue / inspectCue 带 cue 字段指明是哪个音。
// volume 是传给 play 的音量（1 为满），可以是数字或公式字符串；pitch 是播放速率倍数 [最小, 最大]（随机取）或单个数。
const e = (event, volume, extra = {}) => ({ event, volume, ...extra });
const reload = (cue) => e('reloadCue', 0.8, { cue, when: '换弹节点（时间表见规格 3.1.5）' });

// 水声层不单独触发：落在湿沥青上时由父音（footstep、land、slide、npcStep、impactAsphalt、shell）的 splash 字段叠上去
const SPLASH = e('splashLayer', '见 global.surface.wetSplash', { when: '父音的 splash 字段，地面是 asphalt 且湿度 > 0.05', src: 'src/audio/audio.js:_splash' });
// 环境事件由音频自己的计时器随机触发（global.ambient.events），不是游戏事件
const AMB = (sound) => e('ambientTimer', 'rnd(0.6, 1)（滴水、海鸥、旗绳另有公式）', { sound, when: '环境事件计时器，规则见 global.ambient.events', src: 'src/audio/audio_world.js:84-112' });

export const EVENTS = {
  rifleShot: [e('shot', 0.9, { pitch: [0.97, 1.03], when: '每发，不带位置', src: 'src/weapons/rifle.js:271' })],
  rifleDry: [e('dryFire', 0.7, { when: '空仓扣扳机', src: 'rifle.js:403' })],
  magOut: [reload('magOut')],
  magIn: [reload('magIn')],
  reloadGrab: [reload('reloadGrab')],
  magRelease: [reload('magRelease')],
  magSeat: [reload('magSeat')],
  reloadSettle: [reload('reloadSettle')],
  boltRelease: [reload('boltRelease'), e('boltRelease', 0.8, { when: '枪机挂住时扣扳机放枪机', src: 'rifle.js:448' })],
  selector: [e('selector', 0.7, { when: 'B 键切射击模式', src: 'rifle.js:351' })],
  boltRack: [],
  inspectCloth: [e('inspectCue', '0.7/0.6/0.5', { cue: 'inspectCloth', when: '检视 0.05 s 0.7、1.02 s 0.6、2.04 s 0.5', src: 'rifle_act_inspect.js:19' })],
  inspectTap: [e('inspectCue', '0.6/0.5', { cue: 'inspectTap', when: '检视 0.95 s 0.6、1.95 s 0.5', src: 'rifle_act_inspect.js:19' })],
  magDrop: [e('magDrop', 'min(1, 0.4 + 速度 × 0.12)', { position: true, surface: '落点地面', when: '掉落的弹匣第一次落地', src: 'rifle.js:80' })],
  weaponRaise: [e('weaponRaise', '0.35（0.6 s 内连掏）/ 0.6', { when: '举枪，非瞬切', src: 'rifle.js:179' })],
  knifeDraw: [e('knifeDraw', '0.4（0.6 s 内连掏）/ 0.7', { when: '掏刀，非瞬切', src: 'knife.js:149' })],
  knifeSpin: [e('knifeSpin', 0.5, { when: '掏刀 0.08 s 后', src: 'knife.js:256' }), e('knifeSpin', 0.6, { when: '刀检视 0.42 s', src: 'knife_anim.js:93' })],
  knifeSwing: [e('knifeSwing', 0.7, { pitch: [1, 1.1], when: '挥空声时刻；重击音高固定 0.8', src: 'knife.js:279' })],
  knifeHitMetal: [e('knifeHit', '0.9（打无人机、靶子）/ 0.8（砍金属面）', { position: true, when: '刀中无人机、靶子，或砍在 metal 面上', src: 'knife.js:235' })],
  knifeHitSoft: [e('knifeHit', 0.9, { position: true, when: '刀中士兵', src: 'knife.js:235' })],
  knifeHitHard: [e('knifeHit', 0.8, { position: true, when: '砍世界：非金属、非木头、非地毯、非织物', src: 'knife.js:238' })],
  knifeHitDull: [e('knifeHit', 0.8, { position: true, when: '砍世界：wood、carpet、fabric', src: 'knife.js:238' })],
  weaponSwitch: [e('weaponSwitch', 0.55, { when: '开始切枪', src: 'weapons.js:122' }), e('weaponSwitch', 0.5, { pitch: 1.08, when: '收枪途中按回原武器', src: 'weapons.js:116' }), e('weaponSwitch', 0.55, { pitch: 1.15, when: '喷气中瞬切', src: 'weapons.js:137' })],
  dash: [e('dash', 0.8, { when: 'player.onDash，喷气开始', src: 'game.js:173' })],
  smokeThrow: [e('smokeThrow', 0.8, { when: '烟雾弹出手', src: 'smoke.js:98' })],
  smokeBounce: [e('smokeBounce', 'min(1, 0.35 + 速度 / 18)', { position: true, when: '罐子第一次碰撞，不分材质', src: 'smoke.js:175' })],
  smokeBurst: [e('smokeBurst', 1, { position: true, when: '起爆', src: 'smoke.js:197' })],
  footstep: [e('step', '(0.35 + 0.4 × A) × (1 - 0.45 × 蹲下程度)', { surface: 'Name', when: 'player.onStep，A = 速度 / 冲刺速度', src: 'game_audio.js:22' })],
  jump: [e('jump', 0.5, { when: 'player.onJump', src: 'game_audio.js:23' })],
  land: [e('land', 'min(1, 下落速度 / 8)', { surface: 'Name', when: 'player.onLand', src: 'game_audio.js:24' })],
  slide: [e('slide', 0.8, { surface: 'Name', when: 'player.onSlide', src: 'game_audio.js:25' })],
  gear: [
    e('crouch', 0.7, { pitch: 0.95, when: '蹲下（A = 1）', src: 'game_audio.js:26' }),
    e('crouch', 0.55, { pitch: 1.05, when: '起身（A = 0）', src: 'game_audio.js:26' }),
    e('lean', 0.45, { pitch: 1.1, when: '开始探头', src: 'game_audio.js:27' }),
    e('slideEnd', 0.6, { pitch: 0.9, when: '滑铲结束', src: 'game_audio.js:28' }),
  ],
  regenBreath: [e('regen', 0.7, { when: '开始回血且血量 < 60（A < 60）', src: 'game_audio.js:29' })],
  shell: [e('shellBounce', 'min(1, 0.3 + 速度 × 0.2)', { position: true, surface: '落点地面', when: '弹壳第一次落地；carpet 上改放 shellSoft', src: 'game_audio.js:31' })],
  shellSoft: [e('shellBounce', 'min(1, 0.3 + 速度 × 0.2)', { position: true, surface: 'carpet', when: 'shell 的 bySurface 替换', src: 'game_audio.js:31' })],
  impactMetal: [], impactConcrete: [], impactWood: [], impactAsphalt: [], impactGlass: [], impactSoft: [], impactGravel: [],
  ricochet: [e('ricochet', 0.5, { position: true, when: '玩家子弹打金属 30%；士兵子弹打金属且 3 m 内 30%', src: 'rifle.js:265, soldiers_gun.js:168' })],
  bulletWhiz: [e('bulletWhiz', 0.9, { pitch: [0.9, 1.15], position: true, when: '士兵子弹离眼 1.6 m 内（全局 0.12 s 冷却）、无人机子弹 1.5 m 内', src: 'soldiers_gun.js:175, drones.js:241' })],
  splashStep: [SPLASH], splashHit: [SPLASH], splashSlide: [SPLASH], splashShell: [SPLASH],
  droneShot: [e('droneShot', 1, { pitch: [0.94, 1.06], position: true, when: '无人机每发，枪口位置', src: 'drones.js:217' })],
  droneHit: [e('droneHit', 1, { pitch: [0.9, 1.15], position: true, when: '子弹打中无人机', src: 'drones.js:325' }), e('droneHit', 0.5, { pitch: 0.6, position: true, when: '残骸第二次以后的弹跳', src: 'drones.js:398' })],
  droneExplode: [e('droneExplode', 1, { position: true, when: '无人机击毁', src: 'drones.js:343' })],
  droneAlert: [e('droneAlert', 0.9, { pitch: [0.95, 1.08], position: true, when: '进入预警', src: 'drone_ai.js:421' })],
  droneCrash: [e('droneCrash', 1, { position: true, when: '残骸第一次砸地', src: 'drones.js:398' })],
  npcShot: [e('npcShot', 1, { pitch: [0.96, 1.04], position: true, when: '士兵每发，枪口位置', src: 'soldiers_gun.js:156' })],
  npcStep: [e('npcStep', '0.3 + 0.55 × min(1, 速度 / 4.6) × (1 - 0.5 × 蹲下)；落地（下落速度 > 3 m/s）一次 0.9', { position: true, surface: '脚下地面', when: '士兵每步（38 m 内）', src: 'soldiers_move.js:86, 136' })],
  npcMagOut: [e('npcMagOut', 0.9, { position: true, when: '士兵换弹 0.3 s，眼睛位置', src: 'soldiers_gun.js:33' })],
  npcMagIn: [e('npcMagIn', 0.9, { position: true, when: '士兵换弹 62%，眼睛位置', src: 'soldiers_gun.js:34' })],
  npcHurt: [e('npcHurt', 0.9, { position: true, when: '没打死的命中，同一人 0.4 s 一次', src: 'soldiers.js:412' })],
  npcDeath: [e('npcDeath', 1, { position: true, when: '士兵死亡', src: 'soldiers.js:439' })],
  bodyHit: [e('bodyHit', 0.9, { position: true, when: '子弹打中士兵（刀不放），命中点', src: 'soldiers.js:403' })],
  npcAlert: [e('npcAlert', '1.0（进入战斗）/ 0.9（看见同伴尸体）', { position: true, when: '同一人 6 s 一次', src: 'soldiers_states.js:43, soldier_ai.js:110' })],
  targetHit: [e('targetHit', '1.0（头）/ 0.85', { position: true, when: '靶子每次命中', src: 'targets.js:269' })],
  targetDown: [e('targetDown', 1, { position: true, when: '靶子击倒', src: 'targets.js:283' })],
  targetReset: [e('targetReset', 0.9, { position: true, when: '靶子立起', src: 'targets.js:175' })],
  hurt: [e('damage', 0.7, { when: 'player.onDamage，每次受伤', src: 'game.js:178' })],
  hitmarker: [e('hitmarker', 0.5, { when: '步枪命中非爆头', src: 'rifle.js:261' })],
  headshot: [e('headshot', 0.5, { when: '步枪爆头', src: 'rifle.js:261' })],
  killConfirm: [e('kill', 0.8, { when: '击杀（非爆头）', src: 'game.js:166' })],
  killHeadshot: [e('killHeadshot', 0.8, { when: '击杀（爆头）', src: 'game.js:166' })],
  waveStart: [e('waveStart', 0.8, { when: '出新目标', src: 'game.js:325' })],
  waveClear: [e('waveClear', 0.8, { when: '区域肃清', src: 'game.js:341' })],
  uiClick: [e('uiClick', 0.7, { when: '菜单按钮点击，界面总线', src: 'game_audio.js:42' })],
  uiHover: [e('uiHover', 0.6, { when: '菜单按钮悬停', src: 'game_audio.js:41' })],
  heartbeat: [e('heartbeat', '0.35 + 0.5 × low', { when: '见 global.lowHealth.heartbeat', src: 'game_audio.js:52' })],
  playerDeath: [e('death', 1, { when: 'player.onDeath，同时 setMuffle(1)', src: 'game.js:189' })],
  ambThunder: [AMB('ambThunder')], ambHorn: [AMB('ambHorn')], ambClang: [AMB('ambClang')], ambDrip: [AMB('ambDrip')], ambGull: [AMB('ambGull')], ambHalyard: [AMB('ambHalyard')],
};

// 子弹落点：impact* 由落点材质挑（玩家 0.8；无人机子弹 10 m 内 0.6；士兵子弹 10 m 内 0.7），事件名 impact，位置是落点
export const IMPACT_EVENT = { event: 'impact', position: true, surface: '落点材质', volume: '0.8（玩家）/ 0.6（无人机，10 m 内）/ 0.7（士兵，10 m 内）', src: 'rifle.js:264, drones.js:249, soldiers_gun.js:167' };

// 3D 的声音：网页版带 position 播放的。splash 层跟着父音走（同一个出口）
export const SPATIAL = new Set([
  'shell', 'shellSoft', 'magDrop', 'knifeHitMetal', 'knifeHitSoft', 'knifeHitHard', 'knifeHitDull', 'smokeBounce', 'smokeBurst',
  'impactMetal', 'impactConcrete', 'impactWood', 'impactAsphalt', 'impactGlass', 'impactSoft', 'impactGravel', 'ricochet', 'bulletWhiz',
  'droneShot', 'droneHit', 'droneExplode', 'droneAlert', 'droneCrash',
  'npcShot', 'npcStep', 'npcMagOut', 'npcMagIn', 'npcHurt', 'npcDeath', 'bodyHit', 'npcAlert',
  'targetHit', 'targetDown', 'targetReset', 'splashHit', 'splashShell',
]);
export const SPATIAL_PARENT = new Set(['splashStep']); // footstep（2D）和 npcStep（3D）共用，跟着父音

// 个别音的限频：事件触发处本身有的冷却（同一个声源 / 全局），不是音频引擎的
export const MIN_INTERVAL = { bulletWhiz: { seconds: 0.12, scope: '全局' }, npcHurt: { seconds: 0.4, scope: '每个士兵' }, npcAlert: { seconds: 6, scope: '每个士兵' } };
