'use strict';
/* =====================================================================
   5v5 FOOTBALL — MULTIPLAYER CLIENT (Cloudflare Worker + MatchRoom DO)

   - Shared constants/trajectory physics matching src/sim.js
   - WebSocket client & room/role synchronization
   - Desktop + mobile touch input normalization & streaming
   - Interpolated pitch, player, ball, trajectory & HUD rendering
   ===================================================================== */

/* ===================== 1. CONSTANTS & TRAJECTORY HELPERS ===================== */
const CFG = {
  W: 1200, H: 800,
  FX0: 60, FX1: 1140, FY0: 60, FY1: 740,
  GOAL_HALF: 66, GOAL_DEPTH: 28, POST_R: 4.5,
  BOX_DEPTH: 170, BOX_HALF: 190,
  AREA_DEPTH: 60, AREA_HALF: 105,
  PEN_SPOT: 130, CENTER_R: 90,

  DT: 1 / 60,

  PLAYER_R: 8.5, BALL_R: 4.5,
  STAMINA_MAX: 100,

  FRICTION: 0.985,
  PASS_MIN: 220, PASS_MAX: 820,
  SHOT_MIN: 450, SHOT_MAX: 1150,
  MAGNUS: 0.9, SPIN_DECAY: 0.985, MAX_SPIN: 0.7,

  COLORS: { home: '#e63946', away: '#3b82f6', homeGK: '#facc15', awayGK: '#22c55e' },
};

const FW = CFG.FX1 - CFG.FX0;
const FH = CFG.FY1 - CFG.FY0;
const CX = (CFG.FX0 + CFG.FX1) / 2;
const CY = (CFG.FY0 + CFG.FY1) / 2;
const SHIRT_NUMBERS = [1, 4, 8, 7, 9];

const FORMATIONS = {
  '1-2-1': { name: '1-2-1 Diamond', slots: [
    { role: 'GK', x: 0.03, y: 0.5 }, { role: 'DEF', x: 0.24, y: 0.5 },
    { role: 'LM', x: 0.47, y: 0.22 }, { role: 'RM', x: 0.47, y: 0.78 },
    { role: 'ST', x: 0.72, y: 0.5 } ] },
  '2-2': { name: '2-2 Box', slots: [
    { role: 'GK', x: 0.03, y: 0.5 }, { role: 'LB', x: 0.26, y: 0.3 },
    { role: 'RB', x: 0.26, y: 0.7 }, { role: 'LF', x: 0.6, y: 0.3 },
    { role: 'RF', x: 0.6, y: 0.7 } ] },
  '1-1-2': { name: '1-1-2', slots: [
    { role: 'GK', x: 0.03, y: 0.5 }, { role: 'DEF', x: 0.24, y: 0.5 },
    { role: 'CM', x: 0.45, y: 0.5 }, { role: 'LS', x: 0.68, y: 0.32 },
    { role: 'RS', x: 0.68, y: 0.68 } ] },
  '2-1-1': { name: '2-1-1', slots: [
    { role: 'GK', x: 0.03, y: 0.5 }, { role: 'LB', x: 0.25, y: 0.3 },
    { role: 'RB', x: 0.25, y: 0.7 }, { role: 'CM', x: 0.48, y: 0.5 },
    { role: 'ST', x: 0.72, y: 0.5 } ] },
  '1-3': { name: '1-3', slots: [
    { role: 'GK', x: 0.03, y: 0.5 }, { role: 'DEF', x: 0.25, y: 0.5 },
    { role: 'LW', x: 0.55, y: 0.18 }, { role: 'CM', x: 0.5, y: 0.5 },
    { role: 'RW', x: 0.55, y: 0.82 } ] },
};

const POSTS = [
  { x: CFG.FX0, y: CY - CFG.GOAL_HALF }, { x: CFG.FX0, y: CY + CFG.GOAL_HALF },
  { x: CFG.FX1, y: CY - CFG.GOAL_HALF }, { x: CFG.FX1, y: CY + CFG.GOAL_HALF },
];

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, t) => a + (b - a) * t;

function ballPhysicsStep(b, dt) {
  const sp = Math.hypot(b.vx, b.vy);
  if (Math.abs(b.spin) > 0.01 && sp > 30) {
    const nx = -b.vy / sp, ny = b.vx / sp;
    const a = b.spin * CFG.MAGNUS * sp;
    b.vx += nx * a * dt; b.vy += ny * a * dt;
    const ns = Math.hypot(b.vx, b.vy);
    b.vx *= sp / ns; b.vy *= sp / ns;
  }
  b.spin *= Math.pow(CFG.SPIN_DECAY, dt * 60);
  const f = Math.pow(CFG.FRICTION, dt * 60);
  b.vx *= f; b.vy *= f;
  if (Math.hypot(b.vx, b.vy) < 3) { b.vx = 0; b.vy = 0; }
  b.x += b.vx * dt; b.y += b.vy * dt;
}

function kickParams(p) {
  const passMult = p.passMult ?? 1;
  const shotMult = p.shotMult ?? 1;
  if (p.charging === 'pass') {
    return { speed: lerp(CFG.PASS_MIN, CFG.PASS_MAX, p.charge) * passMult, spin: p.curve * 0.5 * CFG.MAX_SPIN };
  }
  return { speed: lerp(CFG.SHOT_MIN, CFG.SHOT_MAX, p.charge) * shotMult, spin: p.curve * CFG.MAX_SPIN };
}

/* ===================== 2. DOM, SETTINGS & INPUT ===================== */
const $ = (id) => document.getElementById(id);
const canvas = $('game');
const ctx = canvas.getContext('2d');
const appShell = $('app-shell');

const app = {
  S: null,
  mode: 'menu',
  paused: false,
  debug: false,
  settingsOpen: false,
  settingsReturnTo: 'menu',
  penaltyActive: false,
  penaltyResolvedId: null,
  penaltyPending: null,
  penaltyReturn: null,
  halftimeFadeActive: false,
  fulltimeFadeStarted: false,
  fulltimeFadeAt: 0,
  fulltimeFadePendingReveal: false,
  kickoffFadeShown: false,
  kickoffFadeTimer: null,
};

const net = {
  ws: null,
  roomId: sanitizeRoomId(new URLSearchParams(window.location.search).get('room') || 'main'),
  clientId: null,
  connected: false,
  roomState: null,
  prevSnap: null,
  currSnap: null,
  snapTime: 0,
  snapInterval: 1000 / 30,
  reconnectTimer: null,
  lastInputSentAt: 0,
  lastSentSig: '',
};

function sanitizeRoomId(raw) {
  const cleaned = String(raw || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
  return cleaned.slice(0, 48) || 'main';
}

const SETTINGS_KEY = 'football5v5_settings_v1';
const DEFAULT_SETTINGS = {
  opacity: 45,
  joySize: 100,
  btnSize: 100,
  margin: 22,
  deadzone: 10,
  touchMode: 'auto',
  joyMode: 'dynamic',
  sprintMode: 'hold',
  extraBtns: true,
  autoLandscape: true,
  controlMode: 'keyboard',
  cameraMode: 'broadcast',
  autoDip: true,
};

function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw);
    const loaded = { ...DEFAULT_SETTINGS, ...parsed };
    if (!['keyboard', 'hybrid', 'mouse'].includes(loaded.controlMode)) loaded.controlMode = 'keyboard';
    if (!['broadcast', 'chase'].includes(loaded.cameraMode)) loaded.cameraMode = 'broadcast';
    loaded.autoDip = parsed.autoDip !== undefined ? !!parsed.autoDip : DEFAULT_SETTINGS.autoDip;
    return loaded;
  } catch (_) {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch (_) {}
}

let settings = loadSettings();

function detectMobileDevice() {
  const ua = navigator.userAgent || '';
  const uaMobile = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|Mobile|Tablet/i.test(ua);
  const iPadOS = navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
  const coarse = window.matchMedia ? window.matchMedia('(pointer: coarse)').matches : false;
  const noHover = window.matchMedia ? window.matchMedia('(hover: none)').matches : false;
  const hasTouch = navigator.maxTouchPoints > 0 || 'ontouchstart' in window;
  const minScreen = Math.min(window.screen.width || window.innerWidth, window.screen.height || window.innerHeight);
  return uaMobile || iPadOS || (coarse && noHover) || (hasTouch && coarse && minScreen <= 1024);
}

function isTextInputFocused() {
  const el = document.activeElement;
  return !!(el && el.tagName === 'INPUT' && el.type !== 'checkbox' && el.type !== 'range');
}

const view = {
  scale: 1, ox: 0, oy: 0, dpr: 1, camX: CX, camY: CY, zoom: 1,
  w: window.innerWidth, h: window.innerHeight,
  isMobile: detectMobileDevice(),
  isLandscapeRotated: false,
};
let camInit = false;

const GOAL_H = 44; // 3D goal crossbar height in world units (matches 7.32m x 2.44m ratio)
const PLAYER_H = 34; // Standing player height in world units

const cam3d = {
  mode: settings.cameraMode || 'broadcast', // 'broadcast' | 'chase'
  autoDip: settings.autoDip !== undefined ? !!settings.autoDip : true,
  pos: { x: CX, y: CY + 1260, z: 760 },
  target: { x: CX, y: CY, z: 10 },
  fov: 32,
  f: 900,
  effPos: { x: CX, y: CY + 1260, z: 760 },
  F: { x: 0, y: -0.85, z: -0.52 },
  R: { x: 1, y: 0, z: 0 },
  U: { x: 0, y: -0.52, z: 0.85 },
  horizon: 0,
  w: 1200,
  h: 800,
  dip: 0,
  shake: 0,
  chaseAttackDir: 1,
  hudCamRect: null,
  hudDipRect: null,
};

function setCameraBasis(shakeOffset = null) {
  const W = canvas.width || Math.max(1, Math.floor(view.w * (view.dpr || 1)));
  const H = canvas.height || Math.max(1, Math.floor(view.h * (view.dpr || 1)));
  cam3d.w = W;
  cam3d.h = H;

  const ex = cam3d.pos.x + (shakeOffset ? shakeOffset.x : 0);
  const ey = cam3d.pos.y + (shakeOffset ? shakeOffset.y : 0);
  const ez = Math.max(20, cam3d.pos.z + (shakeOffset ? shakeOffset.z : 0));
  cam3d.effPos.x = ex;
  cam3d.effPos.y = ey;
  cam3d.effPos.z = ez;

  const dx = cam3d.target.x - ex;
  const dy = cam3d.target.y - ey;
  const dz = cam3d.target.z - ez;
  const len = Math.hypot(dx, dy, dz) || 1;
  const fx = dx / len, fy = dy / len, fz = dz / len;
  cam3d.F = { x: fx, y: fy, z: fz };

  const horiz = Math.hypot(fx, fy);
  let rx, ry;
  if (horiz < 1e-4) {
    rx = 1; ry = 0;
  } else {
    rx = -fy / horiz;
    ry = fx / horiz;
  }
  cam3d.R = { x: rx, y: ry, z: 0 };
  cam3d.U = {
    x: -fz * ry,
    y: fz * rx,
    z: fx * ry - fy * rx,
  };

  cam3d.f = (H * 0.5) / Math.tan((cam3d.fov * Math.PI) / 360);
  cam3d.horizon = horiz > 1e-4
    ? H * 0.5 + cam3d.f * (fz / horiz)
    : -H;
}

function projectWithBasis(x, y, z, pos, F, R, U, f, W, H) {
  const dx = x - pos.x;
  const dy = y - pos.y;
  const dz = z - pos.z;
  const zc = dx * F.x + dy * F.y + dz * F.z;
  if (zc < 12) return null;
  const xc = dx * R.x + dy * R.y;
  const yc = dx * U.x + dy * U.y + dz * U.z;
  const s = f / zc;
  return {
    x: W * 0.5 + s * xc,
    y: H * 0.5 - s * yc,
    s,
    zc,
  };
}

function project(x, y, z = 0) {
  return projectWithBasis(
    x, y, z,
    cam3d.effPos, cam3d.F, cam3d.R, cam3d.U,
    cam3d.f, cam3d.w, cam3d.h
  );
}

function computeBasisForRig(px, py, pz, tx, ty, tz, fov, W, H) {
  const dx = tx - px, dy = ty - py, dz = tz - pz;
  const len = Math.hypot(dx, dy, dz) || 1;
  const F = { x: dx / len, y: dy / len, z: dz / len };
  const horiz = Math.hypot(F.x, F.y);
  const R = horiz < 1e-4 ? { x: 1, y: 0, z: 0 } : { x: -F.y / horiz, y: F.x / horiz, z: 0 };
  const U = { x: -F.z * R.y, y: F.z * R.x, z: F.x * R.y - F.y * R.x };
  const f = (H * 0.5) / Math.tan((fov * Math.PI) / 360);
  return { pos: { x: px, y: py, z: pz }, F, R, U, f };
}

function toggleCameraMode() {
  cam3d.mode = cam3d.mode === 'broadcast' ? 'chase' : 'broadcast';
  settings.cameraMode = cam3d.mode;
  saveSettings();
}

function toggleAutoDip() {
  cam3d.autoDip = !cam3d.autoDip;
  settings.autoDip = cam3d.autoDip;
  saveSettings();
}

function updateCamera(S, prevS, a, dt) {
  const W = canvas.width || 1200;
  const H = canvas.height || 800;
  const safeDt = Math.min(0.05, Math.max(0.001, dt || 0.016));

  if (!S || app.mode !== 'play') {
    const tNow = performance.now() * 0.00022;
    const rigPx = CX + Math.sin(tNow) * 90;
    const rigPy = CY + 1240;
    const rigPz = 720;
    const rigTx = CX;
    const rigTy = CY;
    const rigTz = 10;
    const rigFov = 32;
    if (!camInit) {
      cam3d.pos = { x: rigPx, y: rigPy, z: rigPz };
      cam3d.target = { x: rigTx, y: rigTy, z: rigTz };
      cam3d.fov = rigFov;
    } else {
      const k = 1 - Math.exp(-4 * safeDt);
      cam3d.pos.x = lerp(cam3d.pos.x, rigPx, k);
      cam3d.pos.y = lerp(cam3d.pos.y, rigPy, k);
      cam3d.pos.z = lerp(cam3d.pos.z, rigPz, k);
      cam3d.target.x = lerp(cam3d.target.x, rigTx, k);
      cam3d.target.y = lerp(cam3d.target.y, rigTy, k);
      cam3d.target.z = lerp(cam3d.target.z, rigTz, k);
      cam3d.fov = lerp(cam3d.fov, rigFov, k);
    }
    view.zoom = 1;
    view.camX = CX;
    view.camY = CY;
    setCameraBasis();
    return;
  }

  const playersInterp = [];
  for (let i = 0; i < S.players.length; i++) {
    const p = S.players[i];
    const prevP = prevS?.players?.[i];
    const canInterp = prevP && prevP.id === p.id && Math.hypot(p.x - prevP.x, p.y - prevP.y) < 120;
    playersInterp.push({
      ...p,
      x: canInterp ? lerp(prevP.x, p.x, a) : p.x,
      y: canInterp ? lerp(prevP.y, p.y, a) : p.y,
    });
  }

  const b = S.ball;
  const prevB = prevS?.ball;
  const canInterpB = prevB && Math.hypot(b.x - prevB.x, b.y - prevB.y) < 160;
  const bx = canInterpB ? lerp(prevB.x, b.x, a) : b.x;
  const by = canInterpB ? lerp(prevB.y, b.y, a) : b.y;
  const bvx = canInterpB ? lerp(prevB.vx, b.vx, a) : b.vx;
  const bvy = canInterpB ? lerp(prevB.vy, b.vy, a) : b.vy;
  const ballSpeed = Math.hypot(bvx, bvy);

  const me = playersInterp.find((p) => p.clientId !== null && p.clientId === net.clientId) || null;
  const controller = S.controllerId ? playersInterp.find((p) => p.id === S.controllerId) || null : null;

  // Update chase/attack direction hysteresis
  if (S.phase === 'restart' && S.restart) {
    cam3d.chaseAttackDir = S.attackDir[S.restart.team];
  } else if (controller) {
    cam3d.chaseAttackDir = S.attackDir[controller.team];
  } else if (me && me.role !== 'GK') {
    cam3d.chaseAttackDir = S.attackDir[me.team];
  } else if (Math.abs(bvx) > 55) {
    cam3d.chaseAttackDir = bvx > 0 ? 1 : -1;
  }

  // Detect shot / breakaway drama for optional auto-dip
  const chargingShot = playersInterp.some((p) => p.charging === 'shot');
  const fastShot = ballSpeed > 420 && Math.abs(bx - CX) > 150 && (bx - CX) * bvx > 0;
  const isPenalty = S.phase === 'restart' && S.restart?.type === 'penalty';
  let isBreakaway = false;
  if (controller) {
    const dir = S.attackDir[controller.team];
    const pr = dir === 1 ? (controller.x - CFG.FX0) / FW : (CFG.FX1 - controller.x) / FW;
    if (pr > 0.64 && Math.abs(controller.y - CY) < CFG.BOX_HALF + 45) {
      isBreakaway = true;
    }
  }
  const targetDip = (cam3d.autoDip && (chargingShot || fastShot || isPenalty))
    ? 0.85
    : (cam3d.autoDip && isBreakaway ? 0.55 : 0);
  const dipRate = targetDip > cam3d.dip ? 4.2 : 1.5;
  cam3d.dip = lerp(cam3d.dip, targetDip, 1 - Math.exp(-dipRate * safeDt));

  let rigPx, rigPy, rigPz, rigTx, rigTy, rigTz, rigFov;

  if (cam3d.mode === 'chase') {
    const atkDir = cam3d.chaseAttackDir;
    const goalX = atkDir === 1 ? CFG.FX1 : CFG.FX0;
    const isGkDefending = !!(
      me && me.role === 'GK' &&
      (!controller || controller.team !== me.team) &&
      ((S.attackDir[me.team] === 1 && bx < CX + 140) || (S.attackDir[me.team] === -1 && bx > CX - 140))
    );

    if (isPenalty && S.restart) {
      const rx = S.restart.x;
      const ry = S.restart.y;
      const penGoalX = S.attackDir[S.restart.team] === 1 ? CFG.FX1 : CFG.FX0;
      const penDir = penGoalX > rx ? 1 : -1;
      rigPx = rx - penDir * 185;
      rigPy = ry + 18;
      rigPz = 64;
      rigTx = penGoalX;
      rigTy = CY;
      rigTz = 18;
      rigFov = 30;
    } else if (isGkDefending) {
      const ownDir = S.attackDir[me.team];
      const dx = bx - me.x, dy = by - me.y;
      const dl = Math.hypot(dx, dy) || 1;
      const ux = dx / dl, uy = dy / dl;
      rigPx = me.x - ux * 155 - ownDir * 25;
      rigPy = me.y - uy * 155;
      rigPz = 78;
      rigTx = lerp(me.x, bx, 0.62);
      rigTy = lerp(me.y, by, 0.62);
      rigTz = 15;
      rigFov = 38;
    } else {
      const anchor = me || controller || { x: bx, y: by };
      const ax = lerp(anchor.x, bx, controller && controller === me ? 0.35 : 0.55);
      const ay = lerp(anchor.y, by, controller && controller === me ? 0.35 : 0.55);

      const gx = goalX - ax;
      const gy = CY - ay;
      const gl = Math.hypot(gx, gy) || 1;
      let lx = lerp(atkDir, gx / gl, 0.58);
      let ly = lerp(0, gy / gl, 0.58);
      const ll = Math.hypot(lx, ly) || 1;
      lx /= ll; ly /= ll;

      const actionDip = clamp(cam3d.dip, 0, 1);
      const backDist = lerp(235, 190, actionDip);
      const camZ = lerp(96, 68, actionDip);
      const sideSign = ay < CY ? 1 : -1;
      const sideOff = sideSign * 26;

      rigPx = ax - lx * backDist - ly * sideOff;
      rigPy = ay - ly * backDist + lx * sideOff;
      rigPz = Math.max(46, camZ);
      rigTx = lerp(ax, goalX, 0.48);
      rigTy = lerp(ay, CY, 0.42);
      rigTz = 17;
      rigFov = lerp(38, 33, actionDip);
    }
  } else {
    // Default: tilted broadcast / tactical 3D view keeping all 10 players & touchlines readable
    const focusX = lerp(CX, bx, 0.22);
    const focusY = lerp(CY + 8, by, 0.14);
    const baseFov = 32;
    const baseElev = 34 * (Math.PI / 180);

    // Solve minimum distance so pitch bounds & all 10 players stay framed cleanly
    const aspect = W / Math.max(1, H);
    const tanV = Math.tan((baseFov * Math.PI) / 360);
    const tanH = tanV * aspect;

    let minX = CFG.FX0 - 34, maxX = CFG.FX1 + 34;
    let minY = CFG.FY0 - 16, maxY = CFG.FY1 + 22;
    for (const p of playersInterp) {
      if (p.x - 24 < minX) minX = p.x - 24;
      if (p.x + 24 > maxX) maxX = p.x + 24;
      if (p.y - 24 < minY) minY = p.y - 24;
      if (p.y + 24 > maxY) maxY = p.y + 24;
    }

    const halfSpanX = Math.max(Math.abs(maxX - focusX), Math.abs(minX - focusX));
    let dist = Math.max(
      halfSpanX / (tanH * 0.88) + (maxY - focusY) * Math.cos(baseElev),
      ((maxY - minY) * 0.5 * Math.sin(baseElev)) / (tanV * 0.72) + 320,
      1180
    );

    // One exact projection check on all pitch corners + player heads to guarantee zero clipping
    const testCorners = [
      { x: minX, y: minY, z: 0 },
      { x: maxX, y: minY, z: 0 },
      { x: minX, y: maxY, z: 0 },
      { x: maxX, y: maxY, z: 0 },
      ...playersInterp.map((p) => ({ x: p.x, y: p.y, z: PLAYER_H })),
    ];
    for (let iter = 0; iter < 2; iter++) {
      const cPosX = lerp(CX, focusX, 0.7);
      const cPosY = focusY + dist * Math.cos(baseElev);
      const cPosZ = dist * Math.sin(baseElev);
      const bTest = computeBasisForRig(cPosX, cPosY, cPosZ, focusX, focusY, 8, baseFov, W, H);
      let reqScale = 1;
      for (const pt of testCorners) {
        const sp = projectWithBasis(pt.x, pt.y, pt.z, bTest.pos, bTest.F, bTest.R, bTest.U, bTest.f, W, H);
        if (!sp) { reqScale = Math.max(reqScale, 1.25); continue; }
        const nx = Math.abs(sp.x - W * 0.5) / (W * 0.46);
        const nyTop = (H * 0.11 - sp.y) / (H * 0.4);
        const nyBot = (sp.y - H * 0.92) / (H * 0.4);
        if (nx > reqScale) reqScale = nx;
        if (nyTop > 0) reqScale = Math.max(reqScale, 1 + nyTop * 0.55);
        if (nyBot > 0) reqScale = Math.max(reqScale, 1 + nyBot * 0.55);
      }
      if (reqScale > 1.01) dist *= Math.min(1.35, reqScale);
      else break;
    }

    const basePx = lerp(CX, focusX, 0.7);
    const basePy = focusY + dist * Math.cos(baseElev);
    const basePz = dist * Math.sin(baseElev);
    const baseTx = focusX;
    const baseTy = focusY;
    const baseTz = 8;

    if (cam3d.dip > 0.01) {
      const atkDir = cam3d.chaseAttackDir;
      const goalX = atkDir === 1 ? CFG.FX1 : CFG.FX0;
      const dipMidX = lerp(bx, goalX, 0.45);
      const dipMidY = lerp(by, CY, 0.45);
      const dipElev = 21 * (Math.PI / 180);
      const dipDist = dist * 0.68;
      const dipPx = dipMidX - atkDir * 170;
      const dipPy = dipMidY + dipDist * Math.cos(dipElev);
      const dipPz = dipDist * Math.sin(dipElev);
      const u = cam3d.dip;
      rigPx = lerp(basePx, dipPx, u);
      rigPy = lerp(basePy, dipPy, u);
      rigPz = lerp(basePz, dipPz, u);
      rigTx = lerp(baseTx, dipMidX, u);
      rigTy = lerp(baseTy, dipMidY, u);
      rigTz = lerp(baseTz, 15, u);
      rigFov = lerp(baseFov, 29, u);
    } else {
      rigPx = basePx;
      rigPy = basePy;
      rigPz = basePz;
      rigTx = baseTx;
      rigTy = baseTy;
      rigTz = baseTz;
      rigFov = baseFov;
    }
  }

  if (!camInit) {
    cam3d.pos = { x: rigPx, y: rigPy, z: rigPz };
    cam3d.target = { x: rigTx, y: rigTy, z: rigTz };
    cam3d.fov = rigFov;
    camInit = true;
  } else {
    const k = 1 - Math.exp(-8.5 * safeDt);
    cam3d.pos.x = lerp(cam3d.pos.x, rigPx, k);
    cam3d.pos.y = lerp(cam3d.pos.y, rigPy, k);
    cam3d.pos.z = lerp(cam3d.pos.z, rigPz, k);
    cam3d.target.x = lerp(cam3d.target.x, rigTx, k);
    cam3d.target.y = lerp(cam3d.target.y, rigTy, k);
    cam3d.target.z = lerp(cam3d.target.z, rigTz, k);
    cam3d.fov = lerp(cam3d.fov, rigFov, k);
  }

  view.camX = cam3d.target.x;
  view.camY = cam3d.target.y;
  view.zoom = clamp(1200 / Math.max(200, Math.hypot(cam3d.pos.x - cam3d.target.x, cam3d.pos.y - cam3d.target.y)), 0.7, 2.5);
  setCameraBasis();
}

