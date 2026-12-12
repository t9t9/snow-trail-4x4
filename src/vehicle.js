import * as THREE from 'three';
import { mergeGeometries, toCreasedNormals } from 'three/addons/utils/BufferGeometryUtils.js';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { sampleTerrain, terrainNormal, roadX, roadDX } from './terrain.js';
import { clamp } from './noise.js';

// ───────────────────────────────────────────────────────────────
// 차량 제원
//   로컬 좌표: +X 오른쪽, +Y 위, -Z 전방. 원점 = 무게중심.
// ───────────────────────────────────────────────────────────────
const MASS = 1500, GRAV = 9.81;
const IX = 2100, IY = 2300, IZ = 850;          // 피치 / 요 / 롤 관성
const WR = 0.43;                                // 바퀴 반지름
const REST = 0.55, MINLEN = 0.2;                // 서스펜션 최대/최소 길이
const KS = 26000, CBUMP = 2300, CREB = 3200, KSTOP = 160000;
const WI = 2.6;                                 // 바퀴 관성
const GEARS = [3.6, 2.1, 1.38, 1.0, 0.78];
const FINAL = 4.1, LOWR = 2.72, REVR = 3.4;
export const MODES = ['2H', '4H', '4L'];

// FL, FR, RL, RR
const WHEEL_POS = [
  [-0.86, -0.05, -1.35], [0.86, -0.05, -1.35],
  [-0.86, -0.05, 1.3], [0.86, -0.05, 1.3],
];
// 차체-지면 충돌 검사 지점
const BODY_PTS = [
  [-0.85, -0.3, -2.08], [0.85, -0.3, -2.08], [-0.85, -0.3, 2.05], [0.85, -0.3, 2.05],
  [-0.88, -0.36, 0], [0.88, -0.36, 0], [0, -0.38, -0.7], [0, -0.38, 0.7],
  [-0.76, 1.12, -0.5], [0.76, 1.12, -0.5], [-0.76, 1.12, 1.82], [0.76, 1.12, 1.82],
  [-0.7, 0.55, -1.8], [0.7, 0.55, -1.8],
];
const BODY_CIRCLES = [-1.35, 0, 1.3]; // 나무 충돌용 원 (로컬 z)
const BODY_R = 0.95;

function engineTorque(rpm) {
  const k = (rpm - 3200) / 4400;
  return 300 * Math.max(0.45, 1 - k * k);
}

const _S = { h: 0, road: 0, d: 0, ice: 0, rut: 0 };
const fwd = new THREE.Vector3(), up = new THREE.Vector3(), right = new THREE.Vector3();
const F = new THREE.Vector3(), T = new THREE.Vector3();
const A = new THREE.Vector3(), D = new THREE.Vector3(), P = new THREE.Vector3();
const n = new THREE.Vector3(), rel = new THREE.Vector3(), vP = new THREE.Vector3();
const hw = new THREE.Vector3(), tf = new THREE.Vector3(), ts = new THREE.Vector3();
const tmp = new THREE.Vector3(), tmp2 = new THREE.Vector3();
const qi = new THREE.Quaternion(), tl = new THREE.Vector3(), wl = new THREE.Vector3();

export class Vehicle {
  constructor(scene, terrain) {
    this.terrain = terrain;
    this.pos = new THREE.Vector3();
    this.quat = new THREE.Quaternion();
    this.vel = new THREE.Vector3();
    this.angVel = new THREE.Vector3();
    this.wheels = WHEEL_POS.map((p, i) => ({
      lx: p[0], ly: p[1], lz: p[2], front: i < 2,
      omega: 0, spin: 0, len: 0.41, contact: false,
      cp: new THREE.Vector3(), side: new THREE.Vector3(), fwd: new THREE.Vector3(),
      slipVel: 0, vL: 0, N: 0, road: 1, ice: 0, sigma: 0,
    }));
    this.steer = 0;
    this.throttle = 0;
    this.brake = 0;
    this.handbrake = 0;
    this.reverse = false;
    this.gear = 1;
    this.shiftT = 0;
    this.mode = 1; // 4H
    this.rpm = 850;
    this.rpmRaw = 850;
    this.lightsOn = false;
    this.impact = 0;     // 이번 프레임 최대 충돌 세기 (사운드용)
    this.bottomed = 0;
    this.surface = { road: 1, ice: 0 };
    this.t = 0; this.d = 0;

    this.buildModel();
    scene.add(this.group);
  }

  /** 도로 위 지점 t 에 차를 올려놓는다. */
  reset(t) {
    const x = roadX(t), z = -t;
    const h = sampleTerrain(x, z, _S).h;
    this.pos.set(x, h + 1.05, z);
    const yaw = Math.atan2(-roadDX(t), 1);
    this.quat.setFromAxisAngle(tmp.set(0, 1, 0), yaw);
    this.vel.set(0, 0, 0);
    this.angVel.set(0, 0, 0);
    this.steer = 0; this.throttle = 0; this.brake = 0;
    this.gear = 1; this.reverse = false;
    for (const w of this.wheels) { w.omega = 0; w.len = 0.41; w.contact = false; }
  }

  cycleMode() {
    this.mode = (this.mode + 1) % 3;
    return MODES[this.mode];
  }

