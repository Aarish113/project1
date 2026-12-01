'use strict';
/* =====================================================================
   5v5 FOOTBALL — PHASE 1 LOCAL SANDBOX (no networking)

   1. Config & formations
   2. Math helpers
   3. SIMULATION  (pure logic — no DOM/canvas; portable to a Durable Object)
   4. Input
   5. Rendering
   6. Menu wiring & main loop
   ===================================================================== */

/* ===================== 1. CONFIG & FORMATIONS ===================== */
const CFG = {
  W: 1200, H: 800,                         // logical world size
  FX0: 60, FX1: 1140, FY0: 60, FY1: 740,   // pitch boundary lines
  GOAL_HALF: 80, GOAL_DEPTH: 28, POST_R: 5,
  BOX_DEPTH: 170, BOX_HALF: 200,           // penalty box
  AREA_DEPTH: 60, AREA_HALF: 110,          // 6-yard area
  PEN_SPOT: 130, CENTER_R: 90,

  DT: 1 / 60,                              // fixed simulation step

  PLAYER_R: 12, BALL_R: 6,
  JOG: 150, SPRINT: 235, ACCEL: 7, DRIBBLE_MULT: 0.88,
  STAMINA_MAX: 100, STAMINA_DRAIN: 20, STAMINA_REGEN: 9, STAMINA_RECOVER: 30,

  FRICTION: 0.985,                         // per 1/60 s, applied time-based
  POST_DAMP: 0.6,
  CONTROL_EXTRA: 6, MAX_CONTROL_SPEED: 520, DRIBBLE_PULL: 14,

  PASS_MIN: 220, PASS_MAX: 820,
  SHOT_MIN: 450, SHOT_MAX: 1150,
  THROW_MAX: 480,
  CHARGE_TIME: 0.9,
  MAGNUS: 0.9, SPIN_DECAY: 0.985, MAX_SPIN: 0.7,
  KICK_COOLDOWN: 0.22,

  TACKLE_SPEED: 330, TACKLE_TIME: 0.28, TACKLE_COOLDOWN: 1.0, STUN_TIME: 0.45,
  GK_DIVE_SPEED: 380, GK_DIVE_TIME: 0.45, GK_REACH: 14,

  BOT_REACTION_MIN: 0.12, BOT_REACTION_MAX: 0.28,
  SHOOT_RANGE: 340,
  RESTART_DELAY: 1.0, GOAL_PAUSE: 2.2, HALFTIME_PAUSE: 3,
  KEEP_AWAY: 75,

  COLORS: { home: '#e63946', away: '#3b82f6', homeGK: '#facc15', awayGK: '#22c55e' },
};

const FW = CFG.FX1 - CFG.FX0;
const FH = CFG.FY1 - CFG.FY0;
const CX = (CFG.FX0 + CFG.FX1) / 2;
const CY = (CFG.FY0 + CFG.FY1) / 2;
const LAMBDA = -Math.log(CFG.FRICTION) * 60;   // continuous friction rate (1/s)
const TEAM_NAMES = ['HOME', 'AWAY'];
const SHIRT_NUMBERS = [1, 4, 8, 7, 9];

// Positions in "team space": x = 0 own goal → 1 opponent goal, y = 0 top → 1 bottom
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

/* ===================== 2. MATH HELPERS ===================== */
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, t) => a + (b - a) * t;
const rand = (a, b) => a + Math.random() * (b - a);
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

function angDiff(a, b) {
  let d = b - a;
  while (d > Math.PI) d -= 2 * Math.PI;
  while (d < -Math.PI) d += 2 * Math.PI;
  return d;
}
const lerpAngle = (a, b, t) => a + angDiff(a, b) * t;

function distToSegment(p, a, b) {
  const abx = b.x - a.x, aby = b.y - a.y;
  const l2 = abx * abx + aby * aby;
  if (!l2) return { d: dist(p, a), t: 0 };
  const t = ((p.x - a.x) * abx + (p.y - a.y) * aby) / l2;
  const tc = clamp(t, 0, 1);
  return { d: Math.hypot(p.x - (a.x + abx * tc), p.y - (a.y + aby * tc)), t };
}

const clampField = (pt) => ({
  x: clamp(pt.x, CFG.FX0 + 8, CFG.FX1 - 8),
  y: clamp(pt.y, CFG.FY0 + 8, CFG.FY1 - 8),
});

/* ===================== 3. SIMULATION ===================== */

// ---------- Geometry relative to a team's attacking direction ----------
function progress(S, team, x) {
  return S.attackDir[team] === 1 ? (x - CFG.FX0) / FW : (CFG.FX1 - x) / FW;
}
function progressToX(S, team, pr) {
  return S.attackDir[team] === 1 ? CFG.FX0 + pr * FW : CFG.FX1 - pr * FW;
}
function teamToWorld(S, team, tx, ty) {
  return { x: progressToX(S, team, tx), y: CFG.FY0 + ty * FH };
}
function oppGoal(S, team) { return { x: S.attackDir[team] === 1 ? CFG.FX1 : CFG.FX0, y: CY }; }
function ownGoal(S, team) { return { x: S.attackDir[team] === 1 ? CFG.FX0 : CFG.FX1, y: CY }; }
function inOwnBox(S, team, pt) {
  const pr = progress(S, team, pt.x);
  return pr >= -0.03 && pr * FW <= CFG.BOX_DEPTH && Math.abs(pt.y - CY) <= CFG.BOX_HALF;
}

// ---------- Match creation ----------
function createMatch(opts) {
  const S = {
    opts,
    teamNames: opts.teamNames || [...TEAM_NAMES],
    teamColors: opts.teamColors || [CFG.COLORS.home, CFG.COLORS.away],
    players: [],
    ball: { x: CX, y: CY, vx: 0, vy: 0, spin: 0, px: CX, py: CY },
    score: [0, 0],
    clock: 0,
    half: 1,
    halfLength: opts.halfMinutes * 60,
    attackDir: [1, -1],          // home attacks right in 1st half
    phase: 'restart',            // 'play' | 'restart' | 'goal' | 'halftime' | 'fulltime'
    phaseTimer: 0,
    restart: null,
    controller: null,
    lastTouch: null,
    offsideFlags: new Set(),
    message: '',
    messageTimer: 0,
    kickoffTeam: 0,
    human: null,
  };

  for (let t = 0; t < 2; t++) {
    const f = FORMATIONS[opts.formations[t]];
    f.slots.forEach((s, i) => {
      const p = {
        id: (t === 0 ? 'H' : 'A') + (i + 1),
        team: t, slot: i, role: s.role, base: { x: s.x, y: s.y }, number: SHIRT_NUMBERS[i],
        x: 0, y: 0, px: 0, py: 0, vx: 0, vy: 0, dir: t === 0 ? 0 : Math.PI,
        moveX: 0, moveY: 0, sprint: false,
        stamina: CFG.STAMINA_MAX, exhausted: false,
        kickCooldown: 0, stun: 0, tackleCd: 0, lunge: 0, lungeKind: null,
        thinkTimer: Math.random() * 0.2, holdTime: 0, safe: 0,
        isHuman: t === opts.humanTeam && i === opts.humanSlot,
        jitter: { x: 0, y: 0 }, jitterTimer: 0,
        charging: null, charge: 0, curve: 0, aimAng: 0,
        state: 'idle', anchor: { x: 0, y: 0 },
        speedMult: 1, passMult: 1, shotMult: 1,   // hooks for Phase 3 archetypes
      };
      S.players.push(p);
      if (p.isHuman) S.human = p;
    });
  }
  setupKickoff(S, 0);
  return S;
}

function showMessage(S, text, dur = 2) { S.message = text; S.messageTimer = dur; }

// ---------- Kickoffs & restarts ----------
function clearCharges(S) {
  for (const p of S.players) { p.charging = null; p.charge = 0; p.curve = 0; }
}

function setupKickoff(S, team) {
  for (const p of S.players) {
    const tx = p.role === 'GK' ? 0.03 : Math.min(p.base.x * 0.8, 0.45);
    const w = teamToWorld(S, p.team, tx, p.base.y);
    p.x = p.px = w.x; p.y = p.py = w.y;
    p.vx = p.vy = 0; p.lunge = 0; p.lungeKind = null; p.stun = 0;
    p.charging = null; p.charge = 0; p.curve = 0;
    p.dir = S.attackDir[p.team] === 1 ? 0 : Math.PI;
    if (p.team !== team && p.role !== 'GK') {
      let dx = p.x - CX, dy = p.y - CY, d = Math.hypot(dx, dy);
      if (d < CFG.CENTER_R + 15) {
        if (d < 1) { dx = -S.attackDir[p.team]; dy = 0; d = 1; }
        p.x = p.px = CX + (dx / d) * (CFG.CENTER_R + 15);
        p.y = p.py = CY + (dy / d) * (CFG.CENTER_R + 15);
      }
    }
  }
  S.kickoffTeam = team;
  setRestart(S, 'kickoff', team, CX, CY);
}

function restartDir(S, type, team, x, y) {
  const g = oppGoal(S, team);
  let dx, dy;
  if (type === 'throwin') { dx = S.attackDir[team] * 0.5; dy = y < CY ? 1 : -1; }
  else if (type === 'corner') { dx = (g.x - S.attackDir[team] * 120) - x; dy = CY - y; }
  else { dx = g.x - x; dy = g.y - y; }
  const l = Math.hypot(dx, dy) || 1;
  return { x: dx / l, y: dy / l };
}

