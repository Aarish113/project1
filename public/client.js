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
  GOAL_HALF: 108, GOAL_DEPTH: 28, POST_R: 4.5,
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
};

function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw);
    const loaded = { ...DEFAULT_SETTINGS, ...parsed };
    if (!['keyboard', 'hybrid', 'mouse'].includes(loaded.controlMode)) loaded.controlMode = 'keyboard';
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
  scale: 1, ox: 0, oy: 0, dpr: 1, camX: 0, camY: 0, zoom: 1,
  w: window.innerWidth, h: window.innerHeight,
  isMobile: detectMobileDevice(),
  isLandscapeRotated: false,
};
let camInit = false;
let pitchCache = null;

function updateCamera(S, prevS, a, dt) {
  const zBase = view.scale;
  if (!S || app.mode !== 'play') {
    view.zoom = 1;
    view.camX = 0;
    view.camY = 0;
    camInit = false;
    return;
  }

  const activePlayers = [];
  S.players.forEach((player, index) => {
    if (player.clientId === null) return;
    const previous = prevS?.players?.[index];
    const canInterp = previous && previous.id === player.id && Math.hypot(player.x - previous.x, player.y - previous.y) < 120;
    activePlayers.push({
      x: canInterp ? lerp(previous.x, player.x, a) : player.x,
      y: canInterp ? lerp(previous.y, player.y, a) : player.y,
      team: player.team,
    });
  });

  const b = S.ball;
  const prevB = prevS?.ball;
  const bx = (prevB && Math.hypot(b.x - prevB.x, b.y - prevB.y) < 160) ? lerp(prevB.x, b.x, a) : b.x;
  const by = (prevB && Math.hypot(b.x - prevB.x, b.y - prevB.y) < 160) ? lerp(prevB.y, b.y, a) : b.y;

  let fx = bx;
  let fy = by;
  if (activePlayers.length) {
    const xs = activePlayers.map((player) => player.x);
    const ys = activePlayers.map((player) => player.y);
    const minX = Math.min(...xs), maxX = Math.max(...xs);
    const minY = Math.min(...ys), maxY = Math.max(...ys);
    fx = (minX + maxX) / 2;
    fy = (minY + maxY) / 2;
    const framePadding = 140;
    const frameW = Math.max(1, maxX - minX + framePadding);
    const frameH = Math.max(1, maxY - minY + framePadding);
    const fitZoom = Math.min(canvas.width / (zBase * frameW), canvas.height / (zBase * frameH));

    // Slight extra zoom when charging a kick while in possession
    let targetZoom = fitZoom;
    const me = myPlayer(S);
    if (me && me.charging && S.controllerId === me.id) {
      targetZoom *= 1.15;
    }

    // Max zoom: field border 15px from canvas edge (this is the absolute max zoom)
    const maxZoomW = canvas.width / (zBase * (CFG.FX1 - CFG.FX0 + 30));
    const maxZoomH = canvas.height / (zBase * (CFG.FY1 - CFG.FY0 + 30));
    const maxZoom = Math.min(maxZoomW, maxZoomH);

    // Apply the zoom, respecting maxZoom as the absolute limit
    view.zoom = Math.min(maxZoom, targetZoom);

    // Ensure we don't zoom out further than maxZoom (if frame objects are very far apart)
    if (view.zoom > maxZoom) view.zoom = maxZoom;
  } else {
    // When no active players, use maxZoom to ensure field is visible
    const maxZoomW = canvas.width / (zBase * (CFG.FX1 - CFG.FX0 + 30));
    const maxZoomH = canvas.height / (zBase * (CFG.FY1 - CFG.FY0 + 30));
    view.zoom = Math.min(maxZoomW, maxZoomH);
  }

  if (!camInit) {
    view.camX = fx;
    view.camY = fy;
    camInit = true;
  } else {
    const k = 1 - Math.exp(-9 * Math.min(0.05, Math.max(0.001, dt)));
    view.camX = lerp(view.camX, fx, k);
    view.camY = lerp(view.camY, fy, k);
  }
}

function getWorldTransform() {
  const z = view.scale * view.zoom;
  if (app.mode !== 'play') {
    return { z: view.scale, tx: view.ox, ty: view.oy };
  }
  const tx = canvas.width / 2 - view.camX * z;
  const ty = canvas.height / 2 - view.camY * z;
  return { z, tx, ty };
}

