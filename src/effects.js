import * as THREE from 'three';
import { heightAt } from './terrain.js';

// ───────────────────────────────────────────────────────────────
// 내리는 눈 — 카메라 주변 상자 안에서 셰이더로 무한 반복
// ───────────────────────────────────────────────────────────────
export class Snowfall {
  constructor(scene, count = 6000) {
    const box = new THREE.Vector3(80, 46, 80);
    const pos = new Float32Array(count * 3);
    const rnd = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      pos[i * 3] = Math.random() * box.x;
      pos[i * 3 + 1] = Math.random() * box.y;
      pos[i * 3 + 2] = Math.random() * box.z;
      rnd[i] = Math.random();
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('aRand', new THREE.BufferAttribute(rnd, 1));
    this.uniforms = {
      uTime: { value: 0 },
      uCam: { value: new THREE.Vector3() },
      uBox: { value: box },
      uWind: { value: new THREE.Vector2(1.6, 0.7) },
      uScale: { value: 60 },
      uColor: { value: new THREE.Color(0xffffff) },
      uOpacity: { value: 0.9 },
    };
    const mat = new THREE.ShaderMaterial({
      uniforms: this.uniforms,
      transparent: true,
      depthWrite: false,
      vertexShader: /* glsl */ `
        uniform float uTime; uniform vec3 uCam; uniform vec3 uBox; uniform vec2 uWind; uniform float uScale;
        attribute float aRand;
        varying float vAlpha;
        void main() {
          vec3 p = position;
          p.y -= uTime * (2.4 + aRand * 1.8);
          p.xz += uWind * uTime * (0.6 + 0.8 * aRand);
          p.x += sin(uTime * 0.9 + aRand * 40.0) * 0.6;
          p.z += cos(uTime * 0.7 + aRand * 23.0) * 0.6;
          p = mod(p - uCam, uBox) - uBox * 0.5 + uCam;
          vec4 mv = viewMatrix * vec4(p, 1.0);
          gl_Position = projectionMatrix * mv;
          float dist = max(0.5, -mv.z);
          gl_PointSize = max(1.5, uScale * (0.55 + 0.9 * aRand) / dist);
          vAlpha = smoothstep(38.0, 24.0, dist) * smoothstep(0.4, 1.6, dist);
        }`,
      fragmentShader: /* glsl */ `
        uniform vec3 uColor; uniform float uOpacity;
        varying float vAlpha;
        void main() {
          float d = length(gl_PointCoord - 0.5);
          float a = smoothstep(0.5, 0.12, d) * vAlpha * uOpacity;
          if (a < 0.01) discard;
          gl_FragColor = vec4(uColor, a);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }`,
    });
    this.points = new THREE.Points(geo, mat);
    this.points.frustumCulled = false;
    this.points.renderOrder = 5;
    scene.add(this.points);
  }

  update(time, camPos, viewportH) {
    this.uniforms.uTime.value = time;
    this.uniforms.uCam.value.copy(camPos);
    this.uniforms.uScale.value = viewportH * 0.055;
  }
}