function setRestart(S, type, team, x, y, msg) {
  S.phase = 'restart';
  S.phaseTimer = 0;
  const b = S.ball;
  b.x = b.px = x; b.y = b.py = y; b.vx = b.vy = b.spin = 0;
  S.controller = null;
  S.offsideFlags.clear();
  clearCharges(S);

  const mates = S.players.filter((p) => p.team === team);
  const outfield = mates.filter((p) => p.role !== 'GK');
  const spot = { x, y };
  let taker;
  if (type === 'goalkick') taker = mates.find((p) => p.role === 'GK');
  else if (type === 'kickoff') taker = outfield.find((p) => p.isHuman) || outfield.reduce((a, c) => (c.base.x > a.base.x ? c : a));
  else taker = outfield.reduce((a, c) => (dist(c, spot) < dist(a, spot) ? c : a));

  const d = restartDir(S, type, team, x, y);
  taker.dir = Math.atan2(d.y, d.x);
  const off = CFG.PLAYER_R + CFG.BALL_R + 4;
  taker.x = taker.px = x - d.x * off;
  taker.y = taker.py = y - d.y * off;
  taker.vx = taker.vy = 0;

  S.restart = { type, team, taker, x, y };
  if (msg) showMessage(S, msg, 1.6);
}

function holdRestart(S) {
  const R = S.restart, b = S.ball;
  b.x = R.x; b.y = R.y; b.vx = b.vy = 0;
  const t = R.taker, off = CFG.PLAYER_R + CFG.BALL_R + 4;
  t.x = R.x - Math.cos(t.dir) * off;
  t.y = R.y - Math.sin(t.dir) * off;
  t.vx = t.vy = 0;
  for (const p of S.players) {
    if (p.team === R.team) continue;
    const dx = p.x - b.x, dy = p.y - b.y, d = Math.hypot(dx, dy);
    if (d < CFG.KEEP_AWAY && d > 0.01) {
      p.x = b.x + (dx / d) * CFG.KEEP_AWAY;
      p.y = b.y + (dy / d) * CFG.KEEP_AWAY;
    }
  }
}

// ---------- Touches, offside, goals ----------
function registerTouch(S, p) {
  if (S.offsideFlags.size) {
    const flagged = S.offsideFlags.has(p.id);
    S.offsideFlags.clear();
    if (flagged) {
      const pos = clampField(p);
      setRestart(S, 'freekick', 1 - p.team, pos.x, pos.y, 'OFFSIDE!');
      return false;
    }
  }
  S.lastTouch = p;
  return true;
}

function offsideLine(S, team) {
  // second-last opponent's progress from the attacking team's view
  const prs = S.players.filter((q) => q.team !== team).map((q) => progress(S, team, q.x)).sort((a, b) => b - a);
  return prs[1] ?? 1;
}

function isOffsidePos(S, m) {
  if (!S.opts.offside) return false;
  const pr = progress(S, m.team, m.x);
  return pr > 0.5 && pr > progress(S, m.team, S.ball.x) + 0.005 && pr > offsideLine(S, m.team) + 0.005;
}

function computeOffside(S, kicker, restartType) {
  if (!S.opts.offside) return;
  if (restartType === 'throwin' || restartType === 'goalkick' || restartType === 'corner') return;
  for (const m of S.players) {
    if (m.team === kicker.team && m !== kicker && isOffsidePos(S, m)) S.offsideFlags.add(m.id);
  }
}

function goalScored(S, team) {
  const lt = S.lastTouch;
  const who = lt && lt.team === team ? `#${lt.number} ${lt.role}` : 'Own goal';
  S.score[team]++;
  S.phase = 'goal';
  S.phaseTimer = 0;
  S.kickoffTeam = 1 - team;
  S.controller = null;
  clearCharges(S);
  S.ball.vx = S.ball.vy = 0;
  showMessage(S, `GOAL! ${S.teamNames[team]} — ${who}`, CFG.GOAL_PAUSE);
}

function checkOut(S) {
  const b = S.ball, r = CFG.BALL_R;
  const ltTeam = S.lastTouch ? S.lastTouch.team : 0;

  if (b.y < CFG.FY0 - r || b.y > CFG.FY1 + r) {
    const x = clamp(b.x, CFG.FX0 + 5, CFG.FX1 - 5);
    const y = b.y < CY ? CFG.FY0 + 2 : CFG.FY1 - 2;
    setRestart(S, 'throwin', 1 - ltTeam, x, y, `THROW-IN — ${S.teamNames[1 - ltTeam]}`);
    return;
  }
  if (b.x < CFG.FX0 - r || b.x > CFG.FX1 + r) {
    const leftSide = b.x < CX;
    const defTeam = leftSide ? (S.attackDir[0] === 1 ? 0 : 1) : (S.attackDir[0] === 1 ? 1 : 0);
    if (Math.abs(b.y - CY) < CFG.GOAL_HALF) { goalScored(S, 1 - defTeam); return; }
    if (ltTeam === defTeam) {
      const x = leftSide ? CFG.FX0 + 4 : CFG.FX1 - 4;
      const y = b.y < CY ? CFG.FY0 + 4 : CFG.FY1 - 4;
      setRestart(S, 'corner', 1 - defTeam, x, y, `CORNER — ${S.teamNames[1 - defTeam]}`);
    } else {
      const x = leftSide ? CFG.FX0 + CFG.AREA_DEPTH : CFG.FX1 - CFG.AREA_DEPTH;
      setRestart(S, 'goalkick', defTeam, x, CY, `GOAL KICK — ${S.teamNames[defTeam]}`);
    }
  }
}

function awardFoul(S, fouler, victim) {
  const team = victim.team;
  if (inOwnBox(S, fouler.team, victim)) {
    const x = progressToX(S, fouler.team, CFG.PEN_SPOT / FW);
    setRestart(S, 'penalty', team, x, CY, `PENALTY! — ${S.teamNames[team]}`);
  } else {
    const pos = clampField(victim);
    setRestart(S, 'freekick', team, pos.x, pos.y, `FOUL! Free kick — ${S.teamNames[team]}`);
  }
}

// ---------- Kicking ----------
function controlRange(S, p) {
  let r = CFG.PLAYER_R + CFG.BALL_R + CFG.CONTROL_EXTRA;
  if (p.role === 'GK' && inOwnBox(S, p.team, p)) r += p.lungeKind === 'dive' ? CFG.GK_REACH : CFG.GK_REACH * 0.4;
  return r;
}

function canKick(S, p) {
  if (p.kickCooldown > 0 || p.stun > 0) return false;
  if (S.controller === p) return true;
  if (S.controller) return false;
  return dist(p, S.ball) < controlRange(S, p) + 6;
}

function doKick(S, p, ang, speed, spin) {
  const b = S.ball;
  let restartType = null;
  if (S.phase === 'restart') {
    if (!S.restart || S.restart.taker !== p) return false;
    restartType = S.restart.type;
    if (restartType === 'throwin') { speed = Math.min(speed, CFG.THROW_MAX); spin = 0; }
    S.phase = 'play';
    S.restart = null;
  } else if (S.phase !== 'play' || !canKick(S, p)) {
    return false;
  }
  if (!registerTouch(S, p)) return false;
  b.vx = Math.cos(ang) * speed;
  b.vy = Math.sin(ang) * speed;
  b.spin = clamp(spin, -CFG.MAX_SPIN, CFG.MAX_SPIN);
  S.controller = null;
  p.kickCooldown = CFG.KICK_COOLDOWN;
  p.holdTime = 0;
  computeOffside(S, p, restartType);
  return true;
}

function executePass(S, p, target) {
  const b = S.ball;
  const d = dist(b, target);
  const speed = clamp(d * LAMBDA + 170, CFG.PASS_MIN, CFG.PASS_MAX) * p.passMult;
  const ang = Math.atan2(target.y - b.y, target.x - b.x) + rand(-0.035, 0.035);
  return doKick(S, p, ang, speed, 0);
}

function startTackle(S, p) {
  if (p.tackleCd > 0 || p.stun > 0 || p.lunge > 0 || S.controller === p) return;
  p.tackleCd = CFG.TACKLE_COOLDOWN;
  p.lunge = CFG.TACKLE_TIME;
  p.lungeKind = 'tackle';
  p.vx = Math.cos(p.dir) * CFG.TACKLE_SPEED;
  p.vy = Math.sin(p.dir) * CFG.TACKLE_SPEED;
}

function startDive(p, ang) {
  if (p.lunge > 0 || p.stun > 0) return;
  p.lunge = CFG.GK_DIVE_TIME;
  p.lungeKind = 'dive';
  p.vx = Math.cos(ang) * CFG.GK_DIVE_SPEED;
  p.vy = Math.sin(ang) * CFG.GK_DIVE_SPEED;
}

// ---------- Physics ----------
function ballPhysicsStep(b, dt) {
  const sp = Math.hypot(b.vx, b.vy);
  // Magnus effect: lateral acceleration perpendicular to velocity (speed preserved)
  if (Math.abs(b.spin) > 0.01 && sp > 30) {
    const nx = -b.vy / sp, ny = b.vx / sp;
    const a = b.spin * CFG.MAGNUS * sp;
    b.vx += nx * a * dt; b.vy += ny * a * dt;
    const ns = Math.hypot(b.vx, b.vy);
    b.vx *= sp / ns; b.vy *= sp / ns;
  }
  b.spin *= Math.pow(CFG.SPIN_DECAY, dt * 60);
  const f = Math.pow(CFG.FRICTION, dt * 60);      // time-based friction
  b.vx *= f; b.vy *= f;
  if (Math.hypot(b.vx, b.vy) < 3) { b.vx = 0; b.vy = 0; }
  b.x += b.vx * dt; b.y += b.vy * dt;
}