function getWorldTransform() {
  return { z: view.scale, tx: view.ox, ty: view.oy };
}

function screenToWorld(clientX, clientY) {
  const local = clientToLocalPoint(clientX, clientY);
  const px = local.x * view.dpr;
  const py = local.y * view.dpr;
  const W = cam3d.w || canvas.width || 1200;
  const H = cam3d.h || canvas.height || 800;
  const f = cam3d.f || ((H * 0.5) / Math.tan((cam3d.fov * Math.PI) / 360));
  const u = (px - W * 0.5) / f;
  const v = (H * 0.5 - py) / f;

  const dx = cam3d.F.x + cam3d.R.x * u + cam3d.U.x * v;
  const dy = cam3d.F.y + cam3d.R.y * u + cam3d.U.y * v;
  const dz = cam3d.F.z + cam3d.R.z * u + cam3d.U.z * v;

  // Exact ray/plane intersection with pitch plane z = 0 (invertible against project(x, y, 0))
  const pos = cam3d.effPos;
  if (dz < -1e-4) {
    const t = -pos.z / dz;
    if (t > 0 && t < 20000) {
      return {
        x: pos.x + dx * t,
        y: pos.y + dy * t,
      };
    }
  }
  // Fallback when aiming at or above the horizon: project horizontally along ray
  const hLen = Math.hypot(dx, dy) || 1;
  return {
    x: pos.x + (dx / hLen) * 2400,
    y: pos.y + (dy / hLen) * 2400,
  };
}

function updateMouseWorld() {
  if (!input.screenMouse) return;
  const w = screenToWorld(input.screenMouse.x, input.screenMouse.y);
  input.mouse.x = w.x;
  input.mouse.y = w.y;
}

function myPlayer(S) {
  if (!S || !net.clientId) return null;
  return S.players.find((p) => p.clientId === net.clientId) || null;
}

function applyControlStyles() {
  const root = document.documentElement;
  root.style.setProperty('--ctrl-opacity', (settings.opacity / 100).toFixed(2));
  root.style.setProperty('--joy-scale', (settings.joySize / 100).toFixed(2));
  root.style.setProperty('--btn-scale', (settings.btnSize / 100).toFixed(2));
  root.style.setProperty('--ctrl-margin', `${settings.margin}px`);
  $('extraButtons').classList.toggle('hidden', !settings.extraBtns);
}

const input = {
  keys: {},
  mouse: { x: CX, y: CY },
  screenMouse: null,
  mouseDown: false,
  tackleQueued: false,
  mouseRightDown: false,
  mouseSprint: false,
  mousePassDown: false,
};

const touchInput = {
  active: false,
  joyPointerId: null,
  joyOrigin: { x: 0, y: 0 },
  joyVec: { x: 0, y: 0 },
  joyActive: false,
  sprintPointerId: null,
  sprintHeld: false,
  sprintToggled: false,
  shootPointerId: null,
  shootDown: false,
  shootOrigin: { x: 0, y: 0 },
  shootAimActive: false,
  passPointerId: null,
  passDown: false,
  passOrigin: { x: 0, y: 0 },
  passAimActive: false,
  aimAng: 0,
  hasAim: false,
};

function isTouchControlsEnabled() {
  if (!view.isMobile) return false;
  if (settings.touchMode === 'on') return true;
  if (settings.touchMode === 'off') return false;
  return true;
}

function clientToLocalPoint(clientX, clientY) {
  if (!view.isLandscapeRotated) {
    return { x: clientX, y: clientY };
  }
  return {
    x: clientY,
    y: window.innerWidth - clientX,
  };
}

function screenDeltaToLocal(dx, dy) {
  if (!view.isLandscapeRotated) {
    return { dx, dy };
  }
  return {
    dx: dy,
    dy: -dx,
  };
}

let pitchCache = null;

function resize() {
  view.isMobile = detectMobileDevice();
  touchInput.active = isTouchControlsEnabled();
  document.body.classList.toggle('is-mobile', !!view.isMobile);

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  if (!isTextInputFocused()) {
    const wantsLandscape = (view.isMobile || settings.touchMode === 'on') && settings.autoLandscape;
    view.isLandscapeRotated = wantsLandscape && vh > vw;
  }

  if (view.isLandscapeRotated) {
    view.w = vh;
    view.h = vw;
    appShell.style.width = `${vh}px`;
    appShell.style.height = `${vw}px`;
    appShell.style.left = `${vw}px`;
    appShell.style.top = '0px';
    appShell.style.transformOrigin = '0 0';
    appShell.style.transform = 'rotate(90deg)';
  } else {
    view.w = vw;
    view.h = vh;
    appShell.style.width = `${vw}px`;
    appShell.style.height = `${vh}px`;
    appShell.style.left = '0px';
    appShell.style.top = '0px';
    appShell.style.transformOrigin = '';
    appShell.style.transform = '';
  }

  view.dpr = Math.min(window.devicePixelRatio || 1, 1.5);
  canvas.width = Math.floor(view.w * view.dpr);
  canvas.height = Math.floor(view.h * view.dpr);
  view.scale = Math.min(canvas.width / CFG.W, canvas.height / CFG.H);
  view.ox = (canvas.width - CFG.W * view.scale) / 2;
  view.oy = (canvas.height - CFG.H * view.scale) / 2;
  pitchCache = null;
  setCameraBasis();
  document.body.classList.toggle('is-narrow', view.w <= 560);
  document.body.classList.toggle('is-short', view.h <= 480);
  updateMouseWorld();
  if (typeof refreshControlVisibility === 'function') refreshControlVisibility();
}

function handleHudCanvasClick(clientX, clientY) {
  if (app.mode !== 'play' || app.paused) return false;
  const local = clientToLocalPoint(clientX, clientY);
  const hx = (local.x * view.dpr - view.ox) / view.scale;
  const hy = (local.y * view.dpr - view.oy) / view.scale;
  const rCam = cam3d.hudCamRect;
  if (rCam && hx >= rCam.x && hx <= rCam.x + rCam.w && hy >= rCam.y && hy <= rCam.y + rCam.h) {
    toggleCameraMode();
    return true;
  }
  const rDip = cam3d.hudDipRect;
  if (rDip && hx >= rDip.x && hx <= rDip.x + rDip.w && hy >= rDip.y && hy <= rDip.y + rDip.h) {
    toggleAutoDip();
    return true;
  }
  return false;
}

window.addEventListener('resize', resize);
window.addEventListener('orientationchange', () => setTimeout(resize, 80));
if (window.matchMedia) {
  const coarseMQ = window.matchMedia('(pointer: coarse)');
  if (coarseMQ.addEventListener) coarseMQ.addEventListener('change', resize);
}

async function tryLockLandscape() {
  if (!view.isMobile || !settings.autoLandscape) return;
  try {
    if (!document.fullscreenElement && document.documentElement.requestFullscreen) {
      await document.documentElement.requestFullscreen({ navigationUI: 'hide' }).catch(() => {});
    }
  } catch (_) {}
  try {
    if (screen.orientation && screen.orientation.lock) {
      await screen.orientation.lock('landscape').catch(() => {});
    }
  } catch (_) {}
}

document.addEventListener('touchstart', (e) => {
  if (e.touches.length > 1) {
    e.preventDefault();
    return;
  }
  const t = e.touches[0];
  const nearEdge = t.clientX <= 26 || t.clientX >= window.innerWidth - 26;
  if (nearEdge && !e.target.closest('input, button, label')) {
    e.preventDefault();
  }
}, { passive: false });

document.addEventListener('touchmove', (e) => {
  if (e.touches.length > 1) {
    e.preventDefault();
    return;
  }
  if (e.target.closest('input[type="range"]')) return;
  if (view.isMobile || settings.touchMode === 'on' || !e.target.closest('.panel')) {
    e.preventDefault();
  }
}, { passive: false });

['gesturestart', 'gesturechange', 'gestureend'].forEach((evt) => {
  document.addEventListener(evt, (e) => e.preventDefault(), { passive: false });
});

canvas.addEventListener('mousemove', (e) => {
  if (touchInput.active) return;
  input.screenMouse = { x: e.clientX, y: e.clientY };
  updateMouseWorld();
  if (app.mode === 'play') markActivity();
});
canvas.addEventListener('mousedown', (e) => {
  if (touchInput.active) return;
  if (app.mode !== 'play' || app.paused) return;
  markActivity();
  if (e.button === 0 && handleHudCanvasClick(e.clientX, e.clientY)) return;
  if (e.button === 0) {
    input.mouseDown = true;
  }
  if (e.button === 1 && settings.controlMode === 'mouse') {
    e.preventDefault();
    const me = myPlayer(app.S);
    if (me && app.S?.controllerId === me.id) input.mousePassDown = true;
  }
  if (e.button === 2) {
    input.mouseRightDown = true;
    input.mouseSprint = settings.controlMode === 'mouse' && e.detail >= 2;
  }
});
window.addEventListener('mouseup', (e) => {
  if (e.button === 0) input.mouseDown = false;
  if (e.button === 1) input.mousePassDown = false;
  if (e.button === 2) {
    input.mouseRightDown = false;
    input.mouseSprint = false;
  }
});
canvas.addEventListener('contextmenu', (e) => e.preventDefault());
canvas.addEventListener('wheel', (e) => {
  if (settings.controlMode !== 'mouse' || app.mode !== 'play' || app.paused) return;
  e.preventDefault();
  input.tackleQueued = true;
  markActivity();
}, { passive: false });

let canvasAimPointerId = null;
canvas.addEventListener('pointerdown', (e) => {
  if (e.pointerType === 'mouse' || !touchInput.active) return;
  if (handleHudCanvasClick(e.clientX, e.clientY)) return;
  if (canvasAimPointerId !== null) return;
  canvasAimPointerId = e.pointerId;
  const w = screenToWorld(e.clientX, e.clientY);
  const me = myPlayer(app.S);
  if (me) {
    touchInput.aimAng = Math.atan2(w.y - me.y, w.x - me.x);
    touchInput.hasAim = true;
  }
});
canvas.addEventListener('pointermove', (e) => {
  if (e.pointerId !== canvasAimPointerId) return;
  const w = screenToWorld(e.clientX, e.clientY);
  const me = myPlayer(app.S);
  if (me) {
    touchInput.aimAng = Math.atan2(w.y - me.y, w.x - me.x);
    touchInput.hasAim = true;
  }
});
const clearCanvasAim = (e) => {
  if (e.pointerId === canvasAimPointerId) canvasAimPointerId = null;
};
canvas.addEventListener('pointerup', clearCanvasAim);
canvas.addEventListener('pointercancel', clearCanvasAim);

function resetTouchControls() {
  touchInput.joyPointerId = null;
  touchInput.joyVec.x = 0;
  touchInput.joyVec.y = 0;
  touchInput.joyActive = false;
  touchInput.sprintPointerId = null;
  touchInput.sprintHeld = false;
  touchInput.sprintToggled = false;
  touchInput.shootPointerId = null;
  touchInput.shootDown = false;
  touchInput.shootAimActive = false;
  touchInput.passPointerId = null;
  touchInput.passDown = false;
  touchInput.passAimActive = false;
  canvasAimPointerId = null;

  const joyBase = $('joystickBase');
  const joyKnob = $('joystickKnob');
  joyBase.classList.remove('active');
  joyBase.style.left = '';
  joyBase.style.bottom = '';
  joyKnob.style.transform = 'translate(0px, 0px)';
  $('sprintBtn').classList.remove('active');
  $('shootBtn').classList.remove('active');
  $('passBtn').classList.remove('active');
  $('tackleBtn').classList.remove('active');
}

window.addEventListener('blur', () => {
  input.keys = {};
  input.mouseDown = false;
  input.mouseRightDown = false;
  input.mouseSprint = false;
  input.mousePassDown = false;
  resetTouchControls();
});

const joyZone = $('joystickZone');
const joyBase = $('joystickBase');
const joyKnob = $('joystickKnob');

function updateJoystickFromPointer(clientX, clientY) {
  const dsx = clientX - touchInput.joyOrigin.x;
  const dsy = clientY - touchInput.joyOrigin.y;
  const { dx, dy } = screenDeltaToLocal(dsx, dsy);
  const maxR = 46 * (settings.joySize / 100);
  const d = Math.hypot(dx, dy);
  const clamped = Math.min(d, maxR);
  const ux = d > 0.001 ? dx / d : 0;
  const uy = d > 0.001 ? dy / d : 0;
  joyKnob.style.transform = `translate(${(ux * clamped).toFixed(1)}px, ${(uy * clamped).toFixed(1)}px)`;

  const dz = settings.deadzone / 100;
  const mag = maxR > 0 ? Math.min(1, d / maxR) : 0;
  if (mag <= dz) {
    touchInput.joyVec.x = 0;
    touchInput.joyVec.y = 0;
  } else {
    const scaled = (mag - dz) / (1 - dz);
    touchInput.joyVec.x = ux * scaled;
    touchInput.joyVec.y = uy * scaled;
  }
}

joyZone.addEventListener('pointerdown', (e) => {
  if (touchInput.joyPointerId !== null || app.mode !== 'play' || app.paused) return;
  e.preventDefault();
  joyZone.setPointerCapture(e.pointerId);
  touchInput.joyPointerId = e.pointerId;
  touchInput.joyActive = true;
  joyBase.classList.add('active');

  if (settings.joyMode === 'dynamic') {
    const local = clientToLocalPoint(e.clientX, e.clientY);
    const baseSize = 126 * (settings.joySize / 100);
    const half = baseSize / 2;
    const zoneW = joyZone.clientWidth || view.w * 0.44;
    const zoneH = joyZone.clientHeight || view.h * 0.78;
    const left = clamp(local.x - half, 6, Math.max(6, zoneW - baseSize - 6));
    const bottom = clamp((view.h - local.y) - half, 6, Math.max(6, zoneH - baseSize - 6));
    joyBase.style.left = `${left}px`;
    joyBase.style.bottom = `${bottom}px`;
  }

  const rect = joyBase.getBoundingClientRect();
  touchInput.joyOrigin = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  updateJoystickFromPointer(e.clientX, e.clientY);
});

joyZone.addEventListener('pointermove', (e) => {
  if (e.pointerId !== touchInput.joyPointerId) return;
  e.preventDefault();
  updateJoystickFromPointer(e.clientX, e.clientY);
});

const endJoystick = (e) => {
  if (e.pointerId !== touchInput.joyPointerId) return;
  touchInput.joyPointerId = null;
  touchInput.joyActive = false;
  touchInput.joyVec.x = 0;
  touchInput.joyVec.y = 0;
  joyBase.classList.remove('active');
  joyBase.style.left = '';
  joyBase.style.bottom = '';
  joyKnob.style.transform = 'translate(0px, 0px)';
};
joyZone.addEventListener('pointerup', endJoystick);
joyZone.addEventListener('pointercancel', endJoystick);
joyZone.addEventListener('lostpointercapture', endJoystick);

const sprintBtn = $('sprintBtn');
sprintBtn.addEventListener('pointerdown', (e) => {
  if (app.mode !== 'play' || app.paused) return;
  e.preventDefault();
  sprintBtn.setPointerCapture(e.pointerId);
  if (settings.sprintMode === 'toggle') {
    touchInput.sprintToggled = !touchInput.sprintToggled;
    sprintBtn.classList.toggle('active', touchInput.sprintToggled);
  } else {
    touchInput.sprintPointerId = e.pointerId;
    touchInput.sprintHeld = true;
    sprintBtn.classList.add('active');
  }
});
const endSprint = (e) => {
  if (settings.sprintMode !== 'hold' || e.pointerId !== touchInput.sprintPointerId) return;
  touchInput.sprintPointerId = null;
  touchInput.sprintHeld = false;
  sprintBtn.classList.remove('active');
};
sprintBtn.addEventListener('pointerup', endSprint);
sprintBtn.addEventListener('pointercancel', endSprint);
sprintBtn.addEventListener('lostpointercapture', endSprint);

function bindKickTouchButton(btn, key) {
  const idProp = `${key}PointerId`;
  const downProp = `${key}Down`;
  const originProp = `${key}Origin`;
  const aimProp = `${key}AimActive`;

  btn.addEventListener('pointerdown', (e) => {
    if (app.mode !== 'play' || app.paused) return;
    e.preventDefault();
    btn.setPointerCapture(e.pointerId);
    touchInput[idProp] = e.pointerId;
    touchInput[downProp] = true;
    touchInput[originProp] = { x: e.clientX, y: e.clientY };
    touchInput[aimProp] = false;
    btn.classList.add('active');
  });

  btn.addEventListener('pointermove', (e) => {
    if (e.pointerId !== touchInput[idProp]) return;
    e.preventDefault();
    const dsx = e.clientX - touchInput[originProp].x;
    const dsy = e.clientY - touchInput[originProp].y;
    const { dx, dy } = screenDeltaToLocal(dsx, dsy);
    if (Math.hypot(dx, dy) > 12) {
      touchInput[aimProp] = true;
      touchInput.aimAng = Math.atan2(dy, dx);
      touchInput.hasAim = true;
    }
  });

  const endKick = (e) => {
    if (e.pointerId !== touchInput[idProp]) return;
    touchInput[idProp] = null;
    touchInput[downProp] = false;
    touchInput[aimProp] = false;
    btn.classList.remove('active');
  };
  btn.addEventListener('pointerup', endKick);
  btn.addEventListener('pointercancel', endKick);
  btn.addEventListener('lostpointercapture', endKick);
}

bindKickTouchButton($('shootBtn'), 'shoot');
bindKickTouchButton($('passBtn'), 'pass');

const tackleBtn = $('tackleBtn');
tackleBtn.addEventListener('pointerdown', (e) => {
  if (app.mode !== 'play' || app.paused) return;
  e.preventDefault();
  tackleBtn.setPointerCapture(e.pointerId);
  input.tackleQueued = true;
  tackleBtn.classList.add('active');
});
const endTackle = () => tackleBtn.classList.remove('active');
tackleBtn.addEventListener('pointerup', endTackle);
tackleBtn.addEventListener('pointercancel', endTackle);
tackleBtn.addEventListener('lostpointercapture', endTackle);

applyControlStyles();
resize();

/* ===================== 3. NORMALIZED INPUT BUILDER ===================== */
function computeLocalAim(me) {
  if (!me) return 0;
  if (touchInput.active) {
    if (touchInput.shootAimActive || touchInput.passAimActive) {
      return touchInput.aimAng;
    }
    const jl = Math.hypot(touchInput.joyVec.x, touchInput.joyVec.y);
    if (!me.charging) {
      if (jl > 0) {
        touchInput.aimAng = Math.atan2(touchInput.joyVec.y, touchInput.joyVec.x);
        touchInput.hasAim = true;
        return touchInput.aimAng;
      }
      if (touchInput.hasAim) return touchInput.aimAng;
      return me.dir;
    }
    return touchInput.hasAim ? touchInput.aimAng : me.aimAng;
  }
  return Math.atan2(input.mouse.y - me.y, input.mouse.x - me.x);
}

function buildNormalizedInput(me, consumeTackle) {
  if (!me || app.mode !== 'play' || app.paused || app.settingsOpen) {
    if (consumeTackle) input.tackleQueued = false;
    return {
      moveX: 0,
      moveY: 0,
      sprint: false,
      aimAng: me ? me.dir : 0,
      passHeld: false,
      shotHeld: false,
      tackleQueued: false,
    };
  }

  const k = input.keys;
  let mx = !touchInput.active && settings.controlMode === 'mouse' ? 0 : (k.KeyD ? 1 : 0) - (k.KeyA ? 1 : 0);
  let my = !touchInput.active && settings.controlMode === 'mouse' ? 0 : (k.KeyS ? 1 : 0) - (k.KeyW ? 1 : 0);
  if (!touchInput.active && settings.controlMode === 'hybrid' && k.KeyW) {
    const toward = Math.atan2(input.mouse.y - me.y, input.mouse.x - me.x);
    mx = Math.cos(toward);
    my = Math.sin(toward);
  } else if (!touchInput.active && settings.controlMode === 'mouse' && input.mouseRightDown) {
    const toward = Math.atan2(input.mouse.y - me.y, input.mouse.x - me.x);
    mx = Math.cos(toward);
    my = Math.sin(toward);
  }
  const kl = Math.hypot(mx, my);
  if (kl) { mx /= kl; my /= kl; }

  const jx = touchInput.joyVec.x, jy = touchInput.joyVec.y;
  const jl = Math.hypot(jx, jy);
  if (jl > 0) {
    mx = jx;
    my = jy;
  }

  const touchSprint = settings.sprintMode === 'toggle' ? touchInput.sprintToggled : touchInput.sprintHeld;
  const keyboardSprint = settings.controlMode !== 'mouse' || touchInput.active;
  const sprint = !!((keyboardSprint && (k.ShiftLeft || k.ShiftRight)) || touchSprint || input.mouseSprint);
  const aimAng = computeLocalAim(me);
  const keyboardActions = settings.controlMode !== 'mouse' || touchInput.active;
  const passHeld = !!((keyboardActions && k.Space) || touchInput.passDown || input.mousePassDown);
  const shotHeld = !!(input.mouseDown || touchInput.shootDown);
  const tackleQueued = !!input.tackleQueued;
  if (consumeTackle) input.tackleQueued = false;

  return {
    moveX: Math.round(mx * 100) / 100,
    moveY: Math.round(my * 100) / 100,
    sprint,
    aimAng: Math.round(aimAng * 100) / 100,
    passHeld,
    shotHeld,
    tackleQueued,
  };
}

function maybeSendInput(now) {
  if (!net.connected || !net.ws || net.ws.readyState !== WebSocket.OPEN) return;
  if (app.mode !== 'play') return;
  if (app.penaltyActive || app.penaltyPending) return;
  const me = myPlayer(app.S);
  if (!me) return;

  const peek = buildNormalizedInput(me, false);
  const actionChanged = `${peek.passHeld}|${peek.shotHeld}|${peek.sprint}|${peek.tackleQueued}`;
  const fullSig = `${peek.moveX}|${peek.moveY}|${peek.aimAng}|${actionChanged}`;
  const prevActionSig = net.lastActionSig || '';

  const elapsed = now - net.lastInputSentAt;
  const urgent = peek.tackleQueued || actionChanged !== prevActionSig;
  if (!urgent && (elapsed < 33 || (fullSig === net.lastSentSig && elapsed < 120))) {
    return;
  }

  const payload = buildNormalizedInput(me, true);
  net.lastInputSentAt = now;
  net.lastSentSig = fullSig;
  net.lastActionSig = `${payload.passHeld}|${payload.shotHeld}|${payload.sprint}|false`;
  sendNet({ type: 'input', ...payload });
}

/* ===================== 4. RENDERING (3D PROJECTED ARENA & ARTICULATED RIGS) ===================== */
function fmtClock(t) {
  t = Math.max(0, Math.floor(t));
  return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
}

function roundRectPath(x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.closePath();
}

function ensurePitchCache() {
  if (pitchCache) return pitchCache;
  const c = document.createElement('canvas');
  const scale = Math.max(1, Math.min(2, view.scale || 1));
  c.width = Math.round(CFG.W * scale);
  c.height = Math.round(CFG.H * scale);
  pitchCache = c;
  return c;
}

function hexToRgb(hex) {
  const h = String(hex || '#3b82f6').replace('#', '');
  const v = parseInt(h.length === 3 ? h.replace(/(.)/g, '$1$1') : h, 16);
  return { r: (v >> 16) & 255, g: (v >> 8) & 255, b: v & 255 };
}

function rgbToHex(r, g, b) {
  const c = (n) => clamp(Math.round(n), 0, 255).toString(16).padStart(2, '0');
  return `#${c(r)}${c(g)}${c(b)}`;
}

function shadeHex(hex, amt) {
  const { r, g, b } = hexToRgb(hex);
  if (amt >= 0) {
    return rgbToHex(r + (255 - r) * amt, g + (255 - g) * amt, b + (255 - b) * amt);
  }
  const f = 1 + amt;
  return rgbToHex(r * f, g * f, b * f);
}

function isLightColor(hex) {
  const { r, g, b } = hexToRgb(hex);
  return 0.299 * r + 0.587 * g + 0.114 * b > 170;
}

function colorDist(a, b) {
  const ca = hexToRgb(a), cb = hexToRgb(b);
  return Math.hypot(ca.r - cb.r, ca.g - cb.g, ca.b - cb.b);
}

function playerColor(S, p) {
  const kit = S.teamColors[p.team];
  if (p.role === 'GK') {
    const defGK = p.team === 0 ? CFG.COLORS.homeGK : CFG.COLORS.awayGK;
    if (colorDist(kit, defGK) > 105) return defGK;
    return colorDist(kit, '#38bdf8') > 105 ? '#38bdf8' : '#a855f7';
  }
  return kit;
}

const localCharge = { type: null, startedAt: 0 };

function getLocalKickState(me) {
  const k = input.keys;
  const passHeld = !!((settings.controlMode !== 'mouse' || touchInput.active ? k.Space : false) || touchInput.passDown || input.mousePassDown);
  const shotHeld = !!(input.mouseDown || touchInput.shootDown);
  const now = performance.now();

  if (passHeld && !localCharge.type) {
    localCharge.type = 'pass';
    localCharge.startedAt = now;
  } else if (shotHeld && !localCharge.type) {
    localCharge.type = 'shot';
    localCharge.startedAt = now;
  } else if (!passHeld && !shotHeld) {
    localCharge.type = null;
  }

  if (me?.charging) {
    return me;
  }
  if (!localCharge.type) return null;
  return {
    ...me,
    charging: localCharge.type,
    charge: clamp((now - localCharge.startedAt) / (CFG.CHARGE_TIME * 1000), 0.08, 1),
    curve: 0,
  };
}

