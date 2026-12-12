import * as THREE from 'three';
import { mergeGeometries, mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { vnoise, fbm, mulberry32, smoothstep, clamp, hash2 } from './noise.js';

// ───────────────────────────────────────────────────────────────
// 도로/지형 함수
//   도로는 진행 거리 t(= -z) 를 따라 끝없이 이어지고, 좌우로 굽이치며 오르내린다.
//   지형 높이는 완전히 해석적인 함수라서 메시와 물리가 항상 일치한다.
// ───────────────────────────────────────────────────────────────

export const ROAD_HALF = 3.2;   // 도로 반폭 (m)
export const CHUNK_LEN = 64;    // 청크 길이 (m)
export const CP_SPACING = 500;  // 체크포인트 간격 (m)

export function roadX(t) {
  return 55 * Math.sin(t * 0.0061 + 0.5) + 24 * Math.sin(t * 0.0143 + 2.1) + 7 * Math.sin(t * 0.031 + 4.0);
}
export function roadDX(t) {
  return 0.3355 * Math.cos(t * 0.0061 + 0.5) + 0.3432 * Math.cos(t * 0.0143 + 2.1) + 0.217 * Math.cos(t * 0.031 + 4.0);
}
export function roadY(t) {
  return 38 * Math.sin(t * 0.0027 + 1.0) + 14 * Math.sin(t * 0.0083) + 7 * Math.sin(t * 0.021 + 2.0);
}
export function roadDY(t) {
  return 0.1026 * Math.cos(t * 0.0027 + 1.0) + 0.1162 * Math.cos(t * 0.0083) + 0.147 * Math.cos(t * 0.021 + 2.0);
}

/**
 * (x, z) 의 지형 정보를 o 에 채운다.
 *  o.h    높이
 *  o.road 도로 마스크 0..1
 *  o.d    도로 중심선까지의 부호 있는 수직 거리
 *  o.ice  빙판 0..1
 *  o.rut  바퀴 자국(진흙) 0..1
 */
export function sampleTerrain(x, z, o) {
  const t0 = -z;
  const cx = roadX(t0);
  const dx = roadDX(t0);
  const inv = 1 / (1 + dx * dx);
  const off = x - cx;
  const d = off * Math.sqrt(inv);
  const ad = Math.abs(d);
  const t = t0 + off * dx * inv; // 중심선 위 가장 가까운 점의 t (1차 근사)
  const ry = roadY(t);

  const road = 1 - smoothstep(ROAD_HALF - 0.7, ROAD_HALF + 0.9, ad);
  const w = smoothstep(ROAD_HALF, ROAD_HALF + 14, ad);

  let hRoad = ry, hNat = ry, rut = 0;
  if (w < 1) {
    const und = (vnoise(x * 0.11 + 31.7, z * 0.11 + 5.3) - 0.5) * 0.30;   // 완만한 요철
    const bump = (vnoise(x * 0.45 + 3.1, z * 0.45 + 77.7) - 0.5) * 0.13;  // 자잘한 요철
    const pot = vnoise(x * 0.25 + 70.2, z * 0.25 + 13.9);                 // 포트홀
    const r1 = (ad - 0.9) / 0.42;
    rut = Math.exp(-r1 * r1);
    hRoad = ry + und + bump - 0.06 * rut - (pot > 0.8 ? (pot - 0.8) * 0.6 : 0);
  }
  if (w > 0) {
    const tilt = 0.26 * Math.sin(t * 0.0041 + 0.7) + 0.14 * Math.sin(t * 0.0113 + 2.2);
    const far = ad > 30 ? ad - 30 : 0;
    const wall = 0.0009 * far * far;
    const w2 = smoothstep(ROAD_HALF + 4, 90, ad);
    const big = (fbm(x * 0.011 + 100, z * 0.011 + 100, 4) - 0.5) * 46 * w2;
    const mid = (fbm(x * 0.045, z * 0.045, 3) - 0.5) * 5.0;
    const small = (vnoise(x * 0.19 + 9.3, z * 0.19 + 4.1) - 0.5) * 0.5;
    hNat = ry + tilt * d + wall + big + mid + small + 0.18;
  }
  let h = hRoad * (1 - w) + hNat * w;

  // 도로 가장자리에 밀려 쌓인 눈둑
  const b = (ad - (ROAD_HALF + 1.3)) / 0.9;
  h += 0.32 * Math.exp(-b * b);

  let ice = 0;
  if (road > 0.01 && t0 > 140) {
    ice = road * smoothstep(0.66, 0.74, vnoise(x * 0.03 + 50.5, z * 0.03 + 20.5)) * smoothstep(140, 220, t0);
  }

  o.h = h; o.road = road; o.d = d; o.ice = ice; o.rut = rut * road;
  return o;
}

const _s = { h: 0, road: 0, d: 0, ice: 0, rut: 0 };
const _s2 = { h: 0, road: 0, d: 0, ice: 0, rut: 0 };

export function heightAt(x, z) {
  return sampleTerrain(x, z, _s).h;
}

/** 지형 법선 (전방 차분) */
export function terrainNormal(x, z, out, h0) {
  const e = 0.3;
  const h = h0 === undefined ? sampleTerrain(x, z, _s2).h : h0;
  const hx = sampleTerrain(x + e, z, _s2).h;
  const hz = sampleTerrain(x, z + e, _s2).h;
  out.set(-(hx - h) / e, 1, -(hz - h) / e).normalize();
  return out;
}

// ───────────────────────────────────────────────────────────────
// 청크 메시
// ───────────────────────────────────────────────────────────────

// 가로 방향 격자: 도로 근처는 촘촘하게, 멀수록 성기게
const COLS = (() => {
  const p = [];
  let v = 0;
  while (v < 6 - 1e-6) { v += 0.5; p.push(v); }
  while (v < 40 - 1e-6) { v += 1; p.push(v); }
  let step = 1;
  while (v < 250) { step *= 1.3; v += step; p.push(v); }
  return [...p.slice().reverse().map((q) => -q), 0, ...p];
})();
const COLS_PAD = (() => {
  const n = COLS.length;
  const e = COLS[n - 1] - COLS[n - 2];
  return [COLS[0] - e, ...COLS, COLS[n - 1] + e];
})();

// ───────────────────────────────────────────────────────────────
// 절차적 텍스처
// ───────────────────────────────────────────────────────────────
function makeGrainTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 512;
  const g = c.getContext('2d');
  const img = g.createImageData(512, 512);
  const rnd = mulberry32(1234);
  for (let i = 0; i < 512 * 512; i++) {
    let v = 226 + rnd() * 29;
    if (rnd() > 0.994) v = 255;      // 눈 결정
    else if (rnd() > 0.988) v -= 20; // 작은 그늘
    img.data[i * 4] = v; img.data[i * 4 + 1] = v; img.data[i * 4 + 2] = Math.min(255, v + 2); img.data[i * 4 + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

/** 타일링되는 눈 표면 노멀맵 (바람결 + 잔요철) */
function makeSnowNormalTexture() {
  const N = 512;
  const hgt = new Float32Array(N * N);
  const pn = (x, y, period, seed) => {
    const ix = Math.floor(x), iy = Math.floor(y);
    const fx = x - ix, fy = y - iy;
    const u = fx * fx * (3 - 2 * fx), v = fy * fy * (3 - 2 * fy);
    const w = (i) => ((i % period) + period) % period;
    const a = hash2(w(ix) + seed * 131, w(iy) + seed * 71), b = hash2(w(ix + 1) + seed * 131, w(iy) + seed * 71);
    const c = hash2(w(ix) + seed * 131, w(iy + 1) + seed * 71), d = hash2(w(ix + 1) + seed * 131, w(iy + 1) + seed * 71);
    return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
  };
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const u = x / N, v = y / N;
      // 바람 방향으로 길쭉한 물결 + 등방성 요철
      hgt[y * N + x] =
        0.55 * pn(u * 6, v * 12, 6, 1) +
        0.5 * pn(u * 12, v * 12, 12, 2) +
        0.28 * pn(u * 28, v * 28, 28, 3) +
        0.16 * pn(u * 64, v * 64, 64, 4) +
        0.08 * pn(u * 128, v * 128, 128, 5);
    }
  }
  const data = new Uint8Array(N * N * 4);
  const S = 26;
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const xl = hgt[y * N + ((x + N - 1) % N)], xr = hgt[y * N + ((x + 1) % N)];
      const yd = hgt[((y + N - 1) % N) * N + x], yu = hgt[((y + 1) % N) * N + x];
      let nx = -(xr - xl) * S, ny = -(yu - yd) * S, nz = 1;
      const l = 1 / Math.hypot(nx, ny, nz);
      nx *= l; ny *= l; nz *= l;
      const i = (y * N + x) * 4;
      data[i] = (nx * 0.5 + 0.5) * 255; data[i + 1] = (ny * 0.5 + 0.5) * 255; data[i + 2] = (nz * 0.5 + 0.5) * 255; data[i + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, N, N, THREE.RGBAFormat);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 8;
  tex.needsUpdate = true;
  return tex;
}

function makeGrassTexture() {
  const c = document.createElement('canvas');
  c.width = 256; c.height = 128;
  const g = c.getContext('2d');
  const rnd = mulberry32(77);
  g.lineCap = 'round';
  for (let i = 0; i < 70; i++) {
    const x = 20 + rnd() * 216;
    const h = 40 + rnd() * 80;
    const lean = (rnd() - 0.5) * 60;
    const tone = 120 + rnd() * 90;
    g.strokeStyle = `rgb(${tone | 0},${(tone * 0.8) | 0},${(tone * 0.42) | 0})`;
    g.lineWidth = 1.2 + rnd() * 1.8;
    g.beginPath();
    g.moveTo(x, 128);
    g.quadraticCurveTo(x + lean * 0.2, 128 - h * 0.6, x + lean, 128 - h);
    g.stroke();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

// ───────────────────────────────────────────────────────────────
// 소품 지오메트리
// ───────────────────────────────────────────────────────────────
function paint(geo, fn) {
  const g = geo.index ? geo.toNonIndexed() : geo;
  const pos = g.attributes.position;
  const nor = g.attributes.normal;
  const col = new Float32Array(pos.count * 3);
  const c = [0, 0, 0];
  for (let i = 0; i < pos.count; i++) {
    fn(pos.getX(i), pos.getY(i), pos.getZ(i), nor.getY(i), c);
    col[i * 3] = c[0]; col[i * 3 + 1] = c[1]; col[i * 3 + 2] = c[2];
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return g;
}

/** 캔버스 → 알파 컷아웃용 텍스처. 투명 픽셀의 RGB 를 채워 밉맵에서 테두리가 검게 번지지 않게 한다. */
function cutoutTexture(canvas, fill) {
  const W = canvas.width, H = canvas.height;
  const src = canvas.getContext('2d').getImageData(0, 0, W, H).data;
  const data = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const s = ((H - 1 - y) * W + x) * 4, d = (y * W + x) * 4; // 세로 뒤집기 (v=0 이 아래)
      const al = src[s + 3] / 255;
      data[d] = src[s] * al + fill[0] * (1 - al);
      data[d + 1] = src[s + 1] * al + fill[1] * (1 - al);
      data[d + 2] = src[s + 2] * al + fill[2] * (1 - al);
      data[d + 3] = src[s + 3];
    }
  }
  const tex = new THREE.DataTexture(data, W, H, THREE.RGBAFormat);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = 8;
  tex.needsUpdate = true;
  return tex;
}

// ── 나무용 텍스처 ──

/** 위에서 내려다본 전나무 가지: 잔가지 + 바늘잎 + 그 위에 얹힌 눈 */
function makeBranchTexture() {
  const W = 512, H = 256;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const g = c.getContext('2d');
  const rnd = mulberry32(4242);
  g.lineCap = 'round';
  const twigs = [{ x0: -4, y0: H / 2, x1: 498, y1: H / 2, w: 1 }];
  for (let x = 26; x < 470; x += 22 + rnd() * 9) {
    for (const side of [-1, 1]) {
      const len = (128 * (1 - x / 540) + 22) * (0.78 + rnd() * 0.4);
      const ang = side * (0.8 + rnd() * 0.35);
      twigs.push({ x0: x, y0: H / 2, x1: x + Math.cos(ang) * len, y1: H / 2 + Math.sin(ang) * len, w: 0.7 });
    }
  }
  // 1) 빽빽한 바탕 (멀리서도 형태가 유지되도록)
  g.strokeStyle = '#11261a';
  for (const t of twigs) {
    g.lineWidth = 15 * t.w;
    g.beginPath(); g.moveTo(t.x0, t.y0); g.lineTo(t.x1, t.y1); g.stroke();
  }
  // 2) 바늘잎
  for (const t of twigs) {
    const dx = t.x1 - t.x0, dy = t.y1 - t.y0;
    const len = Math.hypot(dx, dy), a = Math.atan2(dy, dx);
    for (let s = 0; s < len; s += 2.6) {
      const px = t.x0 + (dx * s) / len, py = t.y0 + (dy * s) / len;
      for (const side of [-1, 1]) {
        const na = a + side * (0.6 + rnd() * 0.5);
        const nl = (8 + rnd() * 8) * (t.w === 1 ? 1.15 : 1);
        g.strokeStyle = `hsl(${128 + rnd() * 26}, ${28 + rnd() * 20}%, ${11 + rnd() * 17}%)`;
        g.lineWidth = 1.3 + rnd() * 0.9;
        g.beginPath(); g.moveTo(px, py); g.lineTo(px + Math.cos(na) * nl, py + Math.sin(na) * nl); g.stroke();
      }
    }
  }
  // 3) 나무색 잔가지
  g.strokeStyle = '#3a2a1c';
  for (const t of twigs) {
    g.lineWidth = 2.6 * t.w;
    g.beginPath(); g.moveTo(t.x0, t.y0); g.lineTo(t.x1, t.y1); g.stroke();
  }
  // 4) 눈: 가지 위에 뭉쳐 쌓인다 (아래쪽에 푸른 그늘)
  const blobs = [];
  for (const t of twigs) {
    const dx = t.x1 - t.x0, dy = t.y1 - t.y0;
    const len = Math.hypot(dx, dy);
    for (let s = 4; s < len * 0.9; s += 5 + rnd() * 4) {
      if (rnd() < 0.2) continue;
      const k = s / len;
      blobs.push([
        t.x0 + dx * k + (rnd() - 0.5) * 5, t.y0 + dy * k + (rnd() - 0.5) * 5,
        (t.w === 1 ? 10.5 : 7.5) * (1 - 0.45 * k) * (0.7 + rnd() * 0.6),
      ]);
    }
  }
  g.fillStyle = '#b9c7dc';
  for (const b of blobs) { g.beginPath(); g.arc(b[0] + 1.5, b[1] + 2.2, b[2], 0, 6.283); g.fill(); }
  g.fillStyle = '#f3f7fd';
  for (const b of blobs) { g.beginPath(); g.arc(b[0], b[1], b[2] * 0.92, 0, 6.283); g.fill(); }
  return cutoutTexture(c, [22, 44, 30]);
}

/** 세로 줄무늬 나무껍질 (버텍스 컬러에 곱해 쓴다) */
function makeBarkTexture() {
  const c = document.createElement('canvas');
  c.width = 64; c.height = 256;
  const g = c.getContext('2d');
  const rnd = mulberry32(9);
  g.fillStyle = '#c8c8c8';
  g.fillRect(0, 0, 64, 256);
  for (let i = 0; i < 260; i++) {
    const x = rnd() * 64, y = rnd() * 256, h = 14 + rnd() * 60, v = 70 + rnd() * 185;
    g.fillStyle = `rgba(${v | 0},${v | 0},${v | 0},0.55)`;
    g.fillRect(x, y, 1 + rnd() * 2.5, h);
    g.fillRect(x - 64, y, 1 + rnd() * 2.5, h);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function makeBirchBarkTexture() {
  const c = document.createElement('canvas');
  c.width = 64; c.height = 256;
  const g = c.getContext('2d');
  const rnd = mulberry32(31);
  g.fillStyle = '#e9e6de';
  g.fillRect(0, 0, 64, 256);
  for (let i = 0; i < 90; i++) {
    const x = rnd() * 64, y = rnd() * 256, w = 4 + rnd() * 18, h = 1 + rnd() * 2.6;
    g.fillStyle = `rgba(34,30,27,${0.45 + rnd() * 0.5})`;
    g.fillRect(x, y, w, h);
    g.fillRect(x - 64, y, w, h);
  }
  for (let i = 0; i < 9; i++) { // 옹이
    g.fillStyle = 'rgba(30,26,24,0.85)';
    g.beginPath(); g.ellipse(rnd() * 64, rnd() * 256, 4 + rnd() * 4, 2.5 + rnd() * 3, 0, 0, 6.283); g.fill();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** 잎이 진 겨울 활엽수의 잔가지 (가지 위에 눈) */
function makeBareCrownTexture() {
  const N = 512;
  const c = document.createElement('canvas');
  c.width = c.height = N;
  const g = c.getContext('2d');
  const rnd = mulberry32(777);
  g.lineCap = 'round';
  const segs = [];
  const grow = (x, y, ang, len, w, depth) => {
    const x2 = x + Math.cos(ang) * len, y2 = y - Math.sin(ang) * len;
    segs.push([x, y, x2, y2, w]);
    if (depth <= 0) return;
    const n = rnd() < 0.45 ? 3 : 2;
    for (let i = 0; i < n; i++) {
      const spread = (i - (n - 1) / 2) * (0.55 + rnd() * 0.3) + (rnd() - 0.5) * 0.3;
      grow(x2, y2, ang + spread * (1 - 0.06 * depth) + (Math.PI / 2 - ang) * 0.12, len * (0.66 + rnd() * 0.16), Math.max(1.5, w * 0.64), depth - 1);
    }
  };
  grow(N / 2, N + 4, Math.PI / 2, 96, 11, 6);
  g.strokeStyle = '#2b231d';
  for (const s of segs) { g.lineWidth = s[4]; g.beginPath(); g.moveTo(s[0], s[1]); g.lineTo(s[2], s[3]); g.stroke(); }
  g.strokeStyle = '#eef3fb'; // 가지 윗면에 쌓인 눈
  for (const s of segs) {
    if (Math.abs(s[2] - s[0]) < Math.abs(s[3] - s[1]) * 0.35) continue; // 거의 수직인 가지엔 안 쌓인다
    g.lineWidth = Math.max(1.3, s[4] * 0.55);
    g.beginPath(); g.moveTo(s[0], s[1] - s[4] * 0.45); g.lineTo(s[2], s[3] - s[4] * 0.45); g.stroke();
  }
  return cutoutTexture(c, [52, 44, 40]);
}

// ── 나무 지오메트리 ──

/** 고리(ring)를 이어 붙인 관: 줄기/속살에 쓴다 */
function addTube(buf, rings, sides, colorFn, vScale) {
  const { P, C, UV, I } = buf;
  const base = P.length / 3;
  for (let j = 0; j < rings.length; j++) {
    const rg = rings[j];
    for (let k = 0; k <= sides; k++) {
      const a = (k / sides) * Math.PI * 2;
      const x = (rg.cx || 0) + Math.cos(a) * rg.r, z = (rg.cz || 0) + Math.sin(a) * rg.r;
      P.push(x, rg.y, z);
      const col = colorFn(j, k, rg.y);
      C.push(col[0], col[1], col[2]);
      UV.push((k / sides) * 2, rg.y * vScale);
    }
  }
  const W = sides + 1;
  for (let j = 0; j < rings.length - 1; j++) {
    for (let k = 0; k < sides; k++) {
      const b0 = base + j * W + k, b1 = b0 + 1, t0 = b0 + W, t1 = t0 + 1;
      I.push(t0, t1, b1, t0, b1, b0);
    }
  }
}

function finishGeo(buf, withNormals) {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(buf.P, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(buf.UV, 2));
  if (buf.C.length) geo.setAttribute('color', new THREE.Float32BufferAttribute(buf.C, 3));
  geo.setIndex(buf.I);
  if (withNormals) geo.setAttribute('normal', new THREE.Float32BufferAttribute(buf.N, 3));
  else geo.computeVertexNormals();
  return geo;
}

/**
 * 침엽수: 줄기 + 어두운 속살(밀도감) + 돌려나는 가지 카드.
 * 가지는 아래로 처지고, 조명이 부드럽도록 법선을 바깥·위쪽으로 준다.
 */
function makeConifer(seed, o) {
  const rnd = mulberry32(seed);
  const lerp = (a, b, t) => a + (b - a) * t;
  // 줄기 + 속살
  const wood = { P: [], C: [], UV: [], I: [], N: [] };
  const lean = (rnd() - 0.5) * 0.25;
  addTube(wood, [
    { y: -0.6, r: 0.27 }, { y: 0.25, r: 0.2 }, { y: o.h * 0.35, r: 0.14, cx: lean * 0.3 },
    { y: o.h * 0.7, r: 0.075, cx: lean * 0.6 }, { y: o.h * 0.97, r: 0.02, cx: lean },
  ], 8, () => { const v = 0.2 + rnd() * 0.1; return [v, v * 0.8, v * 0.62]; }, 0.5);
  addTube(wood, [
    { y: o.h * 0.15, r: o.r * 0.19 }, { y: o.h * 0.45, r: o.r * 0.15, cx: lean * 0.4 },
    { y: o.h * 0.75, r: o.r * 0.085, cx: lean * 0.7 }, { y: o.h * 0.98, r: 0.01, cx: lean },
  ], 7, () => { const v = 0.07 + rnd() * 0.04; return [v * 0.5, v, v * 0.62]; }, 0.9);

  // 가지 카드
  const lf = { P: [], C: [], UV: [], I: [], N: [] };
  const card = (ox, oy, oz, a, len, wid, rise, droop, roll) => {
    const dx = Math.cos(a), dz = Math.sin(a);
    const sx = -dz, sz = dx;
    const base = lf.P.length / 3;
    const SEC = 3;
    for (let j = 0; j < SEC; j++) {
      const t = j / (SEC - 1);
      const r = 0.04 + len * t;
      const y = oy + len * (rise * t - (rise + droop) * t * t);
      const cx = ox + dx * r, cz = oz + dz * r;
      const hw = wid * 0.5;
      const slope = rise - 2 * (rise + droop) * t; // dy/dr
      for (const s of [-1, 1]) {
        lf.P.push(cx + sx * hw * s, y + roll * s * hw, cz + sz * hw * s);
        lf.UV.push(t, s < 0 ? 0 : 1);
        // 바깥·위쪽을 향하는 부드러운 법선
        let nx = dx * (0.42 - slope * 0.5) + sx * s * 0.28, ny = 0.86, nz = dz * (0.42 - slope * 0.5) + sz * s * 0.28;
        const l = 1 / Math.hypot(nx, ny, nz);
        lf.N.push(nx * l, ny * l, nz * l);
      }
    }
    for (let j = 0; j < SEC - 1; j++) {
      const L0 = base + j * 2, R0 = L0 + 1, L1 = L0 + 2, R1 = L0 + 3;
      lf.I.push(L0, R0, L1, R0, R1, L1);
    }
  };
  for (let i = 0; i < o.levels; i++) {
    const f = i / (o.levels - 1);
    const y = lerp(o.h * 0.13, o.h * 0.9, Math.pow(f, 0.95));
    const L = (o.r * Math.pow(1 - f, 0.72) + 0.3) * (0.9 + rnd() * 0.2);
    const n = Math.max(3, Math.round(lerp(o.perWhorl, 3.4, f)));
    const rot = rnd() * 6.283;
    for (let k = 0; k < n; k++) {
      const a = rot + (k / n) * 6.283 + (rnd() - 0.5) * 0.55;
      const len = L * (0.78 + rnd() * 0.38);
      card(lean * f, y + (rnd() - 0.5) * 0.25, 0, a, len, len * (0.5 + rnd() * 0.1),
        0.16 + rnd() * 0.1, lerp(0.5, 0.16, f) + rnd() * 0.14, (rnd() - 0.5) * 0.3);
    }
    // 안쪽을 채우는 짧은 가지 (줄기 주변이 비어 보이지 않게)
    const m = Math.max(3, Math.round(n * 0.6));
    for (let k = 0; k < m; k++) {
      const a = rot + ((k + 0.5) / m) * 6.283 + (rnd() - 0.5) * 0.6;
      const len = L * (0.42 + rnd() * 0.2) + 0.25;
      card(lean * f, y + 0.18 + rnd() * 0.2, 0, a, len, len * 0.62, 0.42 + rnd() * 0.2, 0.05 + rnd() * 0.15, (rnd() - 0.5) * 0.5);
    }
  }
  // 꼭대기 순 (세로 십자 카드)
  for (let k = 0; k < 2; k++) {
    const a = k * Math.PI * 0.5 + 0.4;
    const sx = Math.cos(a) * 0.36, sz = Math.sin(a) * 0.36;
    const base = lf.P.length / 3;
    const y0 = o.h * 0.84, y1 = o.h * 1.05;
    lf.P.push(lean - sx, y0, -sz, lean + sx, y0, sz, lean - sx, y1, -sz, lean + sx, y1, sz);
    lf.UV.push(0.25, 0, 0.25, 1, 1, 0, 1, 1);
    for (let q = 0; q < 4; q++) lf.N.push(0, 1, 0);
    lf.I.push(base, base + 1, base + 2, base + 1, base + 3, base + 2);
  }
  return { wood: finishGeo(wood, false), leaves: finishGeo(lf, true) };
}

/** 겨울 자작나무: 흰 줄기 + 잔가지 십자 카드 */
function makeBirch(seed) {
  const rnd = mulberry32(seed);
  const wood = { P: [], C: [], UV: [], I: [], N: [] };
  const bend = (rnd() - 0.5) * 0.5;
  addTube(wood, [
    { y: -0.5, r: 0.15 }, { y: 0.6, r: 0.11 }, { y: 2.6, r: 0.085, cx: bend * 0.35 },
    { y: 4.6, r: 0.05, cx: bend * 0.7 }, { y: 6.2, r: 0.02, cx: bend },
  ], 8, () => [1, 1, 1], 0.5);
  const lf = { P: [], C: [], UV: [], I: [], N: [] };
  for (let k = 0; k < 3; k++) {
    const a = (k / 3) * Math.PI + rnd() * 0.4;
    const hw = 2.3, y0 = 2.3, y1 = 7.3;
    const sx = Math.cos(a) * hw, sz = Math.sin(a) * hw;
    const base = lf.P.length / 3;
    const cx = bend * 0.5;
    lf.P.push(cx - sx, y0, -sz, cx + sx, y0, sz, cx - sx, y1, -sz, cx + sx, y1, sz);
    lf.UV.push(0, 0, 1, 0, 0, 1, 1, 1);
    for (let q = 0; q < 4; q++) lf.N.push(0, 1, 0);
    lf.I.push(base, base + 1, base + 2, base + 1, base + 3, base + 2);
  }
  return { wood: finishGeo(wood, false), leaves: finishGeo(lf, true) };
}

function makeRockGeometry() {
  let geo = new THREE.IcosahedronGeometry(1, 3);
  geo.deleteAttribute('uv');
  geo.deleteAttribute('normal');
  geo = mergeVertices(geo, 1e-4);
  const pos = geo.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const k = 0.7
      + 0.42 * vnoise(x * 1.3 + 5.1 + y * 0.9, z * 1.3 + 9.2 - y * 0.7)
      + 0.16 * vnoise(x * 3.7 + y * 2.1 + 1.7, z * 3.7 - y * 1.9 + 4.4);
    pos.setXYZ(i, x * k, Math.max(-0.45, y * k * 0.72), z * k);
  }
  geo.computeVertexNormals();
  const nor = geo.attributes.normal;
  const col = new Float32Array(pos.count * 3);
  for (let i = 0; i < pos.count; i++) {
    const snow = smoothstep(0.38, 0.62, nor.getY(i) + (vnoise(pos.getX(i) * 4 + 3, pos.getZ(i) * 4 + 8) - 0.5) * 0.25);
    const v = 0.1 + 0.09 * vnoise(pos.getX(i) * 5 + 1, pos.getZ(i) * 5 + pos.getY(i) * 3);
    col[i * 3] = v + (0.86 - v) * snow;
    col[i * 3 + 1] = v * 1.02 + (0.9 - v * 1.02) * snow;
    col[i * 3 + 2] = v * 1.1 + (0.96 - v * 1.1) * snow;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return geo;
}

function makePoleGeometry() {
  const stick = new THREE.CylinderGeometry(0.035, 0.045, 1.7, 8);
  stick.translate(0, 0.75, 0);
  return paint(stick, (x, y, z, ny, c) => {
    if (y > 1.15 && y < 1.45) { c[0] = 0.95; c[1] = 0.95; c[2] = 0.95; }
    else { c[0] = 1.0; c[1] = 0.25; c[2] = 0.04; }
  });
}

function makeGrassGeometry() {
  const parts = [];
  for (let i = 0; i < 3; i++) {
    const p = new THREE.PlaneGeometry(0.9, 0.5);
    p.translate(0, 0.25, 0);
    p.rotateY((i / 3) * Math.PI + 0.3);
    parts.push(p);
  }
  const geo = mergeGeometries(parts);
  const nor = geo.attributes.normal;
  for (let i = 0; i < nor.count; i++) nor.setXYZ(i, 0, 1, 0); // 지면처럼 고르게 조명
  return geo;
}

function makeBannerTexture(text) {
  const c = document.createElement('canvas');
  c.width = 1024; c.height = 128;
  const g = c.getContext('2d');
  g.fillStyle = '#e8541f';
  g.fillRect(0, 0, 1024, 128);
  g.fillStyle = '#16202b';
  g.fillRect(0, 0, 1024, 10);
  g.fillRect(0, 118, 1024, 10);
  for (let i = 0; i < 8; i++) {
    g.fillStyle = i % 2 ? '#16202b' : '#f4f7fa';
    g.fillRect(16 + i * 12, 28, 12, 72);
    g.fillRect(1024 - 28 - i * 12, 28, 12, 72);
  }
  g.fillStyle = '#ffffff';
  g.font = '700 70px Bahnschrift, "Malgun Gothic", sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(text, 512, 68);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

const TREE_KINDS = [
  { h: 7.2, r: 2.35, levels: 13, perWhorl: 7 },
  { h: 9.6, r: 2.0, levels: 17, perWhorl: 6 },
  { h: 4.6, r: 1.75, levels: 9, perWhorl: 6 },
];

const _S = { h: 0, road: 0, d: 0, ice: 0, rut: 0 };
const _N = new THREE.Vector3();
const _m4 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _p = new THREE.Vector3();
const _sc = new THREE.Vector3();
const _col = new THREE.Color();

export class Terrain {
  constructor(scene) {
    this.scene = scene;
    this.chunks = new Map();

    // ── 눈 지면 재질: 디테일 노멀 + 반짝이는 눈 결정 + 매끈한 빙판 ──
    this.groundUniforms = {
      uSunDirW: { value: new THREE.Vector3(0, 1, 0) },
      uSparkle: { value: new THREE.Color(1, 1, 1) },
    };
    this.groundMat = new THREE.MeshStandardMaterial({
      vertexColors: true, roughness: 0.88, metalness: 0,
      map: makeGrainTexture(),
      normalMap: makeSnowNormalTexture(),
      normalScale: new THREE.Vector2(0.75, 0.75),
    });
    this.groundMat.onBeforeCompile = (sh) => {
      sh.uniforms.uSunDirW = this.groundUniforms.uSunDirW;
      sh.uniforms.uSparkle = this.groundUniforms.uSparkle;
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nattribute float aIce;\nvarying float vIce;\nvarying vec3 vWPos;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvIce = aIce;\nvWPos = (modelMatrix * vec4(position, 1.0)).xyz;');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', `#include <common>
          varying float vIce; varying vec3 vWPos;
          uniform vec3 uSunDirW; uniform vec3 uSparkle;
          float hash12(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }`)
        .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = mix(roughnessFactor, 0.07, vIce);')
        .replace('#include <normal_fragment_maps>', '#include <normal_fragment_maps>\nnormal = normalize(mix(normal, nonPerturbedNormal, vIce * 0.92));')
        .replace('#include <lights_fragment_end>', `#include <lights_fragment_end>
          {
            float sDist = length(vViewPosition);
            float sFade = smoothstep(42.0, 5.0, sDist) * (1.0 - vIce);
            if (sFade > 0.01) {
              vec2 cell = floor(vWPos.xz * 46.0);
              vec3 rn = normalize(vec3(hash12(cell + 3.1) - 0.5, 0.9, hash12(cell + 7.7) - 0.5));
              vec3 vw = normalize(cameraPosition - vWPos);
              float sp = pow(max(dot(reflect(-vw, rn), uSunDirW), 0.0), 90.0) * step(0.55, hash12(cell));
              float lit = clamp(dot(reflectedLight.directDiffuse, vec3(0.6)), 0.0, 1.0);
              reflectedLight.directSpecular += uSparkle * sp * sFade * lit * 2.4;
            }
          }`);
    };

    // ── 나무: 줄기(껍질 텍스처) + 알파 컷아웃 가지 카드 ──
    this.treeGeos = TREE_KINDS.map((o, i) => makeConifer(101 + i * 37, o));
    this.treeGeos.push(makeBirch(555));
    const leafHook = (mat) => {
      mat.onBeforeCompile = (sh) => {
        sh.fragmentShader = sh.fragmentShader.replace('#include <map_fragment>', `#include <map_fragment>
          // 멀어질수록 밉맵으로 알파가 옅어져 나무가 앙상해지는 것을 보정
          diffuseColor.a *= 1.0 + smoothstep(10.0, 70.0, length(vViewPosition)) * 1.7;
          // 가지 아랫면: 눈이 보이지 않는 어두운 잎
          if (!gl_FrontFacing) diffuseColor.rgb = mix(diffuseColor.rgb * 0.45, vec3(0.035, 0.07, 0.045), 0.5);`);
      };
      return mat;
    };
    const barkTex = makeBarkTexture();
    const coniferWood = new THREE.MeshStandardMaterial({ vertexColors: true, map: barkTex, roughness: 0.95 });
    const coniferLeaf = leafHook(new THREE.MeshStandardMaterial({
      map: makeBranchTexture(), alphaTest: 0.42, side: THREE.DoubleSide, roughness: 0.82,
    }));
    const birchWood = new THREE.MeshStandardMaterial({ vertexColors: true, map: makeBirchBarkTexture(), roughness: 0.8 });
    const birchLeaf = leafHook(new THREE.MeshStandardMaterial({
      map: makeBareCrownTexture(), alphaTest: 0.4, side: THREE.DoubleSide, roughness: 0.9,
    }));
    this.treeMats = [
      { wood: coniferWood, leaves: coniferLeaf }, { wood: coniferWood, leaves: coniferLeaf },
      { wood: coniferWood, leaves: coniferLeaf }, { wood: birchWood, leaves: birchLeaf },
    ];
    this.rockGeo = makeRockGeometry();
    this.rockMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.92 });
    this.poleGeo = makePoleGeometry();
    this.poleMat = new THREE.MeshStandardMaterial({
      vertexColors: true, roughness: 0.6, emissive: 0xff4a10, emissiveIntensity: 0.25,
    });
    this.grassGeo = makeGrassGeometry();
    this.grassMat = new THREE.MeshStandardMaterial({
      map: makeGrassTexture(), alphaTest: 0.35, side: THREE.DoubleSide, roughness: 1,
    });
    this.woodMat = new THREE.MeshStandardMaterial({ color: 0x4b3423, roughness: 0.9 });
    this.snowMat = new THREE.MeshStandardMaterial({ color: 0xeef3fa, roughness: 0.95 });
  }

  /** 차량 위치(t)와 진행 방향에 맞춰 청크를 만들고 지운다. */
  update(t, dir, budget = 1) {
    const cur = Math.floor(t / CHUNK_LEN);
    const from = cur - (dir >= 0 ? 3 : 7);
    const to = cur + (dir >= 0 ? 7 : 3);
    // 가까운 것부터 생성
    let made = 0;
    for (let k = 0; k <= 8 && made < budget; k++) {
      for (const i of k === 0 ? [cur] : [cur + k, cur - k]) {
        if (i < from || i > to || this.chunks.has(i)) continue;
        this.chunks.set(i, this.buildChunk(i));
        if (++made >= budget) break;
      }
    }
    for (const [i, ch] of this.chunks) {
      if (i < from - 1 || i > to + 1) {
        this.disposeChunk(ch);
        this.chunks.delete(i);
      }
    }
  }

  /** t 주변의 충돌체(나무, 바위, 기둥)를 순회 */
  forEachCollider(t, fn) {
    const cur = Math.floor(t / CHUNK_LEN);
    for (let i = cur - 1; i <= cur + 1; i++) {
      const ch = this.chunks.get(i);
      if (!ch) continue;
      const list = ch.colliders;
      for (let k = 0; k < list.length; k++) fn(list[k]);
    }
  }

  disposeChunk(ch) {
    for (const o of ch.objects) {
      this.scene.remove(o);
      if (o.isInstancedMesh) o.dispose();
    }
    ch.ground.geometry.dispose();
    for (const d of ch.disposables) d.dispose();
  }

  buildChunk(index) {
    const ch = { index, objects: [], colliders: [], disposables: [], ground: null };
    const t0 = index * CHUNK_LEN;

    // ── 지면 ──
    const nC = COLS.length, nR = CHUNK_LEN + 1, PW = nC + 2, PH = nR + 2;
    const X = new Float32Array(PW * PH), Y = new Float32Array(PW * PH), Z = new Float32Array(PW * PH);
    const RD = new Float32Array(PW * PH), IC = new Float32Array(PW * PH), RT = new Float32Array(PW * PH);
    for (let r = 0; r < PH; r++) {
      const t = t0 + r - 1;
      const cx = roadX(t);
      const z = -t;
      for (let c = 0; c < PW; c++) {
        const x = cx + COLS_PAD[c];
        sampleTerrain(x, z, _S);
        const k = r * PW + c;
        X[k] = x; Y[k] = _S.h; Z[k] = z; RD[k] = _S.road; IC[k] = _S.ice; RT[k] = _S.rut;
      }
    }
    const nV = nC * nR;
    const pos = new Float32Array(nV * 3), nor = new Float32Array(nV * 3), col = new Float32Array(nV * 3);
    const uv = new Float32Array(nV * 2), iceA = new Float32Array(nV);
    let i = 0;
    for (let r = 1; r <= nR; r++) {
      for (let c = 1; c <= nC; c++, i++) {
        const k = r * PW + c;
        const ax = X[k + 1] - X[k - 1], ay = Y[k + 1] - Y[k - 1], az = Z[k + 1] - Z[k - 1];
        const bx = X[k + PW] - X[k - PW], by = Y[k + PW] - Y[k - PW], bz = Z[k + PW] - Z[k - PW];
        let nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
        const nl = 1 / Math.hypot(nx, ny, nz);
        nx *= nl; ny *= nl; nz *= nl;
        const x = X[k], y = Y[k], z = Z[k];
        pos[i * 3] = x; pos[i * 3 + 1] = y; pos[i * 3 + 2] = z + t0;
        nor[i * 3] = nx; nor[i * 3 + 1] = ny; nor[i * 3 + 2] = nz;
        uv[i * 2] = x / 8; uv[i * 2 + 1] = (z + t0) / 8;

        const road = RD[k], ice = IC[k], rut = RT[k];
        iceA[i] = ice;
        const n1 = vnoise(x * 0.07 + 11.3, z * 0.07 + 3.9);
        const n2 = vnoise(x * 0.9 + 2.7, z * 0.9 + 6.1);
        // 눈 (넓은 얼룩 + 잔 얼룩으로 단조로움을 깬다)
        let cr = 0.80 + 0.07 * n1 + 0.02 * n2, cg = 0.84 + 0.06 * n1 + 0.02 * n2, cb = 0.92 + 0.03 * n1 + 0.01 * n2;
        // 움푹한 곳은 살짝 푸르게 (하늘빛이 고인다)
        const hollow = smoothstep(0.93, 0.80, ny) * 0.12;
        cr -= hollow; cg -= hollow * 0.7;
        // 가파른 곳은 바위가 드러난다
        const rock = smoothstep(0.80, 0.64, ny) * (1 - road);
        if (rock > 0) {
          const v = 0.1 + 0.1 * vnoise(x * 0.6 + 2.2, z * 0.6 + 8.8) * (0.6 + 0.8 * n2);
          cr += (v * 1.04 - cr) * rock; cg += (v - cg) * rock; cb += (v * 1.06 - cb) * rock;
        }
        // 도로: 다져진 눈 + 드러난 흙
        if (road > 0) {
          const patch = smoothstep(0.52, 0.8, vnoise(x * 0.33 + 40.4, z * 0.1 + 8.1));
          const dirt = clamp(rut * 0.62 + patch * 0.5 + (n2 - 0.5) * 0.25 * rut, 0, 0.88);
          const pr = 0.60 + (0.15 - 0.60) * dirt;
          const pg = 0.64 + (0.105 - 0.64) * dirt;
          const pb = 0.71 + (0.07 - 0.71) * dirt;
          cr += (pr - cr) * road; cg += (pg - cg) * road; cb += (pb - cb) * road;
        }
        if (ice > 0) {
          const a = ice * 0.9;
          cr += (0.22 - cr) * a; cg += (0.36 - cg) * a; cb += (0.5 - cb) * a;
        }
        col[i * 3] = cr; col[i * 3 + 1] = cg; col[i * 3 + 2] = cb;
      }
    }
    const idx = new Uint16Array((nC - 1) * (nR - 1) * 6);
    let q = 0;
    for (let r = 0; r < nR - 1; r++) {
      for (let c = 0; c < nC - 1; c++) {
        const a = r * nC + c, b = a + 1, c2 = a + nC, d = c2 + 1;
        idx[q++] = a; idx[q++] = b; idx[q++] = c2;
        idx[q++] = b; idx[q++] = d; idx[q++] = c2;
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setAttribute('aIce', new THREE.BufferAttribute(iceA, 1));
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    geo.computeBoundingSphere();
    const ground = new THREE.Mesh(geo, this.groundMat);
    ground.position.z = -t0;
    ground.receiveShadow = true;
    this.scene.add(ground);
    ch.ground = ground;
    ch.objects.push(ground);

    const rng = mulberry32(index * 7919 + 4421);

    // ── 나무 ──
    const trees = [[], [], [], []];
    for (let n = 0; n < 300; n++) {
      const t = t0 + rng() * CHUNK_LEN;
      const side = rng() < 0.5 ? -1 : 1;
      const u = rng();
      const sRand = rng(), sRand2 = rng(), rot = rng() * 6.283, tx = rng() - 0.5, tz = rng() - 0.5, tint = rng();
      const kindR = rng();
      const off = side * (ROAD_HALF + 4 + Math.pow(u, 1.5) * 205);
      const x = roadX(t) + off, z = -t;
      if (u > 0.06 && fbm(x * 0.018 + 7.7, z * 0.018 + 3.3, 2) < 0.4) continue; // 숲 사이 빈터
      sampleTerrain(x, z, _S);
      if (Math.abs(_S.d) < ROAD_HALF + 3.4) continue;
      terrainNormal(x, z, _N, _S.h);
      if (_N.y < 0.8) continue;
      const kind = kindR < 0.42 ? 0 : kindR < 0.7 ? 1 : kindR < 0.87 ? 2 : 3;
      const s = 0.75 + sRand * sRand2 * 1.3 + (u > 0.3 ? 0.2 : 0);
      trees[kind].push([x, _S.h - 0.1, z, s, rot, tx * 0.08, tz * 0.08, tint]);
      if (Math.abs(_S.d) < 95) ch.colliders.push({ x, z, r: 0.22 * s + 0.1, kind: 0 });
    }
    for (let kind = 0; kind < 4; kind++) {
      const list = trees[kind];
      if (!list.length) continue;
      for (const part of ['wood', 'leaves']) {
        const im = new THREE.InstancedMesh(this.treeGeos[kind][part], this.treeMats[kind][part], list.length);
        list.forEach((tr, k) => {
          _e.set(tr[5], tr[4], tr[6]);
          _q.setFromEuler(_e);
          _p.set(tr[0], tr[1], tr[2]);
          const sy = kind === 3 ? tr[3] * 0.8 + 0.45 : tr[3];
          const sx = sy * (0.9 + tr[7] * 0.25);
          _sc.set(sx, sy, sx);
          _m4.compose(_p, _q, _sc);
          im.setMatrixAt(k, _m4);
          if (kind === 3) _col.setRGB(1, 1, 1);
          else _col.setRGB(0.86 + tr[7] * 0.14, 0.92 + tr[7] * 0.08, 0.88 + tr[7] * 0.12);
          im.setColorAt(k, _col);
        });
        im.instanceMatrix.needsUpdate = true;
        im.instanceColor.needsUpdate = true;
        im.castShadow = true;
        im.receiveShadow = true;
        if (part === 'leaves') im.userData.noAO = true; // 컷아웃 카드는 AO 패스에서 사각형으로 잡힌다
        this.scene.add(im);
        ch.objects.push(im);
      }
    }

    // ── 바위 ──
    const rocks = [];
    for (let n = 0; n < 12; n++) {
      const t = t0 + rng() * CHUNK_LEN;
      const side = rng() < 0.5 ? -1 : 1;
      const u = rng(), sr = rng(), rot = rng() * 6.283;
      const off = side * (ROAD_HALF + 3.2 + u * u * 70);
      const x = roadX(t) + off, z = -t;
      sampleTerrain(x, z, _S);
      if (Math.abs(_S.d) < ROAD_HALF + 2.8) continue;
      const s = 0.45 + sr * sr * 2.2;
      rocks.push([x, _S.h + s * 0.1, z, s, rot]);
      ch.colliders.push({ x, z, r: s * 0.85, kind: 1 });
    }
    if (rocks.length) {
      const im = new THREE.InstancedMesh(this.rockGeo, this.rockMat, rocks.length);
      rocks.forEach((rk, k) => {
        _e.set(0, rk[4], 0);
        _q.setFromEuler(_e);
        _p.set(rk[0], rk[1], rk[2]);
        _sc.set(rk[3], rk[3], rk[3]);
        _m4.compose(_p, _q, _sc);
        im.setMatrixAt(k, _m4);
      });
      im.instanceMatrix.needsUpdate = true;
      im.castShadow = true;
      im.receiveShadow = true;
      this.scene.add(im);
      ch.objects.push(im);
    }

    // ── 눈 위로 삐져나온 마른 풀 ──
    const grass = [];
    for (let n = 0; n < 130; n++) {
      const t = t0 + rng() * CHUNK_LEN;
      const side = rng() < 0.5 ? -1 : 1;
      const u = rng(), sr = rng(), rot = rng() * 6.283;
      const off = side * (ROAD_HALF + 0.5 + u * u * 22);
      const x = roadX(t) + off, z = -t;
      if (vnoise(x * 0.12 + 91.3, z * 0.12 + 17.7) < 0.45) continue; // 군데군데 무리지어
      sampleTerrain(x, z, _S);
      if (_S.road > 0.35) continue;
      grass.push([x, _S.h - 0.06, z, 0.6 + sr * 0.9, rot]);
    }
    if (grass.length) {
      const im = new THREE.InstancedMesh(this.grassGeo, this.grassMat, grass.length);
      grass.forEach((gr, k) => {
        _e.set(0, gr[4], 0);
        _q.setFromEuler(_e);
        _p.set(gr[0], gr[1], gr[2]);
        _sc.set(gr[3], gr[3] * (0.8 + (k % 5) * 0.1), gr[3]);
        _m4.compose(_p, _q, _sc);
        im.setMatrixAt(k, _m4);
      });
      im.instanceMatrix.needsUpdate = true;
      im.receiveShadow = true;
      im.userData.noAO = true;
      this.scene.add(im);
      ch.objects.push(im);
    }

    // ── 도로변 스노우 폴 ──
    const poles = [];
    for (let t = Math.ceil(t0 / 16) * 16; t < t0 + CHUNK_LEN; t += 16) {
      const dx = roadDX(t);
      const k = Math.sqrt(1 + dx * dx);
      for (const side of [-1, 1]) {
        const x = roadX(t) + side * (ROAD_HALF + 0.75) * k, z = -t;
        poles.push([x, heightAt(x, z) - 0.1, z]);
      }
    }
    if (poles.length) {
      const im = new THREE.InstancedMesh(this.poleGeo, this.poleMat, poles.length);
      poles.forEach((pl, k) => {
        _m4.makeTranslation(pl[0], pl[1], pl[2]);
        im.setMatrixAt(k, _m4);
      });
      im.instanceMatrix.needsUpdate = true;
      im.castShadow = true;
      this.scene.add(im);
      ch.objects.push(im);
    }

    // ── 체크포인트 게이트 ──
    const cpN = Math.ceil(t0 / CP_SPACING);
    const cpT = cpN * CP_SPACING;
    if (cpN >= 1 && cpT >= t0 && cpT < t0 + CHUNK_LEN) {
      const gate = this.buildGate(cpN, cpT, ch);
      this.scene.add(gate);
      ch.objects.push(gate);
    }
    return ch;
  }

  buildGate(n, t, ch) {
    const g = new THREE.Group();
    const dx = roadDX(t);
    const yaw = Math.atan2(-dx, 1);
    const cx = roadX(t), cz = -t;
    const half = ROAD_HALF + 1.7;
    const cosY = Math.cos(yaw), sinY = Math.sin(yaw);
    let baseY = roadY(t);
    const postGeo = new THREE.CylinderGeometry(0.2, 0.24, 6.2, 12);
    const capGeo = new THREE.SphereGeometry(0.3, 12, 8);
    ch.disposables.push(postGeo, capGeo);
    for (const side of [-1, 1]) {
      // 게이트의 로컬 +x 는 월드 (cos, 0, -sin)
      const wx = cx + side * half * cosY, wz = cz - side * half * sinY;
      const h = heightAt(wx, wz);
      baseY = Math.min(baseY, h);
      const post = new THREE.Mesh(postGeo, this.woodMat);
      post.position.set(side * half, 2.6, 0);
      post.castShadow = true;
      g.add(post);
      const cap = new THREE.Mesh(capGeo, this.snowMat);
      cap.position.set(side * half, 5.72, 0);
      cap.scale.y = 0.55;
      g.add(cap);
      ch.colliders.push({ x: wx, z: wz, r: 0.32, kind: 2 });
    }
    const beamGeo = new THREE.BoxGeometry(half * 2 + 0.9, 0.3, 0.3);
    const beam = new THREE.Mesh(beamGeo, this.woodMat);
    beam.position.set(0, 5.35, 0);
    beam.castShadow = true;
    g.add(beam);
    const snowGeo = new THREE.BoxGeometry(half * 2 + 0.7, 0.12, 0.36);
    const snow = new THREE.Mesh(snowGeo, this.snowMat);
    snow.position.set(0, 5.56, 0);
    g.add(snow);
    const tex = makeBannerTexture(`CHECKPOINT ${n}  ·  ${(t / 1000).toFixed(1)} km`);
    const bannerGeo = new THREE.PlaneGeometry(half * 2 - 0.5, (half * 2 - 0.5) / 8);
    const bannerMat = new THREE.MeshStandardMaterial({ map: tex, side: THREE.DoubleSide, roughness: 0.8, emissive: 0xffffff, emissiveMap: tex, emissiveIntensity: 0.18 });
    const banner = new THREE.Mesh(bannerGeo, bannerMat);
    banner.position.set(0, 4.5, 0);
    banner.castShadow = true;
    g.add(banner);
    ch.disposables.push(beamGeo, snowGeo, bannerGeo, bannerMat, tex);
    g.position.set(cx, baseY - 0.4, cz);
    g.rotation.y = yaw;
    return g;
  }
}