const POSTS = [
  { x: CFG.FX0, y: CY - CFG.GOAL_HALF }, { x: CFG.FX0, y: CY + CFG.GOAL_HALF },
  { x: CFG.FX1, y: CY - CFG.GOAL_HALF }, { x: CFG.FX1, y: CY + CFG.GOAL_HALF },
];

function updateBall(S, dt) {
  const b = S.ball;
  ballPhysicsStep(b, dt);
  for (const q of POSTS) {
    const dx = b.x - q.x, dy = b.y - q.y, d = Math.hypot(dx, dy), m = CFG.POST_R + CFG.BALL_R;
    if (d < m && d > 0) {
      const nx = dx / d, ny = dy / d;
      b.x = q.x + nx * m; b.y = q.y + ny * m;
      const vn = b.vx * nx + b.vy * ny;
      if (vn < 0) {
        b.vx -= (1 + CFG.POST_DAMP) * vn * nx;
        b.vy -= (1 + CFG.POST_DAMP) * vn * ny;
        b.spin *= 0.3;
        showMessage(S, 'OFF THE POST!', 1);
      }
    }
  }
}

function integratePlayer(S, p, dt) {
  if (p.stun > 0) { p.moveX = 0; p.moveY = 0; p.sprint = false; }
  const moving = p.moveX !== 0 || p.moveY !== 0;
  let maxS = CFG.JOG * p.speedMult;
  const sprinting = p.sprint && moving && !p.exhausted;

  if (sprinting) {
    maxS = CFG.SPRINT * p.speedMult;
    p.stamina -= CFG.STAMINA_DRAIN * dt;
    if (p.stamina <= 0) { p.stamina = 0; p.exhausted = true; }
  } else {
    p.stamina = Math.min(CFG.STAMINA_MAX, p.stamina + CFG.STAMINA_REGEN * dt * (moving ? 1 : 1.6));
    if (p.exhausted && p.stamina >= CFG.STAMINA_RECOVER) p.exhausted = false;
  }
  if (S.controller === p) maxS *= CFG.DRIBBLE_MULT;

  if (p.lunge > 0) {
    p.lunge -= dt;
    const f = Math.pow(0.97, dt * 60);
    p.vx *= f; p.vy *= f;
    if (p.lunge <= 0) {
      if (p.lungeKind === 'dive') p.stun = 0.35;   // time to get up
      p.lunge = 0; p.lungeKind = null;
    }
  } else {
    const sp = Math.hypot(p.vx, p.vy);
    let turn = 1;
    if (sp > 20 && moving) {
      const ml = Math.hypot(p.moveX, p.moveY);
      const dot = (p.vx * p.moveX + p.vy * p.moveY) / (sp * ml);
      turn = 0.45 + 0.55 * (dot + 1) / 2;          // turning drag
    }
    const k = Math.min(1, CFG.ACCEL * turn * dt);
    p.vx += (p.moveX * maxS - p.vx) * k;
    p.vy += (p.moveY * maxS - p.vy) * k;
  }

  p.x += p.vx * dt;
  p.y += p.vy * dt;

  const sp2 = Math.hypot(p.vx, p.vy);
  if (p.isHuman && p.charging) p.dir = lerpAngle(p.dir, p.aimAng, 0.35);
  else if (sp2 > 15 && p.lungeKind !== 'dive') p.dir = lerpAngle(p.dir, Math.atan2(p.vy, p.vx), Math.min(1, 10 * dt));

  p.x = clamp(p.x, CFG.FX0 - 30, CFG.FX1 + 30);
  p.y = clamp(p.y, CFG.FY0 - 30, CFG.FY1 + 30);

  if (p.role === 'GK') {   // keepers stay inside their box
    const pr = clamp(progress(S, p.team, p.x), -0.01, CFG.BOX_DEPTH / FW);
    p.x = progressToX(S, p.team, pr);
    p.y = clamp(p.y, CY - CFG.BOX_HALF, CY + CFG.BOX_HALF);
  }
}

function resolvePlayerCollisions(S) {
  const P = S.players, min = CFG.PLAYER_R * 2;
  for (let i = 0; i < P.length; i++) {
    for (let j = i + 1; j < P.length; j++) {
      const a = P[i], b = P[j];
      const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy);
      if (d < min && d > 0.001) {
        const o = (min - d) / 2, nx = dx / d, ny = dy / d;
        a.x -= nx * o; a.y -= ny * o;
        b.x += nx * o; b.y += ny * o;
      }
    }
  }
}

function dampPlayers(S, dt) {
  const f = Math.pow(0.9, dt * 60);
  for (const p of S.players) {
    p.vx *= f; p.vy *= f;
    p.x += p.vx * dt; p.y += p.vy * dt;
  }
}

// ---------- Possession, dribbling, tackles ----------
function poke(S, def, cur) {
  const b = S.ball;
  const a = Math.atan2(b.y - def.y, b.x - def.x) + rand(-0.6, 0.6);
  const sp = rand(120, 220);
  b.vx = Math.cos(a) * sp + cur.vx * 0.3;
  b.vy = Math.sin(a) * sp + cur.vy * 0.3;
  S.controller = null;
  cur.kickCooldown = 0.35;
  def.kickCooldown = 0.08;
  registerTouch(S, def);
}

function updateControl(S) {
  const b = S.ball;
  let cur = S.controller;
  if (cur && (dist(cur, b) > controlRange(S, cur) + 10 || cur.stun > 0)) { S.controller = cur = null; }

  let best = null, bd = Infinity;
  for (const p of S.players) {
    if (p.kickCooldown > 0 || p.stun > 0) continue;
    const d = dist(p, b);
    if (d < controlRange(S, p) && d < bd) { best = p; bd = d; }
  }
  if (!best || best === cur) return;

  if (cur) {
    // An opponent closer to the ball than the carrier pokes it loose
    if (best.team !== cur.team && cur.safe <= 0 && bd < dist(cur, b)) poke(S, best, cur);
    return;
  }

  const rel = Math.hypot(b.vx - best.vx, b.vy - best.vy);
  const isKeeper = best.role === 'GK' && inOwnBox(S, best.team, b);

  if (isKeeper && rel > 300) {
    const chance = clamp(1.45 - rel / 1000, 0.25, 0.95) + (best.lungeKind === 'dive' ? 0.1 : 0);
    if (Math.random() < chance) {
      if (rel > 850) {   // parry
        b.vx = -b.vx * 0.35 + rand(-60, 60);
        b.vy = b.vy * 0.4 + rand(-220, 220);
        b.spin = 0;
        best.kickCooldown = 0.35;
        registerTouch(S, best);
        showMessage(S, 'SAVE!', 1.2);
        return;
      }
      showMessage(S, 'SAVE!', 1.2);   // catch → falls through to control
    } else {
      best.kickCooldown = 0.4;        // beaten
      return;
    }
  } else if (!isKeeper && rel > CFG.MAX_CONTROL_SPEED) {
    // Too fast to control: deflect off the body
    const d = bd || 1;
    const nx = (b.x - best.x) / d, ny = (b.y - best.y) / d;
    const vn = b.vx * nx + b.vy * ny;
    if (vn < 0) { b.vx -= 1.5 * vn * nx; b.vy -= 1.5 * vn * ny; }
    b.vx *= 0.6; b.vy *= 0.6;
    best.kickCooldown = 0.12;
    registerTouch(S, best);
    return;
  }

  if (!registerTouch(S, best)) return;
  S.controller = best;
  best.holdTime = 0;
  if (isKeeper) { best.safe = 1.2; b.vx = best.vx; b.vy = best.vy; }
}

function applyDribble(S, dt) {
  const c = S.controller;
  if (!c) return;
  const b = S.ball;
  c.holdTime += dt;
  // Micro-push: steer the ball toward a point just in front of the facing vector
  const off = CFG.PLAYER_R + CFG.BALL_R + 3;
  const tx = c.x + Math.cos(c.dir) * off;
  const ty = c.y + Math.sin(c.dir) * off;
  b.vx = c.vx + (tx - b.x) * CFG.DRIBBLE_PULL;
  b.vy = c.vy + (ty - b.y) * CFG.DRIBBLE_PULL;
  b.spin = 0;
}

function processTackles(S) {
  const b = S.ball;
  for (const p of S.players) {
    if (p.lunge <= 0 || p.lungeKind !== 'tackle') continue;
    const c = S.controller;
    if (c && c.safe > 0) continue;

    if (dist(p, b) < CFG.PLAYER_R + CFG.BALL_R + 8 && (!c || c.team !== p.team)) {
      const ang = p.dir + rand(-0.4, 0.4), sp = rand(160, 260);
      b.vx = Math.cos(ang) * sp; b.vy = Math.sin(ang) * sp;
      if (c) { c.stun = CFG.STUN_TIME; c.kickCooldown = 0.4; }
      S.controller = null;
      p.lunge = 0; p.lungeKind = null;
      p.kickCooldown = 0.15;
      if (!registerTouch(S, p)) return;
      continue;
    }

    if (S.opts.fouls && c && c.team !== p.team && dist(p, c) < CFG.PLAYER_R * 2 + 3) {
      const fx = Math.cos(c.dir), fy = Math.sin(c.dir);
      const dx = p.x - c.x, dy = p.y - c.y, l = Math.hypot(dx, dy) || 1;
      const fromBehind = (fx * dx + fy * dy) / l < -0.2;
      p.lunge = 0; p.lungeKind = null;
      if (fromBehind || Math.random() < 0.25) { awardFoul(S, p, c); return; }
      p.vx *= 0.2; p.vy *= 0.2;   // clean shoulder contact
    }
  }
}