// ---------- Deterministic Stadium Crowd & FX State ----------
const CROWD_DOTS = (() => {
  const dots = [];
  let seed = 1337;
  const sr = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };
  // Far touchline stand
  for (let i = 0; i < 180; i++) {
    dots.push({
      x: lerp(CFG.FX0 - 80, CFG.FX1 + 80, sr()),
      y: lerp(CFG.FY0 - 125, CFG.FY0 - 52, sr()),
      z: lerp(10, 56, sr()),
      c: sr(),
    });
  }
  // Behind left and right goal stands
  for (const side of [-1, 1]) {
    for (let i = 0; i < 65; i++) {
      dots.push({
        x: side === -1 ? lerp(CFG.FX0 - 120, CFG.FX0 - 58, sr()) : lerp(CFG.FX1 + 58, CFG.FX1 + 120, sr()),
        y: lerp(CFG.FY0 - 30, CFG.FY1 + 30, sr()),
        z: lerp(10, 52, sr()),
        c: sr(),
      });
    }
  }
  return dots;
})();

const netState = [
  { amp: 0, t: 0, hitY: CY, hitZ: 18, vx: -1, vy: 0 }, // Left goal (x = FX0)
  { amp: 0, t: 0, hitY: CY, hitZ: 18, vx: 1, vy: 0 },  // Right goal (x = FX1)
];

const ballVis = {
  z: CFG.BALL_R,
  vz: 0,
  rot: 0,
  lastSpeed: 0,
  lastPhase: 'restart',
  trail: [],
};

const fxParticles = [];
const playerAnims = new Map();

function spawnDustBurst(x, y, z, count, speedScale, color = 'turf', dirAng = null) {
  for (let i = 0; i < count; i++) {
    if (fxParticles.length >= 96) fxParticles.shift();
    const ang = dirAng !== null ? dirAng + (Math.random() - 0.5) * 1.4 : Math.random() * Math.PI * 2;
    const sp = (18 + Math.random() * 52) * speedScale;
    fxParticles.push({
      x,
      y,
      z: Math.max(1, z),
      vx: Math.cos(ang) * sp,
      vy: Math.sin(ang) * sp,
      vz: 16 + Math.random() * 38 * speedScale,
      r: 1.6 + Math.random() * 2.2,
      life: 0,
      maxLife: 0.34 + Math.random() * 0.24,
      kind: color,
    });
  }
}

function triggerNetRipple(goalIdx, hitY, hitZ, vx, vy, amp) {
  const n = netState[goalIdx];
  if (!n) return;
  n.amp = Math.max(n.amp * 0.4, clamp(amp, 0.35, 1.4));
  n.t = 0;
  n.hitY = clamp(hitY, CY - CFG.GOAL_HALF + 8, CY + CFG.GOAL_HALF - 8);
  n.hitZ = clamp(hitZ, 6, GOAL_H - 6);
  const vl = Math.hypot(vx, vy) || 1;
  n.vx = vx / vl;
  n.vy = vy / vl;
}

function handleSimEvents(events) {
  if (!Array.isArray(events) || !events.length) return;
  const S = app.S;
  for (const ev of events) {
    if (!ev || !ev.type) continue;
    if (ev.type === 'post') {
      cam3d.shake = Math.max(cam3d.shake, 0.58);
      spawnDustBurst(ev.x, ev.y, 14, 12, 1.35, 'spark');
    } else if (ev.type === 'goal' && S) {
      cam3d.shake = Math.max(cam3d.shake, 0.46);
      const b = S.ball;
      const goalIdx = b.x < CX ? 0 : 1;
      const outDir = goalIdx === 0 ? -1 : 1;
      triggerNetRipple(goalIdx, b.y, clamp(ballVis.z + 10, 12, GOAL_H * 0.72), outDir, b.vy * 0.002, 1.25);
      spawnDustBurst(b.x, b.y, 8, 12, 1.1, 'dust');
    } else if (ev.type === 'save') {
      cam3d.shake = Math.max(cam3d.shake, ev.parry ? 0.35 : 0.18);
      if (S) spawnDustBurst(S.ball.x, S.ball.y, ballVis.z, 8, 1.0, 'dust');
    } else if (ev.type === 'penalty_awarded' || ev.type === 'penalty_result') {
      if (S) syncPenaltyOverlay(S);
    }
  }
}

/* ===================== PENALTY OVERLAY HANDOFF ===================== */
const PENALTY_TRANSITION_MS = { hold: 1100, fade: 520, settle: 140, returnHold: 380 };

function penaltyFadeEl() {
  return document.getElementById('penaltyFade');
}

function hidePenaltyFade() {
  const fade = penaltyFadeEl();
  if (!fade) return;
  fade.classList.remove('pen-fade-on');
  fade.setAttribute('aria-hidden', 'true');
}

function showPhaseFade(label) {
  const fade = penaltyFadeEl();
  if (!fade) return;
  const title = document.getElementById('penaltyFadeTitle');
  if (title) title.textContent = label;
  fade.setAttribute('aria-hidden', 'false');
  fade.classList.add('pen-fade-on');
}

function triggerKickoffFade() {
  if (app.kickoffFadeShown || app.mode !== 'play') return;
  app.kickoffFadeShown = true;

  input.keys = {};
  input.mouseDown = false;
  input.mousePassDown = false;
  input.tackleQueued = false;
  resetTouchControls();
  refreshControlVisibility();

  showPhaseFade('KICK OFF');

  if (app.kickoffFadeTimer) {
    clearTimeout(app.kickoffFadeTimer);
  }
  app.kickoffFadeTimer = setTimeout(() => {
    app.kickoffFadeTimer = null;
    if (
      !app.penaltyActive &&
      !app.penaltyPending &&
      !app.penaltyReturn &&
      !app.halftimeFadeActive &&
      !app.fulltimeFadeStarted
    ) {
      hidePenaltyFade();
    }
    refreshControlVisibility();
  }, 1250);
}

function resetPenaltyOverlay(keepPhaseFade = false) {
  app.penaltyActive = false;
  app.penaltyResolvedId = null;
  app.penaltyPending = null;
  app.penaltyReturn = null;
  app.kickoffFadeShown = false;
  if (app.kickoffFadeTimer) {
    clearTimeout(app.kickoffFadeTimer);
    app.kickoffFadeTimer = null;
  }
  if (!keepPhaseFade) hidePenaltyFade();
  if (typeof window.closePenalty === 'function') window.closePenalty();
}

function syncMatchPhaseFades(S) {
  if (!S || app.mode !== 'play') return;
  if (S.phase === 'halftime') {
    if (!app.halftimeFadeActive && !app.penaltyActive && !app.penaltyPending) {
      app.halftimeFadeActive = true;
      input.keys = {};
      input.mouseDown = false;
      input.mousePassDown = false;
      input.tackleQueued = false;
      resetTouchControls();
      refreshControlVisibility();
      showPhaseFade('HALF TIME');
    }
  } else if (app.halftimeFadeActive) {
    app.halftimeFadeActive = false;
    if (!app.penaltyActive && !app.penaltyPending && !app.penaltyReturn && !app.fulltimeFadeStarted) {
      hidePenaltyFade();
    }
    refreshControlVisibility();
  }

  if (S.phase === 'fulltime') {
    if (!app.fulltimeFadeStarted) {
      app.fulltimeFadeStarted = true;
      app.fulltimeFadeAt = performance.now();
      app.halftimeFadeActive = false;
      input.keys = {};
      input.mouseDown = false;
      input.mousePassDown = false;
      input.tackleQueued = false;
      resetTouchControls();
      refreshControlVisibility();
      showPhaseFade('FULL TIME');
    }
  }
}

function updatePhaseFades(now) {
  if (app.fulltimeFadePendingReveal && now - app.fulltimeFadeAt >= 1800) {
    app.fulltimeFadePendingReveal = false;
    app.fulltimeFadeStarted = false;
    hidePenaltyFade();
  }
}

function clientNameForPlayer(p) {
  const clients = net.roomState?.clients || [];
  const c = p && p.clientId ? clients.find((cl) => cl.clientId === p.clientId) : null;
  return c ? c.playerName : '';
}

// Maps a kickball roster player (kit color, GK palette, shirt number, role, name)
// into the penalty module's character theme.
function buildPenaltyTeam(S, teamIdx, player, fallbackNumber, fallbackRole) {
  const fallbackColor = (S.teamColors && S.teamColors[teamIdx]) || '#3b82f6';
  const color = player ? playerColor(S, player) : fallbackColor;
  const number = player?.number ?? fallbackNumber;
  const role = player?.role || fallbackRole;
  const teamName = (S.teamNames && S.teamNames[teamIdx]) || '';
  const playerName = clientNameForPlayer(player) || teamName;
  return {
    team: teamIdx,
    name: teamName,
    color,
    player: { number, role, name: playerName, base: color },
  };
}

// Re-skins one shootout figure while keeping its number, role and label.
function forceKitColor(team, color) {
  if (!team) return;
  team.color = color;
  if (team.player && typeof team.player === 'object') team.player.base = color;
}

// Called on every snapshot: starts the penalty presentation (pitch message,
// dip to black, shootout overlay) once per awarded penalty.
function syncPenaltyOverlay(S) {
  const pen = S && S.penalty && S.penalty.status === 'pending' ? S.penalty : null;
  if (!pen) {
    app.penaltyResolvedId = null;
    app.penaltyPending = null;
    if (!app.penaltyReturn) hidePenaltyFade();
    if (app.penaltyActive) {
      app.penaltyActive = false;
      if (typeof window.closePenalty === 'function') window.closePenalty();
      refreshControlVisibility();
    }
    return;
  }
  if (app.penaltyPending) return;
  if (app.penaltyActive) return;
  if (app.penaltyResolvedId && app.penaltyResolvedId === pen.id) return;
  if (app.mode !== 'play') return;
  if (typeof window.openPenalty !== 'function') return;

  // Freeze local controls right away. The server clock is already frozen.
  input.keys = {};
  input.mouseDown = false;
  input.mousePassDown = false;
  input.tackleQueued = false;
  resetTouchControls();
  refreshControlVisibility();

  app.penaltyReturn = null;
  app.penaltyPending = { id: pen.id, stage: 'hold', t: performance.now() };
}

// Per-frame stage machine: hold on the pitch message -> dip to black ->
// open the shootout overlay -> reveal the overlay from black.
function updatePenaltyTransition(now) {
  // Coming back from the shootout: the dip is black, reveal the match and resume.
  const ret = app.penaltyReturn;
  if (ret) {
    if (now - ret.t >= PENALTY_TRANSITION_MS.returnHold) {
      app.penaltyReturn = null;
      hidePenaltyFade();
      refreshControlVisibility();
    }
  }
  const pending = app.penaltyPending;
  if (!pending) return;
  const S = net.currSnap || app.S;
  const pen = S && S.penalty && S.penalty.status === 'pending' ? S.penalty : null;
  if (!pen || pen.id !== pending.id) {
    app.penaltyPending = null;
    hidePenaltyFade();
    return;
  }
  const elapsed = now - pending.t;

  if (pending.stage === 'hold') {
    if (elapsed < PENALTY_TRANSITION_MS.hold) return;
    pending.stage = 'fade';
    pending.t = now;
    const fade = penaltyFadeEl();
    if (fade) {
      const title = document.getElementById('penaltyFadeTitle');
      const teamName = (S.teamNames && S.teamNames[pen.team]) || '';
      if (title) title.textContent = teamName ? `PENALTY — ${teamName}` : 'PENALTY';
      fade.setAttribute('aria-hidden', 'false');
      fade.classList.add('pen-fade-on');
    }
    return;
  }

  if (pending.stage === 'fade') {
    if (elapsed < PENALTY_TRANSITION_MS.fade) return;
    pending.stage = 'open';
    pending.t = now;
    beginPenaltyOverlay(S, pen);
    return;
  }

  if (pending.stage === 'open') {
    if (elapsed < PENALTY_TRANSITION_MS.settle) return;
    hidePenaltyFade();
    app.penaltyPending = null;
  }
}

function beginPenaltyOverlay(S, pen) {
  const team = pen.team;
  const defTeam = pen.defendingTeam !== undefined ? pen.defendingTeam : 1 - team;
  const shooter = S.players.find((p) => p.id === pen.shooterId)
    || S.players.find((p) => p.id === pen.takerId)
    || S.players.find((p) => p.id === pen.victimId)
    || S.players.find((p) => p.team === team && p.role !== 'GK')
    || null;
  const keeper = S.players.find((p) => p.id === pen.keeperId)
    || S.players.find((p) => p.team === defTeam && p.role === 'GK')
    || null;
  const fouler = S.players.find((p) => p.id === pen.foulerId) || null;
  const victim = S.players.find((p) => p.id === pen.victimId) || null;

  const isBot = (p) => !p || p.clientId === null || p.clientId === undefined;
  // If the striker and the keeper are both bots, the AI plays the penalty.
  const autoPlay = isBot(shooter) && isBot(keeper);

  // One client sends the authoritative result: the striker's human client if
  // present, else the keeper's human client, else the first active human in
  // the room (this also covers bot-vs-bot penalties), else the local client.
  const activeClients = (net.roomState?.clients || []).filter((c) => !c.afk && c.team !== null);
  let driver;
  if (shooter && !isBot(shooter)) driver = shooter.clientId === net.clientId;
  else if (keeper && !isBot(keeper)) driver = keeper.clientId === net.clientId;
  else {
    const host = activeClients[0];
    driver = !host || host.clientId === net.clientId;
  }
  const penaltyId = pen.id;

  app.penaltyActive = true;
  input.keys = {};
  input.mouseDown = false;
  input.mousePassDown = false;
  input.tackleQueued = false;
  resetTouchControls();
  refreshControlVisibility();

  const shooterTeam = buildPenaltyTeam(S, team, shooter, 9, 'ST');
  const keeperTeam = buildPenaltyTeam(S, defTeam, keeper, 1, 'GK');
  // Away-team penalty: blue striker vs yellow keeper (original shootout look).
  // The HUD and score keep the real home/away names and colours.
  if (team === 1) {
    forceKitColor(shooterTeam, '#3b82f6');
    forceKitColor(keeperTeam, '#facc15');
  }
  const hudTeams = {
    home: {
      name: (S.teamNames && S.teamNames[0]) || 'Home',
      color: (S.teamColors && S.teamColors[0]) || '#e63946',
    },
    away: {
      name: (S.teamNames && S.teamNames[1]) || 'Away',
      color: (S.teamColors && S.teamColors[1]) || '#3b82f6',
    },
  };

  window.openPenalty({
    foulContext: {
      id: penaltyId,
      team,
      defendingTeam: defTeam,
      foulerId: pen.foulerId,
      victimId: pen.victimId,
      foulerNumber: fouler ? fouler.number : null,
      foulerRole: fouler ? fouler.role : null,
      victimNumber: victim ? victim.number : null,
      victimRole: victim ? victim.role : null,
      reason: autoPlay ? 'AI PENALTY' : 'PENALTY',
    },
    shooterTeam,
    keeperTeam,
    hudTeams,
    score: Array.isArray(S.score) ? S.score : [0, 0],
    autoPlay,
    seed: penaltyId,
    // Dip to black over the shootout, then close it and resume the match.
    onDip: (outcome) => {
      const fade = penaltyFadeEl();
      if (!fade) return;
      const title = document.getElementById('penaltyFadeTitle');
      if (title) title.textContent = outcome === 'goal' ? 'GOAL' : outcome === 'saved' ? 'SAVED' : 'MISSED';
      fade.setAttribute('aria-hidden', 'false');
      fade.classList.add('pen-fade-on');
    },
    onFinish: (outcome) => {
      app.penaltyActive = false;
      app.penaltyResolvedId = penaltyId;
      app.penaltyReturn = { id: penaltyId, t: performance.now() };
      input.keys = {};
      input.mouseDown = false;
      input.mousePassDown = false;
      input.tackleQueued = false;
      refreshControlVisibility();
      if (driver) sendNet({ type: 'penalty_result', outcome });
    },
  });
}

function getAnimState(p) {
  let st = playerAnims.get(p.id);
  if (!st) {
    st = {
      stridePhase: (p.slot * 1.3) % (Math.PI * 2),
      runBlend: 0,
      kickTimer: 0,
      kickStrength: 0,
      prevCharging: null,
      diveBlend: 0,
      tackleBlend: 0,
      lungeFxTimer: 0,
      diveDirSign: 1,
    };
    playerAnims.set(p.id, st);
  }
  return st;
}

function updateVisualEffects(S, prevS, a, dt) {
  const safeDt = Math.min(0.05, Math.max(0.001, dt || 0.016));
  cam3d.shake = Math.max(0, cam3d.shake - safeDt * 2.3);

  for (let i = 0; i < 2; i++) {
    const n = netState[i];
    if (n.amp > 0.002) {
      n.t += safeDt;
      n.amp *= Math.exp(-3.0 * safeDt);
      if (n.amp < 0.004) n.amp = 0;
    }
  }

  for (let i = fxParticles.length - 1; i >= 0; i--) {
    const pt = fxParticles[i];
    pt.life += safeDt;
    if (pt.life >= pt.maxLife) {
      fxParticles.splice(i, 1);
      continue;
    }
    pt.vz -= 190 * safeDt;
    pt.x += pt.vx * safeDt;
    pt.y += pt.vy * safeDt;
    pt.z = Math.max(0.5, pt.z + pt.vz * safeDt);
    pt.vx *= Math.exp(-3.2 * safeDt);
    pt.vy *= Math.exp(-3.2 * safeDt);
  }

  if (!S || app.mode !== 'play') {
    ballVis.trail.length = 0;
    ballVis.z = CFG.BALL_R;
    ballVis.vz = 0;
    return;
  }

  // Ball visual elevation, spin rotation & speed trail
  const b = S.ball;
  const prevB = prevS?.ball;
  const canInterpB = prevB && Math.hypot(b.x - prevB.x, b.y - prevB.y) < 160;
  const bx = canInterpB ? lerp(prevB.x, b.x, a) : b.x;
  const by = canInterpB ? lerp(prevB.y, b.y, a) : b.y;
  const bvx = canInterpB ? lerp(prevB.vx, b.vx, a) : b.vx;
  const bvy = canInterpB ? lerp(prevB.vy, b.vy, a) : b.vy;
  const speed = Math.hypot(bvx, bvy);

  if (speed - ballVis.lastSpeed > 180 && speed > 280 && !S.controllerId) {
    const kickPower = clamp((speed - 240) / 850, 0.15, 1);
    ballVis.vz = Math.max(ballVis.vz, lerp(24, 118, kickPower));
    spawnDustBurst(bx, by, 2, Math.round(5 + kickPower * 6), 0.7 + kickPower * 0.6, 'turf', Math.atan2(-bvy, -bvx));
    if (speed > 680) cam3d.shake = Math.max(cam3d.shake, 0.18);
  }
  if (S.phase === 'goal' && ballVis.lastPhase !== 'goal') {
    const goalIdx = bx < CX ? 0 : 1;
    triggerNetRipple(goalIdx, by, clamp(ballVis.z + 8, 12, GOAL_H * 0.75), goalIdx === 0 ? -1 : 1, bvy * 0.002, 1.2);
  }
  ballVis.lastPhase = S.phase;
  ballVis.lastSpeed = speed;

  if (S.controllerId) {
    ballVis.z = lerp(ballVis.z, CFG.BALL_R, 1 - Math.exp(-16 * safeDt));
    ballVis.vz = 0;
  } else {
    ballVis.vz -= 340 * safeDt;
    ballVis.z += ballVis.vz * safeDt;
    if (ballVis.z <= CFG.BALL_R) {
      ballVis.z = CFG.BALL_R;
      if (Math.abs(ballVis.vz) > 22) {
        ballVis.vz = -ballVis.vz * 0.45;
        spawnDustBurst(bx, by, 1, 3, 0.4, 'dust');
      } else {
        ballVis.vz = 0;
      }
    }
    if (ballVis.z > GOAL_H * 0.85) {
      ballVis.z = GOAL_H * 0.85;
      ballVis.vz = Math.min(0, ballVis.vz);
    }
  }
  ballVis.rot += (speed * 0.025 + Math.abs(b.spin || 0) * 6) * safeDt;

  if (speed > 260) {
    ballVis.trail.push({ x: bx, y: by, z: ballVis.z, speed });
    if (ballVis.trail.length > 14) ballVis.trail.shift();
  } else if (ballVis.trail.length > 0) {
    ballVis.trail.shift();
  }

  // Deterministic per-player articulated animation states
  for (let i = 0; i < S.players.length; i++) {
    const p = S.players[i];
    const anim = getAnimState(p);
    const pSpeed = Math.hypot(p.vx, p.vy);

    if (pSpeed > 8 && !p.lungeKind) {
      anim.stridePhase += (pSpeed / 25) * safeDt * Math.PI;
    }
    const targetRun = p.lungeKind ? 0 : clamp(pSpeed / 120, 0, 1);
    anim.runBlend = lerp(anim.runBlend, targetRun, 1 - Math.exp(-12 * safeDt));

    if (anim.prevCharging && !p.charging) {
      anim.kickTimer = 0.34;
      anim.kickStrength = anim.prevCharging === 'shot' ? 1 : 0.72;
      spawnDustBurst(p.x, p.y, 1.5, 5, 0.65, 'turf', p.dir + Math.PI);
    }
    anim.prevCharging = p.charging || null;
    if (anim.kickTimer > 0) {
      anim.kickTimer = Math.max(0, anim.kickTimer - safeDt);
    }

    const isDive = p.lungeKind === 'dive';
    const isTackle = p.lungeKind === 'tackle';
    anim.diveBlend = lerp(anim.diveBlend, isDive ? 1 : 0, 1 - Math.exp(-(isDive ? 16 : 9) * safeDt));
    anim.tackleBlend = lerp(anim.tackleBlend, isTackle ? 1 : 0, 1 - Math.exp(-(isTackle ? 18 : 10) * safeDt));

    if (isDive && pSpeed > 15) {
      const fx = Math.cos(p.dir), fy = Math.sin(p.dir);
      const cross = fx * p.vy - fy * p.vx;
      anim.diveDirSign = cross >= 0 ? 1 : -1;
    }
    if (p.lungeKind) {
      anim.lungeFxTimer -= safeDt;
      if (anim.lungeFxTimer <= 0) {
        anim.lungeFxTimer = 0.065;
        spawnDustBurst(p.x, p.y, 1.2, 2, 0.55, 'turf', Math.atan2(-p.vy, -p.vx));
      }
    } else {
      anim.lungeFxTimer = 0;
    }
  }
}

// ---------- 3D Projection Drawing Primitives ----------
function poly3(points, fill, stroke = null, lineW = 1) {
  const s = [];
  for (let i = 0; i < points.length; i++) {
    const p = project(points[i].x, points[i].y, points[i].z ?? 0);
    if (!p) return null;
    s.push(p);
  }
  ctx.beginPath();
  ctx.moveTo(s[0].x, s[0].y);
  for (let i = 1; i < s.length; i++) ctx.lineTo(s[i].x, s[i].y);
  ctx.closePath();
  if (fill) {
    ctx.fillStyle = fill;
    ctx.fill();
  }
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = lineW;
    ctx.stroke();
  }
  return s;
}

function polyShaded3(points, lightCol, darkCol) {
  const s = [];
  let minX = Infinity, maxX = -Infinity;
  for (let i = 0; i < points.length; i++) {
    const p = project(points[i].x, points[i].y, points[i].z ?? 0);
    if (!p) return null;
    s.push(p);
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
  }
  const grad = ctx.createLinearGradient(minX, 0, Math.max(minX + 1, maxX), 0);
  grad.addColorStop(0, lightCol);
  grad.addColorStop(1, darkCol);
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.moveTo(s[0].x, s[0].y);
  for (let i = 1; i < s.length; i++) ctx.lineTo(s[i].x, s[i].y);
  ctx.closePath();
  ctx.fill();
  return s;
}

function line3(a, b, color, width = 1.5, cap = 'butt') {
  const p1 = project(a.x, a.y, a.z ?? 0);
  const p2 = project(b.x, b.y, b.z ?? 0);
  if (!p1 || !p2) return;
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.lineCap = cap;
  ctx.beginPath();
  ctx.moveTo(p1.x, p1.y);
  ctx.lineTo(p2.x, p2.y);
  ctx.stroke();
}

function capsule3(a, b, widthWorld, color) {
  const p1 = project(a.x, a.y, a.z ?? 0);
  const p2 = project(b.x, b.y, b.z ?? 0);
  if (!p1 || !p2) return null;
  ctx.strokeStyle = color;
  ctx.lineCap = 'round';
  ctx.lineWidth = Math.max(1.2, widthWorld * ((p1.s + p2.s) * 0.5));
  ctx.beginPath();
  ctx.moveTo(p1.x, p1.y);
  ctx.lineTo(p2.x, p2.y);
  ctx.stroke();
  ctx.lineCap = 'butt';
  return { p1, p2 };
}

function disc3(p, rWorld, color, stroke = null, strokeW = 1) {
  const s = project(p.x, p.y, p.z ?? 0);
  if (!s) return null;
  const r = Math.max(1.1, rWorld * s.s);
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(s.x, s.y, r, 0, Math.PI * 2);
  ctx.fill();
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = strokeW;
    ctx.stroke();
  }
  return s;
}

function groundRing3(cx, cy, r, color, widthPx = 2, segs = 28) {
  ctx.strokeStyle = color;
  ctx.lineWidth = widthPx;
  ctx.beginPath();
  let started = false;
  for (let i = 0; i <= segs; i++) {
    const ang = (i / segs) * Math.PI * 2;
    const p = project(cx + Math.cos(ang) * r, cy + Math.sin(ang) * r, 0.25);
    if (!p) { started = false; continue; }
    if (!started) { ctx.moveTo(p.x, p.y); started = true; } else ctx.lineTo(p.x, p.y);
  }
  ctx.stroke();
}

