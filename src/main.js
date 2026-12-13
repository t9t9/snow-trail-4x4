import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { Terrain, sampleTerrain, heightAt, CP_SPACING } from './terrain.js';
import { Vehicle } from './vehicle.js';
import { Snowfall, Spray, Tracks } from './effects.js';
import { GameAudio } from './audio.js';
import { createSkyUniforms, createSkyMaterial, SkyEnvironment } from './sky.js';

const $ = (id) => document.getElementById(id);
const START_T = 24;

// ───────────────────────────────────────────────────────────────
// 렌더러 / 씬
// ───────────────────────────────────────────────────────────────
const canvas = $('game');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;

const scene = new THREE.Scene();
scene.fog = new THREE.FogExp2(0xc5d3e3, 0.0075);
const camera = new THREE.PerspectiveCamera(62, window.innerWidth / window.innerHeight, 0.25, 1700);

const hemi = new THREE.HemisphereLight(0xd6e6ff, 0xe8eef8, 1.0);
scene.add(hemi);
const sun = new THREE.DirectionalLight(0xfff1df, 2.4);
sun.castShadow = true;
sun.shadow.mapSize.set(4096, 4096);
sun.shadow.camera.left = -52; sun.shadow.camera.right = 52;
sun.shadow.camera.top = 52; sun.shadow.camera.bottom = -52;
sun.shadow.camera.near = 1; sun.shadow.camera.far = 340;
sun.shadow.bias = -0.0004;
sun.shadow.normalBias = 0.22;
sun.shadow.radius = 2.5;
scene.add(sun, sun.target);
const sunDir = new THREE.Vector3(0.5, 0.6, -0.3).normalize();

// 하늘 돔 + 환경맵
const skyUniforms = createSkyUniforms(sunDir);
const skyMat = createSkyMaterial(skyUniforms);
const sky = new THREE.Mesh(new THREE.SphereGeometry(1300, 32, 16), skyMat);
sky.frustumCulled = false;
sky.renderOrder = -10;
sky.userData.noAO = true;
scene.add(sky);
const skyEnv = new SkyEnvironment(renderer, skyMat);

// ───────────────────────────────────────────────────────────────
// 월드
// ───────────────────────────────────────────────────────────────
const terrain = new Terrain(scene);
terrain.groundUniforms.uSunDirW.value = sunDir;
const vehicle = new Vehicle(scene, terrain);
const snowfall = new Snowfall(scene);
const spray = new Spray(scene);
const tracks = new Tracks(scene);
tracks.mesh.userData.noAO = true;
const audio = new GameAudio();

terrain.update(START_T, 1, 99);
vehicle.reset(START_T);