// ---------- Tactical anchors ----------
function possessionTeam(S) {
  if (S.controller) return S.controller.team;
  return S.lastTouch ? S.lastTouch.team : null;
}

function updateAnchors(S) {
  const b = S.ball;
  const poss = possessionTeam(S);
  const ballYN = (b.y - CFG.FY0) / FH;
  for (const p of S.players) {
    if (p.role === 'GK') { p.anchor = teamToWorld(S, p.team, 0.03, 0.5); continue; }
    const ballT = progress(S, p.team, b.x);
    let tx = p.base.x + (ballT - 0.5) * 0.5;
    let ty = p.base.y + (ballYN - 0.5) * 0.35;
    if (poss !== null && poss !== p.team) { tx -= 0.06; ty = 0.5 + (ty - 0.5) * 0.75; }  // compact block
    else if (poss === p.team) { tx += 0.04; ty = 0.5 + (ty - 0.5) * 1.1; }             // stretch wide
    tx = clamp(tx, 0.08, 0.88);
    ty = clamp(ty, 0.06, 0.94);
    const w = teamToWorld(S, p.team, tx, ty);
    p.anchor = { x: w.x + p.jitter.x, y: w.y + p.jitter.y };
  }
}

// ---------- AI helpers ----------
function moveTo(p, t, allowSprint) {
  const dx = t.x - p.x, dy = t.y - p.y, d = Math.hypot(dx, dy);
  if (d < 5) { p.moveX = 0; p.moveY = 0; p.sprint = false; return d; }
  const m = Math.min(1, d / 45);
  p.moveX = (dx / d) * m;
  p.moveY = (dy / d) * m;
  p.sprint = !!allowSprint && d > 110 && p.stamina > 30;
  return d;
}

function rankToPoint(S, p, pt, excludeHuman) {
  const dp = dist(p, pt);
  let rank = 0;
  for (const q of S.players) {
    if (q === p || q.team !== p.team || q.role === 'GK' || q.stun > 0) continue;
    if (excludeHuman && q.isHuman) continue;
    if (dist(q, pt) < dp) rank++;
  }
  return rank;
}

function rankAll(S, p, pt) {
  const dp = dist(p, pt);
  let rank = 0;
  for (const q of S.players) if (q !== p && dist(q, pt) < dp) rank++;
  return rank;
}

function nearestOpponent(S, team, pt, skipGK = false) {
  let o = null, d = Infinity;
  for (const q of S.players) {
    if (q.team === team || (skipGK && q.role === 'GK')) continue;
    const dd = dist(q, pt);
    if (dd < d) { d = dd; o = q; }
  }
  return { o, d };
}

function laneClear(S, a, b, team, margin) {
  for (const o of S.players) {
    if (o.team === team) continue;
    const r = distToSegment(o, a, b);
    if (r.t > 0.05 && r.t < 0.95 && r.d < margin) return false;
  }
  return true;
}

function bestPass(S, p, maxD = 480) {
  const b = S.ball;
  const myPr = progress(S, p.team, p.x);
  let best = null;
  for (const m of S.players) {
    if (m.team !== p.team || m === p || m.role === 'GK' || m.stun > 0) continue;
    const t = clampField({ x: m.x + m.vx * 0.45, y: m.y + m.vy * 0.45 });   // lead the runner
    const d = dist(b, t);
    if (d < 70 || d > maxD) continue;
    if (isOffsidePos(S, m)) continue;
    if (!laneClear(S, b, t, p.team, 24)) continue;
    const gain = progress(S, p.team, t.x) - myPr;
    const space = Math.min(140, nearestOpponent(S, p.team, t).d);
    const score = gain * 2.2 + space / 400 - d / 2500;
    if (!best || score > best.score) best = { mate: m, target: t, score };
  }
  return best;
}

function nearestMatePass(S, p) {
  let best = null, bd = Infinity;
  for (const m of S.players) {
    if (m.team !== p.team || m === p || m.role === 'GK') continue;
    const d = dist(m, S.ball);
    if (d < bd) { bd = d; best = m; }
  }
  return best ? { mate: best, target: { x: best.x, y: best.y } } : null;
}

function shotOpen(S, p) {
  const b = S.ball, g = oppGoal(S, p.team);
  const dx = Math.abs(g.x - b.x);
  if (Math.abs(b.y - CY) > CFG.GOAL_HALF + dx * 1.2) return false;   // angle too tight
  if (dist(b, g) < 150) return true;
  for (const o of S.players) {
    if (o.team === p.team || o.role === 'GK') continue;
    const r = distToSegment(o, b, g);
    if (r.t > 0 && r.t < 1 && r.d < 18) return false;
  }
  return true;
}

function botShoot(S, p) {
  const b = S.ball, g = oppGoal(S, p.team);
  const gk = S.players.find((q) => q.team !== p.team && q.role === 'GK');
  const side = gk && gk.y > CY ? -1 : 1;   // aim away from the keeper
  const ty = CY + side * rand(0.3, 0.68) * CFG.GOAL_HALF;
  const ang = Math.atan2(ty - b.y, g.x - b.x) + rand(-0.05, 0.05);
  const speed = rand(0.75, 1) * CFG.SHOT_MAX * p.shotMult;
  return doKick(S, p, ang, speed, rand(-0.15, 0.15));
}

function markSpot(S, p) {
  const { o, d } = nearestOpponent(S, p.team, p.anchor, true);
  if (!o || d > 160) return p.anchor;
  const g = ownGoal(S, p.team);
  const gx = g.x - o.x, gy = g.y - o.y, gl = Math.hypot(gx, gy) || 1;
  const goalSide = { x: o.x + (gx / gl) * 28, y: o.y + (gy / gl) * 28 };
  return { x: lerp(p.anchor.x, goalSide.x, 0.5), y: lerp(p.anchor.y, goalSide.y, 0.5) };
}

function supportSpot(S, p, c) {
  let ax = p.anchor.x, ay = p.anchor.y;
  let dx = ax - c.x, dy = ay - c.y, d = Math.hypot(dx, dy);
  if (d < 1) { dx = 0; dy = 1; d = 1; }
  if (d > 260) { ax = c.x + (dx / d) * 260; ay = c.y + (dy / d) * 260; }
  if (d < 100) { ax = c.x + (dx / d) * 100; ay = c.y + (dy / d) * 100; }

  // Slide away from a nearby opponent to open the passing lane
  const { o, d: od } = nearestOpponent(S, p.team, { x: ax, y: ay }, true);
  if (o && od < 45) {
    const lx = c.x - ax, ly = c.y - ay, ll = Math.hypot(lx, ly) || 1;
    const px = -ly / ll, py = lx / ll;
    const s = (o.x - ax) * px + (o.y - ay) * py > 0 ? -1 : 1;
    ax += px * s * 40; ay += py * s * 40;
  }

  // Stay onside
  if (S.opts.offside) {
    const maxPr = Math.max(offsideLine(S, p.team), progress(S, p.team, S.ball.x)) - 0.01;
    if (progress(S, p.team, ax) > maxPr) ax = progressToX(S, p.team, maxPr);
  }
  return clampField({ x: ax, y: ay });
}

// ---------- Bot brains ----------
function botWithBall(S, p) {
  const b = S.ball, g = oppGoal(S, p.team);
  p.state = 'ball';

  // Dribble toward goal, bending away from pressure and the sidelines
  let vx = g.x - p.x, vy = g.y - p.y;
  let l = Math.hypot(vx, vy) || 1;
  vx /= l; vy /= l;
  const { o, d: nd } = nearestOpponent(S, p.team, p);
  if (o && nd < 110) {
    const w = ((110 - nd) / 110) * 1.2;
    vx += ((p.x - o.x) / nd) * w;
    vy += ((p.y - o.y) / nd) * w;
  }
  if (p.y < CFG.FY0 + 60) vy += 0.8;
  if (p.y > CFG.FY1 - 60) vy -= 0.8;
  l = Math.hypot(vx, vy) || 1;
  p.moveX = vx / l; p.moveY = vy / l;
  p.sprint = nd > 160 && p.stamina > 40;

  if (p.thinkTimer > 0) return;
  p.thinkTimer = rand(CFG.BOT_REACTION_MIN, CFG.BOT_REACTION_MAX);
  if (p.holdTime < 0.25) return;

  const dGoal = dist(b, g);
  if (dGoal < 120 || (dGoal < CFG.SHOOT_RANGE && shotOpen(S, p))) { botShoot(S, p); return; }

  const pass = bestPass(S, p);
  const pressure = nd < 55;
  if (pass && (pass.score > 0.18 || pressure || p.holdTime > 2.5)) { executePass(S, p, pass.target); return; }
  if (pressure && p.holdTime > 1.2) {
    const safe = nearestMatePass(S, p);
    if (safe) executePass(S, p, safe.target);
  }
}