function groundArc3(cx, cy, r, a0, a1, color, widthPx = 2, segs = 24) {
  ctx.strokeStyle = color;
  ctx.lineWidth = widthPx;
  ctx.beginPath();
  let started = false;
  for (let i = 0; i <= segs; i++) {
    const ang = lerp(a0, a1, i / segs);
    const p = project(cx + Math.cos(ang) * r, cy + Math.sin(ang) * r, 0.25);
    if (!p) { started = false; continue; }
    if (!started) { ctx.moveTo(p.x, p.y); started = true; } else ctx.lineTo(p.x, p.y);
  }
  ctx.stroke();
}

function groundEllipse3(cx, cy, rx, ry, color) {
  const s = project(cx, cy, 0.15);
  if (!s) return;
  const pxRight = project(cx + rx, cy, 0.15);
  const pxDown = project(cx, cy + ry, 0.15);
  const rScreenX = pxRight ? Math.hypot(pxRight.x - s.x, pxRight.y - s.y) : rx * s.s;
  const rScreenY = pxDown ? Math.hypot(pxDown.x - s.x, pxDown.y - s.y) : ry * s.s * 0.55;
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.ellipse(s.x, s.y, Math.max(1.5, rScreenX), Math.max(1, rScreenY), 0, 0, Math.PI * 2);
  ctx.fill();
}

function groundDisc3(cx, cy, rWorld, color) {
  groundEllipse3(cx, cy, rWorld, rWorld, color);
}