// ───────────────────────────────────────────────────────────────
// 바퀴가 차올리는 눈보라
// ───────────────────────────────────────────────────────────────
export class Spray {
  constructor(scene, n = 700) {
    this.n = n;
    this.pos = new Float32Array(n * 3);
    this.vel = new Float32Array(n * 3);
    this.life = new Float32Array(n);
    this.maxLife = new Float32Array(n);
    this.size = new Float32Array(n);
    this.alpha = new Float32Array(n);
    this.cursor = 0;
    for (let i = 0; i < n; i++) this.pos[i * 3 + 1] = -9999;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('aSize', new THREE.BufferAttribute(this.size, 1).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('aAlpha', new THREE.BufferAttribute(this.alpha, 1).setUsage(THREE.DynamicDrawUsage));
    this.uniforms = { uScale: { value: 600 }, uColor: { value: new THREE.Color(0xf4f8ff) } };
    const mat = new THREE.ShaderMaterial({
      uniforms: this.uniforms,
      transparent: true,
      depthWrite: false,
      vertexShader: /* glsl */ `
        uniform float uScale;
        attribute float aSize; attribute float aAlpha;
        varying float vAlpha;
        void main() {
          vec4 mv = viewMatrix * vec4(position, 1.0);
          gl_Position = projectionMatrix * mv;
          gl_PointSize = uScale * aSize / max(0.5, -mv.z);
          vAlpha = aAlpha;
        }`,
      fragmentShader: /* glsl */ `
        uniform vec3 uColor;
        varying float vAlpha;
        void main() {
          float d = length(gl_PointCoord - 0.5);
          float a = smoothstep(0.5, 0.0, d) * vAlpha;
          if (a < 0.01) discard;
          gl_FragColor = vec4(uColor, a);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }`,
    });
    this.points = new THREE.Points(geo, mat);
    this.points.frustumCulled = false;
    this.points.renderOrder = 4;
    scene.add(this.points);
    this.acc = [0, 0, 0, 0];
  }

  emit(x, y, z, vx, vy, vz, size, life) {
    const i = this.cursor;
    this.cursor = (i + 1) % this.n;
    this.pos[i * 3] = x; this.pos[i * 3 + 1] = y; this.pos[i * 3 + 2] = z;
    this.vel[i * 3] = vx; this.vel[i * 3 + 1] = vy; this.vel[i * 3 + 2] = vz;
    this.size[i] = size;
    this.life[i] = life; this.maxLife[i] = life;
  }

  /** 차량 바퀴 상태로부터 입자를 뿜는다. */
  emitFromVehicle(v, dt) {
    for (let i = 0; i < 4; i++) {
      const w = v.wheels[i];
      if (!w.contact) continue;
      const slip = Math.abs(w.slipVel);
      const sp = Math.abs(w.vL);
      const deep = 1 - w.road * 0.65;
      const rate = Math.min(130, (slip * 15 + sp * 1.2 * deep + Math.min(3, w.sigma) * sp * 0.4) * deep);
      this.acc[i] += rate * dt;
      while (this.acc[i] >= 1) {
        this.acc[i] -= 1;
        const back = -Math.sign(w.slipVel || w.vL || 1) * (0.5 + Math.min(6, slip) * 0.55);
        const r1 = Math.random() - 0.5, r2 = Math.random(), r3 = Math.random() - 0.5;
        this.emit(
          w.cp.x + r1 * 0.3, w.cp.y + 0.1, w.cp.z + r3 * 0.3,
          w.fwd.x * back + w.side.x * r1 * 2.2 + v.vel.x * 0.35,
          1.0 + r2 * (1.6 + Math.min(5, slip) * 0.5) + v.vel.y * 0.3,
          w.fwd.z * back + w.side.z * r1 * 2.2 + v.vel.z * 0.35,
          0.22 + Math.random() * 0.4 + Math.min(0.4, slip * 0.05),
          0.45 + Math.random() * 0.6,
        );
      }
    }
  }

  burst(x, y, z, strength) {
    const n = Math.min(60, Math.floor(strength * 8));
    for (let k = 0; k < n; k++) {
      const a = Math.random() * 6.283, s = Math.random() * strength * 0.5;
      this.emit(x, y, z, Math.cos(a) * s, 1 + Math.random() * strength * 0.5, Math.sin(a) * s,
        0.35 + Math.random() * 0.5, 0.6 + Math.random() * 0.6);
    }
  }

  update(dt, viewportH) {
    const { pos, vel, life, maxLife, alpha, n } = this;
    for (let i = 0; i < n; i++) {
      if (life[i] <= 0) continue;
      life[i] -= dt;
      if (life[i] <= 0) { pos[i * 3 + 1] = -9999; alpha[i] = 0; continue; }
      const k = 1 - 1.8 * dt;
      vel[i * 3] *= k; vel[i * 3 + 2] *= k;
      vel[i * 3 + 1] -= 6.5 * dt;
      pos[i * 3] += vel[i * 3] * dt;
      pos[i * 3 + 1] += vel[i * 3 + 1] * dt;
      pos[i * 3 + 2] += vel[i * 3 + 2] * dt;
      const f = life[i] / maxLife[i];
      alpha[i] = Math.min(1, f * 1.6) * 0.2;
      this.size[i] += dt * 0.5;
    }
    const g = this.points.geometry;
    g.attributes.position.needsUpdate = true;
    g.attributes.aSize.needsUpdate = true;
    g.attributes.aAlpha.needsUpdate = true;
    this.uniforms.uScale.value = viewportH * 0.9;
  }
}

// ───────────────────────────────────────────────────────────────
// 눈 위에 남는 바퀴 자국 (링 버퍼)
// ───────────────────────────────────────────────────────────────
const SEG = 420; // 바퀴당 구간 수
export class Tracks {
  constructor(scene) {
    const total = SEG * 4;
    this.pos = new Float32Array(total * 6 * 3);
    const geo = new THREE.BufferGeometry();
    this.attr = new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('position', this.attr);
    const mat = new THREE.MeshBasicMaterial({
      color: 0x3c4a60, transparent: true, opacity: 0.3, depthWrite: false, side: THREE.DoubleSide,
      polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3,
    });
    this.mesh = new THREE.Mesh(geo, mat);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 1;
    scene.add(this.mesh);
    this.state = [0, 1, 2, 3].map(() => ({
      has: false, lx: 0, ly: 0, lz: 0, rx: 0, ry: 0, rz: 0, cx: 0, cz: 0, cursor: 0,
    }));
    this.dirty = false;
  }

