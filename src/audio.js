// WebAudio 로 합성하는 엔진/바람/눈 밟는 소리 (오디오 파일 없음)

export class GameAudio {
  constructor() {
    this.ctx = null;
    this.muted = false;
  }

  start() {
    if (this.ctx) { this.ctx.resume(); return; }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    const ctx = (this.ctx = new AC());
    this.master = ctx.createGain();
    this.master.gain.value = this.muted ? 0 : 0.55;
    const comp = ctx.createDynamicsCompressor();
    this.master.connect(comp).connect(ctx.destination);

    // 엔진: 톱니파 2개 + 서브 사각파 → 웨이브셰이퍼 → 로우패스
    this.engFilter = ctx.createBiquadFilter();
    this.engFilter.type = 'lowpass';
    this.engFilter.frequency.value = 500;
    this.engFilter.Q.value = 1.2;
    this.engGain = ctx.createGain();
    this.engGain.gain.value = 0;
    const shaper = ctx.createWaveShaper();
    const curve = new Float32Array(256);
    for (let i = 0; i < 256; i++) { const x = (i / 255) * 2 - 1; curve[i] = Math.tanh(x * 2.2); }
    shaper.curve = curve;
    const mix = ctx.createGain();
    mix.gain.value = 0.5;
    this.oscs = [];
    for (const [type, mult, g] of [['sawtooth', 1, 0.5], ['sawtooth', 1.503, 0.22], ['square', 0.5, 0.5]]) {
      const o = ctx.createOscillator();
      o.type = type;
      o.frequency.value = 30 * mult;
      const og = ctx.createGain();
      og.gain.value = g;
      o.connect(og).connect(mix);
      o.start();
      this.oscs.push({ o, mult });
    }
    mix.connect(shaper).connect(this.engFilter).connect(this.engGain).connect(this.master);

    // 노이즈 소스
    const len = ctx.sampleRate * 2;
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
    const mkNoise = () => { const s = ctx.createBufferSource(); s.buffer = buf; s.loop = true; s.start(); return s; };

    // 바람
    this.windFilter = ctx.createBiquadFilter();
    this.windFilter.type = 'bandpass';
    this.windFilter.frequency.value = 500;
    this.windFilter.Q.value = 0.4;
    this.windGain = ctx.createGain();
    this.windGain.gain.value = 0;
    mkNoise().connect(this.windFilter).connect(this.windGain).connect(this.master);

    // 눈 밟는 소리 / 타이어 슬립
    this.crunchFilter = ctx.createBiquadFilter();
    this.crunchFilter.type = 'lowpass';
    this.crunchFilter.frequency.value = 900;
    this.crunchGain = ctx.createGain();
    this.crunchGain.gain.value = 0;
    mkNoise().connect(this.crunchFilter).connect(this.crunchGain).connect(this.master);

    this.noiseBuf = buf;
  }

  update(v, paused) {
    const ctx = this.ctx;
    if (!ctx) return;
    const now = ctx.currentTime;
    if (paused) {
      this.engGain.gain.setTargetAtTime(0, now, 0.05);
      this.windGain.gain.setTargetAtTime(0, now, 0.05);
      this.crunchGain.gain.setTargetAtTime(0, now, 0.05);
      return;
    }
    const f = (v.rpm / 60) * 2; // 4기통 폭발 주파수
    for (const { o, mult } of this.oscs) o.frequency.setTargetAtTime(f * mult, now, 0.03);
    this.engFilter.frequency.setTargetAtTime(260 + v.throttle * 1500 + v.rpm * 0.22, now, 0.05);
    this.engGain.gain.setTargetAtTime(0.1 + v.throttle * 0.16 + v.rpm * 0.000012, now, 0.05);

    const sp = v.vel.length();
    this.windGain.gain.setTargetAtTime(Math.min(0.22, 0.02 + sp * 0.006), now, 0.2);
    this.windFilter.frequency.setTargetAtTime(350 + sp * 22, now, 0.2);

    let slip = 0, roll = 0;
    for (const w of v.wheels) {
      if (!w.contact) continue;
      slip += Math.min(8, Math.abs(w.slipVel)) + Math.min(3, w.sigma) * 0.6;
      roll += Math.abs(w.vL) * (1.4 - w.road);
    }
    this.crunchGain.gain.setTargetAtTime(Math.min(0.3, slip * 0.012 + roll * 0.0022), now, 0.06);
    this.crunchFilter.frequency.setTargetAtTime(600 + slip * 90 + sp * 20, now, 0.1);
  }

  thud(strength) {
    const ctx = this.ctx;
    if (!ctx) return;
    const now = ctx.currentTime;
    const o = ctx.createOscillator();
    o.type = 'sine';
    o.frequency.setValueAtTime(110, now);
    o.frequency.exponentialRampToValueAtTime(38, now + 0.18);
    const g = ctx.createGain();
    const vol = Math.min(0.8, 0.12 + strength * 0.07);
    g.gain.setValueAtTime(vol, now);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.3);
    o.connect(g).connect(this.master);
    o.start(now);
    o.stop(now + 0.32);
    const s = ctx.createBufferSource();
    s.buffer = this.noiseBuf;
    const nf = ctx.createBiquadFilter();
    nf.type = 'lowpass';
    nf.frequency.value = 700;
    const ng = ctx.createGain();
    ng.gain.setValueAtTime(vol * 0.6, now);
    ng.gain.exponentialRampToValueAtTime(0.001, now + 0.22);
    s.connect(nf).connect(ng).connect(this.master);
    s.start(now, Math.random());
    s.stop(now + 0.25);
  }

  chime(up = true) {
    const ctx = this.ctx;
    if (!ctx) return;
    const now = ctx.currentTime;
    const notes = up ? [660, 880, 1320] : [520, 390];
    notes.forEach((fq, i) => {
      const o = ctx.createOscillator();
      o.type = 'triangle';
      o.frequency.value = fq;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, now + i * 0.09);
      g.gain.exponentialRampToValueAtTime(0.16, now + i * 0.09 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.09 + 0.35);
      o.connect(g).connect(this.master);
      o.start(now + i * 0.09);
      o.stop(now + i * 0.09 + 0.4);
    });
  }

  horn(on) {
    const ctx = this.ctx;
    if (!ctx) return;
    const now = ctx.currentTime;
    if (on && !this.hornNodes) {
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, now);
      g.gain.exponentialRampToValueAtTime(0.16, now + 0.03);
      const os = [392, 494].map((fq) => {
        const o = ctx.createOscillator();
        o.type = 'square';
        o.frequency.value = fq;
        o.connect(g);
        o.start();
        return o;
      });
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 2200;
      g.connect(lp).connect(this.master);
      this.hornNodes = { g, os };
    } else if (!on && this.hornNodes) {
      const { g, os } = this.hornNodes;
      g.gain.setTargetAtTime(0.0001, now, 0.03);
      os.forEach((o) => o.stop(now + 0.2));
      this.hornNodes = null;
    }
  }

  toggleMute() {
    this.muted = !this.muted;
    if (this.ctx) this.master.gain.setTargetAtTime(this.muted ? 0 : 0.55, this.ctx.currentTime, 0.05);
    return this.muted;
  }
}