// ---------- Stadium, Floodlights & 3D Pitch ----------
function drawStadiumBackdrop() {
  const W = cam3d.w, H = cam3d.h;
  const bg = ctx.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, '#070b11');
  bg.addColorStop(0.45, '#0a0f16');
  bg.addColorStop(1, '#0d1520');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  // Subtle floodlight sky blooms at the 4 stadium corners
  const towers = [
    { x: CFG.FX0 - 80, y: CFG.FY0 - 95, z: 165 },
    { x: CFG.FX1 + 80, y: CFG.FY0 - 95, z: 165 },
    { x: CFG.FX0 - 80, y: CFG.FY1 + 95, z: 165 },
    { x: CFG.FX1 + 80, y: CFG.FY1 + 95, z: 165 },
  ];
  for (const t of towers) {
    const p = project(t.x, t.y, t.z);
    if (!p) continue;
    const rad = Math.max(40, 175 * p.s);
    const g = ctx.createRadialGradient(p.x, p.y, 2, p.x, p.y, rad);
    g.addColorStop(0, 'rgba(226, 240, 255, 0.22)');
    g.addColorStop(0.3, 'rgba(148, 197, 255, 0.08)');
    g.addColorStop(1, 'rgba(10, 15, 22, 0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(p.x, p.y, rad, 0, Math.PI * 2);
    ctx.fill();
  }

  // Far stepped stadium stand
  const standL = CFG.FX0 - 130, standR = CFG.FX1 + 130;
  poly3([
    { x: standL, y: CFG.FY0 - 46, z: 0 },
    { x: standR, y: CFG.FY0 - 46, z: 0 },
    { x: standR, y: CFG.FY0 - 138, z: 66 },
    { x: standL, y: CFG.FY0 - 138, z: 66 },
  ], '#0b131f');
  for (let tier = 0; tier < 5; tier++) {
    const y0 = CFG.FY0 - 50 - tier * 17;
    const y1 = y0 - 12;
    const z0 = 4 + tier * 12;
    const z1 = z0 + 9;
    poly3([
      { x: standL, y: y0, z: z0 },
      { x: standR, y: y0, z: z0 },
      { x: standR, y: y1, z: z1 },
      { x: standL, y: y1, z: z1 },
    ], tier % 2 === 0 ? '#0f1b2b' : '#122236');
  }

  // End stands behind goals
  for (const side of [-1, 1]) {
    const x0 = side === -1 ? CFG.FX0 - 52 : CFG.FX1 + 52;
    const x1 = side === -1 ? CFG.FX0 - 134 : CFG.FX1 + 134;
    poly3([
      { x: x0, y: CFG.FY0 - 45, z: 0 },
      { x: x0, y: CFG.FY1 + 45, z: 0 },
      { x: x1, y: CFG.FY1 + 45, z: 58 },
      { x: x1, y: CFG.FY0 - 45, z: 58 },
    ], '#0b1421');
  }

  // Crowd dots
  for (let i = 0; i < CROWD_DOTS.length; i++) {
    const d = CROWD_DOTS[i];
    const p = project(d.x, d.y, d.z);
    if (!p) continue;
    const r = Math.max(1, 1.9 * p.s);
    ctx.globalAlpha = 0.45;
    ctx.fillStyle = d.c > 0.86 ? '#facc15' : d.c > 0.66 ? '#3b82f6' : d.c > 0.48 ? '#e63946' : '#3d5570';
    ctx.beginPath();
    ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
}

function drawPitchSurface3D() {
  // Dark outer turf apron
  poly3([
    { x: CFG.FX0 - 42, y: CFG.FY0 - 30, z: 0 },
    { x: CFG.FX1 + 42, y: CFG.FY0 - 30, z: 0 },
    { x: CFG.FX1 + 42, y: CFG.FY1 + 30, z: 0 },
    { x: CFG.FX0 - 42, y: CFG.FY1 + 30, z: 0 },
  ], '#132f1e', 'rgba(255,255,255,0.08)', 1.5);

  // Alternating mowing stripes (14 crisp bands across pitch length)
  const stripes = 14;
  const sw = FW / stripes;
  for (let i = 0; i < stripes; i++) {
    const x0 = CFG.FX0 + i * sw;
    const x1 = x0 + sw + 0.4;
    poly3([
      { x: x0, y: CFG.FY0, z: 0.02 },
      { x: x1, y: CFG.FY0, z: 0.02 },
      { x: x1, y: CFG.FY1, z: 0.02 },
      { x: x0, y: CFG.FY1, z: 0.02 },
    ], i % 2 ? '#1e5b32' : '#246a3b');
  }

  // Subtle radial floodlight falloff over center turf so kits pop cleanly
  const centerProj = project(CX, CY, 0);
  const edgeProj = project(CFG.FX1, CY, 0);
  if (centerProj) {
    const rad = edgeProj ? Math.max(120, Math.hypot(edgeProj.x - centerProj.x, edgeProj.y - centerProj.y) * 1.2) : cam3d.w * 0.55;
    const g = ctx.createRadialGradient(centerProj.x, centerProj.y, rad * 0.12, centerProj.x, centerProj.y, rad);
    g.addColorStop(0, 'rgba(255, 255, 255, 0.055)');
    g.addColorStop(0.65, 'rgba(15, 23, 42, 0.03)');
    g.addColorStop(1, 'rgba(6, 10, 18, 0.28)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(centerProj.x, centerProj.y, rad, 0, Math.PI * 2);
    ctx.fill();
  }

  // Crisp chalk markings
  const chalk = 'rgba(248, 250, 252, 0.84)';
  const chalkSoft = 'rgba(248, 250, 252, 0.72)';
  const lineW = clamp((project(CX, CY, 0)?.s || 1) * 1.85, 1.3, 2.8);

  // Touchlines & goal lines
  line3({ x: CFG.FX0, y: CFG.FY0, z: 0.1 }, { x: CFG.FX1, y: CFG.FY0, z: 0.1 }, chalk, lineW);
  line3({ x: CFG.FX1, y: CFG.FY0, z: 0.1 }, { x: CFG.FX1, y: CFG.FY1, z: 0.1 }, chalk, lineW);
  line3({ x: CFG.FX1, y: CFG.FY1, z: 0.1 }, { x: CFG.FX0, y: CFG.FY1, z: 0.1 }, chalk, lineW);
  line3({ x: CFG.FX0, y: CFG.FY1, z: 0.1 }, { x: CFG.FX0, y: CFG.FY0, z: 0.1 }, chalk, lineW);

  // Halfway line, center circle & spot
  line3({ x: CX, y: CFG.FY0, z: 0.1 }, { x: CX, y: CFG.FY1, z: 0.1 }, chalkSoft, lineW);
  groundRing3(CX, CY, CFG.CENTER_R, chalkSoft, lineW, 36);
  groundDisc3(CX, CY, 3.4, chalk);

  // Corner arcs
  const cr = 18;
  groundArc3(CFG.FX0, CFG.FY0, cr, 0, Math.PI / 2, chalkSoft, lineW, 8);
  groundArc3(CFG.FX0, CFG.FY1, cr, -Math.PI / 2, 0, chalkSoft, lineW, 8);
  groundArc3(CFG.FX1, CFG.FY0, cr, Math.PI / 2, Math.PI, chalkSoft, lineW, 8);
  groundArc3(CFG.FX1, CFG.FY1, cr, Math.PI, Math.PI * 1.5, chalkSoft, lineW, 8);

  // Penalty boxes, 6-yard boxes, penalty spots & D arcs
  const dAng = Math.acos((CFG.BOX_DEPTH - CFG.PEN_SPOT) / CFG.CENTER_R);
  for (const left of [true, false]) {
    const gx = left ? CFG.FX0 : CFG.FX1;
    const s = left ? 1 : -1;
    const bx0 = left ? gx : gx - CFG.BOX_DEPTH;
    const bx1 = left ? gx + CFG.BOX_DEPTH : gx;
    const ax0 = left ? gx : gx - CFG.AREA_DEPTH;
    const ax1 = left ? gx + CFG.AREA_DEPTH : gx;

    line3({ x: bx0, y: CY - CFG.BOX_HALF, z: 0.1 }, { x: bx1, y: CY - CFG.BOX_HALF, z: 0.1 }, chalkSoft, lineW);
    line3({ x: bx1, y: CY - CFG.BOX_HALF, z: 0.1 }, { x: bx1, y: CY + CFG.BOX_HALF, z: 0.1 }, chalkSoft, lineW);
    line3({ x: bx0, y: CY + CFG.BOX_HALF, z: 0.1 }, { x: bx1, y: CY + CFG.BOX_HALF, z: 0.1 }, chalkSoft, lineW);
    line3({ x: bx0, y: CY - CFG.BOX_HALF, z: 0.1 }, { x: bx0, y: CY + CFG.BOX_HALF, z: 0.1 }, chalkSoft, lineW);

    line3({ x: ax0, y: CY - CFG.AREA_HALF, z: 0.1 }, { x: ax1, y: CY - CFG.AREA_HALF, z: 0.1 }, chalkSoft, lineW);
    line3({ x: ax1, y: CY - CFG.AREA_HALF, z: 0.1 }, { x: ax1, y: CY + CFG.AREA_HALF, z: 0.1 }, chalkSoft, lineW);
    line3({ x: ax0, y: CY + CFG.AREA_HALF, z: 0.1 }, { x: ax1, y: CY + CFG.AREA_HALF, z: 0.1 }, chalkSoft, lineW);
    line3({ x: ax0, y: CY - CFG.AREA_HALF, z: 0.1 }, { x: ax0, y: CY + CFG.AREA_HALF, z: 0.1 }, chalkSoft, lineW);

    groundDisc3(gx + s * CFG.PEN_SPOT, CY, 3.1, chalk);
    groundArc3(
      gx + s * CFG.PEN_SPOT,
      CY,
      CFG.CENTER_R,
      left ? -dAng : Math.PI - dAng,
      left ? dAng : Math.PI + dAng,
      chalkSoft,
      lineW,
      16
    );
  }
}

function pushAdBoardDrawables(queue, S) {
  const colors = ['#1d6fe8', '#10b981', '#e63946', '#f59e0b', '#38bdf8'];
  const boardH = 14;
  // Far touchline LED boards
  const segCount = 10;
  const segW = (FW + 40) / segCount;
  const yFar = CFG.FY0 - 26;
  for (let i = 0; i < segCount; i++) {
    const x0 = CFG.FX0 - 20 + i * segW;
    const x1 = x0 + segW - 2;
    const col = colors[i % colors.length];
    const center = { x: (x0 + x1) * 0.5, y: yFar, z: boardH * 0.5 };
    const cp = project(center.x, center.y, center.z);
    if (!cp) continue;
    queue.push({
      zc: cp.zc,
      draw: () => {
        poly3([
          { x: x0, y: yFar, z: 0 },
          { x: x1, y: yFar, z: 0 },
          { x: x1, y: yFar, z: boardH },
          { x: x0, y: yFar, z: boardH },
        ], '#0f1d2e', 'rgba(255,255,255,0.12)', 1);
        line3({ x: x0 + 6, y: yFar + 0.5, z: boardH * 0.52 }, { x: x1 - 6, y: yFar + 0.5, z: boardH * 0.52 }, col, Math.max(1.4, 2.2 * cp.s));
      },
    });
  }

  // Left and right endline boards outside goal mouths
  const endSegments = [
    [CFG.FY0 - 20, CY - CFG.GOAL_HALF - 26],
    [CY + CFG.GOAL_HALF + 26, CFG.FY1 + 20],
  ];
  for (const side of [0, 1]) {
    const xEnd = side === 0 ? CFG.FX0 - 40 : CFG.FX1 + 40;
    const teamCol = S ? S.teamColors[side] : colors[side];
    for (let sIdx = 0; sIdx < endSegments.length; sIdx++) {
      const [y0, y1] = endSegments[sIdx];
      const cp = project(xEnd, (y0 + y1) * 0.5, boardH * 0.5);
      if (!cp) continue;
      queue.push({
        zc: cp.zc,
        draw: () => {
          poly3([
            { x: xEnd, y: y0, z: 0 },
            { x: xEnd, y: y1, z: 0 },
            { x: xEnd, y: y1, z: boardH },
            { x: xEnd, y: y0, z: boardH },
          ], '#0f1d2e', 'rgba(255,255,255,0.12)', 1);
          line3(
            { x: xEnd, y: y0 + 14, z: boardH * 0.5 },
            { x: xEnd, y: y1 - 14, z: boardH * 0.5 },
            teamCol,
            Math.max(1.4, 2.1 * cp.s)
          );
        },
      });
    }
  }
}

function drawTrajectory(S, p, liveAimAng) {
  const { speed, spin } = kickParams(p);
  const ang = Number.isFinite(liveAimAng) ? liveAimAng : p.aimAng;
  const sim = {
    x: S.ball.x, y: S.ball.y,
    vx: Math.cos(ang) * speed, vy: Math.sin(ang) * speed, spin,
  };
  const isPass = p.charging === 'pass';
  const pts = [{ x: sim.x, y: sim.y }];
  const dots = [];
  for (let i = 0; i < 72; i++) {
    ballPhysicsStep(sim, CFG.DT);
    if (i % 3 === 0) pts.push({ x: sim.x, y: sim.y });
    if (i % 4 === 0) dots.push({ x: sim.x, y: sim.y, alpha: (1 - i / 76) * 0.92 });
    if (sim.vx === 0 && sim.vy === 0) break;
  }

  ctx.save();
  ctx.strokeStyle = isPass ? 'rgba(248,250,252,0.45)' : 'rgba(251,191,36,0.58)';
  ctx.lineWidth = 2.2;
  ctx.setLineDash([6, 5]);
  ctx.beginPath();
  let started = false;
  for (let i = 0; i < pts.length; i++) {
    const sp = project(pts[i].x, pts[i].y, 1.4);
    if (!sp) { started = false; continue; }
    if (!started) { ctx.moveTo(sp.x, sp.y); started = true; } else ctx.lineTo(sp.x, sp.y);
  }
  ctx.stroke();
  ctx.setLineDash([]);

  for (let i = 0; i < dots.length; i++) {
    const d = dots[i];
    const sp = project(d.x, d.y, 1.6);
    if (!sp) continue;
    ctx.fillStyle = isPass ? `rgba(248,250,252,${d.alpha})` : `rgba(251,191,36,${d.alpha})`;
    ctx.beginPath();
    ctx.arc(sp.x, sp.y, Math.max(1.6, 2.3 * sp.s), 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

// ---------- 3D Goalposts, Crossbar & Reactive Net Mesh ----------
function pushGoalDrawables(queue) {
  const halfW = CFG.GOAL_HALF;
  const depth = CFG.GOAL_DEPTH;
  const h = GOAL_H;
  const netStroke = 'rgba(244, 247, 251, 0.24)';

  for (let idx = 0; idx < 2; idx++) {
    const gx = idx === 0 ? CFG.FX0 : CFG.FX1;
    const out = idx === 0 ? -1 : 1;
    const bx = gx + out * depth;
    const n = netState[idx];

    const netVert = (x, y, z) => {
      if (n.amp <= 0.002) return { x, y, z };
      const dy = y - n.hitY;
      const dz = z - n.hitZ;
      const distFactor = Math.exp(-(dy * dy) / (2 * 28 * 28) - (dz * dz) / (2 * 18 * 18));
      const wave = (0.45 + 0.55 * Math.sin(n.t * 16)) * n.amp * distFactor;
      const edgeTaper = clamp(1 - Math.abs(y - CY) / halfW, 0, 1) * clamp(z / 8, 0, 1);
      return {
        x: x + out * wave * 12 * edgeTaper,
        y: y + n.vy * wave * 6 * edgeTaper,
        z: z - wave * 3.5 * edgeTaper,
      };
    };

    // Back net panel (4 x 10 grid for localized wave & sag)
    const backCenter = project(bx, CY, h * 0.5);
    if (backCenter) {
      queue.push({
        zc: backCenter.zc,
        draw: () => {
          const rows = 5, cols = 10;
          const grid = [];
          for (let r = 0; r <= rows; r++) {
            const z = (r / rows) * h;
            const rowPts = [];
            for (let c = 0; c <= cols; c++) {
              const y = lerp(CY - halfW, CY + halfW, c / cols);
              rowPts.push(netVert(bx, y, z));
            }
            grid.push(rowPts);
          }
          // Subtle shadow fill behind back net
          poly3([grid[0][0], grid[0][cols], grid[rows][cols], grid[rows][0]], 'rgba(8, 13, 22, 0.28)');
          for (let r = 0; r <= rows; r++) {
            for (let c = 0; c < cols; c++) {
              line3(grid[r][c], grid[r][c + 1], netStroke, 1);
            }
          }
          for (let c = 0; c <= cols; c++) {
            for (let r = 0; r < rows; r++) {
              line3(grid[r][c], grid[r + 1][c], netStroke, 1);
            }
          }
        },
      });
    }

    // Side net panels (top & bottom Y sides)
    for (const s of [-1, 1]) {
      const sy = CY + s * halfW;
      const sideC = project((gx + bx) * 0.5, sy, h * 0.5);
      if (sideC) {
        queue.push({
          zc: sideC.zc,
          draw: () => {
            poly3([
              { x: gx, y: sy, z: 0 },
              { x: bx, y: sy, z: 0 },
              { x: bx, y: sy, z: h },
              { x: gx, y: sy, z: h },
            ], 'rgba(10, 15, 24, 0.2)');
            for (let r = 0; r <= 5; r++) {
              const z = (r / 5) * h;
              line3({ x: gx, y: sy, z }, netVert(bx, sy, z), netStroke, 1);
            }
            for (let c = 0; c <= 4; c++) {
              const x = lerp(gx, bx, c / 4);
              line3({ x, y: sy, z: 0 }, { x, y: sy, z: h }, netStroke, 1);
            }
            // Side depth rails (top & ground)
            line3({ x: gx, y: sy, z: h }, { x: bx, y: sy, z: h }, 'rgba(226, 232, 240, 0.72)', Math.max(1.5, 2.4 * sideC.s), 'round');
            line3({ x: gx, y: sy, z: 0.4 }, { x: bx, y: sy, z: 0.4 }, 'rgba(203, 213, 225, 0.65)', Math.max(1.5, 2.1 * sideC.s), 'round');
          },
        });
      }
    }

    // Top net roof panel
    const topC = project((gx + bx) * 0.5, CY, h);
    if (topC) {
      queue.push({
        zc: topC.zc,
        draw: () => {
          for (let c = 0; c <= 10; c++) {
            const y = lerp(CY - halfW, CY + halfW, c / 10);
            line3({ x: gx, y, z: h }, netVert(bx, y, h), netStroke, 1);
          }
          for (let r = 1; r <= 3; r++) {
            const x = lerp(gx, bx, r / 3);
            line3({ x, y: CY - halfW, z: h }, { x, y: CY + halfW, z: h }, netStroke, 1);
          }
          // Back crossbar rail
          line3({ x: bx, y: CY - halfW, z: h }, { x: bx, y: CY + halfW, z: h }, 'rgba(226, 232, 240, 0.55)', Math.max(1.2, 2 * topC.s));
        },
      });
    }

    // Front Goalposts & Crossbar
    const postR = CFG.POST_R * 0.85;
    for (const s of [-1, 1]) {
      const py = CY + s * halfW;
      const pMid = project(gx, py, h * 0.5);
      if (pMid) {
        queue.push({
          zc: pMid.zc,
          draw: () => {
            capsule3({ x: gx, y: py, z: 0 }, { x: gx, y: py, z: h }, postR * 2, '#e2e8f0');
            capsule3({ x: gx - out * 0.7, y: py, z: 1 }, { x: gx - out * 0.7, y: py, z: h - 1 }, postR * 0.9, '#ffffff');
          },
        });
      }
    }
    const barMid = project(gx, CY, h);
    if (barMid) {
      queue.push({
        zc: barMid.zc,
        draw: () => {
          capsule3({ x: gx, y: CY - halfW, z: h }, { x: gx, y: CY + halfW, z: h }, postR * 2, '#f8fafc');
        },
      });
    }
  }
}

// ---------- Articulated 3D Player Skeleton & Rig ----------
function buildPlayerRig(S, p, px, py, anim, time) {
  const dir = p.dir || 0;
  const fx = Math.cos(dir), fy = Math.sin(dir);
  const rx = -fy, ry = fx; // lateral right vector

  const run = anim.runBlend;
  const q = anim.stridePhase;
  const dive = anim.diveBlend;
  const tackle = anim.tackleBlend;

  // Kick wind-up & follow-through
  const chargingVal = p.charging ? clamp(p.charge || 0.1, 0.1, 1) : 0;
  const kickWave = anim.kickTimer > 0 ? Math.sin((1 - anim.kickTimer / 0.34) * Math.PI) : 0;
  const kickSwing = clamp(kickWave * anim.kickStrength, 0, 1);

  // Two-bone leg stride helper in (fwd, side, up) local coords
  const Lt = 7.8, Ls = 7.8;
  const hipBaseZ = 15.8 - run * 0.9 * Math.abs(Math.cos(q)) - tackle * 11.0;

  const legKinematics = (phase, sideSign, isRightLeg) => {
    // Idle stance
    let fwd = isRightLeg ? -0.6 : 0.6;
    let footZ = 1.2;
    let kneeFwd = 1.4;
    let kneeZ = hipBaseZ * 0.52;

    // Running stride cycle
    if (run > 0.02) {
      const s = Math.sin(phase);
      const c = Math.cos(phase);
      const runFwd = s * 7.6 * run;
      const lift = Math.max(0, c) * 4.4 * run;
      fwd = lerp(fwd, runFwd, run);
      footZ = lerp(footZ, 1.2 + lift, run);
      kneeFwd = lerp(kneeFwd, runFwd * 0.58 + (c > 0 ? 3.2 * c * run : 0.8 * run), run);
      kneeZ = lerp(kneeZ, hipBaseZ * 0.52 + lift * 0.55, run);
    }

    // Wind-up or kick follow-through (right leg strikes, left leg plants)
    if (chargingVal > 0.02 || kickSwing > 0.02) {
      const act = Math.max(chargingVal, kickSwing);
      if (!isRightLeg) {
        fwd = lerp(fwd, 1.8, act);
        footZ = lerp(footZ, 1.2, act);
        kneeFwd = lerp(kneeFwd, 2.4, act);
      } else {
        const strikeFwd = kickSwing > 0.02 ? lerp(-6.5, 10.5, kickSwing) : -7.5 * chargingVal;
        const strikeZ = kickSwing > 0.02 ? lerp(2.0, 8.2, kickSwing) : 4.2 * chargingVal + 1.2;
        fwd = lerp(fwd, strikeFwd, act);
        footZ = lerp(footZ, strikeZ, act);
        kneeFwd = lerp(kneeFwd, strikeFwd * 0.52 + 2.2, act);
        kneeZ = lerp(kneeZ, hipBaseZ * 0.54 + strikeZ * 0.35, act);
      }
    }

    // Slide tackle pose
    if (tackle > 0.02) {
      if (isRightLeg) {
        fwd = lerp(fwd, 15.2, tackle);
        footZ = lerp(footZ, 2.8, tackle);
        kneeFwd = lerp(kneeFwd, 7.8, tackle);
        kneeZ = lerp(kneeZ, 3.6, tackle);
      } else {
        fwd = lerp(fwd, -3.5, tackle);
        footZ = lerp(footZ, 1.4, tackle);
        kneeFwd = lerp(kneeFwd, 1.8, tackle);
        kneeZ = lerp(kneeZ, 4.5, tackle);
      }
    }

    const side = sideSign * 2.55;
    return {
      hip: { fwd: 0, side, up: hipBaseZ },
      knee: { fwd: kneeFwd, side: side * 1.04, up: kneeZ },
      foot: { fwd, side: side * 1.05, up: footZ },
    };
  };

  const legL = legKinematics(q, -1, false);
  const legR = legKinematics(q + Math.PI, 1, true);

  // Torso lean & upper body
  const leanFwd = (run * 2.8 + chargingVal * 1.8 + kickSwing * 1.6) * (1 - tackle) - tackle * 6.8;
  const idleBob = Math.sin(time * 3.2 + p.slot) * 0.25 * (1 - run);
  const waistZ = hipBaseZ + 2.2;
  const shZ = hipBaseZ + 11.4 - tackle * 2.5 + idleBob;
  const headZ = shZ + 4.9;

  // Arms swing opposite to legs, extend on GK dive
  const armSwing = Math.sin(q) * run * 5.8;
  const armReach = chargingVal * 3.2 + kickSwing * 4.5;
  const isGK = p.role === 'GK';

  let elL = { fwd: leanFwd * 0.6 + armSwing + armReach, side: -4.8, up: shZ - 4.4 };
  let hndL = { fwd: leanFwd * 0.7 + armSwing * 1.45 + armReach * 1.3, side: -5.2, up: shZ - 8.2 };
  let elR = { fwd: leanFwd * 0.6 - armSwing - armReach * 0.7, side: 4.8, up: shZ - 4.4 };
  let hndR = { fwd: leanFwd * 0.7 - armSwing * 1.45 - armReach * 0.9, side: 5.2, up: shZ - 8.2 };

  if (isGK && dive < 0.2 && run < 0.25) {
    // Keeper ready stance: hands up & wide
    elL = { fwd: 2.2, side: -5.6, up: shZ - 2.2 };
    hndL = { fwd: 4.5, side: -6.4, up: shZ + 0.6 };
    elR = { fwd: 2.2, side: 5.6, up: shZ - 2.2 };
    hndR = { fwd: 4.5, side: 6.4, up: shZ + 0.6 };
  }
  if (tackle > 0.02) {
    elL = { fwd: lerp(elL.fwd, -6.5, tackle), side: -5.4, up: lerp(elL.up, 4.5, tackle) };
    hndL = { fwd: lerp(hndL.fwd, -9.2, tackle), side: -6.2, up: lerp(hndL.up, 1.4, tackle) };
    elR = { fwd: lerp(elR.fwd, 1.2, tackle), side: 5.2, up: lerp(elR.up, 8.2, tackle) };
    hndR = { fwd: lerp(hndR.fwd, 4.5, tackle), side: 5.8, up: lerp(hndR.up, 9.5, tackle) };
  }

  // Keeper horizontal/diagonal dive rotation around forward axis
  const diveAirZ = dive > 0.01 ? 8.5 * Math.sin(clamp(dive, 0, 1) * Math.PI * 0.65) : 0;
  const rollAng = dive * anim.diveDirSign * 1.22;
  const cr = Math.cos(rollAng), sr = Math.sin(rollAng);

  if (dive > 0.02) {
    // Extend keeper arms overhead along dive reach
    elL = { fwd: lerp(elL.fwd, 1.8, dive), side: lerp(elL.side, -3.8, dive), up: lerp(elL.up, shZ + 4.8, dive) };
    hndL = { fwd: lerp(hndL.fwd, 2.8, dive), side: lerp(hndL.side, -4.4, dive), up: lerp(hndL.up, shZ + 10.6, dive) };
    elR = { fwd: lerp(elR.fwd, 1.8, dive), side: lerp(elR.side, 3.8, dive), up: lerp(elR.up, shZ + 4.8, dive) };
    hndR = { fwd: lerp(hndR.fwd, 2.8, dive), side: lerp(hndR.side, 4.4, dive), up: lerp(hndR.up, shZ + 10.6, dive) };
  }

  // Transform local (fwd, side, up) -> world 3D (x, y, z) applying keeper roll around center of mass
  const pivotZ = 14.5;
  const toWorld = (loc) => {
    let s = loc.side;
    let u = loc.up;
    if (dive > 0.005) {
      const du = u - pivotZ;
      const rs = s * cr + du * sr;
      const ru = -s * sr + du * cr;
      s = rs;
      u = Math.max(1.2, pivotZ + ru + diveAirZ);
    }
    return {
      x: px + loc.fwd * fx + s * rx,
      y: py + loc.fwd * fy + s * ry,
      z: Math.max(0.8, u),
    };
  };

  return {
    airborne: clamp(dive * 0.9 + tackle * 0.35, 0, 1),
    fwdX: fx,
    fwdY: fy,
    hipL: toWorld(legL.hip),
    kneeL: toWorld(legL.knee),
    footL: toWorld(legL.foot),
    hipR: toWorld(legR.hip),
    kneeR: toWorld(legR.knee),
    footR: toWorld(legR.foot),
    waistL: toWorld({ fwd: leanFwd * 0.35, side: -2.85, up: waistZ }),
    waistR: toWorld({ fwd: leanFwd * 0.35, side: 2.85, up: waistZ }),
    shL: toWorld({ fwd: leanFwd * 0.9, side: -4.2, up: shZ }),
    shR: toWorld({ fwd: leanFwd * 0.9, side: 4.2, up: shZ }),
    chest: toWorld({ fwd: leanFwd, side: 0, up: shZ + 0.6 }),
    pelvis: toWorld({ fwd: 0, side: 0, up: hipBaseZ }),
    head: toWorld({ fwd: leanFwd * 1.15, side: 0, up: headZ }),
    elL: toWorld(elL),
    hndL: toWorld(hndL),
    elR: toWorld(elR),
    hndR: toWorld(hndR),
  };
}

function pushPlayerDrawables(queue, tagQueue, S, p, px, py, anim, time, isMe, isRemoteHuman, isAfkAi, debug, offsideSet) {
  const rig = buildPlayerRig(S, p, px, py, anim, time);
  const centerProj = project(rig.chest.x, rig.chest.y, rig.chest.z);
  if (!centerProj) return;

  const baseCol = playerColor(S, p);
  const kitLight = shadeHex(baseCol, 0.22);
  const kitDark = shadeHex(baseCol, -0.26);
  const kitTrim = shadeHex(baseCol, -0.4);
  const shortsCol = isLightColor(baseCol) ? '#1e293b' : '#0f1c2e';
  const shortsDark = '#09111d';
  const isGK = p.role === 'GK';
  const sockCol = isGK ? '#e2e8f0' : '#f8fafc';
  const skinCol = '#dbb696';
  const alpha = p.stun > 0 ? 0.62 : 1;

  // Grounded contact shadow ellipse (wider/softer when airborne/diving)
  const shRadius = 7.4 + rig.airborne * 4.2;
  const shAlpha = (0.34 - rig.airborne * 0.14).toFixed(2);
  groundEllipse3(px + 1.4, py + 1.6, shRadius, shRadius * 0.85, `rgba(0,0,0,${shAlpha})`);

  // Ground rings on turf (local player, remote human, possession)
  if (isMe) {
    const pulse = 0.68 + Math.sin(time * 4.5) * 0.22;
    groundRing3(px, py, CFG.PLAYER_R + 5.8, `rgba(255, 255, 255, ${pulse})`, 2.2, 28);
    // Subtle directional facing tick
    const dirX = px + Math.cos(p.dir) * (CFG.PLAYER_R + 8.5);
    const dirY = py + Math.sin(p.dir) * (CFG.PLAYER_R + 8.5);
    groundDisc3(dirX, dirY, 2.0, `rgba(255, 255, 255, ${pulse})`);
  } else if (isRemoteHuman) {
    groundRing3(px, py, CFG.PLAYER_R + 5.0, 'rgba(56, 189, 248, 0.72)', 1.8, 24);
  }
  if (S.controllerId === p.id) {
    groundRing3(px, py, CFG.PLAYER_R + 3.0, 'rgba(250, 204, 21, 0.9)', 2.1, 24);
  }

  // Push articulated player rig into Painter's queue with limb-level camera depth sorting
  queue.push({
    zc: centerProj.zc,
    draw: () => {
      ctx.save();
      ctx.globalAlpha = alpha;

      const ptDepth = (pt) => {
        const dx = pt.x - cam3d.effPos.x;
        const dy = pt.y - cam3d.effPos.y;
        const dz = pt.z - cam3d.effPos.z;
        return dx * cam3d.F.x + dy * cam3d.F.y + dz * cam3d.F.z;
      };

      const parts = [];

      // Legs (left & right)
      for (const leg of [
        { hip: rig.hipL, knee: rig.kneeL, foot: rig.footL },
        { hip: rig.hipR, knee: rig.kneeR, foot: rig.footR },
      ]) {
        const zLeg = ptDepth(leg.foot) * 0.45 + ptDepth(leg.knee) * 0.55;
        parts.push({
          zc: zLeg,
          draw: () => {
            capsule3(leg.hip, leg.knee, 2.75, shortsCol);
            capsule3(leg.knee, leg.foot, 1.95, sockCol);
            const bootTip = {
              x: leg.foot.x + rig.fwdX * 2.6,
              y: leg.foot.y + rig.fwdY * 2.6,
              z: Math.max(0.8, leg.foot.z - 0.5),
            };
            capsule3(leg.foot, bootTip, 1.85, '#09111b');
          },
        });
      }

      // Arms (left & right)
      for (const arm of [
        { sh: rig.shL, el: rig.elL, hnd: rig.hndL },
        { sh: rig.shR, el: rig.elR, hnd: rig.hndR },
      ]) {
        const zArm = ptDepth(arm.el) * 0.5 + ptDepth(arm.hnd) * 0.5;
        parts.push({
          zc: zArm,
          draw: () => {
            capsule3(arm.sh, arm.el, 2.05, kitDark);
            capsule3(arm.el, arm.hnd, 1.6, isGK ? kitDark : skinCol);
            if (isGK) {
              disc3(arm.hnd, 1.65, '#f8fafc', '#0f172a', 1);
            } else {
              disc3(arm.hnd, 1.05, skinCol);
            }
          },
        });
      }

      // Torso, shorts, collar, neck, head & shirt number
      parts.push({
        zc: centerProj.zc,
        draw: () => {
          // Shorts
          polyShaded3([rig.waistL, rig.waistR, rig.hipR, rig.hipL], shortsCol, shortsDark);
          // Tapered kit jersey
          polyShaded3([rig.shL, rig.shR, rig.waistR, rig.waistL], kitLight, kitDark);
          // Collar trim
          const collarL = {
            x: lerp(rig.shL.x, rig.chest.x, 0.55),
            y: lerp(rig.shL.y, rig.chest.y, 0.55),
            z: rig.chest.z - 0.6,
          };
          const collarR = {
            x: lerp(rig.shR.x, rig.chest.x, 0.55),
            y: lerp(rig.shR.y, rig.chest.y, 0.55),
            z: rig.chest.z - 0.6,
          };
          capsule3(collarL, collarR, 1.4, kitTrim);
          // Neck & Head
          capsule3(rig.chest, rig.head, 1.6, skinCol);
          const hp = disc3(rig.head, 2.75, skinCol, 'rgba(15,23,42,0.5)', 1);
          if (hp) {
            const hr = Math.max(1.2, 2.75 * hp.s);
            ctx.fillStyle = '#1e293b';
            ctx.beginPath();
            ctx.arc(hp.x, hp.y - hr * 0.25, hr * 0.92, Math.PI * 1.05, Math.PI * 1.95);
            ctx.fill();
          }

          // Shirt number centered on torso
          const midTorso = project(
            lerp(rig.pelvis.x, rig.chest.x, 0.58),
            lerp(rig.pelvis.y, rig.chest.y, 0.58),
            lerp(rig.pelvis.z, rig.chest.z, 0.58)
          );
          if (midTorso) {
            const fontSize = Math.max(7.5, Math.min(18, 6.4 * midTorso.s));
            ctx.font = `800 ${fontSize.toFixed(1)}px Inter, system-ui, sans-serif`;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.lineWidth = Math.max(1.5, fontSize * 0.2);
            ctx.strokeStyle = isLightColor(baseCol) ? 'rgba(248,250,252,0.75)' : 'rgba(15,23,42,0.8)';
            ctx.strokeText(String(p.number), midTorso.x, midTorso.y);
            ctx.fillStyle = isLightColor(baseCol) ? '#0f172a' : '#f8fafc';
            ctx.fillText(String(p.number), midTorso.x, midTorso.y);
          }
        },
      });

      parts.sort((aPart, bPart) => bPart.zc - aPart.zc);
      for (let i = 0; i < parts.length; i++) {
        parts[i].draw();
      }
      ctx.restore();
    },
  });

  // Floating tags/bars anchored strictly above head & below contact shadow (never collide with limbs)
  const headTop = project(rig.head.x, rig.head.y, rig.head.z + 4.8);
  const footGround = project(px, py, 0);
  if (headTop && footGround) {
    tagQueue.push({
      zc: centerProj.zc,
      draw: () => {
        const sc = clamp(headTop.s * 0.9, 0.75, 1.35);
        const topX = headTop.x;
        let topY = headTop.y - 8 * sc;
        const botX = footGround.x;
        const botY = footGround.y + 11 * sc;

        // Charge bar above head (local player or anyone charging)
        if (p.charging) {
          const bw = 38 * sc, bh = 5 * sc;
          ctx.fillStyle = 'rgba(10, 15, 24, 0.85)';
          roundRectPath(topX - bw / 2, topY - bh, bw, bh, 2.5);
          ctx.fill();
          ctx.fillStyle = p.charging === 'pass' ? '#f8fafc' : '#f59e0b';
          const cw = bw * clamp(p.charge || 0, 0.05, 1);
          roundRectPath(topX - bw / 2, topY - bh, cw, bh, 2.5);
          ctx.fill();
          topY -= (bh + 4 * sc);
        }

        // Role badge above head for local & remote human players
        if (isMe) {
          const bw = 40 * sc, bh = 13 * sc;
          ctx.fillStyle = 'rgba(15, 23, 42, 0.84)';
          roundRectPath(topX - bw / 2, topY - bh, bw, bh, 4);
          ctx.fill();
          ctx.strokeStyle = 'rgba(255,255,255,0.25)';
          ctx.lineWidth = 1;
          ctx.stroke();
          ctx.fillStyle = '#f8fafc';
          ctx.font = `700 ${Math.round(9 * sc)}px Inter, system-ui, sans-serif`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(p.role, topX, topY - bh * 0.5);
          topY -= (bh + 3 * sc);
        } else if (isRemoteHuman) {
          const bw = 34 * sc, bh = 11 * sc;
          ctx.fillStyle = 'rgba(15, 23, 42, 0.76)';
          roundRectPath(topX - bw / 2, topY - bh, bw, bh, 3.5);
          ctx.fill();
          ctx.fillStyle = '#7dd3fc';
          ctx.font = `600 ${Math.round(8.5 * sc)}px Inter, system-ui, sans-serif`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(p.role, topX, topY - bh * 0.5);
          topY -= (bh + 3 * sc);
        }

        if (isAfkAi) {
          const bw = 82 * sc, bh = 13 * sc;
          ctx.fillStyle = 'rgba(124, 45, 18, 0.92)';
          roundRectPath(topX - bw / 2, topY - bh, bw, bh, 4);
          ctx.fill();
          ctx.fillStyle = '#ffedd5';
          ctx.font = `700 ${Math.round(8 * sc)}px Inter, system-ui, sans-serif`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText('AFK-AI playing', topX, topY - bh * 0.5);
          topY -= (bh + 3 * sc);
        }

        // Stamina bar cleanly below contact shadow ellipse
        if (isMe) {
          const swMax = 34 * sc, sh = 4.2 * sc;
          ctx.fillStyle = 'rgba(10, 15, 24, 0.78)';
          roundRectPath(botX - swMax / 2, botY, swMax, sh, 2);
          ctx.fill();
          ctx.fillStyle = p.exhausted ? '#ef4444' : '#10b981';
          const sw = swMax * clamp(p.stamina / CFG.STAMINA_MAX, 0, 1);
          if (sw > 0.5) {
            roundRectPath(botX - swMax / 2, botY, sw, sh, 2);
            ctx.fill();
          }
        }

        if (debug) {
          ctx.fillStyle = '#fef08a';
          ctx.font = '10px monospace';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(p.state, topX, topY - 8);
          if (offsideSet && offsideSet.has(p.id)) {
            ctx.fillStyle = '#facc15';
            ctx.fillText('OFF', botX, botY + 12);
          }
          line3({ x: px, y: py, z: 0.3 }, { x: p.anchor.x, y: p.anchor.y, z: 0.3 }, 'rgba(255,255,255,0.35)', 1);
          line3({ x: px, y: py, z: 10 }, { x: px + p.vx * 0.2, y: py + p.vy * 0.2, z: 10 }, '#f472b6', 1.5);
          if (!isMe) {
            ctx.fillStyle = 'rgba(0,0,0,0.55)';
            ctx.fillRect(botX - 12, botY, 24, 3);
            ctx.fillStyle = '#10b981';
            ctx.fillRect(botX - 12, botY, 24 * clamp(p.stamina / CFG.STAMINA_MAX, 0, 1), 3);
          }
        }
      },
    });
  }
}

// ---------- Ball & Particles ----------
function pushBallDrawable(queue, S, prevS, a) {
  const b = S.ball;
  const prevB = prevS?.ball;
  const canInterp = prevB && Math.hypot(b.x - prevB.x, b.y - prevB.y) < 160;
  const x = canInterp ? lerp(prevB.x, b.x, a) : b.x;
  const y = canInterp ? lerp(prevB.y, b.y, a) : b.y;
  const z = ballVis.z;

  // Ground shadow on turf (scales & softens with visual height)
  const heightLift = Math.max(0, z - CFG.BALL_R);
  const shScale = 1 + heightLift * 0.035;
  const shAlpha = clamp(0.38 - heightLift * 0.008, 0.14, 0.38);
  groundEllipse3(x + 1.2, y + 1.4, CFG.BALL_R * shScale, CFG.BALL_R * shScale * 0.82, `rgba(0,0,0,${shAlpha.toFixed(2)})`);

  // Trail nodes in 3D queue
  for (let i = 0; i < ballVis.trail.length; i++) {
    const tr = ballVis.trail[i];
    const tp = project(tr.x, tr.y, tr.z);
    if (!tp) continue;
    const ratio = (i + 1) / ballVis.trail.length;
    const rPx = Math.max(1.2, CFG.BALL_R * tp.s * 0.68 * ratio);
    const col = Math.abs(b.spin || 0) > 0.2 ? 'rgba(251, 191, 36,' : 'rgba(248, 250, 252,';
    queue.push({
      zc: tp.zc + 0.5,
      draw: () => {
        ctx.fillStyle = `${col}${(ratio * 0.32).toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(tp.x, tp.y, rPx, 0, Math.PI * 2);
        ctx.fill();
      },
    });
  }

  const p = project(x, y, z);
  if (!p) return;
  queue.push({
    zc: p.zc,
    draw: () => {
      const r = Math.max(2.6, CFG.BALL_R * p.s);
      const grad = ctx.createRadialGradient(p.x - r * 0.32, p.y - r * 0.36, r * 0.12, p.x, p.y, r);
      grad.addColorStop(0, '#ffffff');
      grad.addColorStop(0.7, '#e2e8f0');
      grad.addColorStop(1, '#94a3b8');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      ctx.fill();

      // Rotating pentagon/seam motif driven by ball speed & spin
      const ang = ballVis.rot;
      const ox = Math.cos(ang) * r * 0.32;
      const oy = Math.sin(ang) * r * 0.32;
      ctx.fillStyle = 'rgba(15, 23, 42, 0.78)';
      ctx.beginPath();
      ctx.arc(p.x + ox, p.y + oy, r * 0.3, 0, Math.PI * 2);
      ctx.fill();

      ctx.strokeStyle = 'rgba(15, 23, 42, 0.85)';
      ctx.lineWidth = Math.max(1, r * 0.16);
      ctx.beginPath();
      ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      ctx.stroke();
    },
  });
}

function pushParticleDrawables(queue) {
  for (let i = 0; i < fxParticles.length; i++) {
    const pt = fxParticles[i];
    const sp = project(pt.x, pt.y, pt.z);
    if (!sp) continue;
    const alpha = clamp(1 - pt.life / pt.maxLife, 0, 1);
    const rPx = Math.max(1.2, pt.r * sp.s * (0.7 + 0.5 * (pt.life / pt.maxLife)));
    const col = pt.kind === 'turf'
      ? `rgba(46, 139, 87, ${(alpha * 0.75).toFixed(2)})`
      : pt.kind === 'spark'
        ? `rgba(253, 224, 71, ${(alpha * 0.92).toFixed(2)})`
        : `rgba(226, 232, 240, ${(alpha * 0.55).toFixed(2)})`;
    queue.push({
      zc: sp.zc,
      draw: () => {
        ctx.fillStyle = col;
        ctx.beginPath();
        ctx.arc(sp.x, sp.y, rPx, 0, Math.PI * 2);
        ctx.fill();
      },
    });
  }
}

function drawVignette() {
  const W = cam3d.w, H = cam3d.h;
  const g = ctx.createRadialGradient(W * 0.5, H * 0.52, Math.min(W, H) * 0.34, W * 0.5, H * 0.52, Math.max(W, H) * 0.78);
  g.addColorStop(0, 'rgba(0,0,0,0)');
  g.addColorStop(1, 'rgba(5, 8, 14, 0.54)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);
}

// ---------- Crisp Screen-Space HUD & Reticle ----------
function drawHUD(S, debug) {
  const bx = CX - 190, by = 10, bw = 380, bh = 36;
  ctx.fillStyle = 'rgba(13, 19, 30, 0.9)';
  roundRectPath(bx, by, bw, bh, 8);
  ctx.fill();
  ctx.strokeStyle = 'rgba(255,255,255,0.12)';
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.fillStyle = S.teamColors[0];
  roundRectPath(bx + 4, by + 5, 4, bh - 10, 2);
  ctx.fill();
  ctx.fillStyle = S.teamColors[1];
  roundRectPath(bx + 266, by + 5, 4, bh - 10, 2);
  ctx.fill();

  ctx.fillStyle = 'rgba(255,255,255,0.08)';
  roundRectPath(bx + 106, by + 4, 62, bh - 8, 6);
  ctx.fill();

  ctx.fillStyle = '#10b981';
  roundRectPath(bx + 278, by + 4, 96, bh - 8, 6);
  ctx.fill();

  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = '700 12.5px Inter, system-ui, sans-serif';
  ctx.fillStyle = '#f8fafc';
  ctx.fillText(S.teamNames[0].toUpperCase(), bx + 56, by + bh / 2 + 0.5, 86);
  ctx.fillText(S.teamNames[1].toUpperCase(), bx + 218, by + bh / 2 + 0.5, 86);

  ctx.font = '800 17px Inter, system-ui, sans-serif';
  ctx.fillText(`${S.score[0]}  –  ${S.score[1]}`, bx + 137, by + bh / 2 + 0.5);

  const halfLen = S.halfLength > 0 ? S.halfLength : 180;
  const halfProgress = clamp(S.clock / halfLen, 0, 1);
  const displaySec = ((S.half - 1) + halfProgress) * 45 * 60;
  ctx.fillStyle = '#052e1e';
  ctx.font = '700 13px Inter, system-ui, sans-serif';
  ctx.fillText(`${fmtClock(displaySec)}  ${S.half === 1 ? '1H' : '2H'}`, bx + 326, by + bh / 2 + 0.5);

  const showKeyHints = !view.isMobile && !touchInput.active;

  // Camera & Auto-Dip toggle pills (top-left, clear of scoreboard & top-right #hudActions)
  const camRect = { x: 16, y: 12, w: 126, h: 28 };
  const dipRect = { x: 148, y: 12, w: 108, h: 28 };
  cam3d.hudCamRect = camRect;
  cam3d.hudDipRect = dipRect;

  ctx.fillStyle = 'rgba(13, 19, 30, 0.84)';
  roundRectPath(camRect.x, camRect.y, camRect.w, camRect.h, 7);
  ctx.fill();
  ctx.strokeStyle = cam3d.mode === 'chase' ? 'rgba(56, 189, 248, 0.65)' : 'rgba(255,255,255,0.16)';
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.fillStyle = cam3d.mode === 'chase' ? '#7dd3fc' : '#e2e8f0';
  ctx.font = '700 10.5px Inter, system-ui, sans-serif';
  ctx.fillText(`CAM: ${cam3d.mode === 'chase' ? 'CHASE' : 'TACTICAL'}${showKeyHints ? ' [V]' : ''}`, camRect.x + camRect.w / 2, camRect.y + camRect.h / 2 + 0.5);

  ctx.fillStyle = 'rgba(13, 19, 30, 0.84)';
  roundRectPath(dipRect.x, dipRect.y, dipRect.w, dipRect.h, 7);
  ctx.fill();
  ctx.strokeStyle = cam3d.autoDip ? 'rgba(16, 185, 129, 0.55)' : 'rgba(255,255,255,0.14)';
  ctx.stroke();
  ctx.fillStyle = cam3d.autoDip ? '#6ee7b7' : '#94a3b8';
  ctx.fillText(`DIP: ${cam3d.autoDip ? 'ON' : 'OFF'}${showKeyHints ? ' [N]' : ''}`, dipRect.x + dipRect.w / 2, dipRect.y + dipRect.h / 2 + 0.5);

  if (S.messageTimer > 0 && S.message) {
    ctx.globalAlpha = Math.min(1, S.messageTimer * 2);
    ctx.fillStyle = 'rgba(13, 19, 30, 0.9)';
    roundRectPath(CX - 220, CFG.FY0 + 18, 440, 40, 10);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.16)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = '#f8fafc';
    ctx.font = '700 17px Inter, system-ui, sans-serif';
    ctx.fillText(S.message, CX, CFG.FY0 + 38.5);
    ctx.globalAlpha = 1;
  }

  ctx.font = '500 11.5px Inter, system-ui, sans-serif';
  ctx.fillStyle = 'rgba(148, 163, 184, 0.88)';
  const fh = FORMATIONS[S.opts.formations[0]].name, fa = FORMATIONS[S.opts.formations[1]].name;
  const playersInRoom = net.roomState ? net.roomState.clients.length : 1;
  const suffix = touchInput.active ? '' : '   ·   V cam · Esc menu · B debug';
  ctx.fillText(
    `${S.teamNames[0]} (${fh})  vs  ${S.teamNames[1]} (${fa})   ·   Offside ${S.opts.offside ? 'ON' : 'OFF'}   ·   Fouls ${S.opts.fouls ? 'ON' : 'OFF'}   ·   Room ${net.roomId} (${playersInRoom})${suffix}`,
    CX, CFG.FY1 + 36,
  );

  const me = myPlayer(S);
  if (S.restart && me && S.restart.takerId === me.id) {
    ctx.fillStyle = 'rgba(13, 19, 30, 0.82)';
    roundRectPath(CX - 255, CFG.FY1 - 28, 510, 22, 6);
    ctx.fill();
    ctx.fillStyle = '#f8fafc';
    ctx.font = '600 12px Inter, system-ui, sans-serif';
    const prompt = touchInput.active
      ? 'Your restart — aim with joystick, hold & release Shoot or Pass'
      : 'Your restart — aim with mouse, hold & release Space (pass) or Click (shoot)';
    ctx.fillText(prompt, CX, CFG.FY1 - 17);
  } else if (!me && app.mode === 'play') {
    ctx.fillStyle = 'rgba(13, 19, 30, 0.78)';
    roundRectPath(CX - 150, CFG.FY1 - 28, 300, 22, 6);
    ctx.fill();
    ctx.fillStyle = '#93c5fd';
    ctx.font = '600 11.5px Inter, system-ui, sans-serif';
    ctx.fillText('Spectating · Press Esc to claim a role', CX, CFG.FY1 - 17);
  }

  if (debug) {
    ctx.textAlign = 'left';
    ctx.fillStyle = '#fef08a';
    ctx.font = '11px monospace';
    ctx.fillText(`phase:${S.phase}  tick:${S.tick}  ctrl:${S.controllerId || '-'}  cam:${cam3d.mode} dip:${cam3d.dip.toFixed(2)}`, 16, 54);
  }
}

function drawReticle(S) {
  const me = myPlayer(S);
  if (!me) return;
  const dpr = view.dpr || 1;
  if (touchInput.active) {
    const ang = computeLocalAim(me);
    const p = project(me.x + Math.cos(ang) * 34, me.y + Math.sin(ang) * 34, 1.5);
    if (!p) return;
    ctx.strokeStyle = me.charging ? 'rgba(251, 191, 36, 0.92)' : 'rgba(255, 255, 255, 0.65)';
    ctx.lineWidth = 1.8 * dpr;
    ctx.beginPath();
    ctx.arc(p.x, p.y, 6 * dpr, 0, Math.PI * 2);
    ctx.stroke();
    return;
  }

  // Ground target ring on projected turf + crisp un-skewed screen-space reticle
  const m = input.mouse;
  if (m.x >= CFG.FX0 - 40 && m.x <= CFG.FX1 + 40 && m.y >= CFG.FY0 - 40 && m.y <= CFG.FY1 + 40) {
    groundRing3(m.x, m.y, 5.5, me.charging ? 'rgba(251, 191, 36, 0.48)' : 'rgba(255, 255, 255, 0.28)', 1.5, 18);
  }

  if (!input.screenMouse) return;
  const local = clientToLocalPoint(input.screenMouse.x, input.screenMouse.y);
  const rx = local.x * dpr;
  const ry = local.y * dpr;
  const rad = 8 * dpr;
  ctx.save();
  ctx.strokeStyle = me.charging ? 'rgba(251, 191, 36, 0.92)' : 'rgba(255, 255, 255, 0.85)';
  ctx.lineWidth = 1.6 * dpr;
  ctx.beginPath();
  ctx.arc(rx, ry, rad, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(rx - rad - 4 * dpr, ry); ctx.lineTo(rx - rad + 2.5 * dpr, ry);
  ctx.moveTo(rx + rad - 2.5 * dpr, ry); ctx.lineTo(rx + rad + 4 * dpr, ry);
  ctx.moveTo(rx, ry - rad - 4 * dpr); ctx.lineTo(rx, ry - rad + 2.5 * dpr);
  ctx.moveTo(rx, ry + rad - 2.5 * dpr); ctx.lineTo(rx, ry + rad + 4 * dpr);
  ctx.stroke();
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.arc(rx, ry, 1.8 * dpr, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

function render(S, prevS, a, debug) {
  ensurePitchCache();
  ctx.setTransform(1, 0, 0, 1, 0, 0);

  // Apply subtle impact camera shake in basis for this frame
  if (cam3d.shake > 0.005) {
    const mag = cam3d.shake * 5.5;
    setCameraBasis({
      x: (Math.random() - 0.5) * mag,
      y: (Math.random() - 0.5) * mag,
      z: (Math.random() - 0.5) * mag * 0.65,
    });
  } else {
    setCameraBasis();
  }

  // Layer 0: Night stadium sky, stands, floodlights & 3D turf surface
  drawStadiumBackdrop();
  drawPitchSurface3D();
  if (!S) return;

  const time = performance.now() / 1000;
  const me = myPlayer(S);
  const kickState = me ? getLocalKickState(me) : null;
  if (me && kickState) {
    const canSeeTrajectory =
      S.controllerId === me.id ||
      (S.phase === 'restart' && (!S.restart?.takerId || S.restart.takerId === me.id)) ||
      Math.hypot(me.x - S.ball.x, me.y - S.ball.y) <= CFG.PLAYER_R + CFG.BALL_R + CFG.CONTROL_EXTRA + 28;
    if (canSeeTrajectory) {
      drawTrajectory(S, kickState, computeLocalAim(me));
    }
  }

  // Layer 1: Collect all 3D world drawables (ad-boards, goals/net, players, ball, particles)
  const queue = [];
  const tagQueue = [];
  const offsideSet = Array.isArray(S.offsideFlags) ? new Set(S.offsideFlags) : null;
  const afkSlots = new Set((net.roomState?.clients || [])
    .filter((client) => client.afk && client.team !== null && client.slot !== null)
    .map((client) => `${client.team}:${client.slot}`));

  pushAdBoardDrawables(queue, S);
  pushGoalDrawables(queue);

  for (let idx = 0; idx < S.players.length; idx++) {
    const p = S.players[idx];
    const prevP = prevS?.players?.[idx];
    const canInterp = prevP && prevP.id === p.id && Math.hypot(p.x - prevP.x, p.y - prevP.y) < 120;
    const x = canInterp ? lerp(prevP.x, p.x, a) : p.x;
    const y = canInterp ? lerp(prevP.y, p.y, a) : p.y;
    const isMe = p.clientId !== null && p.clientId === net.clientId;
    const isRemoteHuman = p.clientId !== null && p.clientId !== net.clientId;
    const isAfkAi = afkSlots.has(`${p.team}:${p.slot}`);
    const anim = getAnimState(p);
    pushPlayerDrawables(queue, tagQueue, S, p, x, y, anim, time, isMe, isRemoteHuman, isAfkAi, debug, offsideSet);
  }

  pushBallDrawable(queue, S, prevS, a);
  pushParticleDrawables(queue);

  // Camera-space Painter's algorithm sort (farthest zc first -> nearest zc last)
  queue.sort((u, v) => v.zc - u.zc);
  for (let i = 0; i < queue.length; i++) {
    queue[i].draw();
  }

  // Floating player badges & stamina/charge bars (depth-sorted cleanly above limbs)
  tagQueue.sort((u, v) => v.zc - u.zc);
  for (let i = 0; i < tagQueue.length; i++) {
    tagQueue[i].draw();
  }

  // Layer 2: Edge vignette + crisp screen-space reticle & HUD
  drawVignette();
  drawReticle(S);

  ctx.setTransform(view.scale, 0, 0, view.scale, view.ox, view.oy);
  drawHUD(S, debug);
}

/* ===================== 5. MENU, ROOM SYNC & SETTINGS WIRING ===================== */
const formationKeys = Object.keys(FORMATIONS);
const KIT_SWATCHES = ['#e63946', '#3b82f6', '#f8fafc', '#10b981', '#eab308', '#8b5cf6', '#f97316', '#1e293b'];
const menu = {
  formations: ['1-2-1', '2-2'],
  colors: [CFG.COLORS.home, CFG.COLORS.away],
  humanTeam: 0,      // 0 | 1 | 'spectate'
  humanSlot: 4,
  halfMinutes: 3,
};

function bindSegGroup(id, onPick) {
  const el = $(id);
  el.addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    el.querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
    onPick(btn.dataset.value);
  });
}

function setSegValue(id, value) {
  const el = $(id);
  el.querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.value === String(value)));
}

function refreshControlVisibility() {
  const penBusy = !!(app.penaltyActive || app.penaltyPending);
  const showHud = app.mode === 'play' && !app.paused && !app.settingsOpen && !penBusy;
  const showTouch = app.settingsOpen || (app.mode === 'play' && !app.paused && !penBusy && touchInput.active && menu.humanTeam !== 'spectate');
  if (!showHud) $('reactionTray').dataset.open = 'false';
  $('hudActions').classList.toggle('hidden', !showHud);
  $('touchControls').classList.toggle('hidden', !showTouch);
  $('reactionTray').classList.toggle('hidden', !showHud || $('reactionTray').dataset.open !== 'true');
}

function syncSettingsUI() {
  $('optOpacity').value = settings.opacity;
  $('valOpacity').textContent = `${settings.opacity}%`;
  $('optJoySize').value = settings.joySize;
  $('valJoySize').textContent = `${settings.joySize}%`;
  $('optBtnSize').value = settings.btnSize;
  $('valBtnSize').textContent = `${settings.btnSize}%`;
  $('optMargin').value = settings.margin;
  $('valMargin').textContent = `${settings.margin}px`;
  $('optDeadzone').value = settings.deadzone;
  $('valDeadzone').textContent = `${settings.deadzone}%`;

  setSegValue('optTouchMode', settings.touchMode);
  setSegValue('optJoyMode', settings.joyMode);
  setSegValue('optSprintMode', settings.sprintMode);
  setSegValue('optControlMode', settings.controlMode);
  const help = {
    keyboard: 'WASD move · Mouse aim and shoot · Space pass · E tackle or dive',
    hybrid: 'Hold W to move toward the pointer · Mouse aim and shoot · Space pass · E tackle or dive',
    mouse: 'Hold right-click and move to guide; double-right-click and hold to sprint · Hold left button to charge a shot and move the pointer to aim until release · Click the scroll wheel to pass; scroll to tackle or dive',
  };
  $('controlModeHelp').textContent = help[settings.controlMode] || help.hybrid;
  $('desktopControlSetting').classList.toggle('hidden', view.isMobile);
  $('optExtraBtns').checked = !!settings.extraBtns;
  $('optAutoLandscape').checked = !!settings.autoLandscape;

  const badge = $('deviceBadge');
  const devLabel = view.isMobile ? 'MOBILE' : 'DESKTOP';
  badge.textContent = settings.touchMode === 'auto'
    ? `${devLabel} · AUTO`
    : `${devLabel} · ${settings.touchMode.toUpperCase()}`;
  badge.classList.toggle('you', touchInput.active);
}

function openSettings(returnTo) {
  app.settingsReturnTo = returnTo;
  app.settingsOpen = true;
  if (returnTo === 'play') {
    app.paused = true;
    input.keys = {};
    input.mouseDown = false;
    resetTouchControls();
  }
  $('menu').classList.add('hidden');
  $('pause').classList.add('hidden');
  $('settings').classList.remove('hidden');
  syncSettingsUI();
  refreshControlVisibility();
}

function closeSettings() {
  app.settingsOpen = false;
  $('settings').classList.add('hidden');
  if (app.settingsReturnTo === 'play') {
    app.paused = false;
  } else if (app.settingsReturnTo === 'pause') {
    $('pause').classList.remove('hidden');
  } else {
    $('menu').classList.remove('hidden');
  }
  refreshControlVisibility();
}

function renderFormations(team) {
  const id = team === 0 ? 'homeFormation' : 'awayFormation';
  const el = $(id);
  el.innerHTML = formationKeys
    .map((k) => `<button type="button" class="pill-btn${menu.formations[team] === k ? ' active' : ''}" data-value="${k}" title="${FORMATIONS[k].name}">${k}</button>`)
    .join('');
}

function renderSwatches(team) {
  const row = $(team === 0 ? 'homeColors' : 'awayColors');
  const custom = $(team === 0 ? 'homeColorCustom' : 'awayColorCustom');
  row.querySelectorAll('.swatch-btn').forEach((b) => b.remove());
  for (const hex of KIT_SWATCHES) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'swatch-btn' + (menu.colors[team].toLowerCase() === hex ? ' active' : '');
    btn.style.backgroundColor = hex;
    btn.title = hex;
    btn.dataset.color = hex;
    row.insertBefore(btn, custom);
  }
  custom.value = menu.colors[team];
}

function teamHumanCount(team) {
  if (!net.roomState) return menu.humanTeam === team ? 1 : 0;
  return net.roomState.clients.filter((c) => c.team === team).length;
}

function slotOwner(team, slot) {
  if (!net.roomState) return null;
  return net.roomState.clients.find((c) => c.team === team && c.slot === slot) || null;
}

function refreshTeamCards() {
  for (const t of [0, 1]) {
    const isYou = menu.humanTeam === t;
    const count = teamHumanCount(t);
    $(`teamCard${t}`).classList.toggle('is-you', isYou);
    const badge = $(`teamBadge${t}`);
    if (isYou && count > 1) badge.textContent = `YOU + ${count - 1}`;
    else if (isYou) badge.textContent = 'YOU';
    else if (count > 0) badge.textContent = `${count} PLAYER${count > 1 ? 'S' : ''}`;
    else badge.textContent = 'CPU';
    badge.classList.toggle('you', isYou || count > 0);
  }
}

function renderRolePills(containerId, teamChoice, activeSlot) {
  const el = $(containerId);
  if (teamChoice === 'spectate') {
    el.innerHTML = '<button type="button" class="pill-btn active" disabled>Spectating Match (AI plays all 10 slots)</button>';
    return;
  }
  const fKey = menu.formations[teamChoice];
  el.innerHTML = FORMATIONS[fKey].slots
    .map((s, i) => {
      const owner = slotOwner(teamChoice, i);
      const isMine = owner ? owner.clientId === net.clientId : activeSlot === i;
      const isTaken = !!(owner && owner.clientId !== net.clientId);
      const cls = `pill-btn${isMine ? ' active' : ''}${isTaken ? ' taken' : ''}`;
      const label = `#${SHIRT_NUMBERS[i]} ${s.role}${isTaken ? ' · P' : ''}`;
      return `<button type="button" class="${cls}" data-value="${i}"${isTaken ? ' disabled title="Occupied by another player"' : ''}>${label}</button>`;
    })
    .join('');
}

function refreshRoles() {
  renderRolePills('humanSlot', menu.humanTeam, menu.humanSlot);
  setSegValue('pauseTeam', menu.humanTeam);
  renderRolePills('pauseSlot', menu.humanTeam, menu.humanSlot);
}

function collectSetup() {
  return {
    formations: [...menu.formations],
    teamNames: [
      $('homeName').value.trim() || 'Home',
      $('awayName').value.trim() || 'Away',
    ],
    teamColors: [...menu.colors],
    halfMinutes: menu.halfMinutes,
    offside: $('offside').checked,
    fouls: $('fouls').checked,
  };
}

function pushSetupToServer() {
  if (app.mode !== 'menu') return;
  sendNet({ type: 'update_setup', setup: collectSetup() });
}

function pickBestSlotOnTeam(team) {
  const order = [4, 3, 2, 1, 0];
  if (!slotOwner(team, menu.humanSlot)) return menu.humanSlot;
  for (const s of order) {
    if (!slotOwner(team, s)) return s;
  }
  return null;
}

function requestSlotChange(teamChoice, slotChoice) {
  if (teamChoice === 'spectate') {
    menu.humanTeam = 'spectate';
    sendNet({ type: 'select_slot', team: null, slot: null });
    refreshTeamCards();
    refreshRoles();
    refreshControlVisibility();
    return;
  }
  const targetSlot = slotChoice !== undefined ? slotChoice : pickBestSlotOnTeam(teamChoice);
  if (targetSlot === null) return;
  menu.humanTeam = teamChoice;
  menu.humanSlot = targetSlot;
  sendNet({ type: 'select_slot', team: teamChoice, slot: targetSlot });
  refreshTeamCards();
  refreshRoles();
  refreshControlVisibility();
}

[0, 1].forEach((team) => {
  renderFormations(team);
  renderSwatches(team);

  $(team === 0 ? 'homeFormation' : 'awayFormation').addEventListener('click', (e) => {
    const btn = e.target.closest('.pill-btn');
    if (!btn) return;
    menu.formations[team] = btn.dataset.value;
    renderFormations(team);
    refreshRoles();
    pushSetupToServer();
  });

  $(team === 0 ? 'homeColors' : 'awayColors').addEventListener('click', (e) => {
    const btn = e.target.closest('.swatch-btn');
    if (!btn) return;
    menu.colors[team] = btn.dataset.color;
    renderSwatches(team);
    pushSetupToServer();
  });

  $(team === 0 ? 'homeColorCustom' : 'awayColorCustom').addEventListener('input', (e) => {
    menu.colors[team] = e.target.value;
    renderSwatches(team);
    pushSetupToServer();
  });
});

$('homeName').addEventListener('change', pushSetupToServer);
$('awayName').addEventListener('change', pushSetupToServer);
$('offside').addEventListener('change', pushSetupToServer);
$('fouls').addEventListener('change', pushSetupToServer);

$('humanSlot').addEventListener('click', (e) => {
  const btn = e.target.closest('.pill-btn');
  if (!btn || btn.disabled || menu.humanTeam === 'spectate') return;
  requestSlotChange(menu.humanTeam, +btn.dataset.value);
});

$('pauseSlot').addEventListener('click', (e) => {
  const btn = e.target.closest('.pill-btn');
  if (!btn || btn.disabled || menu.humanTeam === 'spectate') return;
  requestSlotChange(menu.humanTeam, +btn.dataset.value);
});

bindSegGroup('humanTeam', (val) => {
  requestSlotChange(val === 'spectate' ? 'spectate' : +val);
});

bindSegGroup('pauseTeam', (val) => {
  requestSlotChange(val === 'spectate' ? 'spectate' : +val);
});

bindSegGroup('halfLength', (val) => {
  menu.halfMinutes = +val;
  pushSetupToServer();
});

function bindRangeSetting(inputId, valId, key, unit) {
  $(inputId).addEventListener('input', (e) => {
    settings[key] = +e.target.value;
    $(valId).textContent = `${settings[key]}${unit}`;
    applyControlStyles();
    saveSettings();
  });
}

bindRangeSetting('optOpacity', 'valOpacity', 'opacity', '%');
bindRangeSetting('optJoySize', 'valJoySize', 'joySize', '%');
bindRangeSetting('optBtnSize', 'valBtnSize', 'btnSize', '%');
bindRangeSetting('optMargin', 'valMargin', 'margin', 'px');
bindRangeSetting('optDeadzone', 'valDeadzone', 'deadzone', '%');

bindSegGroup('optTouchMode', (val) => {
  settings.touchMode = val;
  saveSettings();
  resize();
  syncSettingsUI();
});
bindSegGroup('optJoyMode', (val) => {
  settings.joyMode = val;
  saveSettings();
});
bindSegGroup('optSprintMode', (val) => {
  settings.sprintMode = val;
  resetTouchControls();
  saveSettings();
});

bindSegGroup('optControlMode', (val) => {
  settings.controlMode = val;
  input.keys = {};
  input.mouseDown = false;
  input.mouseRightDown = false;
  input.mouseSprint = false;
  input.mousePassDown = false;
  input.tackleQueued = false;
  net.lastSentSig = '';
  net.lastActionSig = '';
  saveSettings();
  syncSettingsUI();
});

$('optExtraBtns').addEventListener('change', (e) => {
  settings.extraBtns = e.target.checked;
  applyControlStyles();
  saveSettings();
});

$('optAutoLandscape').addEventListener('change', (e) => {
  settings.autoLandscape = e.target.checked;
  saveSettings();
  resize();
});

$('resetSettingsBtn').addEventListener('click', () => {
  settings = { ...DEFAULT_SETTINGS };
  cam3d.mode = settings.cameraMode;
  cam3d.autoDip = !!settings.autoDip;
  saveSettings();
  applyControlStyles();
  resize();
  syncSettingsUI();
});

$('menuSettingsBtn').addEventListener('click', () => openSettings('menu'));
$('pauseSettingsBtn').addEventListener('click', () => openSettings('pause'));
$('closeSettingsBtn').addEventListener('click', closeSettings);
$('mobilePauseBtn').addEventListener('click', () => setPaused(true));

$('joinRoomBtn').addEventListener('click', () => switchRoom($('roomInput').value));
$('roomInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    switchRoom($('roomInput').value);
  }
});
$('copyRoomBtn').addEventListener('click', async () => {
  const url = new URL(window.location.href);
  url.searchParams.set('room', net.roomId);
  try {
    await navigator.clipboard.writeText(url.toString());
    const btn = $('copyRoomBtn');
    btn.textContent = 'Copied!';
    setTimeout(() => { btn.textContent = 'Copy Link'; }, 1400);
  } catch (_) {
    window.history.replaceState(null, '', url.toString());
  }
});

function showMenuView(forceLegacyMenu = false) {
  app.kickoffFadeShown = false;
  if (app.kickoffFadeTimer) {
    clearTimeout(app.kickoffFadeTimer);
    app.kickoffFadeTimer = null;
  }

  app.S = null;
  net.prevSnap = null;
  net.currSnap = null;
  app.mode = 'menu';
  app.paused = false;
  app.settingsOpen = false;
  resetTouchControls();
  $('pause').classList.add('hidden');
  $('settings').classList.add('hidden');
  $('fulltime').classList.add('hidden');
  if (forceLegacyMenu) {
    ['roomScreen', 'customizerScreen', 'quickJoinScreen', 'lineupScreen'].forEach((id) => {
      $(id)?.classList.add('hidden');
    });
    $('menu').classList.remove('hidden');
  } else {
    $('menu').classList.add('hidden');
  }
  refreshControlVisibility();
}

function showPlayView(snapshot) {
  if (snapshot) applySnapshot(snapshot);
  const wasPlay = app.mode === 'play';
  app.mode = 'play';
  if (!wasPlay) {
    app.paused = false;
    app.settingsOpen = false;
    input.keys = {};
    input.mouseDown = false;
    input.tackleQueued = false;
    resetTouchControls();
    const me = myPlayer(app.S);
    if (me) {
      touchInput.aimAng = me.dir;
      touchInput.hasAim = true;
    }
  }
  ['menu', 'fulltime', 'roomScreen', 'customizerScreen', 'quickJoinScreen', 'lineupScreen'].forEach((id) => {
    $(id)?.classList.add('hidden');
  });
  if (!app.paused && !app.settingsOpen) {
    $('pause').classList.add('hidden');
    $('settings').classList.add('hidden');
  }
  refreshControlVisibility();
}

function showFulltimeView() {
  app.mode = 'fulltime';
  app.paused = false;
  app.settingsOpen = false;
  app.fulltimeFadePendingReveal = false;
  resetPenaltyOverlay(true);
  resetTouchControls();
  refreshControlVisibility();
  const S = app.S;
  if (S) {
    const [h, a] = S.score;
    const [hn, an] = S.teamNames;
    const result = h === a ? 'Draw' : h > a ? `${hn} wins!` : `${an} wins!`;
    $('ftScore').textContent = `${hn.toUpperCase()} ${h} – ${a} ${an.toUpperCase()} · ${result}`;
  }
  $('menu').classList.add('hidden');
  $('pause').classList.add('hidden');
  $('settings').classList.add('hidden');
  $('fulltime').classList.remove('hidden');
  setTimeout(() => hidePenaltyFade(), 650);
}
function startMatch() {
  tryLockLandscape();
  sendNet({ type: 'start_match', setup: collectSetup() });
}

function toMenu() {
  sendNet({ type: 'end_match' });
}

function setPaused(v) {
  app.paused = v;
  $('pause').classList.toggle('hidden', !v);
  input.keys = {};
  input.mouseDown = false;
  resetTouchControls();
  refreshControlVisibility();
  // When playing solo in a room, pausing also pauses the server clock
  if (net.roomState && net.roomState.clients.length <= 1) {
    sendNet({ type: 'set_paused', paused: v });
  }
}

$('startBtn').addEventListener('click', startMatch);
$('resumeBtn').addEventListener('click', () => setPaused(false));
$('quitBtn').addEventListener('click', toMenu);
$('againBtn').addEventListener('click', toMenu);

window.addEventListener('keydown', (e) => {
  if (e.target && e.target.tagName === 'INPUT' && e.target.type !== 'checkbox') return;
  if (app.penaltyActive || app.penaltyPending) return;
  if (e.code === 'Space' || e.code.startsWith('Arrow')) e.preventDefault();
  if (app.settingsOpen && e.code === 'Escape') { closeSettings(); return; }
  const isDesktop = !view.isMobile;
  if (isDesktop && app.mode === 'play' && e.code === 'KeyI' && !e.repeat) {
    if (app.settingsOpen) closeSettings();
    else openSettings(app.paused ? 'pause' : 'play');
    markActivity();
    return;
  }
  if (isDesktop && app.mode === 'play' && e.code === 'KeyP' && !e.repeat) {
    if (app.settingsOpen) {
      closeSettings();
      setPaused(false);
    } else {
      setPaused(!app.paused);
    }
    markActivity();
    return;
  }
  if (isDesktop && app.mode === 'play' && !app.paused && e.code === 'KeyT' && !e.repeat) {
    $('reactionTray').dataset.open = $('reactionTray').dataset.open === 'true' ? 'false' : 'true';
    refreshControlVisibility();
    markActivity();
    return;
  }
  if (isDesktop && app.mode === 'play' && !app.paused && $('reactionTray').dataset.open === 'true' && /^Digit[1-7]$/.test(e.code) && !e.repeat) {
    const reactionButton = $('reactionTray').querySelectorAll('[data-reaction]')[Number(e.code.slice(-1)) - 1];
    if (reactionButton) {
      sendNet({ type: 'reaction', emoji: reactionButton.dataset.reaction });
      $('reactionTray').dataset.open = 'false';
      refreshControlVisibility();
      markActivity();
    }
    return;
  }
  if (app.mode === 'menu') {
    if (e.code === 'KeyQ') {
      menu.formations[0] = formationKeys[(formationKeys.indexOf(menu.formations[0]) + 1) % formationKeys.length];
      renderFormations(0);
      refreshRoles();
      pushSetupToServer();
    }
    return;
  }
  if (app.mode !== 'play') return;
  if (e.code === 'Escape') { setPaused(!app.paused); return; }
  if (e.code === 'KeyB') { app.debug = !app.debug; return; }
  if (e.code === 'KeyV' && !e.repeat) { toggleCameraMode(); markActivity(); return; }
  if (e.code === 'KeyN' && !e.repeat) { toggleAutoDip(); markActivity(); return; }
  if (app.paused) return;
  markActivity();
  if (e.code === 'KeyE' && !e.repeat && (settings.controlMode !== 'mouse' || touchInput.active)) input.tackleQueued = true;
  input.keys[e.code] = true;
});
window.addEventListener('keyup', (e) => {
  if (app.penaltyActive || app.penaltyPending) return;
  input.keys[e.code] = false;
});

/* ===================== 6. WEBSOCKET CONNECTION & RENDER LOOP ===================== */
function updateConnectionBadge() {
  const badge = $('connBadge');
  const startBtn = $('startBtn');
  if (net.connected) {
    const count = net.roomState ? net.roomState.clients.length : 1;
    badge.textContent = `ONLINE · ${count} IN ROOM`;
    badge.classList.add('you');
    badge.classList.remove('offline');
    startBtn.disabled = false;
  } else {
    badge.textContent = 'CONNECTING...';
    badge.classList.remove('you');
    badge.classList.add('offline');
    startBtn.disabled = true;
  }
}

function applySnapshot(snap) {
  if (!snap) return;
  const now = performance.now();
  if (net.currSnap && snap.tick > net.currSnap.tick) {
    const dtMs = now - net.snapTime;
    if (dtMs > 8 && dtMs < 150) {
      net.snapInterval = lerp(net.snapInterval, dtMs, 0.25);
    }
    net.prevSnap = net.currSnap;
  } else if (!net.currSnap || snap.tick <= net.currSnap.tick) {
    net.prevSnap = snap;
  }
  net.currSnap = snap;
  net.snapTime = now;
  app.S = snap;
}

function applyRoomState(rs) {
  if (!rs) return;
  net.roomState = rs;
  net.roomId = rs.roomId || net.roomId;

  if (document.activeElement !== $('roomInput')) {
    $('roomInput').value = net.roomId;
  }

  const s = rs.setup;
  if (s) {
    menu.formations = [...s.formations];
    menu.colors = [...s.teamColors];
    menu.halfMinutes = s.halfMinutes;
    if (document.activeElement !== $('homeName')) $('homeName').value = s.teamNames[0];
    if (document.activeElement !== $('awayName')) $('awayName').value = s.teamNames[1];
    $('offside').checked = !!s.offside;
    $('fouls').checked = !!s.fouls;
    setSegValue('halfLength', s.halfMinutes);
    renderFormations(0);
    renderFormations(1);
    renderSwatches(0);
    renderSwatches(1);
  }

  const meClient = rs.clients.find((c) => c.clientId === net.clientId);
  if (meClient) {
    if (meClient.team === null || meClient.slot === null) {
      menu.humanTeam = 'spectate';
    } else {
      menu.humanTeam = meClient.team;
      menu.humanSlot = meClient.slot;
    }
    setSegValue('humanTeam', menu.humanTeam);
  }

  updateConnectionBadge();
  refreshTeamCards();
  refreshRoles();

  const inCustomizerOrJoin = !['customizerScreen', 'quickJoinScreen', 'lineupScreen'].every(
    (id) => $(id)?.classList.contains('hidden')
  );

  if (rs.mode === 'menu') {
    $('menu').classList.add('hidden');
    if (!$('lineupScreen').classList.contains('hidden')) {
      renderPreMatchLineup();
    }
  } else if (rs.mode === 'play') {
    showPlayView(null);
  } else if (rs.mode === 'fulltime') {
    showFulltimeView();
  }
}

function sendNet(obj) {
  if (!net.ws || net.ws.readyState !== WebSocket.OPEN) return;
  net.ws.send(JSON.stringify(obj));
}

let lastActivitySentAt = 0;
function markActivity() {
  if (app.mode !== 'play') return;
  const now = Date.now();
  if (now - lastActivitySentAt < 400) return;
  lastActivitySentAt = now;
  sendNet({ type: 'activity' });
}

let reactionToastTimer = null;
function showReactionToast(content, emoji = false) {
  const toast = $('reactionToast');
  toast.textContent = content;
  toast.classList.toggle('emoji-toast', emoji);
  toast.classList.remove('hidden');
  toast.style.animation = 'none';
  void toast.offsetWidth;
  toast.style.animation = '';
  clearTimeout(reactionToastTimer);
  reactionToastTimer = setTimeout(() => toast.classList.add('hidden'), 1800);
}

const reactionButtons = [...$('reactionTray').querySelectorAll('[data-reaction]')];
const reactionOpenShortcut = document.createElement('span');
reactionOpenShortcut.className = 'hud-shortcut';
reactionOpenShortcut.setAttribute('aria-hidden', 'true');
reactionOpenShortcut.textContent = 'T';
$('reactionBtn').appendChild(reactionOpenShortcut);
reactionButtons.forEach((button, index) => {
  const emoji = button.textContent;
  const emojiLabel = button.getAttribute('aria-label') || 'Reaction';
  const icon = document.createElement('span');
  icon.className = 'reaction-emoji';
  icon.textContent = emoji;
  const shortcut = document.createElement('span');
  shortcut.className = 'reaction-shortcut';
  shortcut.textContent = String(index + 1);
  button.replaceChildren(icon, shortcut);
  button.title = `${index + 1} · ${emojiLabel}`;
  button.setAttribute('aria-label', `${emojiLabel}, shortcut ${index + 1}`);
});

$('reactionBtn').addEventListener('click', () => {
  if (app.mode !== 'play' || app.paused) return;
  const tray = $('reactionTray');
  tray.dataset.open = tray.dataset.open === 'true' ? 'false' : 'true';
  refreshControlVisibility();
  markActivity();
});
$('reactionTray').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-reaction]');
  if (!btn) return;
  sendNet({ type: 'reaction', emoji: btn.dataset.reaction });
  $('reactionTray').dataset.open = 'false';
  refreshControlVisibility();
  markActivity();
});

document.addEventListener('pointerdown', () => markActivity(), { passive: true });
document.addEventListener('pointermove', (e) => {
  if (e.buttons || e.pointerType !== 'mouse') markActivity();
}, { passive: true });
window.addEventListener('pagehide', () => {
  net.leaving = true;
  if (net.ws && net.ws.readyState === WebSocket.OPEN) {
    try { net.ws.send(JSON.stringify({ type: 'leave' })); } catch (_) {}
    net.ws.close(1000, 'Page closed');
  }
});
window.addEventListener('pageshow', (e) => {
  if (!e.persisted) return;
  net.leaving = false;
  connectRoom(net.roomId);
});

function connectRoom(roomId) {
  if (net.reconnectTimer) {
    clearTimeout(net.reconnectTimer);
    net.reconnectTimer = null;
  }
  if (net.ws) {
    const old = net.ws;
    net.ws = null;
    old.onclose = null;
    old.onerror = null;
    old.onmessage = null;
    try { old.close(); } catch (_) {}
  }

  net.roomId = sanitizeRoomId(roomId);
  net.connected = false;
  net.clientId = null;
  net.roomState = null;
  net.prevSnap = null;
  net.currSnap = null;
  updateConnectionBadge();

  const urlObj = new URL(window.location.href);
  urlObj.searchParams.set('room', net.roomId);
  window.history.replaceState(null, '', urlObj.toString());

  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${proto}//${window.location.host}/ws?room=${encodeURIComponent(net.roomId)}`;
  const ws = new WebSocket(wsUrl);
  net.ws = ws;

  ws.onopen = () => {
    if (net.ws !== ws) return;
    net.connected = true;
    updateConnectionBadge();
  };

  ws.onmessage = (ev) => {
    if (net.ws !== ws) return;
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    switch (msg.type) {
      case 'welcome':
        net.clientId = msg.clientId;
        if (msg.snapshot) applySnapshot(msg.snapshot);
        if (msg.roomState) applyRoomState(msg.roomState);
        if (msg.roomState?.mode === 'play' && msg.snapshot) {
          showPlayView(msg.snapshot);
          syncPenaltyOverlay(app.S);
        }
        break;
      case 'room_state':
        applyRoomState(msg.roomState);
        break;
      case 'match_started':
        resetPenaltyOverlay();
        net.prevSnap = null;
        net.currSnap = null;
        if (msg.snapshot) applySnapshot(msg.snapshot);
        if (msg.roomState) applyRoomState(msg.roomState);
        showPlayView(msg.snapshot);
        syncPenaltyOverlay(app.S);
        triggerKickoffFade();
        break;
      case 'state':
        if (msg.snapshot) applySnapshot(msg.snapshot);  
        if (msg.events) handleSimEvents(msg.events);
        syncPenaltyOverlay(app.S);
        syncMatchPhaseFades(app.S);
        break;
      case 'reaction':
        showReactionToast(msg.emoji, true);
        break;
      case 'player_afk':
        showReactionToast(`${msg.playerName} is idle — AI is playing`);
        break;
      case 'player_active':
        showReactionToast(`${msg.playerName} is back`);
        break;
      case 'player_left':
        showReactionToast(`${msg.playerName} left the match`);
        break;
      case 'slot_rejected':
        refreshRoles();
        break;
    }
  };

  ws.onclose = () => {
    if (net.ws !== ws) return;
    net.connected = false;
    updateConnectionBadge();
    if (net.leaving) return;
    net.reconnectTimer = setTimeout(() => connectRoom(net.roomId), 1500);
  };

  ws.onerror = () => {
    // onclose handles reconnect
  };
}

function switchRoom(newRoomId) {
  const cleaned = sanitizeRoomId(newRoomId);
  $('roomInput').value = cleaned;
  showMenuView();
  connectRoom(cleaned);
}

refreshTeamCards();
refreshRoles();
syncSettingsUI();
refreshControlVisibility();
$('roomInput').value = net.roomId;
connectRoom(net.roomId);

let lastFrameNow = performance.now();

function frame(now) {
  const dt = (now - lastFrameNow) / 1000;
  lastFrameNow = now;

  updateMouseWorld();
  maybeSendInput(now);
  updatePenaltyTransition(now);
  updateMouseWorld();
  maybeSendInput(now);
  updatePenaltyTransition(now);
  updatePhaseFades(now);

  const S = net.currSnap || app.S;
  const a = (S && net.prevSnap && app.mode === 'play' && !app.paused)
    ? clamp((now - net.snapTime) / Math.max(16, net.snapInterval), 0, 1)
    : 1;

  const preloaderEl = $('preloader');
  if (!preloaderEl || preloaderEl.classList.contains('hidden')) {
    if (!app.paused) updateVisualEffects(S, net.prevSnap, a, dt);
    updateCamera(S, net.prevSnap, a, dt);
    render(S, net.prevSnap, a, app.debug);
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

/* ===================== 7. PRELOADER & GLASSMORPHIC TUTORIAL ===================== */
const SKIP_TUTORIAL_KEY = 'football5v5_skip_tutorial_v1';

const DESKTOP_CONTROL_CARDS = [
  {
    badge: 'WASD',
    tone: '',
    title: 'Move Player',
    desc: 'Jog & dribble in 8 directions across the pitch.',
    meta: 'Also curves shots while charging',
    diagram: `
      <svg class="key-diagram" viewBox="0 0 180 44" fill="none">
        <circle cx="42" cy="22" r="10" fill="rgba(16,185,129,0.25)" stroke="#34d399" stroke-width="1.5"/>
        <path d="M56 22 H134" stroke="rgba(248,250,252,0.65)" stroke-width="2" stroke-dasharray="4 3"/>
        <path d="M128 16 L136 22 L128 28" stroke="#34d399" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
      </svg>`,
  },
  {
    badge: 'SHIFT',
    tone: 'accent-emerald',
    title: 'Sprint Burst',
    desc: 'Boost speed to chase loose balls or beat defenders.',
    meta: 'Drains stamina bar under player',
    diagram: `
      <svg class="key-diagram" viewBox="0 0 180 44" fill="none">
        <path d="M24 14 H104 M36 22 H126 M20 30 H96" stroke="#34d399" stroke-width="2" stroke-linecap="round"/>
        <path d="M138 14 L152 22 L138 30" stroke="#6ee7b7" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
      </svg>`,
  },
  {
    badge: 'SPACE',
    tone: 'accent-blue',
    title: 'Pass & Through-Ball',
    desc: 'Hold to power up a pass, then release toward teammates.',
    meta: 'Aim with mouse cursor',
    diagram: `
      <svg class="key-diagram" viewBox="0 0 180 44" fill="none">
        <circle cx="34" cy="28" r="7" fill="#93c5fd"/>
        <path d="M44 26 Q92 10 142 22" stroke="#93c5fd" stroke-width="2" stroke-dasharray="3 3"/>
        <circle cx="148" cy="22" r="7" stroke="#93c5fd" stroke-width="1.8"/>
      </svg>`,
  },
  {
    badge: 'AIM + CLICK',
    tone: 'accent-amber',
    title: 'Shoot & Curve',
    desc: 'Move mouse to aim, hold Left Click to charge power.',
    meta: 'Tap WASD while charging for spin',
    diagram: `
      <svg class="key-diagram" viewBox="0 0 180 44" fill="none">
        <circle cx="32" cy="32" r="6" fill="#fbbf24"/>
        <path d="M38 30 Q92 6 152 16" stroke="#fbbf24" stroke-width="2.2"/>
        <rect x="148" y="8" width="12" height="28" rx="2" stroke="rgba(248,250,252,0.75)" stroke-width="1.5"/>
      </svg>`,
  },
  {
    badge: 'E KEY',
    tone: '',
    title: 'Tackle / GK Dive',
    desc: 'Lunge to win possession or dive across goal as keeper.',
    meta: 'Respects fouls & box rules',
    diagram: `
      <svg class="key-diagram" viewBox="0 0 180 44" fill="none">
        <line x1="28" y1="30" x2="112" y2="18" stroke="#f87171" stroke-width="3" stroke-linecap="round"/>
        <circle cx="132" cy="16" r="6" stroke="#f8fafc" stroke-width="1.6"/>
      </svg>`,
  },
  {
    badge: 'Q / ESC',
    tone: '',
    title: 'Formation & Pause',
    desc: 'Cycle Home formation with Q in setup; press Esc to pause.',
    meta: 'B toggles debug overlay in match',
    diagram: `
      <svg class="key-diagram" viewBox="0 0 180 44" fill="none">
        <circle cx="52" cy="22" r="5" fill="#cbd5e1"/>
        <circle cx="92" cy="12" r="5" fill="#cbd5e1"/>
        <circle cx="92" cy="32" r="5" fill="#cbd5e1"/>
        <circle cx="132" cy="22" r="5" fill="#34d399"/>
      </svg>`,
  },
];

function buildMobileControlCards() {
  return [
    {
      badge: 'JOYSTICK',
      tone: 'accent-emerald',
      title: 'Virtual Stick',
      desc: 'Drag left zone to move & aim; move while charging to curve.',
      meta: `Mode: ${settings.joyMode.toUpperCase()} · Deadzone: ${settings.deadzone}%`,
      diagram: `
        <svg class="key-diagram" viewBox="0 0 180 44" fill="none">
          <circle cx="54" cy="22" r="16" stroke="rgba(255,255,255,0.45)" stroke-width="1.5"/>
          <circle cx="64" cy="16" r="7" fill="rgba(52,211,153,0.45)" stroke="#6ee7b7" stroke-width="1.5"/>
          <path d="M96 22 H148" stroke="rgba(255,255,255,0.35)" stroke-width="1.5" stroke-dasharray="3 3"/>
        </svg>`,
    },
    {
      badge: '⚡ SPRINT',
      tone: 'accent-emerald',
      title: 'Sprint Button',
      desc: 'Boosts player pace when stamina has energy.',
      meta: `Behavior: ${settings.sprintMode.toUpperCase()}`,
      diagram: `
        <svg class="key-diagram" viewBox="0 0 180 44" fill="none">
          <circle cx="90" cy="22" r="15" fill="rgba(16,185,129,0.22)" stroke="#34d399" stroke-width="1.8"/>
          <path d="M93 12 L84 23 H91 L87 32 L98 20 H91 Z" fill="#6ee7b7"/>
        </svg>`,
    },
    {
      badge: '⚽ SHOOT',
      tone: 'accent-amber',
      title: 'Shoot & Drag Aim',
      desc: 'Hold to charge power, drag to aim, release to strike.',
      meta: `Size: ${settings.btnSize}% · Opacity: ${settings.opacity}%`,
      diagram: `
        <svg class="key-diagram" viewBox="0 0 180 44" fill="none">
          <circle cx="72" cy="22" r="15" fill="rgba(245,158,11,0.25)" stroke="#fbbf24" stroke-width="1.8"/>
          <path d="M94 22 H136" stroke="#fbbf24" stroke-width="2" stroke-dasharray="3 2"/>
          <circle cx="142" cy="22" r="5" stroke="#fde68a" stroke-width="1.6"/>
        </svg>`,
    },
    {
      badge: 'PASS',
      tone: 'accent-blue',
      title: 'Pass Button',
      desc: 'Hold & release to pass or drag slightly to aim.',
      meta: settings.extraBtns ? 'Extra buttons: ENABLED' : 'Hidden (enable in Settings)',
      diagram: `
        <svg class="key-diagram" viewBox="0 0 180 44" fill="none">
          <circle cx="90" cy="22" r="14" fill="rgba(59,130,246,0.22)" stroke="#93c5fd" stroke-width="1.8"/>
          <circle cx="90" cy="22" r="5" fill="#bfdbfe"/>
        </svg>`,
    },
    {
      badge: 'TACKLE',
      tone: '',
      title: 'Tackle / Dive',
      desc: 'Tap to slide-tackle opponents or dive as goalkeeper.',
      meta: `Edge spacing: ${settings.margin}px`,
      diagram: `
        <svg class="key-diagram" viewBox="0 0 180 44" fill="none">
          <circle cx="90" cy="22" r="14" fill="rgba(239,68,68,0.2)" stroke="#f87171" stroke-width="1.8"/>
          <path d="M81 27 L99 17" stroke="#fca5a5" stroke-width="2.2" stroke-linecap="round"/>
        </svg>`,
    },
    {
      badge: 'AUTO LANDSCAPE',
      tone: '',
      title: 'Screen & Touch Tuning',
      desc: 'Rotates portrait phones for wider pitch visibility.',
      meta: `Auto Landscape: ${settings.autoLandscape ? 'ON' : 'OFF'}`,
      diagram: `
        <svg class="key-diagram" viewBox="0 0 180 44" fill="none">
          <rect x="64" y="9" width="52" height="26" rx="4" stroke="#34d399" stroke-width="1.6"/>
          <path d="M44 16 A14 14 0 0 1 56 10" stroke="#94a3b8" stroke-width="1.5" stroke-linecap="round"/>
        </svg>`,
    },
  ];
}

function renderTutorialForDevice() {
  const isMobileLike = !!(touchInput.active || view.isMobile);
  const tag = $('tutorialDeviceTag');
  const title = $('tutorialTitle');
  const grid = $('tutorialCards');
  const note = $('tutorialMobileNote');
  const settingsBtn = $('tutorialSettingsBtn');

  if (isMobileLike) {
    tag.textContent = 'MOBILE CONTROLS LAYOUT (Smart Touch HUD)';
    title.textContent = 'TUTORIAL & CONTROLS';
    note.classList.remove('hidden');
    settingsBtn.classList.remove('hidden');
    grid.innerHTML = `
      <div class="tut-card">
        <div class="tut-card-title">MOVEMENT</div>
        <div class="tut-visual">
          <svg viewBox="0 0 90 90" width="68" height="68" aria-hidden="true">
            <circle cx="45" cy="45" r="38" fill="rgba(8,15,26,0.75)" stroke="rgba(34,211,238,0.6)" stroke-width="1.5" stroke-dasharray="12 5"/>
            <circle cx="45" cy="45" r="26" fill="none" stroke="rgba(34,211,238,0.45)" stroke-width="1.5" stroke-dasharray="18 10"/>
            <circle cx="45" cy="45" r="14" fill="rgba(34,211,238,0.75)" stroke="#e0f2fe" stroke-width="1.5"/>
          </svg>
          <span class="tut-sub">DRAG JOYSTICK TO MOVE &amp; DRIBBLE</span>
        </div>
        <span class="tut-sub">TAP SPRINT TO BURST</span>
      </div>
      <div class="tut-card">
        <div class="tut-card-title">SHOOTING &amp; POWER</div>
        <div class="tut-visual">
          <svg viewBox="0 0 110 90" width="96" height="76" aria-hidden="true">
            <circle cx="42" cy="48" r="24" fill="rgba(180,83,9,0.5)" stroke="#fbbf24" stroke-width="2"/>
            <text x="42" y="52" text-anchor="middle" fill="#fef3c7" font-size="9" font-weight="800">SHOOT</text>
            <path d="M74 22 A34 34 0 0 1 82 36" fill="none" stroke="#38bdf8" stroke-width="5" stroke-linecap="round"/>
            <path d="M84 40 A34 34 0 0 1 84 54" fill="none" stroke="#34d399" stroke-width="5" stroke-linecap="round"/>
            <path d="M82 58 A34 34 0 0 1 74 72" fill="none" stroke="#f59e0b" stroke-width="5" stroke-linecap="round"/>
          </svg>
        </div>
        <span class="tut-sub">HOLD &amp; DRAG SHOOT TO AIM, RELEASE TO FIRE</span>
      </div>
      <div class="tut-card">
        <div class="tut-card-title">SHOT CURVE &amp; ANGLE</div>
        <div class="tut-visual">
          <svg viewBox="0 0 110 70" width="98" height="62" aria-hidden="true">
            <path d="M16 52 Q55 12 94 24" fill="none" stroke="#22d3ee" stroke-width="2.5" stroke-dasharray="5 3"/>
            <circle cx="16" cy="52" r="5" fill="#22d3ee"/>
            <circle cx="94" cy="24" r="5" fill="#fbbf24"/>
          </svg>
        </div>
        <span class="tut-sub">MOVE JOYSTICK WHILE CHARGING TO BEND SHOT</span>
      </div>
      <div class="tut-card">
        <div class="tut-card-title">INTERACTION</div>
        <div class="tut-visual">
          <div class="tut-row"><span class="tut-keycap">PASS</span><span class="tut-row-label">PASS / THROUGH</span></div>
          <div class="tut-row"><span class="tut-keycap">TACKLE</span><span class="tut-row-label">LUNGE / GK DIVE</span></div>
        </div>
        <span class="tut-sub">TAP OR HOLD PASS TO AIM</span>
      </div>
    `;
    return;
  }

  tag.textContent = 'PC CONTROLS LAYOUT (Keyboard & Mouse)';
  title.textContent = 'TUTORIAL & CONTROLS';
  note.classList.add('hidden');
  settingsBtn.classList.add('hidden');
  grid.innerHTML = `
    <div class="tut-card">
      <div class="tut-card-title">MOVEMENT</div>
      <div class="tut-visual">
        <div class="tut-wasd">
          <div class="tut-wasd-row"><span class="tut-keycap">W</span></div>
          <div class="tut-wasd-row"><span class="tut-keycap">A</span><span class="tut-keycap">S</span><span class="tut-keycap">D</span></div>
        </div>
        <span class="tut-keycap wide">SHIFT</span>
      </div>
      <span class="tut-sub">HOLD TO SPRINT / WALK</span>
    </div>
    <div class="tut-card">
      <div class="tut-card-title">SHOOTING &amp; POWER</div>
      <div class="tut-visual">
        <svg viewBox="0 0 110 92" width="98" height="82" aria-hidden="true">
          <rect x="24" y="16" width="36" height="58" rx="18" fill="#1e293b" stroke="#64748b" stroke-width="2"/>
          <path d="M24 36 H60" stroke="#475569" stroke-width="1.5"/>
          <path d="M42 16 V36" stroke="#475569" stroke-width="1.5"/>
          <path d="M25 35 V34 A17 17 0 0 1 41 17 V35 Z" fill="#38bdf8" opacity="0.88"/>
          <path d="M42 6 V16" stroke="#64748b" stroke-width="2" stroke-linecap="round"/>
          <path d="M72 20 A34 34 0 0 1 82 34" fill="none" stroke="#38bdf8" stroke-width="5" stroke-linecap="round"/>
          <path d="M84 38 A34 34 0 0 1 84 52" fill="none" stroke="#34d399" stroke-width="5" stroke-linecap="round"/>
          <path d="M82 56 A34 34 0 0 1 74 68" fill="none" stroke="#f59e0b" stroke-width="5" stroke-linecap="round"/>
          <path d="M71 71 A34 34 0 0 1 64 76" fill="none" stroke="#ef4444" stroke-width="5" stroke-linecap="round"/>
        </svg>
      </div>
      <span class="tut-sub">HOLD [LEFT CLICK] TO POWER UP SHOT · RELEASE TO SHOOT</span>
    </div>
    <div class="tut-card">
      <div class="tut-card-title">SHOT CURVE &amp; ANGLE</div>
      <div class="tut-visual">
        <div class="tut-row"><span class="tut-keycap">W</span><span class="tut-row-label">TOP / HIGH SHOT</span></div>
        <div class="tut-row"><span class="tut-keycap">S</span><span class="tut-row-label">LOW / DRIVEN SHOT</span></div>
      </div>
      <span class="tut-sub">PRESS W OR S WHILE SHOOTING TO AIM HEIGHT</span>
    </div>
    <div class="tut-card">
      <div class="tut-card-title">INTERACTION</div>
      <div class="tut-visual">
        <div class="tut-row"><span class="tut-keycap">E</span><span class="tut-row-label">TACKLE / INTERCEPT</span></div>
        <div class="tut-row"><span class="tut-keycap wide">SPACE</span><span class="tut-row-label">PASS / THROUGH</span></div>
      </div>
      <span class="tut-sub">AIM WITH MOUSE CURSOR</span>
    </div>
  `;
}

function fadeTransitionOverlay(hideEl, showEl, onShown) {
  if (hideEl && !hideEl.classList.contains('hidden')) {
    hideEl.classList.add('is-fading-out');
    setTimeout(() => {
      hideEl.classList.add('hidden');
      hideEl.classList.remove('is-fading-out');
    }, 320);
  }
  if (showEl) {
    showEl.classList.add('is-fading-out');
    showEl.classList.remove('hidden');
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        showEl.classList.remove('is-fading-out');
        if (typeof onShown === 'function') onShown();
      });
    });
  } else if (typeof onShown === 'function') {
    onShown();
  }
}

