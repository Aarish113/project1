/* =====================================================================
   5v5 FOOTBALL — PURE SIMULATION MODULE (server-authoritative)

   1. Config & formations
   2. Math helpers
   3. Simulation, per-player normalized input & state serialization
    ===================================================================== */

export const CFG = {
  W: 1200, H: 800,
  FX0: 60, FX1: 1140, FY0: 60, FY1: 740,
  GOAL_HALF: 66, GOAL_DEPTH: 28, POST_R: 4.5,
  BOX_DEPTH: 170, BOX_HALF: 190,
  AREA_DEPTH: 60, AREA_HALF: 105,
  PEN_SPOT: 130, CENTER_R: 90,

  DT: 1 / 60,

  PLAYER_R: 8.5, BALL_R: 4.5,
  JOG: 145, SPRINT: 225, ACCEL: 7, DRIBBLE_MULT: 0.88,
  STAMINA_MAX: 100, STAMINA_DRAIN: 20, STAMINA_REGEN: 9.5, STAMINA_RECOVER: 30,

  FRICTION: 0.985,
  POST_DAMP: 0.6,
  CONTROL_EXTRA: 6, MAX_CONTROL_SPEED: 580, DRIBBLE_PULL: 15,

  PASS_MIN: 220, PASS_MAX: 820,
  SHOT_MIN: 450, SHOT_MAX: 1150,
  THROW_MAX: 560,
  CHARGE_TIME: 0.9,
  MAGNUS: 0.9, SPIN_DECAY: 0.985, MAX_SPIN: 0.7,
  KICK_COOLDOWN: 0.22,

  TACKLE_SPEED: 380, TACKLE_TIME: 0.28, TACKLE_COOLDOWN: 1.0, STUN_TIME: 0.45,
  GK_DIVE_SPEED: 430, GK_DIVE_TIME: 0.45, GK_REACH: 15,

  BOT_REACTION_MIN: 0.12, BOT_REACTION_MAX: 0.28,
  SHOOT_RANGE: 340,
  RESTART_DELAY: 1.0, GOAL_PAUSE: 2.2, HALFTIME_PAUSE: 3,
  KEEP_AWAY: 105,

  COLORS: { home: '#e63946', away: '#3b82f6', homeGK: '#facc15', awayGK: '#22c55e' },
};


export const FW = CFG.FX1 - CFG.FX0;
export const FH = CFG.FY1 - CFG.FY0;
export const CX = (CFG.FX0 + CFG.FX1) / 2;
export const CY = (CFG.FY0 + CFG.FY1) / 2;
export const LAMBDA = -Math.log(CFG.FRICTION) * 60;   // continuous friction rate (1/s)
export const TEAM_NAMES = ['HOME', 'AWAY'];
export const SHIRT_NUMBERS = [1, 4, 8, 7, 9];

