/* =====================================================================
   Penalty shootout overlay — scoped module for the 5v5 match.

   Public API (on window):
     openPenalty({ foulContext, shooterTeam, keeperTeam, onFinish })
     closePenalty()

   The module mounts itself inside #penaltyOverlay using only .pen-* CSS,
   controls its own requestAnimationFrame loop, and gates all keyboard /
   resize listeners while the overlay is closed.
   ===================================================================== */
(function () {
  'use strict';

  const root = document.getElementById('penaltyOverlay');
  if (!root) return;

  /* ---------- Scoped markup ---------- */
  root.innerHTML = `
    <div class="pen-stage" id="penStage">
      <div class="pen-hud">
        <div class="pen-gamebar" id="penGamebar">
          <span class="pen-team-strip" id="penHomeStrip"></span>
          <span class="pen-team-name" id="penHomeName">HOME</span>
          <span class="pen-score-pill" id="penScore">0 – 0</span>
          <span class="pen-team-name" id="penAwayName">AWAY</span>
          <span class="pen-team-strip" id="penAwayStrip"></span>
          <span class="pen-clock-pill" id="penClock">PEN 0/0</span>
        </div>

        <div class="pen-trainbar pen-hidden" id="penTrainbar">
          <span class="pen-stat">GOALS<b id="penGoals">0</b></span>
          <span class="pen-stat">SHOTS<b id="penShots">0</b></span>
          <span class="pen-stat">ACC<b id="penAcc">0%</b></span>
          <span class="pen-stat">STREAK<b id="penTrainStreak">0</b></span>
          <span class="pen-stat">BEST<b id="penBest">0</b></span>
        </div>

        <div class="pen-subbar">
          <span class="pen-matchup" id="penMatchup"></span>
          <span class="pen-diff-label pen-hidden" id="penDiffLabel">KEEPER: MEDIUM (PRO)</span>
          <span class="pen-stat" id="penMatchStreakWrap">STREAK<b id="penStreak">0</b></span>
          <div class="pen-shot-dots" id="penDots"></div>
        </div>

        <div class="pen-diff-row pen-hidden" id="penDiffRow">
          <button class="pen-diff-btn" data-diff="easy" type="button">Easy</button>
          <button class="pen-diff-btn pen-active" data-diff="medium" type="button">Medium</button>
          <button class="pen-diff-btn" data-diff="hard" type="button">Hard</button>
        </div>

        <div class="pen-power-row">
          <span class="pen-power-label">Power</span>
          <div class="pen-power-bar"><div class="pen-power-fill" id="penPowerFill"></div></div>
          <span id="penPowerValue" class="pen-power-value">0%</span>
        </div>

        <div class="pen-controls">
          <button class="pen-btn" id="penAudioBtn" type="button">Sound: ON</button>
          <button class="pen-btn" id="penFsBtn" type="button">Fullscreen</button>
          <button class="pen-btn pen-exit-btn pen-hidden" id="penExitBtn" type="button">Exit</button>
        </div>
      </div>

      <canvas id="penCanvas"></canvas>
      <div class="pen-banner" id="penBanner"></div>

      <div class="pen-hint">
        Aim tracker • Hold <strong>Left Click</strong> (or Space) to charge • Release to run &amp; strike
      </div>
    </div>
  `;

  /* ---------- Palette (original) ---------- */
  const PALETTE = {
    navy: '#0d1b2a',
    navyDeep: '#08131f',
    ink: '#f4f7fb',
    muted: '#b8c9dc',
    blue: '#1d6fe8',
    blueLight: '#2e80fa',
    green: '#10b981',
    greenDark: '#1f8f52',
    red: '#ef4444',
    yellow: '#f59e0b',
    white: '#ffffff',
  };

  /* Match player look (same as the 5v5 game rig) */
  const SKIN = '#dbb696';
  const HAIR = '#1e293b';
  const BOOT = '#09111b';

  /* ---------- World (metres). Goal line at z = 0, penalty spot at z = 11 ---------- */
  const GOAL = { halfW: 3.66, h: 2.44, back: -1.9 };
  const SPOT = { x: 0, y: 0.11, z: 11 };
  const RUN_START = 13.9;
  const RUN_END = 11.34;
  const RUN_START_X = -4.7;
  const RUN_END_X = -0.18;
  const RUN_DUR = 1.35;
  const RUN_STEPS = 4.16;
  const BALL_R = 0.11;
  const KEEPER_Z = 0.7;
  const RESULT_WAIT = 2.2;   // seconds the result banner and net hold before the dip to black
  const DIP_MS = 560;        // covers the #penaltyFade 0.5 s CSS transition

  /* ---------- DOM ---------- */
  const stage = root.querySelector('#penStage');
  const canvas = root.querySelector('#penCanvas');
  const ctx = canvas.getContext('2d');
  const el = {
    gamebar: root.querySelector('#penGamebar'),
    trainbar: root.querySelector('#penTrainbar'),
    goals: root.querySelector('#penGoals'),
    shots: root.querySelector('#penShots'),
    acc: root.querySelector('#penAcc'),
    trainStreak: root.querySelector('#penTrainStreak'),
    best: root.querySelector('#penBest'),
    diffLabel: root.querySelector('#penDiffLabel'),
    diffRow: root.querySelector('#penDiffRow'),
    diffBtns: root.querySelectorAll('.pen-diff-btn'),
    matchStreakWrap: root.querySelector('#penMatchStreakWrap'),
    exitBtn: root.querySelector('#penExitBtn'),
    matchup: root.querySelector('#penMatchup'),
    homeName: root.querySelector('#penHomeName'),
    awayName: root.querySelector('#penAwayName'),
    homeStrip: root.querySelector('#penHomeStrip'),
    awayStrip: root.querySelector('#penAwayStrip'),
    score: root.querySelector('#penScore'),
    clock: root.querySelector('#penClock'),
    streak: root.querySelector('#penStreak'),
    dots: root.querySelector('#penDots'),
    powerFill: root.querySelector('#penPowerFill'),
    powerValue: root.querySelector('#penPowerValue'),
    banner: root.querySelector('#penBanner'),
    audioBtn: root.querySelector('#penAudioBtn'),
    fsBtn: root.querySelector('#penFsBtn'),
    hint: root.querySelector('.pen-hint'),
  };

  const DIFFICULTIES = {
    easy: { label: 'EASY', guessRate: 0.48, reach: 0.78, diveSpeed: 0.72, eliteCurve: false },
    medium: { label: 'MEDIUM (PRO)', guessRate: 0.72, reach: 1.0, diveSpeed: 1.0, eliteCurve: false },
    hard: { label: 'HARD (ELITE)', guessRate: 0.88, reach: 1.15, diveSpeed: 1.28, eliteCurve: true },
  };

  let W = 0, H = 0, DPR = 1;
  let active = false;
  let rafId = 0;
  let last = 0;
  let practiceMode = false;
  let selectedDifficulty = 'medium';
  let bestStreak = 0;
  let onExitCb = null;
  let onFinishCb = null;
  let onDipCb = null;
  let finishSent = false;
  let foulContext = null;
  let matchScore = [0, 0];
  let hudTeams = null;
  let autoPlay = false;
  let ai = { prepared: false, t: 0, targetPower: 70, rng: Math.random };

  /* ---------- Deterministic RNG for bot penalties (same shot on every client) ---------- */
  function hashSeed(str) {
    let h = 1779033703 ^ str.length;
    for (let i = 0; i < str.length; i++) {
      h = Math.imul(h ^ str.charCodeAt(i), 3432918353);
      h = (h << 13) | (h >>> 19);
    }
    return h >>> 0;
  }
  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const randRange = (a, b, rnd) => a + rnd() * (b - a);
  const HINT_MANUAL = 'Aim tracker • Hold <strong>Left Click</strong> (or Space) to charge • Release to run &amp; strike';
  const HINT_TOUCH = 'Drag to aim • Hold <strong>Touch</strong> to charge • Release to run &amp; strike';
  const HINT_AUTO = 'AI striker vs AI keeper • automatic penalty';

  /* ---------- Colour helpers (match the 5v5 client kit shading) ---------- */
  function hexToRgb(hex) {
    const h = String(hex || '#3b82f6').replace('#', '');
    const v = parseInt(h.length === 3 ? h.replace(/(.)/g, '$1$1') : h, 16);
    return { r: (v >> 16) & 255, g: (v >> 8) & 255, b: v & 255 };
  }
  function rgbToHex(r, g, b) {
    const c = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
    return `#${c(r)}${c(g)}${c(b)}`;
  }
  function shadeHex(hex, amt) {
    const { r, g, b } = hexToRgb(hex);
    if (amt >= 0) return rgbToHex(r + (255 - r) * amt, g + (255 - g) * amt, b + (255 - b) * amt);
    const f = 1 + amt;
    return rgbToHex(r * f, g * f, b * f);
  }
  function isLightColor(hex) {
    const { r, g, b } = hexToRgb(hex);
    return 0.299 * r + 0.587 * g + 0.114 * b > 170;
  }
  const isHex = (hex) => typeof hex === 'string' && /^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/.test(hex);

  function buildKit(team, fallbackColor, fallbackNumber, fallbackRole, fallbackName) {
    const src = team && typeof team === 'object' ? team : {};
    const player = (src.player && typeof src.player === 'object' ? src.player : null)
      || (src.kit && typeof src.kit === 'object' ? src.kit : {});
    let base = fallbackColor;
    if (isHex(player.base)) base = player.base;
    else if (isHex(player.color)) base = player.color;
    else if (isHex(src.color)) base = src.color;
    else if (isHex(src.kit)) base = src.kit;

    const rawNum = player.number !== undefined ? player.number : src.number;
    const number = rawNum !== undefined && rawNum !== null && rawNum !== '' ? String(rawNum) : String(fallbackNumber);
    const role = player.role || src.role || fallbackRole || '';
    const name = player.name || src.playerName || src.name || fallbackName || '';
    const labelParts = [];
    if (name) labelParts.push(name);
    labelParts.push(`#${number}`);
    if (role) labelParts.push(role);

    return {
      base,
      light: shadeHex(base, 0.22),
      dark: shadeHex(base, -0.26),
      arm: shadeHex(base, -0.18),
      trim: shadeHex(base, -0.4),
      shorts: isLightColor(base) ? '#1e293b' : '#0f1c2e',
      shortsDark: '#09111d',
      sock: '#f8fafc',
      teamName: src.name || fallbackName || '',
      number,
      numberColor: isLightColor(base) ? '#0f172a' : '#f8fafc',
      name,
      role,
      label: labelParts.join(' '),
    };
  }

  let theme = {
    shooter: buildKit(null, '#2c7bf0', 9, 'ST', 'HOME'),
    keeper: buildKit(null, '#f7d33a', 1, 'GK', 'AWAY'),
  };

  /* ---------- Camera ---------- */
  const cam = {
    pos: { x: -1.4, y: 4.8, z: 28 },
    target: { x: 0.1, y: 1.05, z: 0 },
    fov: 26,
    f: 900,
    F: { x: 0, y: 0, z: 1 },
    R: { x: 1, y: 0, z: 0 },
    U: { x: 0, y: 1, z: 0 },
    roll: 0,
    horizon: 0,
  };

  function setBasis() {
    const dx = cam.target.x - cam.pos.x;
    const dy = cam.target.y - cam.pos.y;
    const dz = cam.target.z - cam.pos.z;
    const horiz = Math.hypot(dx, dz);
    const yaw = Math.atan2(dx, dz);
    const pitch = Math.atan2(dy, horiz);
    const cp = Math.cos(pitch), sp = Math.sin(pitch);
    const cy = Math.cos(yaw), sy = Math.sin(yaw);
    cam.F = { x: sy * cp, y: sp, z: cy * cp };
    cam.R = { x: -cy, y: 0, z: sy };
    cam.U = { x: -sp * sy, y: cp, z: -sp * cy };
    const fByH = (H * 0.5) / Math.tan((cam.fov * Math.PI) / 360);
    const fByW = (W * 0.5) / Math.tan((42 * Math.PI) / 360);
    cam.f = W < H ? Math.min(fByH, fByW) : fByH;
    cam.horizon = H * 0.5 + cam.f * Math.tan(pitch);
  }

  function project(x, y, z) {
    const dx = x - cam.pos.x, dy = y - cam.pos.y, dz = z - cam.pos.z;
    const zc = dx * cam.F.x + dy * cam.F.y + dz * cam.F.z;
    if (zc < 0.25) return null;
    const xc = dx * cam.R.x + dz * cam.R.z;
    const yc = dx * cam.U.x + dy * cam.U.y + dz * cam.U.z;
    return { x: W * 0.5 + cam.f * xc / zc, y: H * 0.5 - cam.f * yc / zc, s: cam.f / zc, zc };
  }

  /* ---------- Game state ---------- */
  const state = {
    phase: 'idle',          // idle | aim | charge | runup | flight | result
    t: 0,
    power: 0,
    charging: false,
    aimX: 0,
    aimY: 1.2,
    goals: 0,
    shots: 0,
    streak: 0,
    history: [],
    playerZ: RUN_START,
    playerX: RUN_START_X,
    stride: 0,
    kick: 0,
    kicked: false,
    ball: { x: SPOT.x, y: SPOT.y, z: SPOT.z, vx: 0, vy: 0, vz: 0 },
    shot: null,
    keeper: { x: 0, dive: 0, dir: 0, reach: 1 },
    result: null,
    slowmo: 1,
    shake: 0,
    trail: [],
    bannerTimer: 0,
    aimVisible: true,
    touched: false,
    touch: null,
    dipping: false,
    dipT: 0,
  };

  const pointer = { x: 0, y: 0, active: false };
  const rand = (a, b) => a + Math.random() * (b - a);
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const easeInOut = (t) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);
  const easeOut = (t) => 1 - Math.pow(1 - t, 3);
  const lerp = (a, b, t) => a + (b - a) * t;

  /* ---------- Sound (WebAudio, no external files) ---------- */
  const audio = {
    on: true,
    ac: null,
    unlock() {
      if (!this.ac) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (AC) this.ac = new AC();
      }
      if (this.ac && this.ac.state === 'suspended') this.ac.resume();
    },
    tone(freq, dur, type, gain, slideTo) {
      if (!this.on || !this.ac) return;
      const t0 = this.ac.currentTime;
      const o = this.ac.createOscillator();
      const g = this.ac.createGain();
      o.type = type || 'sine';
      o.frequency.setValueAtTime(freq, t0);
      if (slideTo) o.frequency.exponentialRampToValueAtTime(slideTo, t0 + dur);
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(gain || 0.15, t0 + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      o.connect(g).connect(this.ac.destination);
      o.start(t0);
      o.stop(t0 + dur + 0.05);
    },
    noise(dur, gain, freq) {
      if (!this.on || !this.ac) return;
      const ac = this.ac;
      const len = Math.floor(ac.sampleRate * dur);
      const buf = ac.createBuffer(1, len, ac.sampleRate);
      const data = buf.getChannelData(0);
      for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / len);
      const src = ac.createBufferSource();
      src.buffer = buf;
      const bp = ac.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = freq || 1200;
      bp.Q.value = 0.7;
      const g = ac.createGain();
      g.gain.value = gain || 0.18;
      src.connect(bp).connect(g).connect(ac.destination);
      src.start();
    },
    kick(power) { this.noise(0.16, 0.22 + power * 0.0015, 700); this.tone(120, 0.18, 'sine', 0.28, 55); },
    post() { this.tone(880, 0.35, 'triangle', 0.22, 420); },
    save() { this.noise(0.22, 0.16, 420); this.tone(190, 0.2, 'sine', 0.18, 90); },
    goal() { this.noise(1.1, 0.2, 900); this.tone(330, 0.5, 'triangle', 0.14, 660); },
    miss() { this.tone(160, 0.45, 'sine', 0.2, 70); },
  };

  /* ---------- Crowd dots (stand behind the goal) ---------- */
  const crowd = [];
  for (let i = 0; i < 520; i++) {
    crowd.push({
      x: rand(-34, 34),
      y: rand(1.6, 8.0),
      z: rand(-15.5, -12.5),
      c: Math.random(),
    });
  }

  /* ---------- Layout ---------- */
  function resize() {
    if (!active) return;
    DPR = Math.min(window.devicePixelRatio || 1, 2);
    // Use clientWidth/clientHeight (untransformed layout box) so CSS-rotated mobile landscape is never stretched
    W = Math.max(1, Math.round(stage.clientWidth || root.clientWidth || window.innerWidth));
    H = Math.max(1, Math.round(stage.clientHeight || root.clientHeight || window.innerHeight));
    canvas.width = Math.floor(W * DPR);
    canvas.height = Math.floor(H * DPR);
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    pointer.x = W * 0.5;
    pointer.y = H * 0.45;
  }

  /* ---------- Aim mapping ---------- */
  function screenToGoal(sx, sy) {
    const u = (sx - W * 0.5) / cam.f;
    const v = (H * 0.5 - sy) / cam.f;
    const d = {
      x: cam.F.x + cam.R.x * u + cam.U.x * v,
      y: cam.F.y + cam.R.y * u + cam.U.y * v,
      z: cam.F.z + cam.R.z * u + cam.U.z * v,
    };
    if (Math.abs(d.z) < 1e-4) return { x: 0, y: 1.2 };
    const t = (0 - cam.pos.z) / d.z;
    if (t <= 0) return { x: 0, y: 1.2 };
    const gx = cam.pos.x + d.x * t;
    const gy = cam.pos.y + d.y * t;
    return { x: clamp(gx, -7.5, 7.5), y: clamp(gy, 0.08, 4.2) };
  }

  /* ---------- Camera rig per phase ---------- */
  function updateCamera(dt) {
    const rig = {
      px: -1.4, py: 4.8, pz: 28,
      tx: 0.1, ty: 1.05, tz: 0,
      fov: 26,
    };
    const sway = Math.sin(performance.now() * 0.00045) * 0.06;

    if (state.phase === 'aim' || state.phase === 'charge') {
      const push = state.phase === 'charge' ? easeInOut(clamp(state.power / 100, 0, 1)) : 0;
      rig.px = -1.4 + sway;
      rig.py = 4.8 - push * 0.55;
      rig.pz = 28 - push * 1.6;
      rig.fov = 26 - push * 1;
      rig.tx = 0.1 + state.aimX * 0.06;
      rig.ty = 1.05 + (state.aimY - 1.2) * 0.07;
    } else if (state.phase === 'runup') {
      const u = easeInOut(clamp(state.t / RUN_DUR, 0, 1));
      rig.px = lerp(-0.6, -3.0, u) + sway * 0.6;
      rig.py = lerp(4.4, 2.9, u);
      rig.pz = lerp(26, 19.4, u);
      rig.tx = lerp(-2.6, state.playerX + 0.1, u);
      rig.ty = lerp(1.05, 1.15, u);
      rig.tz = lerp(4, state.playerZ - 0.2, u);
      rig.fov = lerp(27, 31, u);
    } else if (state.phase === 'flight') {
      const b = state.ball;
      const goalU = clamp((SPOT.z - b.z) / SPOT.z, 0, 1);
      rig.px = lerp(2.4, 6.2, easeOut(goalU)) * ((state.shot && state.shot.side) || 1);
      rig.py = lerp(2.0, 1.55, goalU);
      rig.pz = lerp(10.5, 5.8, easeOut(goalU));
      rig.tx = lerp(b.x * 0.6, b.x * 0.35, goalU);
      rig.ty = lerp(1.0, Math.max(1.15, b.y * 0.85), goalU);
      rig.tz = lerp(b.z * 0.15, -0.4, goalU);
      rig.fov = lerp(50, 44, goalU);
    } else if (state.phase === 'result') {
      const side = (state.shot && state.shot.side) || 1;
      if (state.t < 0.85) {
        const u = easeInOut(clamp(state.t / 0.7, 0, 1));
        rig.px = lerp(6.2, 5.6, u) * side;
        rig.py = 1.55;
        rig.pz = 5.8;
        rig.tx = state.result === 'goal' ? 0.2 * side : 0;
        rig.ty = 1.15;
        rig.tz = -0.4;
        rig.fov = 44;
      } else {
        // Smoothly pull back to the initial wide penalty-spot camera
        rig.px = -1.4 + sway;
        rig.py = 4.8;
        rig.pz = 28;
        rig.tx = 0.1;
        rig.ty = 1.05;
        rig.tz = 0;
        rig.fov = 26;
      }
    }

    const k = 1 - Math.pow(0.0018, dt);
    cam.pos.x = lerp(cam.pos.x, rig.px, k);
    cam.pos.y = lerp(cam.pos.y, rig.py, k);
    cam.pos.z = lerp(cam.pos.z, rig.pz, k);
    cam.target.x = lerp(cam.target.x, rig.tx, k);
    cam.target.y = lerp(cam.target.y, rig.ty, k);
    cam.target.z = lerp(cam.target.z, rig.tz, k);
    cam.fov = lerp(cam.fov, rig.fov, k);
  }

  /* ---------- Drawing helpers ---------- */
  function poly(points, fill) {
    const pts = points.map((p) => project(p.x, p.y, p.z));
    if (pts.some((p) => !p)) return;
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
    ctx.closePath();
    ctx.fillStyle = fill;
    ctx.fill();
  }

  function line3(a, b, color, width) {
    const p1 = project(a.x, a.y, a.z);
    const p2 = project(b.x, b.y, b.z);
    if (!p1 || !p2) return;
    ctx.strokeStyle = color;
    ctx.lineWidth = width || 1;
    ctx.beginPath();
    ctx.moveTo(p1.x, p1.y);
    ctx.lineTo(p2.x, p2.y);
    ctx.stroke();
  }

  function groundLine(ax, az, bx, bz, color, width) {
    line3({ x: ax, y: 0.02, z: az }, { x: bx, y: 0.02, z: bz }, color, width);
  }

  /* ---------- Scene parts ---------- */
  function drawSky() {
    const g = ctx.createLinearGradient(0, 0, 0, Math.max(60, cam.horizon));
    g.addColorStop(0, PALETTE.navyDeep);
    g.addColorStop(1, '#122c46');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, Math.max(0, cam.horizon));
  }

  function drawStands() {
    poly([
      { x: -40, y: 0, z: -16 }, { x: 40, y: 0, z: -16 },
      { x: 40, y: 10, z: -16 }, { x: -40, y: 10, z: -16 },
    ], '#0a1622');
    poly([
      { x: -40, y: 0, z: -13 }, { x: 40, y: 0, z: -13 },
      { x: 40, y: 9, z: -16 }, { x: -40, y: 9, z: -16 },
    ], '#0e2033');
    for (let i = 0; i < 9; i++) {
      const y0 = i, y1 = i + 0.55;
      const z0 = -13 - (i / 9) * 3;
      const z1 = -13 - ((i + 0.55) / 9) * 3;
      poly([
        { x: -40, y: y0, z: z0 }, { x: 40, y: y0, z: z0 },
        { x: 40, y: y1, z: z1 }, { x: -40, y: y1, z: z1 },
      ], i % 2 === 0 ? '#122841' : '#0c1c2d');
    }
    for (let i = 0; i < crowd.length; i++) {
      const c = crowd[i];
      const p = project(c.x, c.y, c.z);
      if (!p) continue;
      const r = Math.max(1, 0.11 * p.s);
      ctx.globalAlpha = 0.55;
      ctx.fillStyle = c.c > 0.82 ? PALETTE.yellow : c.c > 0.62 ? PALETTE.blue : '#3b5875';
      ctx.beginPath();
      ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    poly([
      { x: -14, y: 0, z: -1.95 }, { x: 14, y: 0, z: -1.95 },
      { x: 14, y: 0.9, z: -1.95 }, { x: -14, y: 0.9, z: -1.95 },
    ], '#102a40');
    ctx.globalAlpha = 0.5;
    for (let x = -13; x < 14; x += 3.5) {
      line3({ x, y: 0.45, z: -1.94 }, { x: x + 2.4, y: 0.45, z: -1.94 }, PALETTE.muted, 2);
    }
    ctx.globalAlpha = 1;
  }

  function drawPitch() {
    const top = Math.max(0, cam.horizon);
    const g = ctx.createLinearGradient(0, top, 0, H);
    g.addColorStop(0, '#0f2a1d');
    g.addColorStop(0.45, PALETTE.greenDark);
    g.addColorStop(1, '#1a6b40');
    ctx.fillStyle = g;
    ctx.fillRect(0, top, W, H - top);

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, top, W, H - top);
    ctx.clip();

    const bandDepth = 3.2;
    for (let z = 0; z < 24; z += bandDepth) {
      const i = Math.round(z / bandDepth);
      if (i % 2 === 0) continue;
      const z0 = z, z1 = Math.min(z + bandDepth, 24);
      if (z0 > cam.pos.z - 1.5) continue;
      ctx.globalAlpha = 0.16;
      poly([
        { x: -40, y: 0.01, z: z0 }, { x: 40, y: 0.01, z: z0 },
        { x: 40, y: 0.01, z: z1 }, { x: -40, y: 0.01, z: z1 },
      ], '#0b3a24');
      ctx.globalAlpha = 1;
    }

    const lc = 'rgba(244, 247, 251, 0.55)';
    groundLine(-20.16, 0, -20.16, 16.5, lc, 2);
    groundLine(20.16, 0, 20.16, 16.5, lc, 2);
    groundLine(-20.16, 16.5, 20.16, 16.5, lc, 2);
    groundLine(-9.16, 0, -9.16, 5.5, lc, 2);
    groundLine(9.16, 0, 9.16, 5.5, lc, 2);
    groundLine(-9.16, 5.5, 9.16, 5.5, lc, 2);
    groundLine(-24, 0, 24, 0, 'rgba(244, 247, 251, 0.75)', 3);

    const spot = project(SPOT.x, 0.02, SPOT.z);
    if (spot) {
      ctx.fillStyle = 'rgba(244, 247, 251, 0.8)';
      ctx.beginPath();
      ctx.ellipse(spot.x, spot.y, Math.max(2, 0.12 * spot.s), Math.max(1, 0.12 * spot.s * 0.45), 0, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.strokeStyle = lc;
    ctx.lineWidth = 2;
    ctx.beginPath();
    let started = false;
    for (let a = -0.9; a <= 0.9; a += 0.08) {
      const p = project(Math.sin(a) * 9.15, 0.02, SPOT.z - Math.cos(a) * 9.15);
      if (!p) { started = false; continue; }
      if (!started) { ctx.moveTo(p.x, p.y); started = true; } else ctx.lineTo(p.x, p.y);
    }
    ctx.stroke();
    ctx.restore();
  }

  function drawNet() {
    const { halfW, h, back } = GOAL;
    const net = 'rgba(244, 247, 251, 0.16)';
    const sag = state.result === 'goal' ? Math.sin(state.t * 7) * Math.exp(-state.t * 4) * 0.22 : 0;
    ctx.strokeStyle = net;
    ctx.lineWidth = 1;
    for (let x = -halfW; x <= halfW + 0.01; x += 0.42) {
      line3({ x, y: 0, z: back - sag }, { x, y: h, z: back - sag }, net, 1);
    }
    for (let y = 0; y <= h + 0.01; y += 0.32) {
      line3({ x: -halfW, y, z: back - sag }, { x: halfW, y, z: back - sag }, net, 1);
    }
    [-1, 1].forEach((s) => {
      for (let y = 0; y <= h; y += 0.32) {
        line3({ x: s * halfW, y, z: 0 }, { x: s * halfW, y, z: back }, net, 1);
      }
      for (let z = 0; z >= back; z -= 0.42) {
        line3({ x: s * halfW, y: 0, z }, { x: s * halfW, y: h, z }, net, 1);
      }
    });
    for (let x = -halfW; x <= halfW; x += 0.42) {
      line3({ x, y: h, z: 0 }, { x, y: h, z: back }, net, 1);
    }
  }

  function drawGoalFrame() {
    const { halfW, h } = GOAL;
    const post = PALETTE.ink;
    line3({ x: -halfW, y: 0, z: 0 }, { x: -halfW, y: h, z: 0 }, post, 6);
    line3({ x: halfW, y: 0, z: 0 }, { x: halfW, y: h, z: 0 }, post, 6);
    line3({ x: -halfW, y: h, z: 0 }, { x: halfW, y: h, z: 0 }, post, 6);
    line3({ x: -halfW, y: h, z: 0 }, { x: -halfW, y: h, z: GOAL.back }, 'rgba(244,247,251,0.7)', 4);
    line3({ x: halfW, y: h, z: 0 }, { x: halfW, y: h, z: GOAL.back }, 'rgba(244,247,251,0.7)', 4);
  }

  /* ---------- Figures ---------- */
  function capsule(a, b, widthM, color) {
    const p1 = project(a.x, a.y, a.z);
    const p2 = project(b.x, b.y, b.z);
    if (!p1 || !p2) return null;
    ctx.strokeStyle = color;
    ctx.lineCap = 'round';
    ctx.lineWidth = Math.max(1.4, (widthM * (p1.s + p2.s)) / 2);
    ctx.beginPath();
    ctx.moveTo(p1.x, p1.y);
    ctx.lineTo(p2.x, p2.y);
    ctx.stroke();
    return { p1, p2 };
  }

  function disc(p, rM, color) {
    const s = project(p.x, p.y, p.z);
    if (!s) return null;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(s.x, s.y, Math.max(1.2, rM * s.s), 0, Math.PI * 2);
    ctx.fill();
    return s;
  }

  function polyFill(pts, light, dark) {
    const s = pts.map((q) => project(q.x, q.y, q.z));
    if (s.some((v) => !v)) return null;
    let minX = Infinity, maxX = -Infinity;
    for (const v of s) {
      if (v.x < minX) minX = v.x;
      if (v.x > maxX) maxX = v.x;
    }
    const g = ctx.createLinearGradient(minX, 0, Math.max(minX + 1, maxX), 0);
    g.addColorStop(0, light);
    g.addColorStop(1, dark);
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.moveTo(s[0].x, s[0].y);
    for (let i = 1; i < s.length; i++) ctx.lineTo(s[i].x, s[i].y);
    ctx.closePath();
    ctx.fill();
    return s;
  }

  function groundShadow(p, rxM, alpha) {
    const s = project(p.x, 0.02, p.z);
    if (!s) return;
    ctx.fillStyle = 'rgba(0,0,0,' + alpha + ')';
    ctx.beginPath();
    ctx.ellipse(s.x, s.y, rxM * s.s, rxM * s.s * 0.42 + 1.2, 0, 0, Math.PI * 2);
    ctx.fill();
  }

  /* ---- Player skeleton (metres, origin on the ground under the player) ---- */
  function playerPose() {
    const moving = state.phase === 'runup' || state.phase === 'flight' || state.phase === 'result';
    const q = state.stride || 0;
    const kick = clamp(state.kick || 0, 0, 1);
    const kd = easeInOut(kick);
    const x0 = state.playerX, z0 = state.playerZ;
    const pt = (x, y, z) => ({ x: x0 + x, y, z: z0 + z });

    let dX = 0, dZ = -1;
    if (moving) {
      const rx = RUN_END_X - RUN_START_X, rz = RUN_END - RUN_START;
      const rl = Math.hypot(rx, rz) || 1;
      dX = rx / rl; dZ = rz / rl;
    }
    const sX = lerp(dX, 0, kd), sZ = lerp(dZ, -1, kd);
    const sl = Math.hypot(sX, sZ) || 1;
    const kX = sX / sl, kZ = sZ / sl;

    const Lt = 0.44, Ls = 0.45, LMAX = Lt + Ls, GROUND = 0.07;
    const FWD = 0.25, BACK = 0.40;
    const STANCE = 0.40;
    const TUCK = 1.95, UP = 0.92;

    const phL = (q / 2) % 1;
    const phR = ((q + 1) / 2) % 1;

    const stanceTarget = (p) => {
      const u = clamp(p / STANCE, 0, 1);
      return {
        h: lerp(FWD, -BACK, u),
        y: GROUND + 0.09 * easeInOut(clamp((u - 0.7) / 0.3, 0, 1)),
      };
    };

    let runHipY = 0.905 - 0.028 * Math.cos(Math.PI * 2 * (q - 0.4));
    if (moving) {
      const pSt = phL < STANCE ? phL : phR < STANCE ? phR : -1;
      if (pSt >= 0) {
        const t = stanceTarget(pSt);
        const reach = t.y + Math.sqrt(Math.max(0, LMAX * LMAX - t.h * t.h)) - 0.012;
        if (runHipY > reach) runHipY = reach;
      }
    }

    const ik = (h, y, hip) => {
      const dy = hip - y;
      let dist = Math.hypot(h, dy);
      const dMax = LMAX - 0.006;
      if (dist > dMax) dist = dMax;
      const phi = Math.atan2(h, dy);
      const bend = Math.acos(clamp((dist * dist - Lt * Lt - Ls * Ls) / (2 * Lt * Ls), -1, 1));
      const alpha = Math.atan2(Ls * Math.sin(bend), Lt + Ls * Math.cos(bend));
      return { a1: phi + alpha, bend };
    };
    const fk = (a1, bend, hip, floor) => {
      const a2 = a1 - bend;
      const kh = Math.sin(a1) * Lt, ky = hip - Math.cos(a1) * Lt;
      let fy = ky - Math.cos(a2) * Ls;
      if (floor && fy < 0.075) fy = 0.075;
      return { kh, ky, fh: kh + Math.sin(a2) * Ls, fy };
    };

    const runLegLocal = (p, hip) => {
      p = ((p % 1) + 1) % 1;
      if (p < STANCE) {
        const t = stanceTarget(p);
        const s = ik(t.h, t.y, hip);
        return fk(s.a1, s.bend, hip, false);
      }
      const s = (p - STANCE) / (1 - STANCE);
      const toe = ik(-BACK, GROUND + 0.09, hip);
      const land = ik(FWD, GROUND, hip);
      const a1 = s < 0.55
        ? lerp(toe.a1, UP, easeInOut(s / 0.55))
        : lerp(UP, land.a1, easeInOut((s - 0.55) / 0.45));
      const bend = s < 0.30
        ? lerp(toe.bend, TUCK, easeOut(clamp(s / 0.30, 0, 1)))
        : lerp(TUCK, land.bend, easeInOut((s - 0.30) / 0.70));
      return fk(a1, bend, hip, false);
    };

    const idleBob = Math.sin(performance.now() * 0.002) * 0.006;
    const standHip = 0.97 + idleBob;
    const toWorld = (hx, h, y) => pt(hx + h * kX, y, h * kZ);
    const runLeg = (p, side, hip) => {
      const l = runLegLocal(p, hip), hx = side * 0.11;
      return { hip: toWorld(hx, 0, hip), knee: toWorld(hx, l.kh, l.ky), foot: toWorld(hx, l.fh, l.fy) };
    };

    const kk = easeInOut(kick);
    const kickLeg = (side, a1, bend) => {
      const f = fk(a1, bend, standHip, true), hx = side * 0.11;
      return { hip: toWorld(hx, 0, standHip), knee: toWorld(hx, f.kh, f.ky), foot: toWorld(hx, f.fh, f.fy) };
    };
    const mixLeg = (a, b, t) => ({
      hip: { x: lerp(a.hip.x, b.hip.x, t), y: lerp(a.hip.y, b.hip.y, t), z: lerp(a.hip.z, b.hip.z, t) },
      knee: { x: lerp(a.knee.x, b.knee.x, t), y: lerp(a.knee.y, b.knee.y, t), z: lerp(a.knee.z, b.knee.z, t) },
      foot: { x: lerp(a.foot.x, b.foot.x, t), y: lerp(a.foot.y, b.foot.y, t), z: lerp(a.foot.z, b.foot.z, t) },
    });

    let legL, legR, hipY;
    if (moving) {
      const kl = kickLeg(-1, 0.2, 0.12);
      const kr = kickLeg(1, lerp(-0.95, 1.0, kk), lerp(1.5, 0.08, kk));
      legL = mixLeg(runLeg(phL, -1, runHipY), kl, kick);
      legR = mixLeg(runLeg(phR, 1, runHipY), kr, kick);
      hipY = lerp(runHipY, standHip, kd);
    } else {
      legL = kickLeg(-1, 0.04, 0.05);
      legR = kickLeg(1, 0.04, 0.05);
      hipY = standHip;
    }
    const hipL = legL.hip, hipR = legR.hip;
    const pelvis = pt(0, hipY, 0);

    const lean = (moving ? 0.12 : 0.02) + kick * 0.06;
    const waistL = pt(-0.125, hipY + 0.12, lean * 0.4 * kZ);
    const waistR = pt(0.125, hipY + 0.12, lean * 0.4 * kZ);
    const chest = pt(lean * kX, hipY + 0.44, lean * kZ);
    const head = pt(lean * 1.25 * kX, hipY + 0.655, lean * 1.25 * kZ);
    const shY = hipY + 0.39;
    const shLX = -0.195, shRX = 0.195;
    const shL = pt(shLX, shY, lean * 0.6 * kZ);
    const shR = pt(shRX, shY, lean * 0.6 * kZ);

    const Ua = 0.3, Fa = 0.28;
    let aUL = 0.06, aUR = 0.06, bA = 0.3;
    if (moving) {
      const swing = Math.cos(q * Math.PI);
      aUL = 0.10 - 0.85 * swing;
      aUR = 0.10 + 0.85 * swing;
      bA = 1.35;
    }
    aUL = lerp(aUL, 1.15, kick);
    aUR = lerp(aUR, -0.6, kick);
    bA = lerp(bA, 0.55, kick);
    const arm = (x, a1, bend) => {
      const h1 = Math.sin(a1) * Ua;
      const mY = shY - Math.cos(a1) * Ua;
      const a2 = a1 + bend;
      const h2 = Math.sin(a2) * Fa;
      return {
        mid: pt(x + kX * h1, mY, kZ * h1),
        end: pt(x + kX * (h1 + h2), mY - Math.cos(a2) * Fa, kZ * (h1 + h2)),
      };
    };
    const armL = arm(shLX, aUL, bA);
    const armR = arm(shRX, aUR, bA);

    return {
      footL: legL.foot, kneeL: legL.knee, footR: legR.foot, kneeR: legR.knee,
      hipL, hipR, pelvis, waistL, waistR, chest, head, shL, shR,
      elL: armL.mid, hndL: armL.end, elR: armR.mid, hndR: armR.end,
      fwdX: kX, fwdZ: kZ,
    };
  }

  /* ---------- Figures (same full-body look as the 5v5 match players) ---------- */
  function discRing(p, rM, fill, stroke, strokeM) {
    const s = project(p.x, p.y, p.z);
    if (!s) return null;
    const r = Math.max(1.4, rM * s.s);
    ctx.fillStyle = fill;
    ctx.beginPath();
    ctx.arc(s.x, s.y, r, 0, Math.PI * 2);
    ctx.fill();
    if (stroke) {
      ctx.strokeStyle = stroke;
      ctx.lineWidth = Math.max(1, strokeM * s.s);
      ctx.stroke();
    }
    return s;
  }

  function drawLeg(hip, knee, foot, toe, K, isGK) {
    capsule(hip, knee, 0.16, K.shorts);
    capsule(knee, foot, 0.112, isGK ? '#e2e8f0' : '#f8fafc');
    capsule(foot, toe, 0.1, BOOT);
  }

  function drawArm(sh, el, hnd, K, isGK) {
    capsule(sh, el, 0.12, K.dark);
    capsule(el, hnd, 0.09, isGK ? K.dark : SKIN);
    if (isGK) discRing(hnd, 0.085, '#f8fafc', '#0f172a', 0.022);
    else disc(hnd, 0.048, SKIN);
  }

  function drawHead(head, rM) {
    const s = project(head.x, head.y, head.z);
    if (!s) return;
    const r = Math.max(1.8, rM * s.s);
    ctx.fillStyle = SKIN;
    ctx.beginPath();
    ctx.arc(s.x, s.y, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(15, 23, 42, 0.5)';
    ctx.lineWidth = Math.max(1, r * 0.12);
    ctx.stroke();
    // Hair cap, drawn the same way as the match player head
    ctx.fillStyle = HAIR;
    ctx.beginPath();
    ctx.arc(s.x, s.y - r * 0.25, r * 0.92, Math.PI * 1.05, Math.PI * 1.95);
    ctx.fill();
  }

  function drawNumber(pos, K, sizeM) {
    const s = project(pos.x, pos.y, pos.z);
    if (!s) return;
    const fontSize = Math.max(7.5, Math.min(20, sizeM * s.s));
    const light = isLightColor(K.base);
    ctx.font = `800 ${fontSize.toFixed(1)}px Inter, system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineWidth = Math.max(1.5, fontSize * 0.2);
    ctx.strokeStyle = light ? 'rgba(248, 250, 252, 0.75)' : 'rgba(15, 23, 42, 0.8)';
    ctx.strokeText(K.number, s.x, s.y);
    ctx.fillStyle = light ? '#0f172a' : '#f8fafc';
    ctx.fillText(K.number, s.x, s.y);
  }

  function drawPlayer() {
    const P = playerPose();
    if (!project(P.pelvis.x, P.pelvis.y, P.pelvis.z)) return;
    const K = theme.shooter;

    groundShadow({ x: state.playerX, z: state.playerZ }, 0.42, 0.34);

    const legs = [
      { hip: P.hipL, knee: P.kneeL, foot: P.footL },
      { hip: P.hipR, knee: P.kneeR, foot: P.footR },
    ].sort((a, b) => a.foot.z - b.foot.z);

    for (const l of legs) {
      drawLeg(l.hip, l.knee, l.foot, {
        x: l.foot.x + P.fwdX * 0.17,
        y: Math.max(0.045, l.foot.y - 0.06),
        z: l.foot.z + P.fwdZ * 0.17,
      }, K, false);
    }

    drawArm(P.shL, P.elL, P.hndL, K, false);
    drawArm(P.shR, P.elR, P.hndR, K, false);

    polyFill([P.shL, P.shR, P.waistR, P.waistL], K.light, K.dark);
    polyFill([P.waistL, P.waistR, P.hipR, P.hipL], K.shorts, K.shortsDark);

    // Original alignment: collar on the chest line, neck from chest to head
    const collarY = P.chest.y - 0.02;
    capsule(
      { x: P.chest.x - 0.075, y: collarY, z: P.chest.z },
      { x: P.chest.x + 0.075, y: collarY, z: P.chest.z },
      0.075,
      K.trim
    );

    capsule(P.chest, P.head, 0.085, SKIN);
    drawHead(P.head, 0.15);

    drawNumber({
      x: lerp(P.pelvis.x, P.chest.x, 0.58),
      y: lerp(P.pelvis.y, P.chest.y, 0.58),
      z: lerp(P.pelvis.z, P.chest.z, 0.58),
    }, K, 0.2);
  }

  /* ---- Keeper skeleton (metres, local pose rotated in the xy plane) ---- */
  function keeperPose(dive) {
    const k = state.keeper;
    const rise = Math.sin(clamp(dive, 0, 1) * Math.PI * 0.5);
    const dir = k.dir || 1;
    const a = dir * rise * 1.2;
    const ca = Math.cos(a), sa = Math.sin(a);
    const cx = (k.x || 0) * rise;
    const cy = 1.16 - rise * 0.42;
    const cz = KEEPER_Z;
    const R = (lx, ly) => ({ x: cx + lx * ca + ly * sa, y: cy - lx * sa + ly * ca, z: cz });

    return {
      cx, cy, rise, dir,
      hip: R(0, -0.36),
      waistL: R(-0.125, -0.24),
      waistR: R(0.125, -0.24),
      chest: R(0, 0),
      neck: R(0, 0.24),
      head: R(0, 0.41),
      shL: R(-0.2, 0.24),
      shR: R(0.2, 0.24),
      elL: R(lerp(-0.34, -0.24, rise), lerp(-0.06, 0.72, rise)),
      elR: R(lerp(0.35, 0.26, rise), lerp(-0.08, 0.7, rise)),
      hndL: R(lerp(-0.42, -0.3, rise), lerp(-0.34, 1.2, rise)),
      hndR: R(lerp(0.44, 0.34, rise), lerp(-0.36, 1.18, rise)),
      hipL: R(-0.1, -0.36),
      hipR: R(0.1, -0.36),
      kneeL: R(lerp(-0.14, -0.15, rise), lerp(-0.72, -0.76, rise)),
      kneeR: R(lerp(0.14, 0.15, rise), lerp(-0.72, -0.78, rise)),
      footL: R(lerp(-0.17, -0.2, rise), lerp(-1.09, -1.14, rise)),
      footR: R(lerp(0.17, 0.22, rise), lerp(-1.09, -1.12, rise)),
    };
  }

  function segDist(px, py, ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let t = len2 > 1e-6 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
    t = clamp(t, 0, 1);
    return Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
  }

  function keeperTouches(dive, bx, by) {
    const p = keeperPose(dive);
    const segs = [
      [p.hip, p.chest, 0.18],
      [p.chest, p.head, 0.135],
      [p.shL, p.elL, 0.1],
      [p.elL, p.hndL, 0.085],
      [p.shR, p.elR, 0.1],
      [p.elR, p.hndR, 0.085],
      [p.hipL, p.kneeL, 0.09],
      [p.kneeL, p.footL, 0.075],
      [p.hipR, p.kneeR, 0.09],
      [p.kneeR, p.footR, 0.075],
    ];
    for (const s of segs) {
      if (segDist(bx, by, s[0].x, s[0].y, s[1].x, s[1].y) <= s[2] + BALL_R) return true;
    }
    for (const g of [p.hndL, p.hndR]) {
      if (Math.hypot(bx - g.x, by - g.y) <= 0.11 + BALL_R) return true;
    }
    return false;
  }

  function drawKeeper() {
    const K = state.keeper;
    const P = keeperPose(clamp(K.dive, 0, 1));
    if (!project(P.chest.x, P.chest.y, P.chest.z)) return;
    const T = theme.keeper;

    groundShadow({ x: P.cx, z: KEEPER_Z }, 0.35 + P.rise * 0.3, 0.2);

    drawLeg(P.hipL, P.kneeL, P.footL, { x: P.footL.x, y: P.footL.y - 0.01, z: P.footL.z - 0.15 }, T, true);
    drawLeg(P.hipR, P.kneeR, P.footR, { x: P.footR.x, y: P.footR.y - 0.01, z: P.footR.z - 0.15 }, T, true);

    // Original alignment: neck first, so the jersey hides its base (neck sits inside the shirt)
    capsule(P.chest, P.head, 0.11, SKIN);

    polyFill([P.shL, P.shR, P.waistR, P.waistL], T.light, T.dark);
    polyFill([P.waistL, P.waistR, P.hipR, P.hipL], T.shorts, T.shortsDark);
    capsule(
      { x: P.neck.x - 0.075, y: P.neck.y - 0.03, z: P.neck.z },
      { x: P.neck.x + 0.075, y: P.neck.y - 0.03, z: P.neck.z },
      0.08,
      T.trim
    );

    drawArm(P.shL, P.elL, P.hndL, T, true);
    drawArm(P.shR, P.elR, P.hndR, T, true);

    drawHead(P.head, 0.145);

    drawNumber({
      x: lerp(P.hip.x, P.chest.x, 0.55),
      y: lerp(P.hip.y, P.chest.y, 0.55),
      z: P.chest.z,
    }, T, 0.17);
  }

    function drawBall() {
    const b = state.ball;
    const p = project(b.x, b.y, b.z);
    if (!p) return;
    const r = Math.max(2.2, BALL_R * p.s);

    for (let i = 0; i < state.trail.length; i++) {
      const t = state.trail[i];
      const tp = project(t.x, t.y, t.z);
      if (!tp) continue;
      const a = (i / state.trail.length) * 0.35;
      ctx.globalAlpha = a;
      ctx.fillStyle = PALETTE.white;
      ctx.beginPath();
      ctx.arc(tp.x, tp.y, Math.max(1, r * 0.65 * (i / state.trail.length)), 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    const sh = project(b.x, 0.02, b.z);
    if (sh) {
      ctx.fillStyle = 'rgba(0,0,0,0.35)';
      ctx.beginPath();
      ctx.ellipse(sh.x, sh.y, r * (1 + (b.y - BALL_R) * 0.25), r * 0.4, 0, 0, Math.PI * 2);
      ctx.fill();
    }

    const grad = ctx.createRadialGradient(p.x - r * 0.35, p.y - r * 0.4, r * 0.15, p.x, p.y, r);
    grad.addColorStop(0, '#ffffff');
    grad.addColorStop(0.75, '#e6eef7');
    grad.addColorStop(1, '#a9bccd');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = '#12314a';
    ctx.beginPath();
    ctx.arc(p.x, p.y, r * 0.42, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#1d6fe8';
    ctx.beginPath();
    ctx.arc(p.x - r * 0.12, p.y - r * 0.12, r * 0.18, 0, Math.PI * 2);
    ctx.fill();
  }

  function drawReticle() {
    if (!state.aimVisible) return;
    const p = project(state.aimX, state.aimY, 0);
    if (!p) return;
    const r = clamp(26 - state.power * 0.08, 14, 26);

    ctx.save();
    ctx.globalAlpha = 0.9;
    ctx.strokeStyle = state.charging ? PALETTE.yellow : '#f8fafc';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(p.x - r - 7, p.y); ctx.lineTo(p.x - r + 3, p.y);
    ctx.moveTo(p.x + r - 3, p.y); ctx.lineTo(p.x + r + 7, p.y);
    ctx.moveTo(p.x, p.y - r - 7); ctx.lineTo(p.x, p.y - r + 3);
    ctx.moveTo(p.x, p.y + r - 3); ctx.lineTo(p.x, p.y + r + 7);
    ctx.stroke();

    ctx.fillStyle = PALETTE.white;
    ctx.beginPath();
    ctx.arc(p.x, p.y, 2.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  function drawVignette() {
    const g = ctx.createRadialGradient(W * 0.5, H * 0.52, Math.min(W, H) * 0.35, W * 0.5, H * 0.52, Math.max(W, H) * 0.78);
    g.addColorStop(0, 'rgba(0,0,0,0)');
    g.addColorStop(1, 'rgba(4,10,17,0.55)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);
  }

  /* ---------- Game logic ---------- */
  function startCharge() {
    if (!active || state.phase !== 'aim') return;
    audio.unlock();
    state.phase = 'charge';
    state.charging = true;
    state.t = 0;
  }

  function releaseShot() {
    if (!active || state.phase !== 'charge') return;
    state.charging = false;

    const power = clamp(state.power, 8, 100);
    const aim = autoPlay ? { x: state.aimX, y: state.aimY } : screenToGoal(pointer.x, pointer.y);

    const rnd = autoPlay ? ai.rng : Math.random;
    const diffCfg = practiceMode ? (DIFFICULTIES[selectedDifficulty] || DIFFICULTIES.medium) : DIFFICULTIES.medium;
    const dir = aim.x >= 0 ? 1 : -1;
    const guessSide = rnd() < diffCfg.guessRate ? dir : -dir;
    const keeperX = guessSide * randRange(0.45, 3.0, rnd);

    let eliteSaveAllowed = true;
    if (diffCfg.eliteCurve) {
      const nx = Math.abs(aim.x) / GOAL.halfW;
      const ny = Math.abs(aim.y - GOAL.h * 0.5) / (GOAL.h * 0.5);
      const distNorm = clamp(Math.hypot(nx, ny) / Math.SQRT2, 0, 1);
      // Smooth curve tapering from 95% near center to 80% toward corners
      const saveProb = lerp(0.95, 0.80, distNorm);
      eliteSaveAllowed = rnd() < saveProb;
    }

    state.shot = {
      power,
      targetX: aim.x,
      targetY: aim.y,
      side: aim.x >= 0 ? 1 : -1,
      speed: lerp(17, 31, power / 100),
      curve: (aim.x - SPOT.x) * 0.12,
      eliteSaveAllowed,
    };

    state.keeper.x = keeperX;
    state.keeper.dir = guessSide;
    state.keeper.dive = 0;
    state.keeper.reach = diffCfg.reach;
    state.touched = false;
    state.touch = null;

    state.playerZ = RUN_END;
    state.playerX = RUN_END_X;
    state.stride = 0;
    state.kick = 0;
    state.kicked = false;
    state.phase = 'runup';
    state.t = 0;
    state.trail = [];
    state.slowmo = 1;
    state.aimVisible = false;
  }

  function prepareBotShot() {
    if (!autoPlay || ai.prepared || state.phase !== 'aim') return;
    ai.prepared = true;
    const rnd = ai.rng;
    let tx = randRange(-(GOAL.halfW - 0.45), GOAL.halfW - 0.45, rnd);
    let ty = randRange(0.35, GOAL.h - 0.35, rnd);
    if (rnd() < 0.16) {
      if (rnd() < 0.55) tx = (rnd() < 0.5 ? 1 : -1) * randRange(GOAL.halfW + 0.25, GOAL.halfW + 0.9, rnd);
      else ty = randRange(GOAL.h + 0.25, GOAL.h + 0.8, rnd);
    }
    ai.targetPower = randRange(55, 92, rnd);
    state.aimX = tx;
    state.aimY = ty;
    startCharge();
  }

  function launchBall() {
    const s = state.shot;
    const dist = Math.hypot(s.targetX - SPOT.x, s.targetY - SPOT.y, SPOT.z);
    s.T = clamp(dist / s.speed, 0.35, 0.95);
    state.ball = { x: SPOT.x, y: SPOT.y, z: SPOT.z };
    state.phase = 'flight';
    state.t = 0;
    audio.kick(s.power);
    state.shake = 0.5;
  }

  function resolveShot() {
    const s = state.shot;
    const onTarget = Math.abs(s.targetX) < GOAL.halfW - BALL_R && s.targetY < GOAL.h - BALL_R && s.targetY > 0;
    const saved = state.touched && onTarget;

    state.shots++;
    if (saved) {
      state.result = 'saved';
      state.streak = 0;
      state.history.push('miss');
      const t = state.touch || { x: 0, y: 1 };
      state.ball = {
        x: t.x + (state.keeper.dir || 1) * 0.32,
        y: Math.max(0.25, t.y),
        z: KEEPER_Z + 0.22,
      };
      state.trail = [];
      audio.save();
      showBanner('SAVED', PALETTE.yellow, 'THE KEEPER GOT A HAND TO IT');
    } else if (onTarget) {
      state.result = 'goal';
      state.ball.z = -1.35;
      state.goals++;
      state.streak++;
      if (state.streak > bestStreak) bestStreak = state.streak;
      state.history.push('goal');
      audio.goal();
      showBanner('GOAL', PALETTE.green, state.streak > 1 ? `STREAK ${state.streak}` : 'PERFECT STRIKE', true);
    } else {
      state.result = 'miss';
      state.streak = 0;
      state.history.push('miss');
      audio.miss();
      showBanner('MISSED', PALETTE.red, 'KEEP YOUR NERVE');
    }
    updateHUD();
    state.phase = 'result';
    state.t = 0;
    state.slowmo = 1;
  }

  function showBanner(text, color, sub, animate) {
    el.banner.innerHTML = `${text}<span>${sub || ''}</span>`;
    el.banner.style.color = color;
    el.banner.classList.remove('pen-show', 'pen-goal');
    if (animate) void el.banner.offsetWidth; // restart the pop animation
    el.banner.classList.add('pen-show');
    if (animate) el.banner.classList.add('pen-goal');
    state.bannerTimer = animate ? 2.0 : 1.5;
  }

  function renderTeams() {
    // HUD keeps the real home/away names and colours; the scene figures use the kits.
    const home = (hudTeams && hudTeams.home) || { name: theme.shooter.teamName || 'HOME', color: theme.shooter.base };
    const away = (hudTeams && hudTeams.away) || { name: theme.keeper.teamName || 'AWAY', color: theme.keeper.base };
    if (el.homeName) el.homeName.textContent = String(home.name || 'HOME').toUpperCase();
    if (el.awayName) el.awayName.textContent = String(away.name || 'AWAY').toUpperCase();
    if (el.homeStrip) el.homeStrip.style.background = home.color || theme.shooter.base;
    if (el.awayStrip) el.awayStrip.style.background = away.color || theme.keeper.base;
  }

  function renderMatchup() {
    if (!el.matchup) return;
    el.matchup.textContent = '';
    const addDot = (kit) => {
      const dot = document.createElement('span');
      dot.className = 'pen-kit-dot';
      dot.style.background = kit.base;
      el.matchup.appendChild(dot);
    };
    const S = theme.shooter;
    const K = theme.keeper;
    addDot(S);
    const sLabel = document.createElement('span');
    sLabel.textContent = S.label;
    el.matchup.appendChild(sLabel);
    const vs = document.createElement('span');
    vs.className = 'pen-vs';
    vs.textContent = 'VS';
    el.matchup.appendChild(vs);
    addDot(K);
    const kLabel = document.createElement('span');
    kLabel.textContent = K.label;
    el.matchup.appendChild(kLabel);
    const ctxLabel = document.createElement('span');
    ctxLabel.className = 'pen-vs';
    ctxLabel.textContent = foulContext && foulContext.reason ? `· ${foulContext.reason}` : '';
    if (ctxLabel.textContent) el.matchup.appendChild(ctxLabel);
  }

  function updateHUD() {
    if (el.score) el.score.textContent = `${matchScore[0]} \u2013 ${matchScore[1]}`;
    if (el.clock) el.clock.textContent = `PEN ${state.goals}/${state.shots}`;
    if (el.streak) el.streak.textContent = state.streak;
    if (el.goals) el.goals.textContent = state.goals;
    if (el.shots) el.shots.textContent = state.shots;
    if (el.acc) {
      const pct = state.shots > 0 ? Math.round((state.goals / state.shots) * 100) : 0;
      el.acc.textContent = `${pct}%`;
    }
    if (el.trainStreak) el.trainStreak.textContent = state.streak;
    if (el.best) el.best.textContent = bestStreak;
    if (el.diffLabel) {
      const cfg = DIFFICULTIES[selectedDifficulty] || DIFFICULTIES.medium;
      el.diffLabel.textContent = `KEEPER: ${cfg.label}`;
    }
    if (el.diffBtns) {
      el.diffBtns.forEach((btn) => {
        btn.classList.toggle('pen-active', btn.dataset.diff === selectedDifficulty);
      });
    }
    el.dots.innerHTML = state.history
      .slice(-8)
      .map((r) => `<span class="pen-dot ${r === 'goal' ? 'pen-goal' : 'pen-miss'}"></span>`)
      .join('');
  }

  function resetForNextShot() {
    state.result = null;
    state.phase = 'aim';
    state.t = 0;
    state.playerZ = RUN_START;
    state.playerX = RUN_START_X;
    state.stride = 0;
    state.kick = 0;
    state.kicked = false;
    state.power = 0;
    state.charging = false;
    state.aimX = 0;
    state.aimY = 1.2;
    state.aimVisible = true;
    state.ball = { x: SPOT.x, y: SPOT.y, z: SPOT.z, vx: 0, vy: 0, vz: 0 };
    state.shot = null;
    state.keeper = { x: 0, dive: 0, dir: 1, reach: (DIFFICULTIES[selectedDifficulty] || DIFFICULTIES.medium).reach };
    state.touched = false;
    state.touch = null;
    state.trail = [];
    state.slowmo = 1;
    state.bannerTimer = 0;
    el.banner.classList.remove('pen-show', 'pen-goal');
  }

  function resetMatch() {
    state.goals = 0;
    state.shots = 0;
    state.streak = 0;
    state.history = [];
    state.result = null;
    state.phase = 'aim';
    state.t = 0;
    state.playerZ = RUN_START;
    state.playerX = RUN_START_X;
    state.stride = 0;
    state.kick = 0;
    state.kicked = false;
    state.power = 0;
    state.charging = false;
    state.aimX = 0;
    state.aimY = 1.2;
    state.aimVisible = true;
    state.ball = { x: SPOT.x, y: SPOT.y, z: SPOT.z, vx: 0, vy: 0, vz: 0 };
    state.shot = null;
    state.keeper = { x: 0, dive: 0, dir: 1, reach: 1 };
    state.touched = false;
    state.touch = null;
    state.trail = [];
    state.slowmo = 1;
    state.shake = 0;
    state.bannerTimer = 0;
    state.dipping = false;
    state.dipT = 0;
    cam.pos = { x: -1.4, y: 4.8, z: 28 };
    cam.target = { x: 0.1, y: 1.05, z: 0 };
    cam.fov = 26;
    el.banner.classList.remove('pen-show', 'pen-goal');
    el.powerFill.style.width = '0%';
    el.powerValue.textContent = '0%';
  }

  function finishShot() {
    if (finishSent) return;
    finishSent = true;
    const outcome = state.result;
    const cb = onFinishCb;
    onFinishCb = null;
    closePenalty();
    if (cb) {
      try { cb(outcome); } catch (err) { console.error(err); }
    }
  }

  /* ---------- Update ---------- */
  function update(dt) {
    state.t += dt;

    if (state.phase === 'charge') {
      state.power = clamp(state.power + dt * 95, 0, 100);
    }

    if (autoPlay) {
      if (state.phase === 'aim') {
        ai.t += dt;
        if (ai.t >= 0.85) prepareBotShot();
      } else if (state.phase === 'charge' && state.power >= ai.targetPower) {
        releaseShot();
      }
    }

    if (state.phase === 'runup') {
      const dur = RUN_DUR;
      const u = clamp(state.t / dur, 0, 1);
      const K_FROM = 0.66, K_TO = 0.96, CONTACT = 0.68;
      const uC = K_FROM + CONTACT * (K_TO - K_FROM);
      const prof = (x) => 0.7 * x + 0.3 * easeInOut(x);
      const run = clamp(prof(u) / prof(uC), 0, 1);
      state.playerZ = lerp(RUN_START, RUN_END, run);
      state.playerX = lerp(RUN_START_X, RUN_END_X, run);
      state.stride = run * RUN_STEPS;
      state.kick = clamp((u - K_FROM) / (K_TO - K_FROM), 0, 1);
      if (!state.kicked && state.kick >= CONTACT) {
        state.kicked = true;
        launchBall();
      }
    }

    if (state.phase === 'flight') {
      state.kick = Math.min(1, (state.kick || 0) + dt * 1.6);
      const s = state.shot;
      const u = clamp(state.t / s.T, 0, 1);
      const z = lerp(SPOT.z, 0, u);
      const x = lerp(SPOT.x, s.targetX, u) + Math.sin(Math.PI * u) * s.curve;
      const arcH = 0.35 + s.power * 0.006;
      const y = lerp(SPOT.y, s.targetY, u) + Math.sin(Math.PI * u) * arcH;
      const prev = state.ball;

      state.ball = { x, y, z };
      state.trail.push({ x, y, z });
      if (state.trail.length > 14) state.trail.shift();

      const diffCfg = practiceMode ? (DIFFICULTIES[selectedDifficulty] || DIFFICULTIES.medium) : DIFFICULTIES.medium;
      state.keeper.dive = clamp(((u - 0.22) / 0.55) * diffCfg.diveSpeed, 0, 1);

      if (!state.touched && prev.z > KEEPER_Z && z <= KEEPER_Z) {
        const k = (prev.z - KEEPER_Z) / Math.max(0.0001, prev.z - z);
        const bx = lerp(prev.x, x, k);
        const by = lerp(prev.y, y, k);
        if (s.eliteSaveAllowed !== false && keeperTouches(state.keeper.dive, bx, by)) {
          state.touched = true;
          state.touch = { x: bx, y: by };
        }
      }

      if (u > 0.78) state.slowmo = lerp(1, 0.32, clamp((u - 0.78) / 0.12, 0, 1));

      if (u >= 1) resolveShot();
    }

    if (state.phase === 'result') {
      state.keeper.dive = Math.min(1, state.keeper.dive + dt * 6);
      if (practiceMode) {
        if (state.t >= 2.1) {
          resetForNextShot();
        }
      } else {
        // Hold the result on screen, then dip to black and hand back to the match.
        if (!state.dipping && state.t >= RESULT_WAIT) {
          state.dipping = true;
          state.dipT = 0;
          const cb = onDipCb;
          onDipCb = null;
          if (cb) {
            try { cb(state.result); } catch (err) { console.error(err); }
          }
        }
        if (state.dipping) {
          state.dipT += dt;
          if (state.dipT >= DIP_MS / 1000) finishShot();
        }
      }
    }

    if (state.bannerTimer > 0) {
      state.bannerTimer -= dt;
      if (state.bannerTimer <= 0) el.banner.classList.remove('pen-show');
    }

    state.shake = Math.max(0, state.shake - dt * 2.2);

    el.powerFill.style.width = `${state.power}%`;
    el.powerValue.textContent = `${Math.round(state.power)}%`;
  }

  /* ---------- Render ---------- */
  function render() {
    setBasis();
    if (state.shake > 0) {
      const s = state.shake * 7;
      cam.pos.x += (Math.random() - 0.5) * s * 0.06;
      cam.pos.y += (Math.random() - 0.5) * s * 0.06;
      setBasis();
    }
    ctx.clearRect(0, 0, W, H);
    drawSky();
    drawStands();
    drawPitch();
    drawNet();
    drawKeeper();
    drawPlayer();
    drawBall();
    drawGoalFrame();
    drawReticle();
    drawVignette();
  }

  /* ---------- Loop ---------- */
  function frame(now) {
    if (!active) return;
    const raw = Math.min((now - last) / 1000, 0.05);
    last = now;
    const dt = raw * state.slowmo;
    update(dt);
    if (active) {
      updateCamera(raw);
      render();
      rafId = requestAnimationFrame(frame);
    }
  }

  /* ---------- Input ---------- */
  function pointerPos(e) {
    const r = canvas.getBoundingClientRect();
    const shell = document.getElementById('app-shell');
    const rotated90 = shell && shell.style.transform && shell.style.transform.includes('rotate(90deg)');
    if (rotated90) {
      return { x: e.clientY - r.top, y: r.right - e.clientX };
    }
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  canvas.addEventListener('pointermove', (e) => {
    if (!active || autoPlay) return;
    const p = pointerPos(e);
    pointer.x = p.x;
    pointer.y = p.y;
    if (state.phase === 'aim' || state.phase === 'charge') {
      const g = screenToGoal(p.x, p.y);
      state.aimX = g.x;
      state.aimY = g.y;
    }
  });

  canvas.addEventListener('pointerdown', (e) => {
    if (!active || autoPlay) return;
    canvas.setPointerCapture && canvas.setPointerCapture(e.pointerId);
    const p = pointerPos(e);
    pointer.x = p.x;
    pointer.y = p.y;
    const g = screenToGoal(p.x, p.y);
    state.aimX = g.x;
    state.aimY = g.y;
    startCharge();
  });

  canvas.addEventListener('pointerup', () => {
    if (!active || autoPlay) return;
    if (state.phase === 'charge') releaseShot();
  });

  function onKeyDown(e) {
    if (!active || autoPlay) return;
    if (e.code === 'Space') {
      e.preventDefault();
      if (state.phase === 'aim') startCharge();
    }
    if (e.key === 'f' || e.key === 'F') toggleFullscreen();
  }

  function onKeyUp(e) {
    if (!active || autoPlay) return;
    if (e.code === 'Space' && state.phase === 'charge') releaseShot();
  }

  function onResize() {
    if (!active) return;
    resize();
  }

  function toggleFullscreen() {
    if (!active) return;
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen && document.documentElement.requestFullscreen();
    } else {
      document.exitFullscreen && document.exitFullscreen();
    }
  }

  el.fsBtn.addEventListener('click', toggleFullscreen);
  el.audioBtn.addEventListener('click', () => {
    audio.on = !audio.on;
    el.audioBtn.textContent = 'Sound: ' + (audio.on ? 'ON' : 'OFF');
    el.audioBtn.classList.toggle('pen-on', audio.on);
    if (audio.on) audio.unlock();
  });
  if (el.exitBtn) {
    el.exitBtn.addEventListener('click', () => {
      const cb = onExitCb;
      closePenalty();
      if (cb) {
        try { cb(); } catch (err) { console.error(err); }
      }
    });
  }
  if (el.diffBtns) {
    el.diffBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const d = btn.dataset.diff;
        if (d && DIFFICULTIES[d]) {
          selectedDifficulty = d;
          updateHUD();
        }
      });
    });
  }

  /* ---------- Public API ---------- */
  function openPenalty(opts) {
    const options = opts && typeof opts === 'object' ? opts : {};
    if (active) closePenalty();

    practiceMode = options.mode === 'practice' || (!!options.onExit && !options.onFinish && !options.foulContext);
    if (options.difficulty && DIFFICULTIES[options.difficulty]) {
      selectedDifficulty = options.difficulty;
    }
    onExitCb = typeof options.onExit === 'function' ? options.onExit : null;

    if (el.gamebar) el.gamebar.classList.toggle('pen-hidden', practiceMode);
    if (el.trainbar) el.trainbar.classList.toggle('pen-hidden', !practiceMode);
    if (el.matchup) el.matchup.classList.toggle('pen-hidden', practiceMode);
    if (el.matchStreakWrap) el.matchStreakWrap.classList.toggle('pen-hidden', practiceMode);
    if (el.diffLabel) el.diffLabel.classList.toggle('pen-hidden', !practiceMode);
    if (el.diffRow) el.diffRow.classList.toggle('pen-hidden', !practiceMode);
    if (el.exitBtn) el.exitBtn.classList.toggle('pen-hidden', !practiceMode);

    const scoreSrc = Array.isArray(options.score) ? options.score : [0, 0];
    matchScore = [Number(scoreSrc[0]) || 0, Number(scoreSrc[1]) || 0];
    hudTeams = options.hudTeams && typeof options.hudTeams === 'object' ? options.hudTeams : null;
    foulContext = options.foulContext && typeof options.foulContext === 'object' ? options.foulContext : {};
    autoPlay = !!options.autoPlay;
    const seedStr = String(options.seed !== undefined && options.seed !== null ? options.seed : (foulContext.id || 'penalty'));
    ai = { prepared: false, t: 0, targetPower: 70, rng: autoPlay ? mulberry32(hashSeed(seedStr)) : Math.random };
    const isMobileHint = document.body.classList.contains('is-mobile');
    if (el.hint) el.hint.innerHTML = autoPlay ? HINT_AUTO : (isMobileHint ? HINT_TOUCH : HINT_MANUAL);
    theme = {
      shooter: buildKit(options.shooterTeam, '#2c7bf0', 9, 'ST', 'HOME'),
      keeper: buildKit(options.keeperTeam, '#f7d33a', 1, 'GK', 'AWAY'),
    };
    onFinishCb = typeof options.onFinish === 'function' ? options.onFinish : null;
    onDipCb = typeof options.onDip === 'function' ? options.onDip : null;
    finishSent = false;
    active = true;

    root.classList.remove('pen-hidden');
    root.setAttribute('aria-hidden', 'false');

    resetMatch();
    renderTeams();
    renderMatchup();
    updateHUD();
    if (el.audioBtn) el.audioBtn.classList.toggle('pen-on', audio.on);
    resize();
    audio.unlock();

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('resize', onResize);

    last = performance.now();
    rafId = requestAnimationFrame(frame);
  }

  function closePenalty() {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    const wasActive = active;
    active = false;
    autoPlay = false;
    state.phase = 'idle';
    state.charging = false;
    state.dipping = false;
    state.dipT = 0;
    onFinishCb = null;
    onDipCb = null;
    window.removeEventListener('keydown', onKeyDown);
    window.removeEventListener('keyup', onKeyUp);
    window.removeEventListener('resize', onResize);
    root.classList.add('pen-hidden');
    root.setAttribute('aria-hidden', 'true');
    el.banner.classList.remove('pen-show', 'pen-goal');
    hudTeams = null;
    if (wasActive) {
      // Release any pressed pointer state so the next open starts clean.
      pointer.active = false;
    }
  }

  window.openPenalty = openPenalty;
  window.closePenalty = closePenalty;
})();