/* ===================== 8. ROOM FLOW, CUSTOMIZER, LINEUP & EXPIRATION ===================== */
const flowState = {
  roomName: sanitizeRoomId(new URLSearchParams(window.location.search).get('room') || 'main'),
  isNewRoom: false,
  expiredRooms: new Set(),
  playerName: 'Player 1',
  maxHumans: 2,
  selectedTeam: 0,
  selectedSlot: 4,
};

function setRoomStatus(msg, isError = false) {
  const el = $('roomStatusMsg');
  if (!el) return;
  el.textContent = msg;
  el.classList.toggle('error', !!isError);
}

function generateRoomCode() {
  const words = ['pitch', 'cup', 'derby', 'strike', 'turf', 'arena'];
  const w = words[Math.floor(Math.random() * words.length)];
  const n = Math.floor(100 + Math.random() * 900);
  return `${w}-${n}`;
}

function hideAllFlowScreens() {
  ['tutorial', 'modeScreen', 'singleplayerScreen', 'practiceScreen', 'roomScreen', 'customizerScreen', 'quickJoinScreen', 'lineupScreen', 'menu', 'fulltime'].forEach((id) => {
    $(id)?.classList.add('hidden');
  });
}

function openModeScreen() {
  hideAllFlowScreens();
  fadeTransitionOverlay(null, $('modeScreen'));
}