function screenToWorld(clientX, clientY) {
  const local = clientToLocalPoint(clientX, clientY);
  const px = local.x * view.dpr;
  const py = local.y * view.dpr;
  const { z, tx, ty } = getWorldTransform();
  return {
    x: (px - tx) / z,
    y: (py - ty) / z,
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
  if (settings.touchMode === 'on') return true;
  if (settings.touchMode === 'off') return false;
  return !!view.isMobile;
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

function resize() {
  view.isMobile = detectMobileDevice();
  touchInput.active = isTouchControlsEnabled();
  document.body.classList.toggle('is-mobile', view.isMobile || settings.touchMode === 'on');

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
  document.body.classList.toggle('is-narrow', view.w <= 560);
  document.body.classList.toggle('is-short', view.h <= 480);
  updateMouseWorld();
  if (typeof refreshControlVisibility === 'function') refreshControlVisibility();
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

/* ===================== 4. RENDERING ===================== */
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
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function ensurePitchCache() {
  if (pitchCache) return pitchCache;
  const c = document.createElement('canvas');
  const scale = Math.max(1, Math.min(2, view.scale || 1));
  c.width = Math.round(CFG.W * scale);
  c.height = Math.round(CFG.H * scale);
  const g = c.getContext('2d');
  g.setTransform(scale, 0, 0, scale, 0, 0);

  g.fillStyle = '#0d1520';
  g.fillRect(0, 0, CFG.W, CFG.H);
  g.fillStyle = '#183a24';
  const rr = Math.min(14, (FW + 52) / 2, (FH + 44) / 2);
  const px = CFG.FX0 - 26, py = CFG.FY0 - 22, pw = FW + 52, ph = FH + 44;
  g.beginPath();
  g.moveTo(px + rr, py);
  g.arcTo(px + pw, py, px + pw, py + ph, rr);
  g.arcTo(px + pw, py + ph, px, py + ph, rr);
  g.arcTo(px, py + ph, px, py, rr);
  g.arcTo(px, py, px + pw, py, rr);
  g.closePath();
  g.fill();
  g.strokeStyle = 'rgba(255,255,255,0.08)';
  g.lineWidth = 1.5;
  g.stroke();

  const stripes = 14, sw = FW / stripes;
  for (let i = 0; i < stripes; i++) {
    g.fillStyle = i % 2 ? '#216336' : '#256d3b';
    g.fillRect(CFG.FX0 + i * sw, CFG.FY0, sw + 0.5, FH);
  }

  const grad = g.createRadialGradient(CX, CY, FH * 0.2, CX, CY, FW * 0.68);
  grad.addColorStop(0, 'rgba(255,255,255,0.04)');
  grad.addColorStop(1, 'rgba(0,0,0,0.16)');
  g.fillStyle = grad;
  g.fillRect(CFG.FX0, CFG.FY0, FW, FH);

  g.strokeStyle = 'rgba(248,250,252,0.82)';
  g.lineWidth = 2;
  g.strokeRect(CFG.FX0, CFG.FY0, FW, FH);
  g.beginPath(); g.moveTo(CX, CFG.FY0); g.lineTo(CX, CFG.FY1); g.stroke();
  g.beginPath(); g.arc(CX, CY, CFG.CENTER_R, 0, Math.PI * 2); g.stroke();
  g.fillStyle = 'rgba(248,250,252,0.9)';
  g.beginPath(); g.arc(CX, CY, 3.2, 0, Math.PI * 2); g.fill();

  const cr = 16;
  g.beginPath(); g.arc(CFG.FX0, CFG.FY0, cr, 0, Math.PI / 2); g.stroke();
  g.beginPath(); g.arc(CFG.FX0, CFG.FY1, cr, -Math.PI / 2, 0); g.stroke();
  g.beginPath(); g.arc(CFG.FX1, CFG.FY0, cr, Math.PI / 2, Math.PI); g.stroke();
  g.beginPath(); g.arc(CFG.FX1, CFG.FY1, cr, Math.PI, Math.PI * 1.5); g.stroke();

  const dAng = Math.acos((CFG.BOX_DEPTH - CFG.PEN_SPOT) / CFG.CENTER_R);
  for (const left of [true, false]) {
    const gx = left ? CFG.FX0 : CFG.FX1, s = left ? 1 : -1;
    g.strokeStyle = 'rgba(248,250,252,0.82)';
    g.lineWidth = 2;
    g.strokeRect(left ? gx : gx - CFG.BOX_DEPTH, CY - CFG.BOX_HALF, CFG.BOX_DEPTH, CFG.BOX_HALF * 2);
    g.strokeRect(left ? gx : gx - CFG.AREA_DEPTH, CY - CFG.AREA_HALF, CFG.AREA_DEPTH, CFG.AREA_HALF * 2);
    g.fillStyle = 'rgba(248,250,252,0.9)';
    g.beginPath(); g.arc(gx + s * CFG.PEN_SPOT, CY, 3, 0, Math.PI * 2); g.fill();

    g.beginPath();
    g.arc(gx + s * CFG.PEN_SPOT, CY, CFG.CENTER_R, left ? -dAng : Math.PI - dAng, left ? dAng : Math.PI + dAng);
    g.stroke();

    const nx = left ? gx - CFG.GOAL_DEPTH : gx;
    g.fillStyle = 'rgba(10, 15, 22, 0.32)';
    g.fillRect(nx, CY - CFG.GOAL_HALF, CFG.GOAL_DEPTH, CFG.GOAL_HALF * 2);
    g.strokeStyle = 'rgba(255,255,255,0.18)';
    g.lineWidth = 1;
    for (let y = CY - CFG.GOAL_HALF; y <= CY + CFG.GOAL_HALF; y += 10) {
      g.beginPath(); g.moveTo(nx, y); g.lineTo(nx + CFG.GOAL_DEPTH, y); g.stroke();
    }
    for (let x = nx; x <= nx + CFG.GOAL_DEPTH; x += 9) {
      g.beginPath(); g.moveTo(x, CY - CFG.GOAL_HALF); g.lineTo(x, CY + CFG.GOAL_HALF); g.stroke();
    }
    g.strokeStyle = '#e2e8f0';
    g.lineWidth = 2.5;
    g.strokeRect(nx, CY - CFG.GOAL_HALF, CFG.GOAL_DEPTH, CFG.GOAL_HALF * 2);
  }
  for (const q of POSTS) {
    g.fillStyle = '#f8fafc';
    g.strokeStyle = 'rgba(15,23,42,0.75)';
    g.lineWidth = 1.5;
    g.beginPath(); g.arc(q.x, q.y, CFG.POST_R, 0, Math.PI * 2); g.fill(); g.stroke();
  }
  pitchCache = c;
  return c;
}

function drawPitch() {
  ctx.drawImage(ensurePitchCache(), 0, 0, CFG.W, CFG.H);
}

function hexToRgb(hex) {
  const h = hex.replace('#', '');
  const v = parseInt(h.length === 3 ? h.replace(/(.)/g, '$1$1') : h, 16);
  return { r: (v >> 16) & 255, g: (v >> 8) & 255, b: v & 255 };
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

function drawTrajectory(S, p, liveAimAng) {
  const { speed, spin } = kickParams(p);
  const ang = Number.isFinite(liveAimAng) ? liveAimAng : p.aimAng;
  const sim = {
    x: S.ball.x, y: S.ball.y,
    vx: Math.cos(ang) * speed, vy: Math.sin(ang) * speed, spin,
  };
  const isPass = p.charging === 'pass';
  const dots = [];
  ctx.beginPath();
  ctx.moveTo(sim.x, sim.y);
  for (let i = 0; i < 72; i++) {
    ballPhysicsStep(sim, CFG.DT);
    if (i % 3 === 0) ctx.lineTo(sim.x, sim.y);
    if (i % 4 === 0) dots.push({ x: sim.x, y: sim.y, alpha: (1 - i / 76) * 0.92 });
    if (sim.vx === 0 && sim.vy === 0) break;
  }
  ctx.strokeStyle = isPass ? 'rgba(248,250,252,0.35)' : 'rgba(251,191,36,0.45)';
  ctx.lineWidth = 2;
  ctx.setLineDash([4, 4]);
  ctx.stroke();
  ctx.setLineDash([]);
  for (let i = 0; i < dots.length; i++) {
    const d = dots[i];
    ctx.fillStyle = isPass ? `rgba(248,250,252,${d.alpha})` : `rgba(251,191,36,${d.alpha})`;
    ctx.beginPath(); ctx.arc(d.x, d.y, 2.4, 0, Math.PI * 2); ctx.fill();
  }
}

function drawPlayers(S, prevS, a, time, debug) {
  const offsideSet = Array.isArray(S.offsideFlags) ? new Set(S.offsideFlags) : null;
  const afkSlots = new Set((net.roomState?.clients || [])
    .filter((client) => client.afk && client.team !== null && client.slot !== null)
    .map((client) => `${client.team}:${client.slot}`));
  for (let idx = 0; idx < S.players.length; idx++) {
    const p = S.players[idx];
    const prevP = prevS?.players?.[idx];
    const canInterp = prevP && prevP.id === p.id && Math.hypot(p.x - prevP.x, p.y - prevP.y) < 120;
    const x = canInterp ? lerp(prevP.x, p.x, a) : p.x;
    const y = canInterp ? lerp(prevP.y, p.y, a) : p.y;
    const R = CFG.PLAYER_R;
    const isMe = p.clientId !== null && p.clientId === net.clientId;
    const isRemoteHuman = p.clientId !== null && p.clientId !== net.clientId;
    const isAfkAi = afkSlots.has(`${p.team}:${p.slot}`);

    ctx.fillStyle = 'rgba(0,0,0,0.34)';
    ctx.beginPath(); ctx.ellipse(x + 2.5, y + 4, R, R * 0.72, 0, 0, Math.PI * 2); ctx.fill();

    if (isMe) {
      const pulse = 0.65 + Math.sin(time * 4.5) * 0.2;
      ctx.strokeStyle = `rgba(255,255,255,${pulse})`;
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(x, y, R + 5.5, 0, Math.PI * 2); ctx.stroke();
    } else if (isRemoteHuman) {
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.78)';
      ctx.lineWidth = 1.8;
      ctx.beginPath(); ctx.arc(x, y, R + 4.8, 0, Math.PI * 2); ctx.stroke();
    }

    if (S.controllerId === p.id) {
      ctx.strokeStyle = 'rgba(250,204,21,0.85)';
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(x, y, R + 2.5, 0, Math.PI * 2); ctx.stroke();
    }
    if (p.lungeKind) {
      ctx.strokeStyle = 'rgba(255,255,255,0.42)';
      ctx.lineWidth = 4;
      ctx.lineCap = 'round';
      ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x - p.vx * 0.08, y - p.vy * 0.08); ctx.stroke();
      ctx.lineCap = 'butt';
    }

    ctx.globalAlpha = p.stun > 0 ? 0.55 : 1;
    const baseCol = playerColor(S, p);
    ctx.fillStyle = baseCol;
    ctx.beginPath(); ctx.arc(x, y, R, 0, Math.PI * 2); ctx.fill();

    const sheen = ctx.createRadialGradient(x - R * 0.3, y - R * 0.3, 1, x, y, R);
    sheen.addColorStop(0, 'rgba(255,255,255,0.24)');
    sheen.addColorStop(1, 'rgba(0,0,0,0.22)');
    ctx.fillStyle = sheen;
    ctx.beginPath(); ctx.arc(x, y, R, 0, Math.PI * 2); ctx.fill();

    ctx.strokeStyle = 'rgba(15,23,42,0.7)';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.fillStyle = '#f8fafc';
    ctx.beginPath();
    ctx.arc(x + Math.cos(p.dir) * (R + 1.5), y + Math.sin(p.dir) * (R + 1.5), 2.3, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = isLightColor(baseCol) ? '#0f172a' : '#f8fafc';
    ctx.font = 'bold 10.5px Inter, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(p.number), x, y + 0.5);
    ctx.globalAlpha = 1;

    if (isMe) {
      ctx.fillStyle = 'rgba(15,23,42,0.78)';
      roundRectPath(x - 21, y - R - 26, 42, 13, 4);
      ctx.fill();
      ctx.fillStyle = '#f8fafc';
      ctx.font = '600 9px Inter, system-ui, sans-serif';
      ctx.fillText(p.role, x, y - R - 19);

      ctx.fillStyle = 'rgba(15,23,42,0.7)';
      roundRectPath(x - 16, y + R + 6, 32, 4, 2);
      ctx.fill();
      ctx.fillStyle = p.exhausted ? '#ef4444' : '#10b981';
      const sw = 32 * (p.stamina / CFG.STAMINA_MAX);
      if (sw > 0.5) { roundRectPath(x - 16, y + R + 6, sw, 4, 2); ctx.fill(); }

      if (p.charging) {
        ctx.fillStyle = 'rgba(15,23,42,0.8)';
        roundRectPath(x - 18, y - R - 11, 36, 5, 2.5);
        ctx.fill();
        ctx.fillStyle = p.charging === 'pass' ? '#f8fafc' : '#f59e0b';
        const cw = 36 * p.charge;
        if (cw > 0.5) { roundRectPath(x - 18, y - R - 11, cw, 5, 2.5); ctx.fill(); }
      }
    } else if (isRemoteHuman) {
      ctx.fillStyle = 'rgba(15,23,42,0.72)';
      roundRectPath(x - 18, y - R - 20, 36, 11, 3.5);
      ctx.fill();
      ctx.fillStyle = '#7dd3fc';
      ctx.font = '600 8.5px Inter, system-ui, sans-serif';
      ctx.fillText(p.role, x, y - R - 14.2);
    }

    if (isAfkAi) {
      ctx.fillStyle = 'rgba(124, 45, 18, 0.92)';
      roundRectPath(x - 43, y - R - 33, 86, 13, 4);
      ctx.fill();
      ctx.fillStyle = '#ffedd5';
      ctx.font = '700 8px Inter, system-ui, sans-serif';
      ctx.fillText('AFK-AI playing', x, y - R - 26.5);
    }

    if (debug) {
      ctx.fillStyle = '#fef08a';
      ctx.font = '9px monospace';
      ctx.fillText(p.state, x, y - R - (isMe ? 34 : 10));
      if (offsideSet && offsideSet.has(p.id)) { ctx.fillStyle = '#facc15'; ctx.fillText('OFF', x, y + R + 18); }
      ctx.strokeStyle = 'rgba(255,255,255,0.35)';
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(p.anchor.x, p.anchor.y); ctx.stroke();
      ctx.strokeRect(p.anchor.x - 3, p.anchor.y - 3, 6, 6);
      ctx.strokeStyle = '#f472b6';
      ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + p.vx * 0.2, y + p.vy * 0.2); ctx.stroke();
      if (!isMe) {
        ctx.fillStyle = 'rgba(0,0,0,0.5)'; ctx.fillRect(x - 12, y + R + 4, 24, 3);
        ctx.fillStyle = '#10b981'; ctx.fillRect(x - 12, y + R + 4, 24 * (p.stamina / CFG.STAMINA_MAX), 3);
      }
    }
  }
}

function drawBall(S, prevS, a) {
  const b = S.ball;
  const prevB = prevS?.ball;
  const canInterp = prevB && Math.hypot(b.x - prevB.x, b.y - prevB.y) < 160;
  const x = canInterp ? lerp(prevB.x, b.x, a) : b.x;
  const y = canInterp ? lerp(prevB.y, b.y, a) : b.y;

  ctx.fillStyle = 'rgba(0,0,0,0.38)';
  ctx.beginPath(); ctx.ellipse(x + 2, y + 3.2, CFG.BALL_R, CFG.BALL_R * 0.78, 0, 0, Math.PI * 2); ctx.fill();

  ctx.fillStyle = '#e2e8f0';
  ctx.beginPath(); ctx.arc(x, y, CFG.BALL_R, 0, Math.PI * 2); ctx.fill();

  ctx.fillStyle = '#ffffff';
  ctx.beginPath(); ctx.arc(x - 1.5, y - 1.5, CFG.BALL_R * 0.55, 0, Math.PI * 2); ctx.fill();

  ctx.fillStyle = 'rgba(15,23,42,0.72)';
  ctx.beginPath(); ctx.arc(x + 1, y - 0.5, CFG.BALL_R * 0.34, 0, Math.PI * 2); ctx.fill();

  ctx.strokeStyle = 'rgba(15,23,42,0.85)';
  ctx.lineWidth = 1;
  ctx.beginPath(); ctx.arc(x, y, CFG.BALL_R, 0, Math.PI * 2); ctx.stroke();
}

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

  const total = (S.half - 1) * S.halfLength + Math.min(S.clock, S.halfLength);
  ctx.fillStyle = '#052e1e';
  ctx.font = '700 13px Inter, system-ui, sans-serif';
  ctx.fillText(`${fmtClock(total)}  ${S.half === 1 ? '1H' : '2H'}`, bx + 326, by + bh / 2 + 0.5);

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
  ctx.fillStyle = 'rgba(148, 163, 184, 0.85)';
  const fh = FORMATIONS[S.opts.formations[0]].name, fa = FORMATIONS[S.opts.formations[1]].name;
  const playersInRoom = net.roomState ? net.roomState.clients.length : 1;
  const suffix = touchInput.active ? '' : '   ·   Esc menu · B debug';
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
    ctx.fillText(`phase:${S.phase}  tick:${S.tick}  ctrl:${S.controllerId || '-'}  last:${S.lastTouchId || '-'}`, 10, 22);
  }
}