// ───────────────────────────────────────────────────────────────
// 후처리: MSAA → AO → 블룸 → 톤매핑 → 비네트/그레인
// ───────────────────────────────────────────────────────────────
const bufSize = renderer.getDrawingBufferSize(new THREE.Vector2());
const composer = new EffectComposer(
  renderer,
  new THREE.WebGLRenderTarget(bufSize.x, bufSize.y, { type: THREE.HalfFloatType, samples: 4 }),
);
composer.addPass(new RenderPass(scene, camera));
const gtao = new GTAOPass(scene, camera, bufSize.x, bufSize.y);
gtao.updateGtaoMaterial({ radius: 0.7, distanceExponent: 1.6, thickness: 1.4, scale: 1.15, samples: 12 });
gtao.blendIntensity = 0.85;
// AO 용 깊이 패스에서 하늘·유리·빛줄기 같은 것은 뺀다
gtao._overrideVisibility = function () {
  const cache = this._visibilityCache;
  this.scene.traverse((o) => {
    if ((o.isPoints || o.isLine || o.userData.noAO) && o.visible) { o.visible = false; cache.push(o); }
  });
};
composer.addPass(gtao);
const bloom = new UnrealBloomPass(new THREE.Vector2(bufSize.x, bufSize.y), 0.25, 0.75, 0.95);
composer.addPass(bloom);
composer.addPass(new OutputPass());
const grade = new ShaderPass({
  uniforms: { tDiffuse: { value: null }, uVignette: { value: 0.24 }, uTime: { value: 0 }, uGrain: { value: 0.014 } },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse; uniform float uVignette; uniform float uTime; uniform float uGrain;
    varying vec2 vUv;
    void main() {
      vec4 c = texture2D(tDiffuse, vUv);
      vec2 q = vUv - 0.5;
      float v = smoothstep(0.95, 0.3, length(q * vec2(1.15, 1.0)) * 1.25);
      c.rgb *= mix(1.0 - uVignette, 1.0, v);
      float l = dot(c.rgb, vec3(0.2126, 0.7152, 0.0722));
      c.rgb = mix(vec3(l), c.rgb, 1.1);          // 채도 살짝
      c.rgb = (c.rgb - 0.5) * 1.05 + 0.5;        // 대비 살짝
      float n = fract(sin(dot(gl_FragCoord.xy + uTime * 61.0, vec2(12.9898, 78.233))) * 43758.5453);
      c.rgb += (n - 0.5) * uGrain;               // 필름 그레인 (밴딩 방지)
      gl_FragColor = vec4(c.rgb, 1.0);
    }`,
});
composer.addPass(grade);

const QUALITY = [
  { name: '낮음', pr: 1, post: false, ao: false, shadow: 1024 },
  { name: '보통', pr: 1.5, post: true, ao: false, shadow: 2048 },
  { name: '높음', pr: 2, post: true, ao: true, shadow: 4096 },
];
function applyQuality(i) {
  const q = QUALITY[i];
  state.quality = i;
  const pr = Math.min(window.devicePixelRatio, q.pr);
  renderer.setPixelRatio(pr);
  renderer.setSize(window.innerWidth, window.innerHeight);
  composer.setPixelRatio(pr);
  composer.setSize(window.innerWidth, window.innerHeight);
  gtao.enabled = q.ao;
  if (sun.shadow.mapSize.x !== q.shadow) {
    sun.shadow.mapSize.set(q.shadow, q.shadow);
    if (sun.shadow.map) { sun.shadow.map.dispose(); sun.shadow.map = null; }
  }
  localStorage.setItem('snowtrail.quality', String(i));
  $('gfx').textContent = q.name;
}

// ───────────────────────────────────────────────────────────────
// 시간대
// ───────────────────────────────────────────────────────────────
const TIMES = [
  { name: '흐린 낮', top: 0x5c84bd, hor: 0xc9d6e6, sun: 0xfff0dc, sunI: 2.7, hemiSky: 0xb9d2ff, hemiGnd: 0xdfe8f5, hemiI: 0.55,
    cloud: 0.62, cloudCol: 0xf6f8fb, cloudShade: 0x98a8bd, mount: 0x6c84a6, stars: 0, envI: 0.5, envGround: 0xd3dde9,
    fog: 0.0072, exposure: 0.9, dir: [0.5, 0.62, -0.32], snow: 0xffffff, snowA: 0.9, lights: false, bloom: 0.2, beam: 0.25 },
  { name: '해질녘', top: 0x2c3b72, hor: 0xdca38a, sun: 0xff8a4a, sunI: 3.0, hemiSky: 0x8497d6, hemiGnd: 0xc9a59c, hemiI: 0.46,
    cloud: 0.5, cloudCol: 0xffb891, cloudShade: 0x6a5a80, mount: 0x58486a, stars: 0, envI: 0.55, envGround: 0xb08f8a,
    fog: 0.0068, exposure: 0.95, dir: [0.72, 0.17, -0.6], snow: 0xffe9dc, snowA: 0.85, lights: true, bloom: 0.38, beam: 0.6 },
  { name: '밤', top: 0x02050c, hor: 0x0b1422, sun: 0x9fb7ff, sunI: 0.95, hemiSky: 0x44578a, hemiGnd: 0x1b2334, hemiI: 0.34,
    cloud: 0.34, cloudCol: 0x1d2942, cloudShade: 0x070c16, mount: 0x04070d, stars: 1.3, envI: 0.6, envGround: 0x161e2c,
    fog: 0.0085, exposure: 1.0, dir: [-0.35, 0.72, 0.3], snow: 0xb9c8e0, snowA: 0.6, lights: true, bloom: 0.5, beam: 1.0 },
];
const _envCol = new THREE.Color();
function applyTime(i) {
  const p = TIMES[i];
  state.tod = i;
  scene.fog.color.setHex(p.hor);
  scene.fog.density = p.fog;
  renderer.setClearColor(p.hor);
  skyUniforms.uTop.value.setHex(p.top);
  skyUniforms.uHorizon.value.setHex(p.hor);
  skyUniforms.uSunCol.value.setHex(p.sun).multiplyScalar(i === 2 ? 0.35 : 1);
  skyUniforms.uCloudCol.value.setHex(p.cloudCol);
  skyUniforms.uCloudShade.value.setHex(p.cloudShade);
  skyUniforms.uMount.value.setHex(p.mount);
  skyUniforms.uCloud.value = p.cloud;
  skyUniforms.uStars.value = p.stars;
  sunDir.set(p.dir[0], p.dir[1], p.dir[2]).normalize();
  sun.color.setHex(p.sun);
  sun.intensity = p.sunI;
  hemi.color.setHex(p.hemiSky);
  hemi.groundColor.setHex(p.hemiGnd);
  hemi.intensity = p.hemiI;
  renderer.toneMappingExposure = p.exposure;
  scene.environment = skyEnv.update(_envCol.setHex(p.envGround));
  scene.environmentIntensity = p.envI;
  terrain.groundUniforms.uSparkle.value.setHex(p.sun).multiplyScalar(i === 2 ? 0.5 : 1.6);
  bloom.strength = p.bloom;
  snowfall.uniforms.uColor.value.setHex(p.snow);
  snowfall.uniforms.uOpacity.value = p.snowA;
  spray.uniforms.uColor.value.setHex(i === 2 ? 0x8494ad : i === 1 ? 0xf3ddd2 : 0xf4f8ff);
  tracks.mesh.material.opacity = i === 2 ? 0.45 : 0.3;
  vehicle.beamStrength = p.beam;
  vehicle.setLights(p.lights);
  $('tod').textContent = p.name;
}

// ───────────────────────────────────────────────────────────────
// 상태 / 입력
// ───────────────────────────────────────────────────────────────
const state = {
  started: false, paused: false, time: 0, tod: 0,
  nextCp: 1, lastCpTime: 0,
  best: parseFloat(localStorage.getItem('snowtrail.best') || '0') || 0,
  bestDirty: false, bestSaveT: 0,
  camMode: 0, flipT: 0, offT: 0, iceWarnT: 0, dir: 1, shake: 0,
  quality: 2,
};
{
  const q = parseInt(localStorage.getItem('snowtrail.quality') || '2', 10);
  state.quality = q >= 0 && q <= 2 ? q : 2;
}
const input = { accel: 0, reverse: 0, steer: 0, handbrake: false };
const idleInput = { accel: 0, reverse: 0, steer: 0, handbrake: true };
const keys = new Set();
const GAME_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space', 'KeyW', 'KeyA', 'KeyS', 'KeyD']);

let toastTimer = 0;
function toast(msg, cls = '', ms = 2200) {
  const el = $('toast');
  el.textContent = msg;
  el.className = 'show ' + cls;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = cls; }, ms);
}

const MODE_DESC = ['2H — 후륜 구동', '4H — 사륜 고속', '4L — 사륜 저속 · 고토크'];
function refreshModes() {
  for (let i = 0; i < 3; i++) $('m' + i).classList.toggle('on', vehicle.mode === i);
}

function startGame() {
  if (state.started) { setPaused(false); return; }
  state.started = true;
  $('overlay').classList.add('out');
  $('hud').classList.remove('hidden');
  audio.start();
  snapCamera();
  toast('출발! 체크포인트는 500 m 마다 있습니다', 'good', 2800);
  setTimeout(() => $('keys').classList.add('faded'), 20000); // 키 안내는 잠시 후 숨긴다 (일시정지 화면에서 다시 볼 수 있음)
}

function setPaused(p) {
  if (!state.started) return;
  state.paused = p;
  $('overlay').classList.toggle('out', !p);
  if (p) {
    $('lead').textContent = '일시정지 중입니다. 아래 버튼이나 P 키로 계속 달릴 수 있습니다.';
    $('startBtn').textContent = '계속 달리기';
    keys.clear();
  } else {
    audio.start();
  }
}

function resetVehicle(auto) {
  vehicle.reset(Math.max(0, vehicle.t));
  state.flipT = 0; state.offT = 0;
  snapCamera();
  toast(auto ? '도로로 복귀했습니다' : '차량을 도로 위로 복구했습니다', '', 1600);
}

window.addEventListener('keydown', (e) => {
  if (GAME_KEYS.has(e.code)) e.preventDefault();
  if (e.repeat) return;
  keys.add(e.code);
  if (!state.started) {
    if (e.code === 'Enter' || e.code === 'Space') startGame();
    return;
  }
  switch (e.code) {
    case 'KeyP': case 'Escape': setPaused(!state.paused); break;
    case 'Enter': if (state.paused) setPaused(false); break;
    case 'KeyT': if (!state.paused) { vehicle.cycleMode(); refreshModes(); toast('구동 방식  ' + MODE_DESC[vehicle.mode], '', 1600); } break;
    case 'KeyC': state.camMode = (state.camMode + 1) % 3; snapCamera(); break;
    case 'KeyL': vehicle.setLights(!vehicle.lightsOn); toast(vehicle.lightsOn ? '라이트 켜짐' : '라이트 꺼짐', '', 1100); break;
    case 'KeyN': applyTime((state.tod + 1) % TIMES.length); toast('시간대  ' + TIMES[state.tod].name, '', 1400); break;
    case 'KeyG': applyQuality((state.quality + 1) % QUALITY.length); toast('그래픽 품질  ' + QUALITY[state.quality].name, '', 1400); break;
    case 'KeyR': if (!state.paused) resetVehicle(false); break;
    case 'KeyM': toast(audio.toggleMute() ? '소리 끔' : '소리 켬', '', 1100); break;
    case 'KeyH': audio.horn(true); break;
  }
});
window.addEventListener('keyup', (e) => {
  keys.delete(e.code);
  if (e.code === 'KeyH') audio.horn(false);
});
window.addEventListener('blur', () => { keys.clear(); audio.horn(false); });
document.addEventListener('visibilitychange', () => { if (document.hidden && state.started && !state.paused) setPaused(true); });
$('startBtn').addEventListener('click', () => { startGame(); $('startBtn').blur(); });

function readInput() {
  let accel = keys.has('KeyW') || keys.has('ArrowUp') ? 1 : 0;
  let reverse = keys.has('KeyS') || keys.has('ArrowDown') ? 1 : 0;
  let steer = (keys.has('KeyA') || keys.has('ArrowLeft') ? 1 : 0) - (keys.has('KeyD') || keys.has('ArrowRight') ? 1 : 0);
  let hb = keys.has('Space');
  // 게임패드 (있으면)
  const pads = navigator.getGamepads ? navigator.getGamepads() : [];
  for (const gp of pads) {
    if (!gp || !gp.connected) continue;
    const ax = gp.axes[0] || 0;
    if (Math.abs(ax) > 0.12) steer = -ax;
    const rt = gp.buttons[7] ? gp.buttons[7].value : 0;
    const lt = gp.buttons[6] ? gp.buttons[6].value : 0;
    if (rt > 0.05) accel = rt;
    if (lt > 0.05) reverse = lt;
    if (gp.buttons[0] && gp.buttons[0].pressed) hb = true;
    break;
  }
  input.accel = accel; input.reverse = reverse; input.steer = steer; input.handbrake = hb;
}

// ───────────────────────────────────────────────────────────────
// 카메라
// ───────────────────────────────────────────────────────────────
const camPos = new THREE.Vector3();
const camDir = new THREE.Vector3(0, 0, -1);
const v1 = new THREE.Vector3(), v2 = new THREE.Vector3(), v3 = new THREE.Vector3();
const qTmp = new THREE.Quaternion();
const CAM = [{ dist: 7.6, h: 3.0 }, { dist: 13, h: 5.6 }];
let orbit = 0.9;

function flatForward(out) {
  out.set(0, 0, -1).applyQuaternion(vehicle.quat);
  out.y = 0;
  if (out.lengthSq() < 1e-4) out.set(0, 0, -1);
  return out.normalize();
}

function snapCamera() {
  flatForward(camDir);
  const c = CAM[Math.min(1, state.camMode)];
  camPos.copy(vehicle.pos).addScaledVector(camDir, -c.dist);
  camPos.y += c.h;
}

function updateCamera(dt) {
  const pos = vehicle.pos;
  const speed = vehicle.vel.length();
  if (!state.started) {
    orbit += dt * 0.12;
    camera.position.set(pos.x + Math.cos(orbit) * 8.5, pos.y + 2.2, pos.z + Math.sin(orbit) * 8.5);
    const minY = heightAt(camera.position.x, camera.position.z) + 1.2;
    if (camera.position.y < minY) camera.position.y = minY;
    camera.lookAt(pos.x, pos.y + 0.5, pos.z);
    camera.fov = 50;
  } else if (state.camMode === 2) {
    // 보닛 시점
    camera.position.set(0, 0.84, -0.68).applyQuaternion(vehicle.quat).add(pos);
    camera.quaternion.copy(vehicle.quat).multiply(qTmp.setFromAxisAngle(v1.set(1, 0, 0), -0.05));
    camera.fov = 74 + Math.min(10, speed * 0.3);
  } else {
    const c = CAM[state.camMode];
    flatForward(v1);
    // 미끄러질 때는 진행 방향 쪽으로 살짝 돌려서 드리프트 각이 보이게
    if (speed > 4 && vehicle.vel.dot(v1) > 0) {
      v2.copy(vehicle.vel); v2.y = 0; v2.normalize();
      v1.lerp(v2, 0.45).normalize();
    }
    camDir.lerp(v1, 1 - Math.exp(-dt * 3.2)).normalize();
    v3.copy(pos).addScaledVector(camDir, -c.dist);
    v3.y += c.h;
    camPos.lerp(v3, 1 - Math.exp(-dt * 7));
    const minY = heightAt(camPos.x, camPos.z) + 1.3;
    if (camPos.y < minY) camPos.y += (minY - camPos.y) * Math.min(1, dt * 10);
    camera.position.copy(camPos);
    if (state.shake > 0.001) {
      camera.position.x += (Math.random() - 0.5) * state.shake;
      camera.position.y += (Math.random() - 0.5) * state.shake;
    }
    camera.lookAt(pos.x + camDir.x * 3.5, pos.y + 1.15, pos.z + camDir.z * 3.5);
    camera.fov = 60 + Math.min(14, speed * 0.42);
  }
  state.shake *= Math.exp(-dt * 7);
  camera.updateProjectionMatrix();
  sky.position.copy(camera.position);
}

// ───────────────────────────────────────────────────────────────
// 게임 진행
// ───────────────────────────────────────────────────────────────
const S = { h: 0, road: 0, d: 0, ice: 0, rut: 0 };
function fmtTime(t) {
  const m = Math.floor(t / 60), s = t - m * 60;
  return String(m).padStart(2, '0') + ':' + s.toFixed(1).padStart(4, '0');
}

function updateGame(dt) {
  const t = vehicle.t;
  sampleTerrain(vehicle.pos.x, vehicle.pos.z, S);
  vehicle.d = S.d;

  // 체크포인트
  const cpT = state.nextCp * CP_SPACING;
  if (t >= cpT && Math.abs(S.d) < 7) {
    const split = state.time - state.lastCpTime;
    toast(`체크포인트 ${state.nextCp} 통과  ·  구간 ${fmtTime(split)}`, 'good', 3000);
    audio.chime(true);
    state.lastCpTime = state.time;
    state.nextCp++;
  } else if (t >= cpT + 30) {
    state.nextCp = Math.floor(t / CP_SPACING) + 1; // 게이트를 비켜 지나간 경우
  }

  // 최고 기록
  const km = Math.max(0, t - START_T) / 1000;
  if (km > state.best) { state.best = km; state.bestDirty = true; }
  state.bestSaveT += dt;
  if (state.bestDirty && state.bestSaveT > 2) {
    localStorage.setItem('snowtrail.best', state.best.toFixed(3));
    state.bestDirty = false; state.bestSaveT = 0;
  }

  // 전복
  if (vehicle.upY < 0.35 && vehicle.vel.length() < 3) {
    state.flipT += dt;
    if (state.flipT > 1.0 && state.flipT - dt <= 1.0) toast('전복! R 키를 누르면 복구됩니다', 'bad', 3200);
    if (state.flipT > 4.5) resetVehicle(true);
  } else state.flipT = 0;

  // 코스 이탈
  if (Math.abs(S.d) > 85) {
    state.offT += dt;
    if (state.offT > 0.2 && state.offT - dt <= 0.2) toast('코스를 벗어났습니다 — R 키로 도로 복귀', 'bad', 3000);
    if (Math.abs(S.d) > 135) resetVehicle(true);
  } else state.offT = 0;

  // 빙판 경고
  state.iceWarnT -= dt;
  if (vehicle.surface.ice > 0.45 && state.iceWarnT <= 0 && vehicle.vel.length() > 5) {
    toast('빙판 주의 — 가속과 조향을 부드럽게', 'warn', 2000);
    state.iceWarnT = 9;
  }

  // 충돌
  if (vehicle.impact > 2.2) {
    audio.thud(vehicle.impact);
    state.shake = Math.min(0.5, vehicle.impact * 0.04);
    spray.burst(vehicle.pos.x, vehicle.pos.y - 0.4, vehicle.pos.z, Math.min(8, vehicle.impact));
  } else if (vehicle.bottomed > 2.2) {
    audio.thud(vehicle.bottomed * 0.5);
    state.shake = Math.min(0.2, vehicle.bottomed * 0.02);
  }
  vehicle.impact = 0;
  vehicle.bottomed = 0;
}

// ───────────────────────────────────────────────────────────────
// HUD
// ───────────────────────────────────────────────────────────────
const hudCache = {};
function setText(id, s) {
  if (hudCache[id] !== s) { hudCache[id] = s; $(id).textContent = s; }
}
const wheelEls = [0, 1, 2, 3].map((i) => $('w' + i));
const pitchG = $('pitchG'), rollG = $('rollG');

function updateHud() {
  setText('speed', String(Math.round(vehicle.speedKmh)));
  setText('gear', vehicle.gearLabel);
  $('rpmfill').style.width = Math.min(100, (vehicle.rpm / 6500) * 100).toFixed(1) + '%';

  const t = vehicle.t;
  setText('dist', (Math.max(0, t - START_T) / 1000).toFixed(2));
  setText('alt', String(Math.round(vehicle.pos.y - startAlt)));
  setText('time', fmtTime(state.time));
  setText('best', state.best.toFixed(2));
  const cpT = state.nextCp * CP_SPACING;
  const remain = Math.max(0, cpT - t);
  setText('cplabel', '체크포인트 ' + state.nextCp);
  setText('cpdist', Math.round(remain) + ' m');
  $('cpfill').style.width = (100 * Math.min(1, Math.max(0, 1 - remain / CP_SPACING))).toFixed(1) + '%';

  const pitch = THREE.MathUtils.radToDeg(vehicle.pitch), roll = THREE.MathUtils.radToDeg(vehicle.roll);
  pitchG.setAttribute('transform', `rotate(${(-pitch).toFixed(1)})`);
  rollG.setAttribute('transform', `rotate(${(-roll).toFixed(1)})`);
  pitchG.classList.toggle('danger', Math.abs(pitch) > 24);
  rollG.classList.toggle('danger', Math.abs(roll) > 22);
  setText('pitchV', Math.round(pitch) + '°');
  setText('rollV', Math.round(Math.abs(roll)) + '°');

  for (let i = 0; i < 4; i++) {
    const w = vehicle.wheels[i];
    let c = '#3a4552';
    if (w.contact) c = w.sigma < 0.7 ? '#7fe3a1' : w.sigma < 1.3 ? '#ffd166' : '#ff5d4d';
    if (hudCache['w' + i] !== c) { hudCache['w' + i] = c; wheelEls[i].style.background = c; }
    const driven = vehicle.mode !== 0 || i >= 2;
    wheelEls[i].style.opacity = driven ? '1' : '0.45';
  }

  const sf = vehicle.surface;
  const label = sf.ice > 0.4 ? '빙판' : sf.road > 0.5 ? '다져진 눈길' : '깊은 눈';
  if (hudCache.surface !== label) {
    hudCache.surface = label;
    const el = $('surface');
    el.textContent = label;
    el.className = 'chip' + (label === '빙판' ? ' ice' : label === '깊은 눈' ? ' deep' : '');
  }
}

// ───────────────────────────────────────────────────────────────
// 메인 루프
// ───────────────────────────────────────────────────────────────
applyQuality(state.quality);
applyTime(0);
refreshModes();
// 시작 전에 서스펜션을 안정시킨다
for (let i = 0; i < 360; i++) vehicle.step(1 / 240, idleInput);
vehicle.impact = 0; vehicle.bottomed = 0;
const startAlt = vehicle.pos.y;
vehicle.updateVisuals(0.016);
snapCamera();

let last = performance.now();
let clock = 0;
function frame(now) {
  requestAnimationFrame(frame);
  const dt = Math.min(0.05, Math.max(0.001, (now - last) / 1000));
  last = now;
  if (state.external) return; // 녹화처럼 바깥에서 tick() 을 직접 돌리는 중
  tick(dt);
}

/**
 * 한 프레임 진행. opts.input 을 주면 키보드 대신 그 입력을 쓰고,
 * opts.camera(camera, dt) 를 주면 게임 카메라 계산 뒤에 카메라를 덮어쓴다.
 */
function tick(dt, opts = {}) {
  clock += dt;
  if (opts.input) Object.assign(input, opts.input);
  else readInput();

  const sim = !state.paused;
  if (sim) {
    const n = Math.max(1, Math.ceil(dt * 240));
    const h = dt / n;
    const inp = state.started ? input : idleInput;
    for (let i = 0; i < n; i++) vehicle.step(h, inp);
    if (state.started) { state.time += dt; updateGame(dt); }
    else { vehicle.impact = 0; vehicle.bottomed = 0; }
    vehicle.updateVisuals(dt);
    spray.emitFromVehicle(vehicle, dt);
    spray.update(dt, renderer.domElement.height);
    tracks.update(vehicle);
  }

  // 지형 스트리밍 (진행 방향 쪽을 더 멀리)
  const fz = v1.set(0, 0, -1).applyQuaternion(vehicle.quat).z;
  if (fz < -0.3) state.dir = 1; else if (fz > 0.3) state.dir = -1;
  terrain.update(vehicle.t, state.dir, 1);

  updateCamera(dt);
  if (opts.camera) opts.camera(camera, dt);
  sun.position.copy(vehicle.pos).addScaledVector(sunDir, 140);
  sun.target.position.copy(vehicle.pos);
  snowfall.update(clock, camera.position, renderer.domElement.height);
  audio.update(vehicle, state.paused || !state.started);
  if (state.started) updateHud();
  skyUniforms.uTime.value = clock;
  grade.uniforms.uTime.value = clock % 100;
  if (QUALITY[state.quality].post) composer.render(dt);
  else renderer.render(scene, camera);
}
requestAnimationFrame(frame);

window.addEventListener('resize', () => {
  renderer.setSize(window.innerWidth, window.innerHeight);
  composer.setSize(window.innerWidth, window.innerHeight);
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
});
window.addEventListener('beforeunload', () => {
  if (state.bestDirty) localStorage.setItem('snowtrail.best', state.best.toFixed(3));
});

// 디버깅/자동 검증용 핸들
window.__game = {
  vehicle, terrain, state, input, keys, camera, renderer, scene, composer, gtao, bloom, spray, tracks, snowfall, grade,
  tick, snapCamera, applyTime, applyQuality, audio,
};