  clear() {
    this.pos.fill(0);
    for (const s of this.state) s.has = false;
    this.attr.needsUpdate = true;
  }

  update(v) {
    for (let i = 0; i < 4; i++) {
      const w = v.wheels[i], s = this.state[i];
      if (!w.contact) { s.has = false; continue; }
      const x = w.cp.x, z = w.cp.z;
      if (s.has) {
        const dx = x - s.cx, dz = z - s.cz;
        const d2 = dx * dx + dz * dz;
        if (d2 < 0.2) continue;
        if (d2 > 9) s.has = false; // 순간이동/점프 → 끊는다
      }
      const hw = 0.15;
      const lx = x - w.side.x * hw, lz = z - w.side.z * hw;
      const rx = x + w.side.x * hw, rz = z + w.side.z * hw;
      const ly = heightAt(lx, lz) + 0.05, ry = heightAt(rx, rz) + 0.05;
      if (s.has) {
        const o = (i * SEG + s.cursor) * 18;
        const p = this.pos;
        // (prevL, prevR, newL) (prevR, newR, newL)
        p[o] = s.lx; p[o + 1] = s.ly; p[o + 2] = s.lz;
        p[o + 3] = s.rx; p[o + 4] = s.ry; p[o + 5] = s.rz;
        p[o + 6] = lx; p[o + 7] = ly; p[o + 8] = lz;
        p[o + 9] = s.rx; p[o + 10] = s.ry; p[o + 11] = s.rz;
        p[o + 12] = rx; p[o + 13] = ry; p[o + 14] = rz;
        p[o + 15] = lx; p[o + 16] = ly; p[o + 17] = lz;
        s.cursor = (s.cursor + 1) % SEG;
        this.dirty = true;
      }
      s.has = true;
      s.lx = lx; s.ly = ly; s.lz = lz; s.rx = rx; s.ry = ry; s.rz = rz; s.cx = x; s.cz = z;
    }
    if (this.dirty) { this.attr.needsUpdate = true; this.dirty = false; }
  }
}