function openRoomScreen(prefillMsg = '') {
  hideAllFlowScreens();
  $('entryRoomInput').value = flowState.roomName;
  if (prefillMsg) setRoomStatus(prefillMsg, true);
  fadeTransitionOverlay(null, $('roomScreen'));
}

function enterRoomFlow() {
  openModeScreen();
}

function ensureFormationEntry(rawStr) {
  const cleaned = String(rawStr || '').trim().replace(/\s+/g, '');
  if (FORMATIONS[cleaned]) {
    menu.formations[0] = cleaned;
    return cleaned;
  }
  const parts = cleaned.split('-').map((n) => parseInt(n, 10)).filter((n) => Number.isFinite(n) && n > 0);
  if (parts.length >= 2 && parts.length <= 4) {
    const sum = parts.reduce((a, b) => a + b, 0);
    const outfieldCount = sum === 5 && parts[0] === 1 ? sum - 1 : sum;
    if (outfieldCount === 4) {
      const roles = ['DEF', 'LM', 'RM', 'ST'];
      const slots = [{ role: 'GK', x: 0.03, y: 0.5 }];
      let idx = 0;
      const lines = parts.length === 4 && sum === 5 ? parts.slice(1) : parts;
      lines.forEach((countInLine, lineIdx) => {
        const tx = 0.24 + (lineIdx / Math.max(1, lines.length - 1)) * 0.48;
        for (let j = 0; j < countInLine && idx < 4; j++) {
          const ty = countInLine === 1 ? 0.5 : 0.2 + (j / (countInLine - 1)) * 0.6;
          slots.push({ role: roles[idx] || 'MID', x: tx, y: ty });
          idx++;
        }
      });
      if (slots.length === 5) {
        FORMATIONS[cleaned] = { name: cleaned, slots };
        menu.formations[0] = cleaned;
        return cleaned;
      }
    }
  }
  return null;
}