function gkWithBall(S, p) {
  p.state = 'gk-ball';
  p.moveX = 0; p.moveY = 0; p.sprint = false;
  if (p.holdTime < 0.8 || p.thinkTimer > 0) return;
  p.thinkTimer = 0.3;
  const pass = bestPass(S, p, 600) || nearestMatePass(S, p);
  if (pass) { executePass(S, p, pass.target); return; }
  const g = oppGoal(S, p.team);
  doKick(S, p, Math.atan2(g.y - p.y, g.x - p.x), CFG.PASS_MAX, 0);   // long punt
}

function botGK(S, p) {
  if (S.controller === p) { gkWithBall(S, p); return; }
  const b = S.ball, g = ownGoal(S, p.team);
  p.state = 'gk';

  if (S.phase === 'play') {
    // 1. Incoming shot → shuffle or dive
    const vTowards = -b.vx * S.attackDir[p.team];
    if (!S.controller && vTowards > 250 && p.lunge <= 0) {
      const t = (p.x - b.x) / b.vx;
      if (t > 0 && t < 0.6) {
        const lineY = b.y + b.vy * ((g.x - b.x) / b.vx);
        if (Math.abs(lineY - CY) < CFG.GOAL_HALF + 40) {
          const iy = b.y + b.vy * t;
          const dy = iy - p.y;
          p.state = 'save';
          if (Math.abs(dy) > CFG.PLAYER_R + 4 && t < 0.35 && p.thinkTimer <= 0) {
            startDive(p, Math.atan2(dy, S.attackDir[p.team] * 4));
            p.thinkTimer = 0.5;
          } else {
            moveTo(p, { x: p.x, y: iy }, true);
          }
          return;
        }
      }
    }
    // 2. Loose ball in the box and keeper is closest → claim it
    if (!S.controller && inOwnBox(S, p.team, b) && rankAll(S, p, b) === 0) {
      p.state = 'claim'; moveTo(p, b, true); return;
    }
    // 3. Attacker dribbling close inside the box → close down
    const c = S.controller;
    if (c && c.team !== p.team && inOwnBox(S, p.team, c) && dist(p, c) < 90) {
      p.state = 'rush'; moveTo(p, b, true); return;
    }
  }

  // 4. Default: narrow the angle on the ball–goal line
  const dx = b.x - g.x, dy = b.y - g.y, d = Math.hypot(dx, dy) || 1;
  const depth = clamp(d * 0.12, 16, 70);
  moveTo(p, {
    x: g.x + (dx / d) * depth,
    y: clamp(g.y + (dy / d) * depth, CY - CFG.GOAL_HALF + 8, CY + CFG.GOAL_HALF - 8),
  }, false);
}

function botOutfield(S, p) {
  if (S.controller === p) { botWithBall(S, p); return; }
  const b = S.ball, c = S.controller;

  if (!c) {
    // Loose ball: only the nearest player chases (predict where it's going)
    const pred = { x: b.x + b.vx * 0.25, y: b.y + b.vy * 0.25 };
    if (rankToPoint(S, p, pred, false) === 0) { p.state = 'chase'; moveTo(p, pred, true); return; }
    const poss = possessionTeam(S);
    if (poss === p.team && S.lastTouch) { p.state = 'support'; moveTo(p, supportSpot(S, p, S.lastTouch), false); return; }
  } else if (c.team !== p.team) {
    // Defending: 1 presser, a 2nd only if already close
    const r = rankToPoint(S, p, c, true);
    if (r === 0 || (r === 1 && dist(p, c) < 120)) {
      p.state = 'press';
      const g = ownGoal(S, p.team);
      const gx = g.x - c.x, gy = g.y - c.y, gl = Math.hypot(gx, gy) || 1;
      moveTo(p, { x: c.x + (gx / gl) * 14, y: c.y + (gy / gl) * 14 }, r === 0);
      if (dist(p, c) < 40 && p.tackleCd <= 0 && p.thinkTimer <= 0) {
        p.thinkTimer = rand(CFG.BOT_REACTION_MIN, CFG.BOT_REACTION_MAX);
        if (Math.random() < 0.35) { p.dir = Math.atan2(b.y - p.y, b.x - p.x); startTackle(S, p); }
      }
      return;
    }
    p.state = 'mark'; moveTo(p, markSpot(S, p), false); return;
  } else {
    // Attacking: offer a passing option
    p.state = 'support';
    moveTo(p, supportSpot(S, p, c), dist(p, c) > 320);
    return;
  }
  p.state = 'anchor';
  moveTo(p, p.anchor, false);
}

function botTakeRestart(S, p) {
  p.moveX = 0; p.moveY = 0; p.sprint = false; p.state = 'restart';
  const R = S.restart;
  if (S.phaseTimer < CFG.RESTART_DELAY || p.thinkTimer > 0) return;
  if (R.type === 'penalty') { botShoot(S, p); return; }
  const pass = R.type === 'kickoff'
    ? nearestMatePass(S, p)
    : (bestPass(S, p, R.type === 'throwin' ? 380 : 600) || nearestMatePass(S, p));
  if (pass) { executePass(S, p, pass.target); return; }
  const g = oppGoal(S, p.team);
  doKick(S, p, Math.atan2(g.y - R.y, g.x - R.x), CFG.PASS_MAX, 0);
}

// ---------- Human control ----------
function kickParams(p) {
  if (p.charging === 'pass') {
    return { speed: lerp(CFG.PASS_MIN, CFG.PASS_MAX, p.charge) * p.passMult, spin: p.curve * 0.5 * CFG.MAX_SPIN };
  }
  return { speed: lerp(CFG.SHOT_MIN, CFG.SHOT_MAX, p.charge) * p.shotMult, spin: p.curve * CFG.MAX_SPIN };
}

function humanControl(S, p, inp, dt) {
  const k = inp.keys;
  let mx = (k.KeyD ? 1 : 0) - (k.KeyA ? 1 : 0);
  let my = (k.KeyS ? 1 : 0) - (k.KeyW ? 1 : 0);
  const kl = Math.hypot(mx, my);
  if (kl) { mx /= kl; my /= kl; }

  const jx = touchInput.joyVec.x, jy = touchInput.joyVec.y;
  const jl = Math.hypot(jx, jy);
  if (jl > 0) {
    mx = jx;
    my = jy;
  }

  p.moveX = mx; p.moveY = my;
  const touchSprint = settings.sprintMode === 'toggle' ? touchInput.sprintToggled : touchInput.sprintHeld;
  p.sprint = !!(k.ShiftLeft || k.ShiftRight || touchSprint);

  if (touchInput.active) {
    if (touchInput.shootAimActive || touchInput.passAimActive) {
      p.aimAng = touchInput.aimAng;
    } else if (!p.charging) {
      if (jl > 0) {
        touchInput.aimAng = Math.atan2(jy, jx);
        touchInput.hasAim = true;
        p.aimAng = touchInput.aimAng;
      } else if (touchInput.hasAim) {
        p.aimAng = touchInput.aimAng;
      } else {
        p.aimAng = p.dir;
      }
    }
    inp.mouse.x = p.x + Math.cos(p.aimAng) * 90;
    inp.mouse.y = p.y + Math.sin(p.aimAng) * 90;
  } else {
    p.aimAng = Math.atan2(inp.mouse.y - p.y, inp.mouse.x - p.x);
  }
  p.state = 'human';

  const passHeld = !!(k.Space || touchInput.passDown);
  const shotHeld = !!(inp.mouseDown || touchInput.shootDown);
  if (!p.charging) {
    if (passHeld) { p.charging = 'pass'; p.charge = 0; p.curve = 0; }
    else if (shotHeld) { p.charging = 'shot'; p.charge = 0; p.curve = 0; }
  }
  if (p.charging) {
    const held = p.charging === 'pass' ? passHeld : shotHeld;
    if (held) {
      p.charge = Math.min(1, p.charge + dt / CFG.CHARGE_TIME);
      // Curve = movement component perpendicular to the aim direction
      const side = Math.cos(p.aimAng) * my - Math.sin(p.aimAng) * mx;
      p.curve = lerp(p.curve, side, 0.1);
    } else {
      const { speed, spin } = kickParams(p);
      doKick(S, p, p.aimAng, speed, spin);
      p.charging = null; p.charge = 0; p.curve = 0;
    }
  }

  if (inp.tackleQueued) {
    inp.tackleQueued = false;
    if (S.phase === 'play') {
      if (p.role === 'GK' && inOwnBox(S, p.team, p)) startDive(p, p.aimAng);
      else { p.dir = p.aimAng; startTackle(S, p); }
    }
  }
}

// ---------- Main simulation step ----------
function tickTimers(S, dt) {
  if (S.messageTimer > 0) S.messageTimer -= dt;
  S.phaseTimer += dt;
  const b = S.ball;
  b.px = b.x; b.py = b.y;
  for (const p of S.players) {
    p.px = p.x; p.py = p.y;
    if (p.kickCooldown > 0) p.kickCooldown -= dt;
    if (p.stun > 0) p.stun -= dt;
    if (p.tackleCd > 0) p.tackleCd -= dt;
    if (p.thinkTimer > 0) p.thinkTimer -= dt;
    if (p.safe > 0) p.safe -= dt;
    p.jitterTimer -= dt;
    if (p.jitterTimer <= 0) { p.jitter = { x: rand(-20, 20), y: rand(-20, 20) }; p.jitterTimer = rand(2, 4); }
  }
}