  step(dt, input) {
    const q = this.quat, pos = this.pos, vel = this.vel, w = this.angVel;
    const wheels = this.wheels;
    fwd.set(0, 0, -1).applyQuaternion(q);
    up.set(0, 1, 0).applyQuaternion(q);
    right.set(1, 0, 0).applyQuaternion(q);

    F.set(0, -MASS * GRAV, 0);
    T.set(0, 0, 0);
    const speed = vel.length();
    F.addScaledVector(vel, -0.55 * speed); // 공기 저항
    const vF = vel.dot(fwd);

    // ── 조작 ──
    let thrIn = 0, brkIn = 0;
    const acc = input.accel, rev = input.reverse;
    if (acc > 0 && rev > 0) brkIn = 1;
    else if (acc > 0) {
      if (this.reverse && vF < -1.0) brkIn = acc;
      else { this.reverse = false; thrIn = acc; }
    } else if (rev > 0) {
      if (!this.reverse && vF > 1.0) brkIn = rev;
      else { this.reverse = true; thrIn = rev; }
    } else if (speed < 0.8) brkIn = 0.6; // 정차 시 자동 홀드
    this.throttle += (thrIn - this.throttle) * Math.min(1, dt * 5);
    this.brake += (brkIn - this.brake) * Math.min(1, dt * 12);
    this.handbrake = input.handbrake ? 1 : 0;

    const maxSteer = 0.6 / (1 + Math.abs(vF) * 0.06);
    const target = input.steer * maxSteer;
    const rate = (Math.abs(target) < Math.abs(this.steer) ? 3.2 : 2.2) * dt;
    this.steer += clamp(target - this.steer, -rate, rate);

    // ── 구동계 ──
    const mode = this.mode;
    const d0 = mode === 0 ? 2 : 0;
    const nDr = 4 - d0;
    let wAvg = 0;
    for (let i = d0; i < 4; i++) wAvg += wheels[i].omega;
    wAvg /= nDr;
    const range = mode === 2 ? LOWR : 1;
    if (this.reverse) this.gear = 1;
    const ratio = (this.reverse ? -REVR : GEARS[this.gear - 1]) * FINAL * range;
    const rpmW = Math.abs(wAvg * ratio) * 9.549;
    this.shiftT -= dt;
    if (!this.reverse && this.shiftT <= 0) {
      if (rpmW > 3000 + 2400 * this.throttle && this.gear < 5) { this.gear++; this.shiftT = 0.4; }
      else if (rpmW < 1300 + 900 * this.throttle && this.gear > 1) { this.gear--; this.shiftT = 0.3; }
    }
    const stall = 850 + 1500 * this.throttle;
    const rpm = Math.max(stall, rpmW);
    let tq = engineTorque(rpm) * this.throttle;
    if (rpm > 5900) tq *= Math.max(0, 1 - (rpm - 5900) / 400);
    if (this.shiftT > 0.15) tq *= 0.3;
    if (this.reverse) tq *= clamp(1 - (rpmW - 2600) / 600, 0, 1); // 후진 속도 제한 (약 35km/h)
    let Tdr = tq * ratio * 0.9;
    if (this.throttle < 0.05 && rpmW > 900) { // 엔진 브레이크
      const fade = Math.min(1, (rpmW - 900) / 600);
      Tdr -= Math.sign(wAvg) * (20 + 0.012 * rpmW) * Math.abs(ratio) * fade;
    }
    const kv = mode === 2 ? 500 : mode === 1 ? 150 : 80; // 디퍼렌셜 결속
    this.rpmRaw = Math.min(rpm, 6300);
    // 핸드브레이크를 당기면 앞뒤 축 결속을 풀어 뒷바퀴만 잠근다 (랠리카 방식)
    const hbOn = this.handbrake > 0;
    const wFront = (wheels[0].omega + wheels[1].omega) * 0.5;
    const wRear = (wheels[2].omega + wheels[3].omega) * 0.5;

    // ── 바퀴 ──
    D.copy(up).negate();
    let surfRoad = 0, surfIce = 0, nContact = 0;
    for (let i = 0; i < 4; i++) {
      const wh = wheels[i];
      A.set(wh.lx, wh.ly, wh.lz).applyQuaternion(q).add(pos);
      let Ti = 0;
      if (i >= d0) {
        if (hbOn) Ti = wh.front ? Tdr / nDr + kv * (wFront - wh.omega) : kv * (wRear - wh.omega);
        else Ti = Tdr / nDr + kv * (wAvg - wh.omega);
      }
      let Tb = this.brake * (wh.front ? 2600 : 1600);
      if (!wh.front) Tb += this.handbrake * 4500;

      let contact = false, s = 0;
      if (D.y < -0.3) {
        // 서스펜션 레이 ↔ 높이장 교차 (고정점 반복 + 평면 보정)
        s = wh.len + WR;
        P.copy(A).addScaledVector(D, s);
        sampleTerrain(P.x, P.z, _S);
        s -= (P.y - this.ground(_S)) / D.y;
        s = clamp(s, 0, REST + WR + 1.5);
        P.copy(A).addScaledVector(D, s);
        sampleTerrain(P.x, P.z, _S);
        const g = this.ground(_S);
        terrainNormal(P.x, P.z, n, _S.h);
        const dn = D.dot(n);
        if (dn < -0.2) s += ((g - P.y) * n.y) / dn;
        contact = s <= REST + WR;
      }
      wh.contact = contact;

      if (contact) {
        nContact++;
        const comp = REST - (s - WR);
        wh.len = clamp(s - WR, MINLEN, REST);
        P.copy(A).addScaledVector(D, s);
        wh.cp.copy(P);
        rel.copy(P).sub(pos);
        vP.copy(w).cross(rel).add(vel);
        const vn = vP.dot(n);
        let Fs = KS * comp + (vn < 0 ? CBUMP : CREB) * -vn;
        const over = comp - (REST - MINLEN);
        if (over > 0) { Fs += KSTOP * over; if (vn < -1.5) this.bottomed = Math.max(this.bottomed, -vn); }
        Fs = clamp(Fs, 0, 70000);
        wh.N = Fs;
        tmp.copy(n).multiplyScalar(Fs);
        F.add(tmp);
        T.add(tmp2.copy(rel).cross(tmp));

        // 타이어 좌표계
        const st = wh.front ? this.steer : 0;
        hw.set(-Math.sin(st), 0, -Math.cos(st)).applyQuaternion(q);
        tf.copy(hw).addScaledVector(n, -hw.dot(n)).normalize();
        ts.copy(tf).cross(n);
        wh.fwd.copy(tf); wh.side.copy(ts);
        const vL = vP.dot(tf), vS = vP.dot(ts);

        // 노면
        const road = _S.road, ice = _S.ice;
        wh.road = road; wh.ice = ice;
        surfRoad += road; surfIce += ice;
        let mu = 0.34 + (0.54 - 0.34) * road;
        mu += (0.13 - mu) * ice;
        const rr = 0.115 + (0.028 - 0.115) * road;
        const muN = mu * Fs;

        // 결합 슬립 모델
        const vrefL = 0.05 + 0.08 * Math.abs(vL);
        const sx = (wh.omega * WR - vL) / vrefL;
        const sy = (vS / (Math.abs(vL) + 0.25)) * 5.5;
        const sigma = Math.hypot(sx, sy);
        wh.sigma = sigma;
        const gs = sigma < 1 ? sigma * (2 - sigma) : 1 - 0.22 * (1 - Math.exp(-(sigma - 1) / 3));
        const Ksec = sigma > 1e-3 ? (muN * gs) / sigma : muN * 2;
        const KL = Ksec / vrefL;

        // 바퀴 회전: 지면 반력은 암시적으로 적분 (저속에서도 안정)
        const denom = WI + dt * WR * WR * KL;
        let om = (WI * wh.omega + dt * (Ti + WR * KL * vL)) / denom;
        // 간이 ABS: 잠기기 직전이면 제동을 푼다 (핸드브레이크는 예외)
        if (!this.handbrake || wh.front) {
          if (Math.abs(vL) > 2.5 && Math.abs(om * WR) < 0.72 * Math.abs(vL)) Tb *= 0.05;
        }
        if (Tb > 0) {
          const dOm = (dt * Tb) / denom;
          om = Math.abs(om) <= dOm ? 0 : om - Math.sign(om) * dOm;
        }
        wh.omega = om;
        wh.slipVel = om * WR - vL;
        wh.vL = vL;

        let Fl = KL * (om * WR - vL);
        let Fy = -Ksec * sy;
        const mag = Math.hypot(Fl, Fy);
        if (mag > muN && mag > 0) { const k = muN / mag; Fl *= k; Fy *= k; }
        Fl -= rr * Fs * clamp(vL * 1.5, -1, 1); // 구름 저항 (깊은 눈일수록 크다)

        tmp.copy(tf).multiplyScalar(Fl).addScaledVector(ts, Fy);
        F.add(tmp);
        rel.addScaledVector(up, 0.2); // 롤 모멘트를 조금 줄인다
        T.add(tmp2.copy(rel).cross(tmp));
      } else {
        wh.N = 0; wh.sigma = 0; wh.slipVel = 0;
        wh.len = Math.min(REST, wh.len + dt * 2.5);
        let om = wh.omega + (dt * Ti) / WI;
        if (Tb > 0) {
          const dOm = (dt * Tb) / WI;
          om = Math.abs(om) <= dOm ? 0 : om - Math.sign(om) * dOm;
        }
        om -= om * 0.3 * dt;
        wh.omega = om;
      }
      wh.spin += wh.omega * dt;
    }
    if (nContact > 0) { this.surface.road = surfRoad / nContact; this.surface.ice = surfIce / nContact; }
    this.nContact = nContact;

    // ── 차체 ↔ 지면 ──
    for (let i = 0; i < BODY_PTS.length; i++) {
      const bp = BODY_PTS[i];
      P.set(bp[0], bp[1], bp[2]).applyQuaternion(q).add(pos);
      sampleTerrain(P.x, P.z, _S);
      const pen = this.ground(_S) - P.y;
      if (pen <= 0) continue;
      terrainNormal(P.x, P.z, n, _S.h);
      rel.copy(P).sub(pos);
      vP.copy(w).cross(rel).add(vel);
      const vn = vP.dot(n);
      const Fn = clamp(150000 * pen - 9000 * vn, 0, 120000);
      if (vn < -2) this.impact = Math.max(this.impact, -vn);
      tmp.copy(n).multiplyScalar(Fn);
      tmp2.copy(vP).addScaledVector(n, -vn); // 접선 속도
      const vt = tmp2.length();
      tmp.addScaledVector(tmp2, (-0.5 * Fn) / (vt + 0.3));
      F.add(tmp);
      T.add(tmp2.copy(rel).cross(tmp));
    }

    // ── 차체 ↔ 나무/바위/기둥 ──
    this.t = -pos.z;
    for (let c = 0; c < BODY_CIRCLES.length; c++) {
      P.set(0, 0, BODY_CIRCLES[c]).applyQuaternion(q).add(pos);
      const px = P.x, pz = P.z, py = P.y;
      this.terrain.forEachCollider(this.t, (col) => {
        const ddx = px - col.x, ddz = pz - col.z;
        const rr = col.r + BODY_R;
        const d2 = ddx * ddx + ddz * ddz;
        if (d2 >= rr * rr || d2 < 1e-6) return;
        const dist = Math.sqrt(d2);
        const pen = rr - dist;
        n.set(ddx / dist, 0, ddz / dist);
        P.set(px, py, pz);
        rel.copy(P).sub(pos);
        vP.copy(w).cross(rel).add(vel);
        const vn = vP.dot(n);
        const Fn = clamp(260000 * pen - 24000 * vn, 0, 400000);
        if (vn < -1.5) this.impact = Math.max(this.impact, -vn);
        tmp.copy(n).multiplyScalar(Fn);
        tmp2.copy(vP).addScaledVector(n, -vn);
        const vt = tmp2.length();
        tmp.addScaledVector(tmp2, (-0.35 * Fn) / (vt + 0.3));
        F.add(tmp);
        T.add(tmp2.copy(rel).cross(tmp));
      });
    }

    // ── 적분 ──
    vel.addScaledVector(F, dt / MASS);
    qi.copy(q).invert();
    tl.copy(T).applyQuaternion(qi);
    wl.copy(w).applyQuaternion(qi);
    const gx = wl.y * IZ * wl.z - wl.z * IY * wl.y;
    const gy = wl.z * IX * wl.x - wl.x * IZ * wl.z;
    const gz = wl.x * IY * wl.y - wl.y * IX * wl.x;
    wl.x += (dt * (tl.x - gx)) / IX;
    wl.y += (dt * (tl.y - gy)) / IY;
    wl.z += (dt * (tl.z - gz)) / IZ;
    w.copy(wl).applyQuaternion(q);
    w.multiplyScalar(1 - 0.25 * dt);
    if (w.lengthSq() > 144) w.setLength(12);
    if (vel.lengthSq() > 6400) vel.setLength(80);
    pos.addScaledVector(vel, dt);
    const hx = w.x * dt * 0.5, hy = w.y * dt * 0.5, hz = w.z * dt * 0.5;
    const qx = q.x, qy = q.y, qz = q.z, qw = q.w;
    q.x += hx * qw + hy * qz - hz * qy;
    q.y += hy * qw + hz * qx - hx * qz;
    q.z += hz * qw + hx * qy - hy * qx;
    q.w += -hx * qx - hy * qy - hz * qz;
    q.normalize();

    if (!(pos.x === pos.x && q.w === q.w && vel.x === vel.x)) this.reset(Math.max(0, this.t || 0)); // NaN 방어
  }