// Positions in "team space": x = 0 own goal -> 1 opponent goal, y = 0 top -> 1 bottom
export const FORMATIONS = {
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

export const POSTS = [
  { x: CFG.FX0, y: CY - CFG.GOAL_HALF }, { x: CFG.FX0, y: CY + CFG.GOAL_HALF },
  { x: CFG.FX1, y: CY - CFG.GOAL_HALF }, { x: CFG.FX1, y: CY + CFG.GOAL_HALF },
];

/* ===================== 2. MATH HELPERS ===================== */
export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
export const lerp = (a, b, t) => a + (b - a) * t;
export const rand = (a, b) => a + Math.random() * (b - a);
export const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

export function angDiff(a, b) {
  let d = b - a;
  while (d > Math.PI) d -= 2 * Math.PI;
  while (d < -Math.PI) d += 2 * Math.PI;
  return d;
}
export const lerpAngle = (a, b, t) => a + angDiff(a, b) * t;

export function distToSegment(p, a, b) {
  const abx = b.x - a.x, aby = b.y - a.y;
  const l2 = abx * abx + aby * aby;
  if (!l2) return { d: dist(p, a), t: 0 };
  const t = ((p.x - a.x) * abx + (p.y - a.y) * aby) / l2;
  const tc = clamp(t, 0, 1);
  return { d: Math.hypot(p.x - (a.x + abx * tc), p.y - (a.y + aby * tc)), t };
}

export const clampField = (pt) => ({
  x: clamp(pt.x, CFG.FX0 + 8, CFG.FX1 - 8),
  y: clamp(pt.y, CFG.FY0 + 8, CFG.FY1 - 8),
});

/* ===================== 3. SIMULATION ===================== */

// ---------- Geometry relative to a team's attacking direction ----------
export function progress(S, team, x) {
  return S.attackDir[team] === 1 ? (x - CFG.FX0) / FW : (CFG.FX1 - x) / FW;
}
export function progressToX(S, team, pr) {
  return S.attackDir[team] === 1 ? CFG.FX0 + pr * FW : CFG.FX1 - pr * FW;
}
export function teamToWorld(S, team, tx, ty) {
  return { x: progressToX(S, team, tx), y: CFG.FY0 + ty * FH };
}
export function oppGoal(S, team) { return { x: S.attackDir[team] === 1 ? CFG.FX1 : CFG.FX0, y: CY }; }
export function ownGoal(S, team) { return { x: S.attackDir[team] === 1 ? CFG.FX0 : CFG.FX1, y: CY }; }
export function inOwnBox(S, team, pt) {
  const pr = progress(S, team, pt.x);
  return pr >= -0.03 && pr * FW <= CFG.BOX_DEPTH && Math.abs(pt.y - CY) <= CFG.BOX_HALF;
}

// ---------- Per-player normalized input ----------
export function createPlayerInput(aimAng = 0) {
  return {
    moveX: 0,
    moveY: 0,
    sprint: false,
    aimAng,
    passHeld: false,
    shotHeld: false,
    tackleQueued: false,
  };
}

export function normalizeInput(raw, fallbackAim = 0) {
  const src = raw && typeof raw === 'object' ? raw : {};
  let moveX = Number(src.moveX);
  let moveY = Number(src.moveY);
  if (!Number.isFinite(moveX)) moveX = 0;
  if (!Number.isFinite(moveY)) moveY = 0;
  const mag = Math.hypot(moveX, moveY);
  if (mag > 1) {
    moveX /= mag;
    moveY /= mag;
  }
  const aimAng = Number.isFinite(Number(src.aimAng)) ? Number(src.aimAng) : fallbackAim;
  return {
    moveX,
    moveY,
    sprint: !!src.sprint,
    aimAng,
    passHeld: !!src.passHeld,
    shotHeld: !!src.shotHeld,
    tackleQueued: !!src.tackleQueued,
  };
}

export function assignPlayerClient(S, team, slot, clientId) {
  unassignClient(S, clientId);
  if (clientId == null || team == null || slot == null) return null;
  const target = S.players.find((p) => p.team === team && p.slot === slot);
  if (!target) return null;
  if (target.clientId !== null && target.clientId !== clientId) return null;
  target.clientId = clientId;
  target.input = createPlayerInput(target.dir);
  return target;
}

export function unassignClient(S, clientId) {
  if (clientId == null) return;
  for (const p of S.players) {
    if (p.clientId === clientId) {
      p.clientId = null;
      p.input = createPlayerInput(p.dir);
      p.charging = null;
      p.charge = 0;
      p.curve = 0;
    }
  }
}

export function setPlayerInput(S, clientId, rawInput) {
  if (clientId == null) return false;
  const p = S.players.find((pl) => pl.clientId === clientId);
  if (!p) return false;
  const prevTackle = !!(p.input && p.input.tackleQueued);
  const norm = normalizeInput(rawInput, p.input ? p.input.aimAng : p.dir);
  norm.tackleQueued = prevTackle || norm.tackleQueued;
  p.input = norm;
  return true;
}

// ---------- Events ----------
function emitEvent(S, type, data = {}) {
  if (S.events) S.events.push({ type, ...data });
}

export function consumeEvents(S) {
  if (!S.events || !S.events.length) return [];
  const out = S.events;
  S.events = [];
  return out;
}

// ---------- Match creation ----------
export function createMatch(opts = {}) {
  const formations = opts.formations || ['1-2-1', '2-2'];
  const halfMinutes = Number(opts.halfMinutes) > 0 ? Number(opts.halfMinutes) : 3;
  const normalizedOpts = {
    formations: [
      FORMATIONS[formations[0]] ? formations[0] : '1-2-1',
      FORMATIONS[formations[1]] ? formations[1] : '2-2',
    ],
    teamNames: opts.teamNames || [...TEAM_NAMES],
    teamColors: opts.teamColors || [CFG.COLORS.home, CFG.COLORS.away],
    halfMinutes,
    offside: !!opts.offside,
    fouls: opts.fouls !== undefined ? !!opts.fouls : true,
  };

  const S = {
    opts: normalizedOpts,
    teamNames: [...normalizedOpts.teamNames],
    teamColors: [...normalizedOpts.teamColors],
    players: [],
    ball: { x: CX, y: CY, vx: 0, vy: 0, spin: 0, px: CX, py: CY },
    score: [0, 0],
    clock: 0,
    half: 1,
    halfLength: halfMinutes * 60,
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
    tickCount: 0,
    penalty: null,
    events: [],
  };

  for (let t = 0; t < 2; t++) {
    const f = FORMATIONS[normalizedOpts.formations[t]];
    f.slots.forEach((s, i) => {
      const dir = t === 0 ? 0 : Math.PI;
      const p = {
        id: (t === 0 ? 'H' : 'A') + (i + 1),
        team: t, slot: i, role: s.role, base: { x: s.x, y: s.y }, number: SHIRT_NUMBERS[i],
        x: 0, y: 0, px: 0, py: 0, vx: 0, vy: 0, dir,
        moveX: 0, moveY: 0, sprint: false,
        stamina: CFG.STAMINA_MAX, exhausted: false,
        kickCooldown: 0, stun: 0, tackleCd: 0, lunge: 0, lungeKind: null,
        thinkTimer: Math.random() * 0.2, holdTime: 0, safe: 0,
        clientId: null,
        input: createPlayerInput(dir),
        jitter: { x: 0, y: 0 }, jitterTimer: 0,
        charging: null, charge: 0, curve: 0, aimAng: dir,
        state: 'idle', anchor: { x: 0, y: 0 },
        speedMult: 1, passMult: 1, shotMult: 1,
      };
      S.players.push(p);
    });
  }

  if (Array.isArray(opts.assignments)) {
    for (const a of opts.assignments) {
      if (a && a.clientId != null) assignPlayerClient(S, a.team, a.slot, a.clientId);
    }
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
  if (type === 'goalkick') taker = mates.find((p) => p.role === 'GK') || outfield[0];
  else if (type === 'kickoff') taker = outfield.find((p) => p.clientId !== null) || outfield.reduce((a, c) => (c.base.x > a.base.x ? c : a));
  else taker = outfield.reduce((a, c) => (dist(c, spot) < dist(a, spot) ? c : a));

  const d = restartDir(S, type, team, x, y);
  if (taker) {
    taker.dir = Math.atan2(d.y, d.x);
    const off = CFG.PLAYER_R + CFG.BALL_R + 4;
    taker.x = taker.px = x - d.x * off;
    taker.y = taker.py = y - d.y * off;
    taker.vx = taker.vy = 0;
    taker.stun = 0;
    taker.lunge = 0;
    taker.lungeKind = null;
  }

  S.restart = { type, team, taker: taker || null, x, y };
  if (msg) showMessage(S, msg, 1.6);
  emitEvent(S, 'restart', { restartType: type, team, x, y, takerId: taker ? taker.id : null });
}

function holdRestart(S) {
  const R = S.restart;
  if (!R) return;
  const b = S.ball;
  b.x = R.x; b.y = R.y; b.vx = b.vy = 0;
  const t = R.taker;
  if (t) {
    const off = CFG.PLAYER_R + CFG.BALL_R + 4;
    t.x = R.x - Math.cos(t.dir) * off;
    t.y = R.y - Math.sin(t.dir) * off;
    t.vx = t.vy = 0;
  }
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
      emitEvent(S, 'offside', { playerId: p.id, team: p.team, restartTeam: 1 - p.team });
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
  S.restart = null;
  S.kickoffTeam = 1 - team;
  S.controller = null;
  S.offsideFlags.clear();
  clearCharges(S);
  S.ball.vx = S.ball.vy = 0;
  showMessage(S, `GOAL! ${S.teamNames[team]} — ${who}`, CFG.GOAL_PAUSE);
  emitEvent(S, 'goal', { team, scorerId: lt ? lt.id : null, score: [...S.score] });
}

function checkOut(S) {
  if (S.phase !== 'play') return;
  const b = S.ball, r = CFG.BALL_R;
  const ltTeam = S.lastTouch ? S.lastTouch.team : 0;

  if (b.y < CFG.FY0 - r || b.y > CFG.FY1 + r) {
    const x = clamp(b.x, CFG.FX0 + 5, CFG.FX1 - 5);
    const y = b.y < CY ? CFG.FY0 + 2 : CFG.FY1 - 2;
    setRestart(S, 'throwin', 1 - ltTeam, x, y, `THROW-IN — ${S.teamNames[1 - ltTeam]}`);
    return;
  }

  if (b.x < CFG.FX0 || b.x > CFG.FX1) {
    const leftSide = b.x < CX;
    const defTeam = leftSide ? (S.attackDir[0] === 1 ? 0 : 1) : (S.attackDir[0] === 1 ? 1 : 0);
    if (Math.abs(b.y - CY) <= CFG.GOAL_HALF + r * 0.4) {
      goalScored(S, 1 - defTeam);
      return;
    }
    if (b.x < CFG.FX0 - r || b.x > CFG.FX1 + r) {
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
}

function awardFoul(S, fouler, victim) {
  const team = victim.team;
  const inBox = inOwnBox(S, fouler.team, victim);
  emitEvent(S, 'foul', { foulerId: fouler.id, victimId: victim.id, team, penalty: inBox });
  if (inBox) {
    const x = progressToX(S, fouler.team, CFG.PEN_SPOT / FW);
    setRestart(S, 'penalty', team, x, CY, `PENALTY! — ${S.teamNames[team]}`);
    const keeper = S.players.find((p) => p.team === fouler.team && p.role === 'GK') || null;
    // The fouled player takes the penalty. The defending team's keeper is in goal.
    if (S.restart) S.restart.taker = victim;
    S.penalty = {
      id: `pen-${S.tickCount}-${team}`,
      status: 'pending',
      team,
      defendingTeam: fouler.team,
      x,
      y: CY,
      foulerId: fouler.id,
      victimId: victim.id,
      shooterId: victim.id,
      keeperId: keeper ? keeper.id : null,
      takerId: victim.id,
    };
    emitEvent(S, 'penalty_awarded', { ...S.penalty });
  } else {
    const pos = clampField(victim);
    setRestart(S, 'freekick', team, pos.x, pos.y, `FOUL! Free kick — ${S.teamNames[team]}`);
  }
}

// Resolve a pending penalty kick with the overlay outcome and hand control back to play.
export function resolvePenalty(S, outcome) {
  const pen = S && S.penalty;
  if (!pen || pen.status !== 'pending') return false;
  const result = outcome === 'goal' ? 'goal' : outcome === 'saved' ? 'saved' : outcome === 'miss' ? 'miss' : null;
  if (!result) return false;

  const team = pen.team;
  const defTeam = pen.defendingTeam !== undefined ? pen.defendingTeam : 1 - team;
  const shooter = S.players.find((p) => p.id === pen.shooterId) || S.players.find((p) => p.id === pen.victimId) || null;
  const keeper = S.players.find((p) => p.id === pen.keeperId) || null;
  const baseEvent = {
    outcome: result,
    team,
    penaltyId: pen.id,
    shooterId: shooter ? shooter.id : null,
    keeperId: keeper ? keeper.id : null,
    foulerId: pen.foulerId,
    victimId: pen.victimId,
  };

  S.penalty = null;
  clearCharges(S);

  if (result === 'goal') {
    if (shooter) S.lastTouch = shooter;
    S.score[team]++;
    S.phase = 'goal';
    S.phaseTimer = 0;
    S.restart = null;
    S.kickoffTeam = defTeam;
    S.controller = null;
    S.offsideFlags.clear();
    S.ball.vx = S.ball.vy = S.ball.spin = 0;
    const who = shooter ? `#${shooter.number} ${shooter.role}` : '';
    showMessage(S, `GOAL! ${S.teamNames[team]} — ${who}`, CFG.GOAL_PAUSE);
    emitEvent(S, 'penalty_result', { ...baseEvent, score: [...S.score] });
    emitEvent(S, 'goal', { team, scorerId: shooter ? shooter.id : null, score: [...S.score], penalty: true });
  } else {
    const x = S.attackDir[defTeam] === 1 ? CFG.FX0 + CFG.AREA_DEPTH : CFG.FX1 - CFG.AREA_DEPTH;
    const msg = result === 'saved'
      ? `PENALTY SAVED — ${S.teamNames[defTeam]}`
      : `PENALTY MISSED — ${S.teamNames[defTeam]}`;
    setRestart(S, 'goalkick', defTeam, x, CY, msg);
    emitEvent(S, 'penalty_result', { ...baseEvent, score: [...S.score] });
  }
  return true;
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
    if (restartType === 'penalty' && S.penalty && S.penalty.status === 'pending') return false;
    if (restartType === 'throwin') { speed = Math.min(speed, CFG.THROW_MAX); spin = 0; }
  } else if (S.phase !== 'play' || !canKick(S, p)) {
    return false;
  }
  if (!registerTouch(S, p)) return false;
  if (restartType !== null) {
    S.phase = 'play';
    S.restart = null;
  }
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
  const moveLength = Math.hypot(p.moveX, p.moveY);
  if (moveLength > 0.05) p.dir = Math.atan2(p.moveY, p.moveX);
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
export function ballPhysicsStep(b, dt) {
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
        emitEvent(S, 'post', { x: q.x, y: q.y });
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
  if (p.clientId !== null && p.charging) p.dir = lerpAngle(p.dir, p.aimAng, 0.35);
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
  if (S.phase !== 'play') return;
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
        if (!registerTouch(S, best)) return;
        showMessage(S, 'SAVE!', 1.2);
        emitEvent(S, 'save', { playerId: best.id, team: best.team, parry: true });
        return;
      }
      if (!registerTouch(S, best)) return;
      showMessage(S, 'SAVE!', 1.2);   // catch -> falls through to control
      emitEvent(S, 'save', { playerId: best.id, team: best.team, parry: false });
      S.controller = best;
      best.holdTime = 0;
      best.safe = 1.2;
      b.vx = best.vx;
      b.vy = best.vy;
      return;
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
  if (S.phase !== 'play') return;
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
    if (excludeHuman && q.clientId !== null) continue;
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
  let bestHuman = null;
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
    const candidate = { mate: m, target: t, score };
    if (m.clientId !== null) {
      if (!bestHuman || score > bestHuman.score) bestHuman = candidate;
    } else if (!best || score > best.score) {
      best = candidate;
    }
  }
  return bestHuman || best;
}

function nearestMatePass(S, p) {
  let best = null, bd = Infinity;
  let bestHuman = null, humanDistance = Infinity;
  for (const m of S.players) {
    if (m.team !== p.team || m === p || m.role === 'GK') continue;
    const d = dist(m, S.ball);
    if (m.clientId !== null) {
      if (d < humanDistance) { humanDistance = d; bestHuman = m; }
    } else if (d < bd) {
      bd = d;
      best = m;
    }
  }
  const receiver = bestHuman || best;
  return receiver ? { mate: receiver, target: { x: receiver.x, y: receiver.y } } : null;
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

export function takeRestartShot(S, playerId) {
  const taker = S?.restart?.taker;
  if (!taker || taker.id !== playerId || S.restart.type !== 'kickoff') return false;
  return botShoot(S, taker);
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

  const pass = bestPass(S, p);
  if (pass && pass.mate.clientId !== null) { executePass(S, p, pass.target); return; }

  const dGoal = dist(b, g);
  if (dGoal < 120 || (dGoal < CFG.SHOOT_RANGE && shotOpen(S, p))) { botShoot(S, p); return; }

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
    // 1. Incoming shot -> shuffle or dive
    const vTowards = -b.vx * S.attackDir[p.team];
    if (!S.controller && vTowards > 250 && p.lunge <= 0 && Math.abs(b.vx) > 0.01) {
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
    // 2. Loose ball in the box and keeper is closest -> claim it
    if (!S.controller && inOwnBox(S, p.team, b) && rankAll(S, p, b) === 0) {
      p.state = 'claim'; moveTo(p, b, true); return;
    }
    // 3. Attacker dribbling close inside the box -> close down
    const c = S.controller;
    if (c && c.team !== p.team && inOwnBox(S, p.team, c) && dist(p, c) < 90) {
      p.state = 'rush'; moveTo(p, b, true); return;
    }
  }

  // 4. Default: narrow the angle on the ball-goal line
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
  if (!R || S.phaseTimer < CFG.RESTART_DELAY || p.thinkTimer > 0) return;
  if (R.type === 'penalty') {
    if (S.penalty && S.penalty.status === 'pending') return;
    botShoot(S, p);
    return;
  }
  const pass = R.type === 'kickoff'
    ? nearestMatePass(S, p)
    : (bestPass(S, p, R.type === 'throwin' ? 380 : 600) || nearestMatePass(S, p));
  if (pass) { executePass(S, p, pass.target); return; }
  const g = oppGoal(S, p.team);
  doKick(S, p, Math.atan2(g.y - R.y, g.x - R.x), CFG.PASS_MAX, 0);
}

// ---------- Human control (normalized per-player input) ----------
export function kickParams(p) {
  if (p.charging === 'pass') {
    return { speed: lerp(CFG.PASS_MIN, CFG.PASS_MAX, p.charge) * p.passMult, spin: p.curve * 0.5 * CFG.MAX_SPIN };
  }
  return { speed: lerp(CFG.SHOT_MIN, CFG.SHOT_MAX, p.charge) * p.shotMult, spin: p.curve * CFG.MAX_SPIN };
}

function humanControl(S, p, rawInp, dt) {
  const inp = rawInp || p.input;
  let mx = Number(inp.moveX) || 0;
  let my = Number(inp.moveY) || 0;
  const mag = Math.hypot(mx, my);
  if (mag > 1) { mx /= mag; my /= mag; }

  p.moveX = mx;
  p.moveY = my;
  p.sprint = !!inp.sprint;
  p.aimAng = Number.isFinite(Number(inp.aimAng)) ? Number(inp.aimAng) : p.dir;
  p.state = 'human';

  const passHeld = !!inp.passHeld;
  const shotHeld = !!inp.shotHeld;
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
      else startTackle(S, p);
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

export function step(S, dt = CFG.DT, inputs = null) {
  S.tickCount++;
  tickTimers(S, dt);
  const b = S.ball;

  // Dead-ball phases: let everything settle, then continue
  if (S.phase === 'goal' || S.phase === 'halftime' || S.phase === 'fulltime') {
    dampPlayers(S, dt);
    const f = Math.pow(0.9, dt * 60);
    b.vx *= f; b.vy *= f; b.x += b.vx * dt; b.y += b.vy * dt;
    if (S.phase === 'goal' && S.phaseTimer >= CFG.GOAL_PAUSE) {
      setupKickoff(S, S.kickoffTeam);
    } else if (S.phase === 'halftime' && S.phaseTimer >= CFG.HALFTIME_PAUSE) {
      S.half = 2; S.clock = 0; S.attackDir = [-1, 1];   // swap ends
      setupKickoff(S, 1);
      showMessage(S, 'SECOND HALF', 1.6);
      emitEvent(S, 'second_half');
    }
    return;
  }

  updateAnchors(S);
  for (const p of S.players) {
    if (p.clientId !== null) {
      const inp = (inputs && (inputs[p.clientId] || inputs[p.id])) || p.input;
      humanControl(S, p, inp, dt);
      continue;
    }
    if (S.phase === 'restart' && S.restart) {
      const R = S.restart;
      if (p === R.taker) botTakeRestart(S, p);
      else if (p.role === 'GK') botGK(S, p);
      else if (p.team === R.team) { p.state = 'support'; moveTo(p, supportSpot(S, p, R.taker), false); }
      else { p.state = 'mark'; moveTo(p, markSpot(S, p), false); }
    } else if (p.role === 'GK') {
      botGK(S, p);
    } else {
      botOutfield(S, p);
    }
  }

  for (const p of S.players) integratePlayer(S, p, dt);
  resolvePlayerCollisions(S);

  if (S.phase === 'restart') {
    holdRestart(S);
  } else if (S.phase === 'play') {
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
      S.restart = null;
      S.offsideFlags.clear();
      S.phaseTimer = 0;
      clearCharges(S);
      if (S.half === 1) {
        S.phase = 'halftime';
        showMessage(S, 'HALF TIME', CFG.HALFTIME_PAUSE);
        emitEvent(S, 'halftime', { score: [...S.score] });
      } else {
        S.phase = 'fulltime';
        showMessage(S, 'FULL TIME', 99);
        emitEvent(S, 'fulltime', { score: [...S.score] });
      }
    }
  }
}

// ---------- State serialization for WebSocket snapshots ----------
const r2 = (n) => Math.round(n * 100) / 100;
const r4 = (n) => Math.round(n * 10000) / 10000;

export function serializeState(S) {
  return {
    tick: S.tickCount,
    opts: {
      formations: [...S.opts.formations],
      halfMinutes: S.opts.halfMinutes,
      offside: S.opts.offside,
      fouls: S.opts.fouls,
    },
    teamNames: [...S.teamNames],
    teamColors: [...S.teamColors],
    score: [...S.score],
    clock: r2(S.clock),
    half: S.half,
    halfLength: S.halfLength,
    attackDir: [...S.attackDir],
    phase: S.phase,
    phaseTimer: r2(S.phaseTimer),
    restart: S.restart ? {
      type: S.restart.type,
      team: S.restart.team,
      takerId: S.restart.taker ? S.restart.taker.id : null,
      x: r2(S.restart.x),
      y: r2(S.restart.y),
    } : null,
    penalty: S.penalty ? {
      id: S.penalty.id,
      status: S.penalty.status,
      team: S.penalty.team,
      defendingTeam: S.penalty.defendingTeam,
      x: r2(S.penalty.x),
      y: r2(S.penalty.y),
      foulerId: S.penalty.foulerId,
      victimId: S.penalty.victimId,
      shooterId: S.penalty.shooterId,
      keeperId: S.penalty.keeperId,
      takerId: S.penalty.takerId,
    } : null,
    controllerId: S.controller ? S.controller.id : null,
    lastTouchId: S.lastTouch ? S.lastTouch.id : null,
    offsideFlags: Array.from(S.offsideFlags),
    message: S.message,
    messageTimer: r2(S.messageTimer),
    kickoffTeam: S.kickoffTeam,
    ball: {
      x: r2(S.ball.x),
      y: r2(S.ball.y),
      px: r2(S.ball.px),
      py: r2(S.ball.py),
      vx: r2(S.ball.vx),
      vy: r2(S.ball.vy),
      spin: r4(S.ball.spin),
    },
    players: S.players.map((p) => ({
      id: p.id,
      team: p.team,
      slot: p.slot,
      role: p.role,
      number: p.number,
      x: r2(p.x),
      y: r2(p.y),
      px: r2(p.px),
      py: r2(p.py),
      vx: r2(p.vx),
      vy: r2(p.vy),
      dir: r4(p.dir),
      stamina: r2(p.stamina),
      exhausted: p.exhausted,
      stun: r2(p.stun),
      lunge: r2(p.lunge),
      lungeKind: p.lungeKind,
      clientId: p.clientId,
      charging: p.charging,
      charge: r4(p.charge),
      curve: r4(p.curve),
      aimAng: r4(p.aimAng),
      state: p.state,
      anchor: { x: r2(p.anchor.x), y: r2(p.anchor.y) },
      passMult: p.passMult,
      shotMult: p.shotMult,
    })),
  };
}