function step(S, inp, dt) {
  tickTimers(S, dt);
  const b = S.ball;

  // Dead-ball phases: let everything settle, then continue
  if (S.phase === 'goal' || S.phase === 'halftime' || S.phase === 'fulltime') {
    dampPlayers(S, dt);
    const f = Math.pow(0.9, dt * 60);
    b.vx *= f; b.vy *= f; b.x += b.vx * dt; b.y += b.vy * dt;
    if (S.phase === 'goal' && S.phaseTimer >= CFG.GOAL_PAUSE) setupKickoff(S, S.kickoffTeam);
    else if (S.phase === 'halftime' && S.phaseTimer >= CFG.HALFTIME_PAUSE) {
      S.half = 2; S.clock = 0; S.attackDir = [-1, 1];   // swap ends
      setupKickoff(S, 1);
      showMessage(S, 'SECOND HALF', 1.6);
    }
    return;
  }

  updateAnchors(S);
  const R = S.restart;
  for (const p of S.players) {
    if (p.isHuman) { humanControl(S, p, inp, dt); continue; }
    if (S.phase === 'restart') {
      if (p === R.taker) botTakeRestart(S, p);
      else if (p.role === 'GK') botGK(S, p);
      else if (p.team === R.team) { p.state = 'support'; moveTo(p, supportSpot(S, p, R.taker), false); }
      else { p.state = 'mark'; moveTo(p, markSpot(S, p), false); }
    } else if (p.role === 'GK') botGK(S, p);
    else botOutfield(S, p);
  }

  for (const p of S.players) integratePlayer(S, p, dt);
  resolvePlayerCollisions(S);

  if (S.phase === 'restart') {
    holdRestart(S);
  } else {
    updateControl(S);
    if (S.phase === 'play') {
      applyDribble(S, dt);
      updateBall(S, dt);
      processTackles(S);
      if (S.phase === 'play') checkOut(S);
    }
  }

  if (S.phase === 'play' || S.phase === 'restart') {
    S.clock += dt;
    if (S.clock >= S.halfLength) {
      S.controller = null;
      S.phaseTimer = 0;
      clearCharges(S);
      if (S.half === 1) { S.phase = 'halftime'; showMessage(S, 'HALF TIME', CFG.HALFTIME_PAUSE); }
      else { S.phase = 'fulltime'; showMessage(S, 'FULL TIME', 99); }
    }
  }
}

/* ===================== 4. INPUT, MOBILE & SETTINGS ===================== */
const $ = (id) => document.getElementById(id);
const canvas = $('game');
const ctx = canvas.getContext('2d');
const appShell = $('app-shell');
const app = { S: null, mode: 'menu', paused: false, debug: false, settingsOpen: false, settingsReturnTo: 'menu' };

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
};

function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw);
    return { ...DEFAULT_SETTINGS, ...parsed };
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

const input = {
  keys: {},
  mouse: { x: CX, y: CY },
  screenMouse: null,
  mouseDown: false,
  tackleQueued: false,
};

const touchInput = {
  active: false,
  joyPointerId: null,
  joyOrigin: { x: 0, y: 0 },
  joyVec: { x: 0, y: 0 },
  joyActive: false,
  aimAng: 0,
  hasAim: false,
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
};

function isTouchControlsEnabled() {
  if (settings.touchMode === 'on') return true;
  if (settings.touchMode === 'off') return false;
  return view.isMobile;
}

function clientToLocalPoint(clientX, clientY) {
  if (view.isLandscapeRotated) {
    return { x: clientY, y: window.innerWidth - clientX };
  }
  return { x: clientX, y: clientY };
}

function screenDeltaToLocal(dsx, dsy) {
  if (view.isLandscapeRotated) {
    return { dx: dsy, dy: -dsx };
  }
  return { dx: dsx, dy: dsy };
}

function screenToWorld(clientX, clientY) {
  const local = clientToLocalPoint(clientX, clientY);
  const sx = (local.x * view.dpr - view.ox) / view.scale;
  const sy = (local.y * view.dpr - view.oy) / view.scale;
  return {
    x: view.camX + sx / view.zoom,
    y: view.camY + sy / view.zoom,
  };
}

function updateMouseWorld() {
  if (!input.screenMouse) return;
  const w = screenToWorld(input.screenMouse.x, input.screenMouse.y);
  input.mouse.x = w.x;
  input.mouse.y = w.y;
}