function drawReticle(S) {
  const me = myPlayer(S);
  if (!me) return;
  if (touchInput.active) {
    const ang = computeLocalAim(me);
    const ax = me.x + Math.cos(ang) * 34;
    const ay = me.y + Math.sin(ang) * 34;
    ctx.strokeStyle = me.charging ? 'rgba(251, 191, 36, 0.9)' : 'rgba(255, 255, 255, 0.55)';
    ctx.lineWidth = 1.6;
    ctx.beginPath(); ctx.arc(ax, ay, 4.5, 0, Math.PI * 2); ctx.stroke();
    return;
  }
  const m = input.mouse;
  ctx.strokeStyle = 'rgba(255,255,255,0.78)';
  ctx.lineWidth = 1.5;
  ctx.beginPath(); ctx.arc(m.x, m.y, 7, 0, Math.PI * 2); ctx.stroke();
  ctx.fillStyle = 'rgba(255,255,255,0.9)';
  ctx.beginPath(); ctx.arc(m.x, m.y, 1.8, 0, Math.PI * 2); ctx.fill();
}

function render(S, prevS, a, debug) {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = '#0a0f16';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  const { z, tx, ty } = getWorldTransform();
  ctx.setTransform(z, 0, 0, z, tx, ty);
  drawPitch();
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
  drawPlayers(S, prevS, a, time, debug);
  drawBall(S, prevS, a);
  drawReticle(S);

  // Draw HUD in screen space so it stays fixed on screen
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
  const showHud = app.mode === 'play' && !app.paused && !app.settingsOpen;
  const showTouch = app.settingsOpen || (app.mode === 'play' && !app.paused && touchInput.active && menu.humanTeam !== 'spectate');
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
  if (app.paused) return;
  markActivity();
  if (e.code === 'KeyE' && !e.repeat && (settings.controlMode !== 'mouse' || touchInput.active)) input.tackleQueued = true;
  input.keys[e.code] = true;
});
window.addEventListener('keyup', (e) => { input.keys[e.code] = false; });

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
    // Room status updates do not include a snapshot. Keep the current screen
    // until a welcome/state message gives us match data to render.
    if (net.currSnap || app.S) showPlayView(net.currSnap || app.S);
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
        }
        break;
      case 'room_state':
        applyRoomState(msg.roomState);
        break;
      case 'match_started':
        net.prevSnap = null;
        net.currSnap = null;
        if (msg.snapshot) applySnapshot(msg.snapshot);
        if (msg.roomState) applyRoomState(msg.roomState);
        showPlayView(msg.snapshot);
        break;
      case 'state':
        if (msg.snapshot) {
          applySnapshot(msg.snapshot);
          if (net.roomState?.mode === 'play' && app.mode !== 'play') {
            showPlayView(msg.snapshot);
          }
        }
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

  const S = net.currSnap || app.S;
  const a = (S && net.prevSnap && app.mode === 'play' && !app.paused)
    ? clamp((now - net.snapTime) / Math.max(16, net.snapInterval), 0, 1)
    : 1;

  const preloaderEl = $('preloader');
  if (!preloaderEl || preloaderEl.classList.contains('hidden')) {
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
  ['tutorial', 'modeScreen', 'roomScreen', 'customizerScreen', 'quickJoinScreen', 'lineupScreen', 'menu', 'fulltime'].forEach((id) => {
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
        net.prevSnap = null;
        net.currSnap = null;
        if (msg.snapshot) applySnapshot(msg.snapshot);
        if (msg.roomState) applyRoomState(msg.roomState);
        showPlayView(msg.snapshot);
        break;
      case 'state':
        if (msg.snapshot) {
          applySnapshot(msg.snapshot);
          if (net.roomState?.mode === 'play' && app.mode !== 'play') {
            showPlayView(msg.snapshot);
          }
        }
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
  const soloRoom = generateRoomCode();
  flowState.isNewRoom = true;
  flowState.roomName = soloRoom;
  flowState.maxHumans = 1;
  connectRoomWithIntent(soloRoom, 'create');
  renderCustomizerUI();
  fadeTransitionOverlay($('modeScreen'), $('customizerScreen'));
});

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