  /** 바퀴/차체가 닿는 실제 표면: 깊은 눈에서는 조금 가라앉는다. */
  ground(s) {
    return s.h - (0.02 + 0.1 * (1 - s.road));
  }

  // ── 표시용 값 ──
  get speedKmh() { return this.vel.length() * 3.6; }
  get forwardSpeed() { return this.vel.dot(tmp.set(0, 0, -1).applyQuaternion(this.quat)); }
  get pitch() { tmp.set(0, 0, -1).applyQuaternion(this.quat); return Math.asin(clamp(tmp.y, -1, 1)); }
  get roll() {
    tmp.set(1, 0, 0).applyQuaternion(this.quat);
    tmp2.set(0, 1, 0).applyQuaternion(this.quat);
    return Math.atan2(tmp.y, tmp2.y);
  }
  get upY() { return tmp.set(0, 1, 0).applyQuaternion(this.quat).y; }
  get gearLabel() { return this.reverse ? 'R' : 'D' + this.gear; }

  updateVisuals(dt) {
    this.rpm += (this.rpmRaw - this.rpm) * Math.min(1, dt * 12);
    this.group.position.copy(this.pos);
    this.group.quaternion.copy(this.quat);
    const wheels = this.wheels;
    for (let i = 0; i < 4; i++) {
      const wh = wheels[i], g = this.wheelGroups[i];
      g.position.set(wh.lx, wh.ly - wh.len, wh.lz);
      g.rotation.y = wh.front ? this.steer : 0;
      g.children[0].rotation.x = -wh.spin;
    }
    // 일체식 차축이 양쪽 바퀴를 따라 기울어진다 (아티큘레이션)
    for (let a = 0; a < 2; a++) {
      const L = wheels[a * 2], R = wheels[a * 2 + 1];
      const yL = L.ly - L.len, yR = R.ly - R.len;
      const ax = this.axleGroups[a];
      ax.position.set(0, (yL + yR) * 0.5, L.lz);
      ax.rotation.z = Math.atan2(yR - yL, R.lx - L.lx);
    }
    const braking = this.brake > 0.2 && this.vel.lengthSq() > 1;
    this.tailMat.emissiveIntensity = braking ? 7 : this.lightsOn ? 1.8 : 0.25;
    this.reverseMat.emissiveIntensity = this.reverse ? 4 : 0;
  }