function applyControlStyles() {
  const root = document.documentElement;
  root.style.setProperty('--ctrl-opacity', (settings.opacity / 100).toFixed(2));
  root.style.setProperty('--joy-scale', (settings.joySize / 100).toFixed(2));
  root.style.setProperty('--btn-scale', (settings.btnSize / 100).toFixed(2));
  root.style.setProperty('--ctrl-margin', `${settings.margin}px`);
  $('extraButtons').classList.toggle('hidden', !settings.extraBtns);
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

  view.dpr = window.devicePixelRatio || 1;
  canvas.width = Math.floor(view.w * view.dpr);
  canvas.height = Math.floor(view.h * view.dpr);
  view.scale = Math.min(canvas.width / CFG.W, canvas.height / CFG.H);
  view.ox = (canvas.width - CFG.W * view.scale) / 2;
  view.oy = (canvas.height - CFG.H * view.scale) / 2;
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

// Page lock: prevent swipe-reload (pull-to-refresh), edge-swipe back/forward, and pinch-zoom
let panelTouchStartY = 0;
document.addEventListener('touchstart', (e) => {
  if (e.touches.length > 1) {
    e.preventDefault();
    return;
  }
  const t = e.touches[0];
  panelTouchStartY = t.clientY;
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
  const panel = e.target.closest('.panel');
  if (!panel) {
    e.preventDefault();
    return;
  }
  const t = e.touches[0];
  const dy = t.clientY - panelTouchStartY;
  panelTouchStartY = t.clientY;
  const canScroll = panel.scrollHeight > panel.clientHeight + 1;
  if (!canScroll) {
    e.preventDefault();
    return;
  }
  const atTop = panel.scrollTop <= 0 && dy > 0;
  const atBottom = panel.scrollTop + panel.clientHeight >= panel.scrollHeight - 1 && dy < 0;
  if (atTop || atBottom) {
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
});
canvas.addEventListener('mousedown', (e) => {
  if (touchInput.active) return;
  if (e.button === 0) input.mouseDown = true;
});
window.addEventListener('mouseup', (e) => { if (e.button === 0) input.mouseDown = false; });
canvas.addEventListener('contextmenu', (e) => e.preventDefault());

// Touch-aiming on open canvas area (non-shooting touch drag)
let canvasAimPointerId = null;
canvas.addEventListener('pointerdown', (e) => {
  if (e.pointerType === 'mouse' || !touchInput.active) return;
  if (canvasAimPointerId !== null) return;
  canvasAimPointerId = e.pointerId;
  const w = screenToWorld(e.clientX, e.clientY);
  if (app.S && app.S.human) {
    touchInput.aimAng = Math.atan2(w.y - app.S.human.y, w.x - app.S.human.x);
    touchInput.hasAim = true;
  }
});
canvas.addEventListener('pointermove', (e) => {
  if (e.pointerId !== canvasAimPointerId) return;
  const w = screenToWorld(e.clientX, e.clientY);
  if (app.S && app.S.human) {
    touchInput.aimAng = Math.atan2(w.y - app.S.human.y, w.x - app.S.human.x);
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
  resetTouchControls();
});

// Virtual Joystick & Touch Buttons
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

/* ===================== 5. RENDERING ===================== */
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

function drawPitch() {
  // Stadium track & turf apron
  ctx.fillStyle = '#0d1520';
  ctx.fillRect(0, 0, CFG.W, CFG.H);
  ctx.fillStyle = '#183a24';
  roundRectPath(CFG.FX0 - 26, CFG.FY0 - 22, FW + 52, FH + 44, 14);
  ctx.fill();
  ctx.strokeStyle = 'rgba(255,255,255,0.08)';
  ctx.lineWidth = 1.5;
  ctx.stroke();

  // Mowed grass stripes
  const stripes = 14, sw = FW / stripes;
  for (let i = 0; i < stripes; i++) {
    ctx.fillStyle = i % 2 ? '#216336' : '#256d3b';
    ctx.fillRect(CFG.FX0 + i * sw, CFG.FY0, sw + 0.5, FH);
  }

  // Subtle floodlight pitch vignette
  const grad = ctx.createRadialGradient(CX, CY, FH * 0.2, CX, CY, FW * 0.68);
  grad.addColorStop(0, 'rgba(255,255,255,0.04)');
  grad.addColorStop(1, 'rgba(0,0,0,0.16)');
  ctx.fillStyle = grad;
  ctx.fillRect(CFG.FX0, CFG.FY0, FW, FH);

  // Pitch markings
  ctx.strokeStyle = 'rgba(248,250,252,0.82)';
  ctx.lineWidth = 2;
  ctx.strokeRect(CFG.FX0, CFG.FY0, FW, FH);
  ctx.beginPath(); ctx.moveTo(CX, CFG.FY0); ctx.lineTo(CX, CFG.FY1); ctx.stroke();
  ctx.beginPath(); ctx.arc(CX, CY, CFG.CENTER_R, 0, Math.PI * 2); ctx.stroke();
  ctx.fillStyle = 'rgba(248,250,252,0.9)';
  ctx.beginPath(); ctx.arc(CX, CY, 3.2, 0, Math.PI * 2); ctx.fill();

  // Corner arcs
  const cr = 16;
  ctx.beginPath(); ctx.arc(CFG.FX0, CFG.FY0, cr, 0, Math.PI / 2); ctx.stroke();
  ctx.beginPath(); ctx.arc(CFG.FX0, CFG.FY1, cr, -Math.PI / 2, 0); ctx.stroke();
  ctx.beginPath(); ctx.arc(CFG.FX1, CFG.FY0, cr, Math.PI / 2, Math.PI); ctx.stroke();
  ctx.beginPath(); ctx.arc(CFG.FX1, CFG.FY1, cr, Math.PI, Math.PI * 1.5); ctx.stroke();

  const dAng = Math.acos((CFG.BOX_DEPTH - CFG.PEN_SPOT) / CFG.CENTER_R);
  for (const left of [true, false]) {
    const gx = left ? CFG.FX0 : CFG.FX1, s = left ? 1 : -1;
    ctx.strokeStyle = 'rgba(248,250,252,0.82)';
    ctx.lineWidth = 2;
    ctx.strokeRect(left ? gx : gx - CFG.BOX_DEPTH, CY - CFG.BOX_HALF, CFG.BOX_DEPTH, CFG.BOX_HALF * 2);
    ctx.strokeRect(left ? gx : gx - CFG.AREA_DEPTH, CY - CFG.AREA_HALF, CFG.AREA_DEPTH, CFG.AREA_HALF * 2);
    ctx.fillStyle = 'rgba(248,250,252,0.9)';
    ctx.beginPath(); ctx.arc(gx + s * CFG.PEN_SPOT, CY, 3, 0, Math.PI * 2); ctx.fill();

    // Penalty arc (the D)
    ctx.beginPath();
    ctx.arc(gx + s * CFG.PEN_SPOT, CY, CFG.CENTER_R, left ? -dAng : Math.PI - dAng, left ? dAng : Math.PI + dAng);
    ctx.stroke();

    // Goal net & frame
    const nx = left ? gx - CFG.GOAL_DEPTH : gx;
    ctx.fillStyle = 'rgba(10, 15, 22, 0.32)';
    ctx.fillRect(nx, CY - CFG.GOAL_HALF, CFG.GOAL_DEPTH, CFG.GOAL_HALF * 2);
    ctx.strokeStyle = 'rgba(255,255,255,0.18)';
    ctx.lineWidth = 1;
    for (let y = CY - CFG.GOAL_HALF; y <= CY + CFG.GOAL_HALF; y += 10) {
      ctx.beginPath(); ctx.moveTo(nx, y); ctx.lineTo(nx + CFG.GOAL_DEPTH, y); ctx.stroke();
    }
    for (let x = nx; x <= nx + CFG.GOAL_DEPTH; x += 9) {
      ctx.beginPath(); ctx.moveTo(x, CY - CFG.GOAL_HALF); ctx.lineTo(x, CY + CFG.GOAL_HALF); ctx.stroke();
    }
    ctx.strokeStyle = '#e2e8f0';
    ctx.lineWidth = 2.5;
    ctx.strokeRect(nx, CY - CFG.GOAL_HALF, CFG.GOAL_DEPTH, CFG.GOAL_HALF * 2);
  }
  for (const q of POSTS) {
    ctx.fillStyle = '#f8fafc';
    ctx.strokeStyle = 'rgba(15,23,42,0.75)';
    ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.arc(q.x, q.y, CFG.POST_R, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
  }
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

function drawTrajectory(S, p) {
  const { speed, spin } = kickParams(p);
  const sim = {
    x: S.ball.x, y: S.ball.y,
    vx: Math.cos(p.aimAng) * speed, vy: Math.sin(p.aimAng) * speed, spin,
  };
  for (let i = 0; i < 70; i++) {
    ballPhysicsStep(sim, CFG.DT);
    if (i % 3 === 0) {
      const alpha = (1 - i / 75) * 0.85;
      ctx.fillStyle = p.charging === 'pass' ? `rgba(248,250,252,${alpha})` : `rgba(245,158,11,${alpha})`;
      ctx.beginPath(); ctx.arc(sim.x, sim.y, 2.1, 0, Math.PI * 2); ctx.fill();
    }
    if (sim.vx === 0 && sim.vy === 0) break;
  }
}

function drawPlayers(S, a, time, debug) {
  for (const p of S.players) {
    const x = lerp(p.px, p.x, a), y = lerp(p.py, p.y, a);
    const R = CFG.PLAYER_R;

    // Ground shadow
    ctx.fillStyle = 'rgba(0,0,0,0.34)';
    ctx.beginPath(); ctx.ellipse(x + 2.5, y + 4, R, R * 0.72, 0, 0, Math.PI * 2); ctx.fill();

    // Active human indicator ring
    if (p.isHuman) {
      const pulse = 0.65 + Math.sin(time * 4.5) * 0.2;
      ctx.strokeStyle = `rgba(255,255,255,${pulse})`;
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(x, y, R + 5.5, 0, Math.PI * 2); ctx.stroke();
    }
    if (S.controller === p) {
      ctx.strokeStyle = 'rgba(250,204,21,0.85)';
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(x, y, R + 2.5, 0, Math.PI * 2); ctx.stroke();
    }
    if (p.lungeKind) {   // tackle / dive motion trail
      ctx.strokeStyle = 'rgba(255,255,255,0.42)';
      ctx.lineWidth = 4;
      ctx.lineCap = 'round';
      ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x - p.vx * 0.08, y - p.vy * 0.08); ctx.stroke();
      ctx.lineCap = 'butt';
    }

    // Kit body with subtle top-down shading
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

    // Facing indicator
    ctx.fillStyle = '#f8fafc';
    ctx.beginPath();
    ctx.arc(x + Math.cos(p.dir) * (R + 1.5), y + Math.sin(p.dir) * (R + 1.5), 2.3, 0, Math.PI * 2);
    ctx.fill();

    // Shirt number
    ctx.fillStyle = isLightColor(baseCol) ? '#0f172a' : '#f8fafc';
    ctx.font = 'bold 10.5px Inter, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(p.number), x, y + 0.5);
    ctx.globalAlpha = 1;

    // Human UI: clean role tag, stamina, charge meter
    if (p.isHuman) {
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
    }

    if (debug) {
      ctx.fillStyle = '#fef08a';
      ctx.font = '9px monospace';
      ctx.fillText(p.state, x, y - R - (p.isHuman ? 34 : 10));
      if (S.offsideFlags.has(p.id)) { ctx.fillStyle = '#facc15'; ctx.fillText('OFF', x, y + R + 18); }
      ctx.strokeStyle = 'rgba(255,255,255,0.35)';
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(p.anchor.x, p.anchor.y); ctx.stroke();
      ctx.strokeRect(p.anchor.x - 3, p.anchor.y - 3, 6, 6);
      ctx.strokeStyle = '#f472b6';
      ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + p.vx * 0.2, y + p.vy * 0.2); ctx.stroke();
      if (!p.isHuman) {
        ctx.fillStyle = 'rgba(0,0,0,0.5)'; ctx.fillRect(x - 12, y + R + 4, 24, 3);
        ctx.fillStyle = '#10b981'; ctx.fillRect(x - 12, y + R + 4, 24 * (p.stamina / CFG.STAMINA_MAX), 3);
      }
    }
  }
}

function drawBall(S, a) {
  const b = S.ball;
  const x = lerp(b.px, b.x, a), y = lerp(b.py, b.y, a);
  ctx.fillStyle = 'rgba(0,0,0,0.38)';
  ctx.beginPath(); ctx.ellipse(x + 2, y + 3.2, CFG.BALL_R, CFG.BALL_R * 0.78, 0, 0, Math.PI * 2); ctx.fill();

  const grad = ctx.createRadialGradient(x - 2, y - 2, 1, x, y, CFG.BALL_R);
  grad.addColorStop(0, '#ffffff');
  grad.addColorStop(0.7, '#e2e8f0');
  grad.addColorStop(1, '#94a3b8');
  ctx.fillStyle = grad;
  ctx.beginPath(); ctx.arc(x, y, CFG.BALL_R, 0, Math.PI * 2); ctx.fill();

  // Subtle classic pentagon patch
  ctx.fillStyle = 'rgba(15,23,42,0.72)';
  ctx.beginPath(); ctx.arc(x + 1, y - 0.5, CFG.BALL_R * 0.34, 0, Math.PI * 2); ctx.fill();

  ctx.strokeStyle = 'rgba(15,23,42,0.85)';
  ctx.lineWidth = 1;
  ctx.beginPath(); ctx.arc(x, y, CFG.BALL_R, 0, Math.PI * 2); ctx.stroke();
}

function drawHUD(S, debug) {
  // Broadcast score bug (top margin)
  const bx = CX - 190, by = 10, bw = 380, bh = 36;
  ctx.fillStyle = 'rgba(13, 19, 30, 0.9)';
  roundRectPath(bx, by, bw, bh, 8);
  ctx.fill();
  ctx.strokeStyle = 'rgba(255,255,255,0.12)';
  ctx.lineWidth = 1;
  ctx.stroke();

  // Team color bars
  ctx.fillStyle = S.teamColors[0];
  roundRectPath(bx + 4, by + 5, 4, bh - 10, 2);
  ctx.fill();
  ctx.fillStyle = S.teamColors[1];
  roundRectPath(bx + 266, by + 5, 4, bh - 10, 2);
  ctx.fill();

  // Score center pill
  ctx.fillStyle = 'rgba(255,255,255,0.08)';
  roundRectPath(bx + 106, by + 4, 62, bh - 8, 6);
  ctx.fill();

  // Clock pill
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

  // Match event banner
  if (S.messageTimer > 0) {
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

  // Bottom info bar
  ctx.font = '500 11.5px Inter, system-ui, sans-serif';
  ctx.fillStyle = 'rgba(148, 163, 184, 0.85)';
  const fh = FORMATIONS[S.opts.formations[0]].name, fa = FORMATIONS[S.opts.formations[1]].name;
  const suffix = touchInput.active ? '' : '   ·   Esc pause · B debug';
  ctx.fillText(
    `${S.teamNames[0]} (${fh})  vs  ${S.teamNames[1]} (${fa})   ·   Offside ${S.opts.offside ? 'ON' : 'OFF'}   ·   Fouls ${S.opts.fouls ? 'ON' : 'OFF'}${suffix}`,
    CX, CFG.FY1 + 36,
  );

  if (S.restart && S.restart.taker.isHuman) {
    ctx.fillStyle = 'rgba(13, 19, 30, 0.82)';
    roundRectPath(CX - 255, CFG.FY1 - 28, 510, 22, 6);
    ctx.fill();
    ctx.fillStyle = '#f8fafc';
    ctx.font = '600 12px Inter, system-ui, sans-serif';
    const prompt = touchInput.active
      ? 'Your restart — aim with joystick, hold & release Shoot or Pass'
      : 'Your restart — aim with mouse, hold & release Space (pass) or Click (shoot)';
    ctx.fillText(prompt, CX, CFG.FY1 - 17);
  }
  if (debug) {
    ctx.textAlign = 'left';
    ctx.fillStyle = '#fef08a';
    ctx.font = '11px monospace';
    ctx.fillText(`phase:${S.phase}  ctrl:${S.controller ? S.controller.id : '-'}  last:${S.lastTouch ? S.lastTouch.id : '-'}`, 10, 22);
  }
}

function drawReticle(S) {
  if (touchInput.active) {
    if (!S || !S.human) return;
    const p = S.human;
    const ax = p.x + Math.cos(p.aimAng) * 34;
    const ay = p.y + Math.sin(p.aimAng) * 34;
    ctx.strokeStyle = p.charging ? 'rgba(251, 191, 36, 0.9)' : 'rgba(255, 255, 255, 0.55)';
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

function render(S, a, debug) {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = '#0a0f16';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  const z = view.scale * view.zoom;
  ctx.setTransform(z, 0, 0, z, view.ox - view.camX * z, view.oy - view.camY * z);
  drawPitch();
  if (!S) return;
  const time = performance.now() / 1000;
  if (S.human && S.human.charging) drawTrajectory(S, S.human);
  drawPlayers(S, a, time, debug);
  drawBall(S, a);
  drawReticle(S);
  drawHUD(S, debug);
}

/* ===================== 6. MENU WIRING & MAIN LOOP ===================== */
const formationKeys = Object.keys(FORMATIONS);
const KIT_SWATCHES = ['#e63946', '#3b82f6', '#f8fafc', '#10b981', '#eab308', '#8b5cf6', '#f97316', '#1e293b'];
const menu = {
  formations: ['1-2-1', '2-2'],
  colors: [CFG.COLORS.home, CFG.COLORS.away],
  humanTeam: 0,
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
  const showTouch = app.settingsOpen || (app.mode === 'play' && !app.paused && touchInput.active);
  $('hudActions').classList.toggle('hidden', !showHud);
  $('touchControls').classList.toggle('hidden', !showTouch);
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

function refreshTeamCards() {
  for (const t of [0, 1]) {
    const isYou = menu.humanTeam === t;
    $(`teamCard${t}`).classList.toggle('is-you', isYou);
    const badge = $(`teamBadge${t}`);
    badge.textContent = isYou ? 'YOU' : 'CPU';
    badge.classList.toggle('you', isYou);
  }
}

function refreshRoles() {
  const fKey = menu.formations[menu.humanTeam];
  const el = $('humanSlot');
  el.innerHTML = FORMATIONS[fKey].slots
    .map((s, i) => `<button type="button" class="pill-btn${menu.humanSlot === i ? ' active' : ''}" data-value="${i}">#${SHIRT_NUMBERS[i]} ${s.role}</button>`)
    .join('');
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
  });

  $(team === 0 ? 'homeColors' : 'awayColors').addEventListener('click', (e) => {
    const btn = e.target.closest('.swatch-btn');
    if (!btn) return;
    menu.colors[team] = btn.dataset.color;
    renderSwatches(team);
  });

  $(team === 0 ? 'homeColorCustom' : 'awayColorCustom').addEventListener('input', (e) => {
    menu.colors[team] = e.target.value;
    renderSwatches(team);
  });
});

$('humanSlot').addEventListener('click', (e) => {
  const btn = e.target.closest('.pill-btn');
  if (!btn) return;
  menu.humanSlot = +btn.dataset.value;
  refreshRoles();
});

bindSegGroup('humanTeam', (val) => {
  menu.humanTeam = +val;
  refreshTeamCards();
  refreshRoles();
});

bindSegGroup('halfLength', (val) => {
  menu.halfMinutes = +val;
});

// Wire Settings controls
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
$('mobileSettingsBtn').addEventListener('click', () => openSettings('play'));
$('closeSettingsBtn').addEventListener('click', closeSettings);
$('mobilePauseBtn').addEventListener('click', () => setPaused(true));

refreshTeamCards();
refreshRoles();
syncSettingsUI();
refreshControlVisibility();

function startMatch() {
  tryLockLandscape();
  const names = [
    $('homeName').value.trim() || 'Home',
    $('awayName').value.trim() || 'Away',
  ];
  app.S = createMatch({
    formations: [...menu.formations],
    teamNames: names,
    teamColors: [...menu.colors],
    humanTeam: menu.humanTeam,
    humanSlot: menu.humanSlot,
    halfMinutes: menu.halfMinutes,
    offside: $('offside').checked,
    fouls: $('fouls').checked,
  });
  app.mode = 'play';
  app.paused = false;
  app.settingsOpen = false;
  input.keys = {}; input.mouseDown = false; input.tackleQueued = false;
  resetTouchControls();
  if (app.S.human) {
    touchInput.aimAng = app.S.human.dir;
    touchInput.hasAim = true;
  }
  $('menu').classList.add('hidden');
  $('pause').classList.add('hidden');
  $('settings').classList.add('hidden');
  $('fulltime').classList.add('hidden');
  refreshControlVisibility();
}

function toMenu() {
  app.S = null;
  app.mode = 'menu';
  app.paused = false;
  app.settingsOpen = false;
  resetTouchControls();
  $('pause').classList.add('hidden');
  $('settings').classList.add('hidden');
  $('fulltime').classList.add('hidden');
  $('menu').classList.remove('hidden');
  refreshControlVisibility();
}

function setPaused(v) {
  app.paused = v;
  $('pause').classList.toggle('hidden', !v);
  input.keys = {}; input.mouseDown = false;
  resetTouchControls();
  refreshControlVisibility();
}

$('startBtn').addEventListener('click', startMatch);
$('resumeBtn').addEventListener('click', () => setPaused(false));
$('quitBtn').addEventListener('click', toMenu);
$('againBtn').addEventListener('click', toMenu);

window.addEventListener('keydown', (e) => {
  if (e.target && e.target.tagName === 'INPUT' && e.target.type !== 'checkbox') return;
  if (e.code === 'Space' || e.code.startsWith('Arrow')) e.preventDefault();
  if (app.settingsOpen && e.code === 'Escape') { closeSettings(); return; }
  if (app.mode === 'menu') {
    if (e.code === 'KeyQ') {
      menu.formations[0] = formationKeys[(formationKeys.indexOf(menu.formations[0]) + 1) % formationKeys.length];
      renderFormations(0);
      refreshRoles();
    }
    return;
  }
  if (app.mode !== 'play') return;
  if (e.code === 'Escape') { setPaused(!app.paused); return; }
  if (e.code === 'KeyB') { app.debug = !app.debug; return; }
  if (app.paused) return;
  if (e.code === 'KeyE' && !e.repeat) input.tackleQueued = true;
  input.keys[e.code] = true;
});
window.addEventListener('keyup', (e) => { input.keys[e.code] = false; });

let lastTime = performance.now();
let accumulator = 0;

function frame(now) {
  const elapsed = Math.min(0.1, (now - lastTime) / 1000);
  lastTime = now;
  const S = app.S;
  const running = S && app.mode === 'play' && !app.paused;

  updateMouseWorld();
  if (running) {
    accumulator += elapsed;
    let steps = 0;
    while (accumulator >= CFG.DT && steps < 5) { step(S, input, CFG.DT); accumulator -= CFG.DT; steps++; }
    if (steps === 5) accumulator = 0;   // avoid spiral of death

    if (S.phase === 'fulltime' && S.phaseTimer > 1.5) {
      app.mode = 'fulltime';
      resetTouchControls();
      refreshControlVisibility();
      const [h, a] = S.score;
      const [hn, an] = S.teamNames;
      const result = h === a ? 'Draw' : h > a ? `${hn} wins!` : `${an} wins!`;
      $('ftScore').textContent = `${hn.toUpperCase()} ${h} – ${a} ${an.toUpperCase()} · ${result}`;
      $('fulltime').classList.remove('hidden');
    }
  }

  render(S, running ? accumulator / CFG.DT : 1, app.debug);
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
