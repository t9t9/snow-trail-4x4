import * as THREE from 'three';

// 절차적 하늘: 그라데이션 + 해/달 + 구름 + 별 + 먼 산 실루엣
// 같은 재질을 하늘 돔과 환경맵(반사/간접광) 생성 양쪽에서 쓴다.

export function createSkyUniforms(sunDir) {
  return {
    uTop: { value: new THREE.Color() },
    uHorizon: { value: new THREE.Color() },
    uSunDir: { value: sunDir },
    uSunCol: { value: new THREE.Color() },
    uCloudCol: { value: new THREE.Color() },
    uCloudShade: { value: new THREE.Color() },
    uMount: { value: new THREE.Color() },
    uCloud: { value: 0.6 },
    uStars: { value: 0 },
    uSunDisk: { value: 1 },
    uTime: { value: 0 },
  };
}

export function createSkyMaterial(uniforms) {
  return new THREE.ShaderMaterial({
    uniforms,
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      uniform vec3 uTop; uniform vec3 uHorizon; uniform vec3 uSunDir; uniform vec3 uSunCol;
      uniform vec3 uCloudCol; uniform vec3 uCloudShade; uniform vec3 uMount;
      uniform float uCloud; uniform float uStars; uniform float uSunDisk; uniform float uTime;
      varying vec3 vDir;

      float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
      float noise(vec2 p) {
        vec2 i = floor(p), f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
                   mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
      }
      float fbm(vec2 p) {
        float a = 0.5, s = 0.0;
        for (int i = 0; i < 5; i++) { s += a * noise(p); p = p * 2.03 + vec2(11.3, 7.1); a *= 0.5; }
        return s;
      }

      void main() {
        vec3 d = normalize(vDir);
        float h = clamp(d.y, 0.0, 1.0);
        vec3 c = mix(uHorizon, uTop, pow(h, 0.55));
        float s = max(dot(d, uSunDir), 0.0);

        // 별
        if (uStars > 0.0 && d.y > 0.0) {
          vec2 g = d.xz / (d.y + 0.25) * 70.0;
          vec2 id = floor(g);
          float r = hash(id);
          vec2 o = vec2(hash(id + 3.7), hash(id + 9.1)) - 0.5;
          float st = step(0.965, r) * smoothstep(0.22, 0.0, length(fract(g) - 0.5 - o * 0.5));
          c += uStars * st * (0.5 + 0.5 * hash(id + 1.3)) * smoothstep(0.02, 0.25, d.y);
        }

        // 구름
        float cm = 0.0;
        if (d.y > 0.0) {
          vec2 uv = d.xz / (d.y + 0.14) * 1.25 + uTime * vec2(0.007, 0.003);
          float n = fbm(uv) * 0.72 + fbm(uv * 2.9 + 4.0) * 0.28;
          float cov = smoothstep(1.0 - uCloud, 1.0 - uCloud + 0.34, n + 0.12);
          cm = cov * smoothstep(0.0, 0.16, d.y);
          float shade = fbm(uv * 1.4 + uSunDir.xz * 0.3 + 2.0);
          vec3 cc = mix(uCloudShade, uCloudCol, smoothstep(0.3, 0.72, shade));
          cc += uSunCol * pow(s, 5.0) * 0.3;
          c = mix(c, cc, cm * 0.92);
        }

        // 해 / 달
        c += uSunCol * (pow(s, 8.0) * 0.14 + pow(s, 70.0) * 0.3) * (1.0 - cm * 0.5);
        c += uSunCol * smoothstep(0.99935, 0.99975, s) * 9.0 * uSunDisk * (1.0 - cm);

        // 먼 산 실루엣
        float az = atan(d.x, d.z);
        float ridge = 0.04 + 0.032 * sin(az * 3.0 + 1.3) + 0.02 * sin(az * 7.3 + 2.0)
                    + 0.011 * sin(az * 17.0 + 0.5) + 0.005 * sin(az * 43.0 + 4.0);
        float m = smoothstep(ridge + 0.003, ridge - 0.003, d.y) * smoothstep(-0.01, 0.025, d.y);
        c = mix(c, mix(uHorizon, uMount, 0.42), m);
        float ridge2 = 0.018 + 0.02 * sin(az * 5.0 + 4.1) + 0.012 * sin(az * 11.0 + 1.0) + 0.006 * sin(az * 29.0);
        float m2 = smoothstep(ridge2 + 0.003, ridge2 - 0.003, d.y) * smoothstep(-0.01, 0.02, d.y);
        c = mix(c, mix(uHorizon, uMount, 0.2), m2);

        if (d.y < 0.0) c = uHorizon;
        gl_FragColor = vec4(c, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  });
}

/** 하늘을 큐브맵으로 구워 환경광/반사에 쓰는 도우미 */
export class SkyEnvironment {
  constructor(renderer, skyMaterial) {
    this.pmrem = new THREE.PMREMGenerator(renderer);
    this.scene = new THREE.Scene();
    this.scene.add(new THREE.Mesh(new THREE.SphereGeometry(100, 32, 16), skyMaterial));
    this.groundMat = new THREE.MeshBasicMaterial({ color: 0xffffff });
    const ground = new THREE.Mesh(new THREE.CircleGeometry(100, 24).rotateX(-Math.PI / 2), this.groundMat);
    ground.position.y = -1.5;
    this.scene.add(ground);
    this.rt = null;
  }

  /** groundColor: 눈밭이 반사광으로 보일 색 */
  update(groundColor) {
    this.groundMat.color.copy(groundColor);
    const old = this.rt;
    this.rt = this.pmrem.fromScene(this.scene, 0, 0.1, 500);
    if (old) old.dispose();
    return this.rt.texture;
  }
}