  setLights(on) {
    this.lightsOn = on;
    this.headMat.emissiveIntensity = on ? 9 : 0.15;
    this.barMat.emissiveIntensity = on ? 7 : 0.08;
    this.spot.intensity = on ? 950 : 0;
    this.spot2.intensity = on ? 30 : 0;
    for (const b of this.beams) b.visible = on;
    this.beamMat.opacity = 0.11 * this.beamStrength;
  }

  // ───────────────────────────────────────────────────────────────
  // 짚차 모델: 측면 실루엣을 돌출시킨 차체(휠 아치 포함) + 물리 기반 재질
  // ───────────────────────────────────────────────────────────────
  buildModel() {
    const group = new THREE.Group();
    const parts = {};
    const put = (key, geo, x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0) => {
      const g = geo.index ? geo.toNonIndexed() : geo;
      if (rx) g.rotateX(rx);
      if (ry) g.rotateY(ry);
      if (rz) g.rotateZ(rz);
      g.translate(x, y, z);
      (parts[key] || (parts[key] = [])).push(g);
    };
    const rb = (w, h, d, r = 0.03) => new RoundedBoxGeometry(w, h, d, 2, Math.min(r, w * 0.49, h * 0.49, d * 0.49));
    const bx = (w, h, d) => new THREE.BoxGeometry(w, h, d);
    const cyl = (r, h, seg = 16, rTop = r) => new THREE.CylinderGeometry(rTop, r, h, seg);
    const blob = (sx, sy, sz) => { const g = new THREE.SphereGeometry(1, 14, 8); g.scale(sx, sy, sz); return g; };
    const poly = (pts) => new THREE.Shape(pts.map(([z, y]) => new THREE.Vector2(z, y)));
    const HP = Math.PI / 2;
    /** (z, y) 측면 도형을 차폭 방향(x)으로 돌출. 결과는 x 중심 정렬. */
    const extrude = (shape, width, bevel = 0) => {
      const g = new THREE.ExtrudeGeometry(shape, {
        depth: width - 2 * bevel, bevelEnabled: bevel > 0, bevelThickness: bevel, bevelSize: bevel,
        bevelOffset: -bevel, bevelSegments: 2, curveSegments: 20, steps: 1,
      });
      g.rotateY(-HP);
      g.translate((width - 2 * bevel) / 2, 0, 0);
      return toCreasedNormals(g, 0.4);
    };
    const FZ = -1.35, RZ = 1.3;      // 앞/뒤 차축 z
    const AY = -0.42, AR = 0.6;      // 휠 아치 중심 높이 / 반지름
    const hoodY = (z) => 0.503 + (z + 1.9) * 0.064;
    const HOOD_RX = -0.064;

    // 하체에 튄 눈·흙먼지를 셰이더에서 입힌다 (차체 좌표 기준)
    const grime = (mat, amount = 1) => {
      mat.onBeforeCompile = (sh) => {
        sh.vertexShader = sh.vertexShader
          .replace('#include <common>', '#include <common>\nvarying vec3 vLocalPos;')
          .replace('#include <begin_vertex>', '#include <begin_vertex>\nvLocalPos = position;');
        sh.fragmentShader = sh.fragmentShader
          .replace('#include <common>', `#include <common>
            varying vec3 vLocalPos;
            float gHash(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
            float gNoise(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
              return mix(mix(gHash(i), gHash(i + vec2(1.0, 0.0)), f.x), mix(gHash(i + vec2(0.0, 1.0)), gHash(i + vec2(1.0, 1.0)), f.x), f.y); }`)
          .replace('#include <color_fragment>', `#include <color_fragment>
            vec2 gp = vec2(vLocalPos.z + vLocalPos.x * 0.37, vLocalPos.y);
            float gN = gNoise(gp * 5.0) * 0.4 + gNoise(gp * 17.0 + 3.1) * 0.32 + gNoise(gp * 55.0) * 0.28;
            float gA = min(length(vec2(vLocalPos.z - (${FZ.toFixed(2)}), vLocalPos.y - (${AY.toFixed(2)}))),
                           length(vec2(vLocalPos.z - (${RZ.toFixed(2)}), vLocalPos.y - (${AY.toFixed(2)}))));
            float gBack = max(smoothstep(-0.35, 0.45, vLocalPos.z - (${FZ.toFixed(2)})) * step(vLocalPos.z, 0.0), smoothstep(-0.35, 0.45, vLocalPos.z - (${RZ.toFixed(2)})));
            float grime = max(smoothstep(-0.04, -0.36, vLocalPos.y) * 0.75, smoothstep(0.92, 0.6, gA) * (0.25 + 0.55 * gBack));
            grime *= smoothstep(0.4, 0.62, gN + grime * 0.28) * ${amount.toFixed(2)};
            diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.78, 0.81, 0.86), grime);`)
          .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = mix(roughnessFactor, 0.95, grime);')
          .replace('#include <metalnessmap_fragment>', '#include <metalnessmap_fragment>\nmetalnessFactor *= 1.0 - grime;')
          .replace('#include <lights_physical_fragment>', '#include <lights_physical_fragment>\n#ifdef USE_CLEARCOAT\nmaterial.clearcoat *= 1.0 - grime;\n#endif');
      };
      return mat;
    };

    const mats = {
      paint: grime(new THREE.MeshPhysicalMaterial({ color: 0xb9320d, metalness: 0.35, roughness: 0.4, clearcoat: 1, clearcoatRoughness: 0.1 })),
      black: new THREE.MeshStandardMaterial({ color: 0x0d0e10, roughness: 0.7 }),
      flare: grime(new THREE.MeshStandardMaterial({ color: 0x121315, roughness: 0.78 }), 0.4),
      metal: grime(new THREE.MeshStandardMaterial({ color: 0x1b1e22, metalness: 0.7, roughness: 0.5 }), 0.8),
      steel: new THREE.MeshStandardMaterial({ color: 0xb4bcc4, metalness: 1, roughness: 0.2 }),
      red: new THREE.MeshStandardMaterial({ color: 0xc01a1a, roughness: 0.5, metalness: 0.3 }),
      snow: new THREE.MeshStandardMaterial({ color: 0xf1f5fa, roughness: 0.92 }),
      amber: new THREE.MeshStandardMaterial({ color: 0xff8a1a, emissive: 0xff6a00, emissiveIntensity: 0.5, roughness: 0.35 }),
      interior: new THREE.MeshStandardMaterial({ color: 0x1b1816, roughness: 0.9 }),
      seat: new THREE.MeshStandardMaterial({ color: 0x3a3029, roughness: 0.85 }),
      rubber: new THREE.MeshStandardMaterial({ color: 0x0b0b0c, roughness: 0.95, side: THREE.DoubleSide }),
      rim: new THREE.MeshStandardMaterial({ color: 0x8e949b, metalness: 0.95, roughness: 0.32 }),
      rimDark: new THREE.MeshStandardMaterial({ color: 0x08090a, metalness: 0.4, roughness: 0.7 }),
    };
    this.bodyMat = mats.paint;

    // ── 하부 차체 (보닛·펜더·도어·적재함이 한 덩어리, 휠 아치는 도형에서 파낸다) ──
    {
      const s = new THREE.Shape();
      s.moveTo(-1.98, -0.10);
      s.lineTo(-1.98, 0.40);
      s.quadraticCurveTo(-1.98, 0.50, -1.90, 0.503);
      s.lineTo(-0.70, 0.58);
      s.lineTo(1.95, 0.58);
      s.lineTo(1.95, -0.12);
      s.lineTo(1.82, -0.12);
      s.absarc(RZ, AY, AR, Math.atan2(0.30, 0.52), Math.PI - Math.asin(0.08 / AR), false);
      s.lineTo(FZ + 0.595, -0.34);
      s.absarc(FZ, AY, AR, Math.asin(0.08 / AR), Math.atan2(0.32, -0.5075), false);
      s.lineTo(-1.98, -0.10);
      put('paint', extrude(s, 1.56, 0.03));
    }
    // 휠 하우스 안쪽 (맞은편이 비쳐 보이지 않게)
    put('black', bx(0.96, 0.56, 1.16), 0, -0.07, -1.34);
    put('black', bx(1.32, 0.56, 1.14), 0, -0.07, 1.29);
    // 오버 펜더
    for (const zc of [FZ, RZ]) {
      for (const sx of [-1, 1]) {
        const s = new THREE.Shape();
        s.absarc(zc, AY, 0.7, 0.1, Math.PI - 0.1, false);
        s.absarc(zc, AY, AR - 0.005, Math.PI - 0.1, 0.1, true);
        s.closePath();
        put('flare', extrude(s, 0.27, 0.014), sx * 0.905);
        put('snow', blob(0.11, 0.022, 0.3), sx * 0.9, AY + 0.7, zc);          // 펜더 위에 쌓인 눈
        put('black', bx(0.3, 0.3, 0.014), sx * 0.89, -0.43, zc + 0.66);        // 머드 플랩
      }
    }

    // ── 캐빈 ──
    for (const sx of [-1, 1]) {
      const s = poly([[-0.66, 0.56], [-0.38, 1.12], [1.84, 1.12], [1.93, 0.56]]);
      s.holes.push(new THREE.Path([[-0.53, 0.64], [-0.33, 1.04], [0.35, 1.04], [0.35, 0.64]].map(([z, y]) => new THREE.Vector2(z, y))));
      s.holes.push(new THREE.Path([[0.45, 0.64], [0.45, 1.04], [1.10, 1.04], [1.10, 0.64]].map(([z, y]) => new THREE.Vector2(z, y))));
      s.holes.push(new THREE.Path([[1.20, 0.64], [1.20, 1.04], [1.70, 1.04], [1.76, 0.64]].map(([z, y]) => new THREE.Vector2(z, y))));
      put('paint', extrude(s, 0.06, 0.008), sx * 0.71);
      // 창틀 고무 몰딩
      put('black', bx(0.012, 0.03, 2.34), sx * 0.742, 0.615, 0.62);
    }
    {
      const s = new THREE.Shape();
      s.moveTo(-0.43, 1.09);
      s.lineTo(-0.37, 1.145);
      s.quadraticCurveTo(0.7, 1.185, 1.80, 1.145);
      s.lineTo(1.86, 1.09);
      s.closePath();
      put('paint', extrude(s, 1.48, 0.02));
    }
    put('paint', rb(1.42, 0.1, 0.07, 0.02), 0, 0.61, 1.905);      // 뒷유리 아래 프레임
    put('black', bx(1.3, 0.02, 0.1), 0, 0.585, -0.685);            // 카울 통풍구
    put('interior', bx(1.38, 0.02, 2.44), 0, 0.592, 0.66);         // 실내 바닥(어둡게)
    put('interior', rb(1.36, 0.14, 0.26, 0.04), 0, 0.64, -0.42);   // 대시보드
    put('interior', new THREE.TorusGeometry(0.15, 0.018, 6, 18), -0.36, 0.76, -0.22, 0.35);
    for (const sx of [-1, 1]) {
      put('seat', rb(0.44, 0.5, 0.12, 0.05), sx * 0.36, 0.78, 0.2, -0.12);
      put('seat', rb(0.22, 0.16, 0.09, 0.04), sx * 0.36, 1.03, 0.25);
      put('seat', rb(0.22, 0.14, 0.09, 0.04), sx * 0.4, 1.0, 1.08);
    }
    put('seat', rb(1.24, 0.4, 0.12, 0.05), 0, 0.76, 1.05, -0.1);
    // 유리 (한 덩어리의 반투명 프리즘)
    const glassMat = new THREE.MeshPhysicalMaterial({
      color: 0x05080b, roughness: 0.03, metalness: 0, transparent: true, opacity: 0.8,
      envMapIntensity: 1.0, side: THREE.DoubleSide,
    });
    const glass = new THREE.Mesh(extrude(poly([[-0.632, 0.57], [-0.377, 1.10], [1.832, 1.10], [1.915, 0.57]]), 1.4), glassMat);
    glass.userData.noAO = true;
    glass.renderOrder = 2;

    // ── 보닛 ──
    put('paint', rb(0.92, 0.05, 1.06, 0.022), 0, hoodY(-1.3) + 0.012, -1.3, HOOD_RX);   // 파워 벌지
    for (const sx of [-1, 1]) {
      put('black', bx(0.01, 0.012, 1.2), sx * 0.63, hoodY(-1.31) + 0.001, -1.31, HOOD_RX);  // 보닛 틈
      put('black', rb(0.05, 0.03, 0.09, 0.01), sx * 0.66, hoodY(-1.75) + 0.012, -1.75, HOOD_RX); // 보닛 걸쇠
      put('black', rb(0.5, 0.014, 0.022, 0.006), sx * 0.3, 0.665, -0.603);                 // 와이퍼
    }
    put('black', bx(1.26, 0.012, 0.01), 0, hoodY(-1.9) + 0.001, -1.9);
    put('snow', blob(0.62, 0.03, 0.09), 0, 0.59, -0.74);                                  // 와이퍼 아래 눈
    put('snow', blob(0.2, 0.02, 0.26), -0.42, hoodY(-1.2), -1.2);
    put('steel', cyl(0.007, 0.95, 5), -0.7, 1.04, -0.86);                                 // 안테나
    // 스노클
    put('black', rb(0.05, 0.09, 0.3, 0.025), 0.795, 0.5, -0.86);
    put('black', cyl(0.045, 0.72, 10), 0.8, 0.88, -0.56, 0.437);
    put('black', rb(0.11, 0.15, 0.15, 0.04), 0.8, 1.25, -0.42);

    // ── 앞모습: 그릴, 전조등 베젤, 범퍼 ──
    put('black', rb(1.5, 0.36, 0.05, 0.02), 0, 0.27, -1.975);
    for (let i = 0; i < 4; i++) put('steel', rb(0.7, 0.03, 0.03, 0.01), 0, 0.15 + i * 0.08, -2.0);
    put('paint', rb(0.76, 0.05, 0.04, 0.015), 0, 0.455, -1.985);
    for (const sx of [-1, 1]) {
      put('steel', new THREE.TorusGeometry(0.118, 0.016, 8, 24), sx * 0.56, 0.3, -2.0);
      put('amber', rb(0.2, 0.045, 0.03, 0.012), sx * 0.56, 0.135, -2.0);
      put('amber', rb(0.02, 0.05, 0.1, 0.01), sx * 0.786, 0.3, -1.75);      // 사이드 마커
      put('red', rb(0.05, 0.1, 0.1, 0.02), sx * 0.34, -0.2, -2.19);          // 견인 고리
    }
    put('metal', rb(1.74, 0.2, 0.2, 0.04), 0, -0.2, -2.08);
    put('metal', rb(0.7, 0.1, 0.24, 0.03), 0, -0.06, -2.07);                  // 윈치 받침
    put('black', rb(0.34, 0.12, 0.16, 0.03), 0, 0.02, -2.07);                 // 윈치
    put('steel', cyl(0.05, 0.2, 12), 0, 0.02, -2.085, 0, 0, HP);
    put('steel', rb(0.3, 0.07, 0.025, 0.01), 0, -0.2, -2.185);                // 페어리드
    put('metal', new THREE.TorusGeometry(0.33, 0.03, 8, 20, Math.PI), 0, -0.1, -2.12);
    put('snow', blob(0.5, 0.025, 0.07), -0.4, -0.095, -2.1);
    put('metal', rb(0.9, 0.025, 0.5, 0.01), 0, -0.36, -1.78, 0.3);            // 스키드 플레이트
    put('snow', rb(0.34, 0.11, 0.012, 0.004), 0.5, -0.2, -2.185);             // 번호판

    // ── 옆모습: 도어 라인, 손잡이, 미러, 사이드 스텝 ──
    for (const sx of [-1, 1]) {
      put('black', bx(0.008, 0.88, 0.012), sx * 0.781, 0.14, -0.64);
      put('black', bx(0.008, 0.88, 0.012), sx * 0.781, 0.14, 0.41);
      put('black', bx(0.008, 0.38, 0.012), sx * 0.781, 0.39, 1.16);
      put('black', rb(0.022, 0.032, 0.14, 0.01), sx * 0.79, 0.45, 0.26);
      put('black', rb(0.022, 0.032, 0.14, 0.01), sx * 0.79, 0.45, 1.02);
      put('black', rb(0.14, 0.03, 0.04, 0.01), sx * 0.82, 0.68, -0.56);
      put('black', rb(0.07, 0.17, 0.21, 0.03), sx * 0.93, 0.7, -0.56);
      put('steel', bx(0.045, 0.13, 0.004), sx * 0.93, 0.7, -0.452);
      put('snow', blob(0.035, 0.014, 0.1), sx * 0.93, 0.79, -0.56);
      put('metal', cyl(0.045, 1.36, 12), sx * 0.9, -0.37, -0.02, HP);
      for (const zz of [-0.5, -0.02, 0.46]) put('metal', bx(0.16, 0.04, 0.06), sx * 0.82, -0.37, zz);
      put('snow', blob(0.035, 0.014, 0.5), sx * 0.9, -0.33, -0.02);
      put('metal', rb(0.11, 0.13, 3.8, 0.02), sx * 0.4, -0.4, 0.0);            // 프레임 레일
      put('steel', cyl(0.03, 0.46, 8), sx * 0.52, -0.2, FZ + 0.14, 0.2);       // 쇼크
      put('steel', cyl(0.03, 0.46, 8), sx * 0.52, -0.2, RZ - 0.14, -0.2);
    }
    put('black', cyl(0.075, 0.006, 20), -0.781, 0.38, 1.62, 0, 0, HP);         // 주유구
    put('paint', cyl(0.064, 0.008, 20), -0.783, 0.38, 1.62, 0, 0, HP);

    // ── 뒷모습 ──
    for (const sx of [-1, 1]) {
      put('black', bx(0.012, 0.66, 0.008), sx * 0.6, 0.25, 1.951);
      put('red', rb(0.1, 0.05, 0.03, 0.01), sx * 0.7, -0.2, 2.115);            // 반사판
    }
    put('metal', rb(1.74, 0.18, 0.18, 0.04), 0, -0.2, 2.03);
    put('snow', blob(0.45, 0.022, 0.06), 0.35, -0.105, 2.03);
    put('metal', rb(0.14, 0.4, 0.07, 0.02), 0, 0.22, 1.975);                   // 스페어 브래킷
    put('snow', rb(0.34, 0.11, 0.012, 0.004), -0.5, 0.05, 1.957);              // 번호판
    put('red', rb(0.4, 0.03, 0.03, 0.01), 0, 1.07, 1.87);                      // 보조 제동등 자리
    put('steel', cyl(0.035, 0.4, 10), 0.52, -0.4, 1.95, HP);                   // 배기구
    put('metal', cyl(0.03, 2.2, 8), 0.1, -0.42, 0, HP);                        // 구동축
    put('metal', rb(0.6, 0.18, 0.7, 0.04), -0.1, -0.4, 0.5);                   // 연료 탱크

    // ── 루프 랙, 라이트 바, 쌓인 눈 ──
    for (const sx of [-1, 1]) {
      put('black', cyl(0.018, 1.9, 8), sx * 0.62, 1.265, 0.72, HP);
      for (const zz of [-0.1, 0.72, 1.54]) put('black', bx(0.05, 0.1, 0.08), sx * 0.62, 1.2, zz);
    }
    for (let i = 0; i < 7; i++) put('black', bx(1.24, 0.014, 0.06), 0, 1.24, -0.2 + i * 0.307);
    put('black', rb(1.02, 0.075, 0.075, 0.02), 0, 1.275, -0.3);
    put('snow', blob(0.6, 0.085, 0.86), 0, 1.25, 0.82);
    put('snow', blob(0.34, 0.07, 0.42), -0.18, 1.285, 0.42);
    put('snow', blob(0.3, 0.06, 0.4), 0.24, 1.285, 1.2);

    for (const key of Object.keys(parts)) {
      const mesh = new THREE.Mesh(mergeGeometries(parts[key]), mats[key]);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      group.add(mesh);
    }
    group.add(glass);

    // ── 등화류 ──
    this.headMat = new THREE.MeshStandardMaterial({ color: 0xfff6d8, emissive: 0xfff0c0, emissiveIntensity: 0.15, roughness: 0.15, metalness: 0.3 });
    this.tailMat = new THREE.MeshStandardMaterial({ color: 0x7a0f0f, emissive: 0xff1a10, emissiveIntensity: 0.25, roughness: 0.25 });
    this.reverseMat = new THREE.MeshStandardMaterial({ color: 0xdddddd, emissive: 0xffffff, emissiveIntensity: 0 });
    this.barMat = new THREE.MeshStandardMaterial({ color: 0xfff6d8, emissive: 0xfff3d0, emissiveIntensity: 0.08, roughness: 0.2 });
    const lampGeo = new THREE.SphereGeometry(0.108, 18, 10, 0, Math.PI * 2, 0, HP);
    lampGeo.scale(1, 0.35, 1);
    lampGeo.rotateX(-HP);
    const fogGeo = new THREE.CylinderGeometry(0.06, 0.06, 0.04, 14);
    fogGeo.rotateX(HP);
    for (const sx of [-1, 1]) {
      const hl = new THREE.Mesh(lampGeo, this.headMat);
      hl.position.set(sx * 0.56, 0.3, -1.99);
      group.add(hl);
      const fl = new THREE.Mesh(fogGeo, this.headMat);
      fl.position.set(sx * 0.66, -0.2, -2.185);
      group.add(fl);
      const tlamp = new THREE.Mesh(rb(0.13, 0.3, 0.05, 0.02), this.tailMat);
      tlamp.position.set(sx * 0.69, 0.33, 1.955);
      group.add(tlamp);
      const rlamp = new THREE.Mesh(rb(0.13, 0.08, 0.05, 0.02), this.reverseMat);
      rlamp.position.set(sx * 0.69, 0.11, 1.955);
      group.add(rlamp);
    }
    for (let i = 0; i < 6; i++) {
      const lamp = new THREE.Mesh(rb(0.14, 0.05, 0.03, 0.01), this.barMat);
      lamp.position.set(-0.4 + i * 0.16, 1.275, -0.34);
      group.add(lamp);
    }

    // 전조등 조명
    this.spot = new THREE.SpotLight(0xfff1cf, 0, 0, 0.46, 0.75, 2);
    this.spot.position.set(0, 0.45, -2.0);
    this.spot.target.position.set(0, -0.4, -30);
    group.add(this.spot, this.spot.target);
    this.spot2 = new THREE.SpotLight(0xfff1cf, 0, 0, 0.95, 1.0, 2);
    this.spot2.position.set(0, 0.7, -2.0);
    this.spot2.target.position.set(0, -1.0, -9);
    group.add(this.spot2, this.spot2.target);

    // 눈발 속에 보이는 빛줄기 (가산 혼합 원뿔)
    const beamGeo = new THREE.ConeGeometry(2.7, 17, 24, 6, true);
    beamGeo.rotateX(HP);
    beamGeo.translate(0, 0, -8.5);
    {
      const p = beamGeo.attributes.position;
      const col = new Float32Array(p.count * 3);
      for (let i = 0; i < p.count; i++) {
        const k = Math.pow(Math.max(0, 1 + p.getZ(i) / 17), 2.2);
        col[i * 3] = k; col[i * 3 + 1] = k * 0.95; col[i * 3 + 2] = k * 0.82;
      }
      beamGeo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    }
    this.beamStrength = 1;
    this.beamMat = new THREE.MeshBasicMaterial({
      vertexColors: true, transparent: true, opacity: 0.11, blending: THREE.AdditiveBlending,
      depthWrite: false, side: THREE.DoubleSide, fog: false,
    });
    this.beams = [];
    for (const sx of [-1, 1]) {
      const beam = new THREE.Mesh(beamGeo, this.beamMat);
      beam.position.set(sx * 0.56, 0.3, -2.0);
      beam.rotation.x = -0.035;
      beam.visible = false;
      beam.userData.noAO = true;
      beam.renderOrder = 3;
      group.add(beam);
      this.beams.push(beam);
    }

    // ── 바퀴: 머드 타이어 + 6 스포크 알로이 휠 ──
    const wp = {};
    const wput = (key, geo) => {
      (wp[key] || (wp[key] = [])).push(geo.index ? geo.toNonIndexed() : geo);
    };
    const around = (geo, a) => { geo.rotateX(a); return geo; };
    {
      const prof = [
        [0.292, -0.135], [0.325, -0.162], [0.385, -0.172], [0.415, -0.16], [0.43, -0.125],
        [0.43, 0.125], [0.415, 0.16], [0.385, 0.172], [0.325, 0.162], [0.292, 0.135],
      ].map(([r, y]) => new THREE.Vector2(r, y));
      const tyre = new THREE.LatheGeometry(prof, 40);
      tyre.rotateZ(HP);
      wput('rubber', tyre);
      const N = 24;
      for (let i = 0; i < N; i++) {
        const a = (i / N) * Math.PI * 2;
        const sg = i % 2 ? 1 : -1;
        const c = bx(0.105, 0.034, 0.062);                 // 중앙 블록 (지그재그)
        c.rotateY(sg * 0.4);
        c.translate(sg * 0.035, WR + 0.006, 0);
        wput(i % 6 === 0 ? 'snow' : 'rubber', around(c, a));
        for (const sx of [-1, 1]) {
          const s = bx(0.07, 0.036, 0.074);                // 숄더 블록
          s.translate(sx * 0.128, WR + 0.004, 0);
          wput('rubber', around(s, a + (sx > 0 ? 0.13 : 0)));
          if (i % 2 === 0) {
            const b = bx(0.022, 0.07, 0.06);               // 사이드월 돌기
            b.translate(sx * 0.17, WR - 0.045, 0);
            wput('rubber', around(b, a + 0.065));
          }
        }
      }
      // 림
      const barrel = cyl(0.29, 0.25, 28);
      barrel.rotateZ(HP);
      wput('rimDark', barrel);
      for (const sx of [-1, 1]) {
        const lip = new THREE.TorusGeometry(0.292, 0.02, 8, 36);
        lip.rotateY(HP);
        lip.translate(sx * 0.14, 0, 0);
        wput('rim', lip);
        const disc = cyl(0.2, 0.012, 24);                  // 브레이크 디스크
        disc.rotateZ(HP);
        disc.translate(sx * 0.128, 0, 0);
        wput('steel', disc);
        for (let i = 0; i < 6; i++) {
          const a = (i / 6) * Math.PI * 2;
          const sp = rb(0.032, 0.215, 0.07, 0.012);        // 스포크
          sp.translate(sx * 0.143, 0.18, 0);
          wput('rim', around(sp, a));
          const nut = cyl(0.014, 0.03, 6);
          nut.rotateZ(HP);
          nut.translate(sx * 0.168, 0.058, 0);
          wput('steel', around(nut, a + 0.52));
        }
        const hub = cyl(0.09, 0.04, 18);
        hub.rotateZ(HP);
        hub.translate(sx * 0.15, 0, 0);
        wput('rim', hub);
        const cap = cyl(0.04, 0.02, 14);
        cap.rotateZ(HP);
        cap.translate(sx * 0.172, 0, 0);
        wput('rimDark', cap);
      }
    }
    const wkeys = ['rubber', 'rim', 'rimDark', 'steel', 'snow'];
    const wheelGeo = mergeGeometries(wkeys.map((k) => mergeGeometries(wp[k])), true);
    const wheelMats = wkeys.map((k) => mats[k]);
    this.wheelGroups = [];
    for (let i = 0; i < 4; i++) {
      const steerG = new THREE.Group();
      const mesh = new THREE.Mesh(wheelGeo, wheelMats);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      steerG.add(mesh);
      group.add(steerG);
      this.wheelGroups.push(steerG);
    }
    // 스페어 타이어
    const spare = new THREE.Mesh(wheelGeo, wheelMats);
    spare.rotation.y = HP;
    spare.position.set(0, 0.24, 2.17);
    spare.castShadow = true;
    group.add(spare);
    const spareSnow = new THREE.Mesh(blob(0.27, 0.045, 0.15), mats.snow);
    spareSnow.position.set(0, 0.675, 2.17);
    group.add(spareSnow);

    // ── 일체식 차축 (바퀴를 따라 움직인다) ──
    const axleGeo = (() => {
      const list = [];
      const tube = cyl(0.055, 1.62, 12).toNonIndexed();
      tube.rotateZ(HP);
      list.push(tube);
      const diff = new THREE.SphereGeometry(0.16, 14, 10).toNonIndexed();
      diff.scale(1, 1, 1.15);
      diff.translate(0.14, 0, 0);
      list.push(diff);
      for (const sx of [-1, 1]) {                            // 코일 스프링 받침
        const perch = cyl(0.075, 0.2, 10).toNonIndexed();
        perch.translate(sx * 0.52, 0.12, 0);
        list.push(perch);
      }
      return mergeGeometries(list);
    })();
    this.axleGroups = [];
    for (let a = 0; a < 2; a++) {
      const ax = new THREE.Mesh(axleGeo, mats.metal);
      ax.castShadow = true;
      group.add(ax);
      this.axleGroups.push(ax);
    }
    this.group = group;
  }
}