function renderCustomizerUI() {
  $('customizerRoomLabel').textContent = flowState.roomName;
  $('customTeamName').value = $('homeName').value || 'Home';
  $('customFormationInput').value = menu.formations[0];
  $('customPlayerName').value = flowState.playerName;
  $('humanCountVal').textContent = `${flowState.maxHumans} Human${flowState.maxHumans > 1 ? 's' : ''}`;

  const presets = Object.keys(FORMATIONS);
  $('customFormationPresets').innerHTML = presets
    .map((k) => `<button type="button" class="pill-btn${menu.formations[0] === k ? ' active' : ''}" data-form="${k}">${k}</button>`)
    .join('');

  const slots = (FORMATIONS[menu.formations[0]] || FORMATIONS['1-2-1']).slots;
  $('customPositionPills').innerHTML = slots
    .map((s, i) => `<button type="button" class="pill-btn${flowState.selectedSlot === i ? ' active' : ''}" data-slot="${i}">#${SHIRT_NUMBERS[i]} ${s.role}</button>`)
    .join('');
}

function renderQuickJoinUI() {
  $('joinRoomLabel').textContent = flowState.roomName;
  $('quickPlayerName').value = flowState.playerName;
  setSegValue('quickTeamSeg', flowState.selectedTeam);
  const fKey = menu.formations[flowState.selectedTeam] || '1-2-1';
  const slots = (FORMATIONS[fKey] || FORMATIONS['1-2-1']).slots;
  $('quickRolePills').innerHTML = slots
    .map((s, i) => {
      const taken = !!(slotOwner(flowState.selectedTeam, i) && slotOwner(flowState.selectedTeam, i).clientId !== net.clientId);
      const cls = `pill-btn${flowState.selectedSlot === i ? ' active' : ''}${taken ? ' taken' : ''}`;
      return `<button type="button" class="${cls}" data-slot="${i}"${taken ? ' disabled' : ''}>#${SHIRT_NUMBERS[i]} ${s.role}</button>`;
    })
    .join('');
}

function renderPreMatchLineup() {
  const hn = $('homeName').value.trim() || 'Home';
  const an = $('awayName').value.trim() || 'Away';
  $('lineupMatchTitle').textContent = `${hn} vs ${an}`;
  $('lineupHomeTitle').textContent = hn;
  $('lineupAwayTitle').textContent = an;
  $('lineupHomeForm').textContent = menu.formations[0];
  $('lineupAwayForm').textContent = menu.formations[1];

  const roster = net.roomState?.clients?.length
    ? net.roomState.clients
    : [{
        clientId: net.clientId || 'local',
        playerName: flowState.playerName,
        shirtNumber: SHIRT_NUMBERS[flowState.selectedSlot] || 9,
        team: flowState.selectedTeam,
        slot: flowState.selectedSlot,
      }];

  const buildCol = (teamIdx) => {
    const fKey = menu.formations[teamIdx] || '1-2-1';
    const slots = (FORMATIONS[fKey] || FORMATIONS['1-2-1']).slots;
    const humans = roster.filter((c) => c.team === teamIdx);
    if (!humans.length) {
      return '<div class="lineup-row"><span class="lineup-role">CPU Controlled</span></div>';
    }
    return humans.map((c) => {
      const roleName = slots[c.slot]?.role || 'PL';
      const isMe = c.clientId === net.clientId || (!net.clientId && c.playerName === flowState.playerName);
      return `
        <div class="lineup-row${isMe ? ' is-me' : ''}">
          <span class="lineup-num">#${c.shirtNumber}</span>
          <span class="lineup-name">${c.playerName}</span>
          <span class="lineup-role">${roleName}${isMe ? ' · YOU' : ''}</span>
        </div>`;
    }).join('');
  };

  $('lineupHomeList').innerHTML = buildCol(0);
  $('lineupAwayList').innerHTML = buildCol(1);
}

async function checkRoomStatus(roomId) {
  if (flowState.expiredRooms.has(roomId)) {
    return { exists: true, expired: true };
  }
  try {
    const res = await fetch(`/api/room?room=${encodeURIComponent(roomId)}`);
    if (res.ok) return await res.json();
  } catch (_) {}
  return { exists: false, expired: false };
}

function connectRoomWithIntent(roomId, intent = 'join') {
  const cleaned = sanitizeRoomId(roomId);
  if (flowState.expiredRooms.has(cleaned)) {
    setRoomStatus(`Room "${cleaned}" has already ended and is invalid.`, true);
    return;
  }

  if (net.reconnectTimer) {
    clearTimeout(net.reconnectTimer);
    net.reconnectTimer = null;
  }
  if (net.ws) {
    const old = net.ws;
    net.ws = null;
    old.onclose = null;
    old.onerror = null;
    old.onmessage = null;
    try { old.close(); } catch (_) {}
  }

  flowState.roomName = cleaned;
  net.roomId = cleaned;
  net.connected = false;
  net.clientId = null;
  net.roomState = null;
  net.prevSnap = null;
  net.currSnap = null;
  updateConnectionBadge();

  const urlObj = new URL(window.location.href);
  urlObj.searchParams.set('room', net.roomId);
  window.history.replaceState(null, '', urlObj.toString());

  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${proto}//${window.location.host}/ws?room=${encodeURIComponent(net.roomId)}&intent=${intent}`;
  const ws = new WebSocket(wsUrl);
  net.ws = ws;

  ws.onopen = () => {
    if (net.ws !== ws) return;
    net.connected = true;
    updateConnectionBadge();
    sendNet({
      type: 'set_profile',
      playerName: flowState.playerName,
      shirtNumber: SHIRT_NUMBERS[flowState.selectedSlot] || 9,
    });
    if (intent === 'create') {
      sendNet({
        type: 'update_setup',
        setup: { ...collectSetup(), maxHumans: flowState.maxHumans },
      });
    }
  };

  ws.onmessage = (ev) => {
    if (net.ws !== ws) return;
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'room_expired') {
      flowState.expiredRooms.add(msg.roomId || net.roomId);
      if (net.reconnectTimer) clearTimeout(net.reconnectTimer);
      try { ws.close(); } catch (_) {}
      showFulltimeView();
      return;
    }

    switch (msg.type) {
      case 'welcome':
        net.clientId = msg.clientId;
        if (msg.roomState?.expired) {
          flowState.expiredRooms.add(net.roomId);
          showFulltimeView();
          return;
        }
        if (msg.snapshot) applySnapshot(msg.snapshot);
        if (msg.roomState) applyRoomState(msg.roomState);
        if (msg.roomState?.mode === 'play' && msg.snapshot) {
          showPlayView(msg.snapshot);
          syncPenaltyOverlay(app.S);
        }
        break;
      case 'room_state':
        if (msg.roomState?.expired) {
          flowState.expiredRooms.add(net.roomId);
          showFulltimeView();
          return;
        }
        applyRoomState(msg.roomState);
        if (!$('lineupScreen').classList.contains('hidden')) {
          renderPreMatchLineup();
        }
        break;
      case 'match_started':
        resetPenaltyOverlay();
        net.prevSnap = null;
        net.currSnap = null;
        if (msg.snapshot) applySnapshot(msg.snapshot);
        if (msg.roomState) applyRoomState(msg.roomState);
        showPlayView(msg.snapshot);
        syncPenaltyOverlay(app.S);
        break;
      case 'state':
        if (msg.snapshot) applySnapshot(msg.snapshot);
        if (msg.events) handleSimEvents(msg.events);
        syncPenaltyOverlay(app.S);
        break;
      case 'reaction':
        showReactionToast(msg.emoji, true);
        break;
      case 'player_afk':
        showReactionToast(`${msg.playerName} is idle — AI is playing`);
        break;
      case 'player_active':
        showReactionToast(`${msg.playerName} is back`);
        break;
      case 'player_left':
        showReactionToast(`${msg.playerName} left the match`);
        break;
      case 'slot_rejected':
        refreshRoles();
        break;
    }
  };

  ws.onclose = (ev) => {
    if (net.ws !== ws) return;
    net.connected = false;
    updateConnectionBadge();
    if (net.leaving) return;
    if (flowState.expiredRooms.has(net.roomId) || ev.code === 4410) {
      return;
    }
    net.reconnectTimer = setTimeout(() => connectRoomWithIntent(net.roomId, 'join'), 1500);
  };
}

$('modeMultiplayerBtn')?.addEventListener('click', () => {
  fadeTransitionOverlay($('modeScreen'), $('roomScreen'));
  openRoomScreen();
});

$('modeSingleplayerBtn')?.addEventListener('click', () => {
  fadeTransitionOverlay($('modeScreen'), $('singleplayerScreen'));
});

$('backToModesFromSpBtn')?.addEventListener('click', () => {
  fadeTransitionOverlay($('singleplayerScreen'), $('modeScreen'));
});

$('spMatchBtn')?.addEventListener('click', () => {
  const soloRoom = generateRoomCode();
  flowState.isNewRoom = true;
  flowState.roomName = soloRoom;
  flowState.maxHumans = 1;
  connectRoomWithIntent(soloRoom, 'create');
  renderCustomizerUI();
  fadeTransitionOverlay($('singleplayerScreen'), $('customizerScreen'));
});

$('spPracticeBtn')?.addEventListener('click', () => {
  fadeTransitionOverlay($('singleplayerScreen'), $('practiceScreen'));
});

$('backToSpFromPracticeBtn')?.addEventListener('click', () => {
  fadeTransitionOverlay($('practiceScreen'), $('singleplayerScreen'));
});

const practicePenaltyCard = $('practicePenaltyBtn');
if (practicePenaltyCard) {
  const openPracticePenalty = () => {
    if (practicePenaltyCard.classList.contains('is-launching')) return;
    practicePenaltyCard.classList.remove('is-active');
    practicePenaltyCard.classList.add('is-launching');
    const fade = document.getElementById('penaltyFade');
    const fadeTitle = document.getElementById('penaltyFadeTitle');
    if (fadeTitle) fadeTitle.textContent = 'PENALTY SHOOTOUT';

    setTimeout(() => {
      if (fade) fade.classList.add('pen-fade-on');
    }, 220);

    setTimeout(() => {
      practicePenaltyCard.classList.remove('is-launching');
      if (typeof window.openPenalty === 'function') {
        $('practiceScreen')?.classList.add('hidden');
        window.openPenalty({
          mode: 'practice',
          difficulty: 'medium',
          onExit: () => {
            fadeTransitionOverlay(null, $('practiceScreen'));
          },
        });
      }
      if (fade) setTimeout(() => fade.classList.remove('pen-fade-on'), 120);
    }, 580);
  };

  practicePenaltyCard.addEventListener('click', openPracticePenalty);
  practicePenaltyCard.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openPracticePenalty();
    }
  });
  practicePenaltyCard.addEventListener('pointerdown', () => {
    practicePenaltyCard.classList.add('is-active');
  });
  practicePenaltyCard.addEventListener('pointerleave', () => {
    practicePenaltyCard.classList.remove('is-active');
  });
  practicePenaltyCard.addEventListener('blur', () => {
    practicePenaltyCard.classList.remove('is-active');
  });

  const previewImg = practicePenaltyCard.querySelector('.pen-mode-preview');
  const fallbackCanvas = practicePenaltyCard.querySelector('.pen-mode-fallback');
  if (previewImg && fallbackCanvas) {
    previewImg.addEventListener('error', () => {
      practicePenaltyCard.classList.add('is-fallback');
      const fctx = fallbackCanvas.getContext('2d');
      if (!fctx) return;
      const w = fallbackCanvas.width;
      const h = fallbackCanvas.height;
      const grad = fctx.createLinearGradient(0, 0, 0, h);
      grad.addColorStop(0, '#0c1f17');
      grad.addColorStop(0.25, '#134e31');
      grad.addColorStop(1, '#1b6b43');
      fctx.fillStyle = grad;
      fctx.fillRect(0, 0, w, h);
      fctx.strokeStyle = 'rgba(255,255,255,0.75)';
      fctx.lineWidth = 3;
      fctx.strokeRect(w * 0.31, h * 0.24, w * 0.38, h * 0.34);
      fctx.beginPath();
      fctx.arc(w * 0.5, h * 0.78, 7, 0, Math.PI * 2);
      fctx.fillStyle = '#f8fafc';
      fctx.fill();
    });
  }
}

$('backToModesFromRoomBtn')?.addEventListener('click', () => {
  fadeTransitionOverlay($('roomScreen'), $('modeScreen'));
});

$('randomRoomBtn')?.addEventListener('click', () => {
  $('entryRoomInput').value = generateRoomCode();
  setRoomStatus('Generated a fresh room name.');
});

$('createRoomActionBtn')?.addEventListener('click', async () => {
  const candidate = sanitizeRoomId($('entryRoomInput').value);
  $('entryRoomInput').value = candidate;
  const info = await checkRoomStatus(candidate);
  if (info.expired) {
    setRoomStatus(`"${candidate}" is invalid because its match already finished. Pick another name.`, true);
    return;
  }
  if (info.exists) {
    setRoomStatus(`"${candidate}" already exists. Use "Join Existing Room" or pick a new name.`, true);
    return;
  }
  flowState.isNewRoom = true;
  flowState.roomName = candidate;
  connectRoomWithIntent(candidate, 'create');
  renderCustomizerUI();
  fadeTransitionOverlay($('roomScreen'), $('customizerScreen'));
});

$('joinRoomActionBtn')?.addEventListener('click', async () => {
  const candidate = sanitizeRoomId($('entryRoomInput').value);
  $('entryRoomInput').value = candidate;
  const info = await checkRoomStatus(candidate);
  if (info.expired) {
    setRoomStatus(`"${candidate}" is expired and can no longer be joined.`, true);
    return;
  }
  if (!info.exists) {
    setRoomStatus(`Room "${candidate}" was not found. Click "Create Room" to start it.`, true);
    return;
  }
  flowState.isNewRoom = false;
  flowState.roomName = candidate;
  connectRoomWithIntent(candidate, 'join');
  renderQuickJoinUI();
  fadeTransitionOverlay($('roomScreen'), $('quickJoinScreen'));
});

$('decHumansBtn')?.addEventListener('click', () => {
  flowState.maxHumans = Math.max(1, flowState.maxHumans - 1);
  $('humanCountVal').textContent = `${flowState.maxHumans} Human${flowState.maxHumans > 1 ? 's' : ''}`;
});

$('incHumansBtn')?.addEventListener('click', () => {
  flowState.maxHumans = Math.min(10, flowState.maxHumans + 1);
  $('humanCountVal').textContent = `${flowState.maxHumans} Human${flowState.maxHumans > 1 ? 's' : ''}`;
});

$('customFormationPresets')?.addEventListener('click', (e) => {
  const btn = e.target.closest('.pill-btn');
  if (!btn) return;
  menu.formations[0] = btn.dataset.form;
  $('customFormationInput').value = btn.dataset.form;
  renderCustomizerUI();
});

$('customFormationInput')?.addEventListener('input', (e) => {
  const matched = ensureFormationEntry(e.target.value);
  if (matched) renderCustomizerUI();
});

$('customPositionPills')?.addEventListener('click', (e) => {
  const btn = e.target.closest('.pill-btn');
  if (!btn) return;
  flowState.selectedSlot = +btn.dataset.slot;
  renderCustomizerUI();
});

$('customToLineupBtn')?.addEventListener('click', () => {
  const typedForm = $('customFormationInput').value.trim();
  const validForm = ensureFormationEntry(typedForm);
  if (!validForm) {
    $('customFormationInput').focus();
    return;
  }
  const teamName = $('customTeamName').value.trim() || 'Home';
  const pName = $('customPlayerName').value.trim() || 'Player 1';
  $('homeName').value = teamName;
  flowState.playerName = pName;
  flowState.selectedTeam = 0;

  requestSlotChange(0, flowState.selectedSlot);
  sendNet({
    type: 'set_profile',
    playerName: flowState.playerName,
    shirtNumber: SHIRT_NUMBERS[flowState.selectedSlot] || 9,
  });
  sendNet({
    type: 'update_setup',
    setup: { ...collectSetup(), maxHumans: flowState.maxHumans },
  });

  renderPreMatchLineup();
  fadeTransitionOverlay($('customizerScreen'), $('lineupScreen'));
});

$('quickTeamSeg')?.addEventListener('click', (e) => {
  const btn = e.target.closest('.seg-btn');
  if (!btn) return;
  flowState.selectedTeam = +btn.dataset.value;
  renderQuickJoinUI();
});

$('quickRolePills')?.addEventListener('click', (e) => {
  const btn = e.target.closest('.pill-btn');
  if (!btn || btn.disabled) return;
  flowState.selectedSlot = +btn.dataset.slot;
  renderQuickJoinUI();
});

$('quickToLineupBtn')?.addEventListener('click', () => {
  flowState.playerName = $('quickPlayerName').value.trim() || 'Player';
  requestSlotChange(flowState.selectedTeam, flowState.selectedSlot);
  sendNet({
    type: 'set_profile',
    playerName: flowState.playerName,
    shirtNumber: SHIRT_NUMBERS[flowState.selectedSlot] || 7,
  });
  renderPreMatchLineup();
  fadeTransitionOverlay($('quickJoinScreen'), $('lineupScreen'));
});

$('backToRoomsFromCustomBtn')?.addEventListener('click', () => openRoomScreen());
$('backToRoomsFromJoinBtn')?.addEventListener('click', () => openRoomScreen());
$('backFromLineupBtn')?.addEventListener('click', () => {
  hideAllFlowScreens();
  fadeTransitionOverlay(null, flowState.isNewRoom ? $('customizerScreen') : $('quickJoinScreen'));
});

$('lineupStartGameBtn')?.addEventListener('click', () => {
  tryLockLandscape();
  sendNet({
    type: 'start_match',
    setup: { ...collectSetup(), maxHumans: flowState.maxHumans },
  });
});

// Override againBtn so full-time rooms never loop back into the same room:
$('againBtn').onclick = () => {
  flowState.expiredRooms.add(net.roomId);
  flowState.roomName = generateRoomCode();
  openRoomScreen(`Previous room closed. Ready with a new room name: "${flowState.roomName}".`);
};

function openTutorialScreen() {
  renderTutorialForDevice();
  const preloader = $('preloader');
  if (preloader && !preloader.classList.contains('hidden')) {
    fadeTransitionOverlay(preloader, $('tutorial'));
  } else {
    $('menu').classList.add('hidden');
    fadeTransitionOverlay(null, $('tutorial'));
  }
}

function completeTutorial(skipped) {
  try {
    if ($('rememberSkipTutorial')?.checked || skipped) {
      if ($('rememberSkipTutorial')?.checked) {
        localStorage.setItem(SKIP_TUTORIAL_KEY, '1');
      }
    }
  } catch (_) {}
  enterRoomFlow();
}

$('skipTutorialBtn')?.addEventListener('click', () => completeTutorial(true));
$('continueFromTutorialBtn')?.addEventListener('click', () => completeTutorial(false));
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && $('tutorial') && !$('tutorial').classList.contains('hidden')) {
    completeTutorial(true);
  }
});
$('tutorialSettingsBtn')?.addEventListener('click', () => {
  $('tutorial').classList.add('hidden');
  openSettings('menu');
});

(function initPreloaderFlow() {
  let savedSkip = false;
  try {
    savedSkip = localStorage.getItem(SKIP_TUTORIAL_KEY) === '1';
  } catch (_) {}
  if ($('rememberSkipTutorial')) {
    $('rememberSkipTutorial').checked = savedSkip;
  }

  // Hide existing #menu until preloader / tutorial finishes
  $('menu').classList.add('hidden');

  const preloader = $('preloader');
  const bar = $('preloaderBar');
  const pctEl = $('preloaderPct');
  const statusEl = $('preloaderStatus');
  const startedAt = performance.now();
  const minPreloadMs = 3000;
  let done = false;
  let pct = 0;

  const tickBar = () => {
    if (done) return;
    const elapsed = performance.now() - startedAt;
    pct = Math.min(96, Math.round((elapsed / minPreloadMs) * 96));
    if (bar) bar.style.width = `${pct}%`;
    if (pctEl) pctEl.textContent = `Loading ${pct}%`;
    if (pct < 96) requestAnimationFrame(tickBar);
  };
  requestAnimationFrame(tickBar);

  const finishPreloader = () => {
    if (done) return;
    const elapsed = performance.now() - startedAt;
    const wait = Math.max(0, minPreloadMs - elapsed);
    setTimeout(() => {
      if (done) return;
      done = true;
      if (bar) bar.style.width = '100%';
      if (pctEl) pctEl.textContent = 'Loading 100%';
      if (statusEl) statusEl.textContent = 'READY';
      if (savedSkip) {
        fadeTransitionOverlay(preloader, $('modeScreen') || $('roomScreen') || $('menu'));
      } else {
        renderTutorialForDevice();
        fadeTransitionOverlay(preloader, $('tutorial'));
      }
    }, wait);
  };

  if (document.readyState === 'complete') {
    finishPreloader();
  } else {
    window.addEventListener('load', finishPreloader, { once: true });
    setTimeout(finishPreloader, 1200); // safety fallback
  }
})();
