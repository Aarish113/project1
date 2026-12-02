import { DurableObject } from 'cloudflare:workers';
import {
  CFG,
  FORMATIONS,
  TEAM_NAMES,
  createMatch,
  step,
  assignPlayerClient,
  unassignClient,
  setPlayerInput,
  consumeEvents,
  serializeState,
} from './sim.js';

const DEFAULT_ROOM_ID = 'main';
const BROADCAST_EVERY_TICKS = 2; // 30 Hz snapshots from 60 Hz fixed-timestep simulation

function sanitizeRoomId(raw) {
  const cleaned = String(raw || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
  return cleaned.slice(0, 48) || DEFAULT_ROOM_ID;
}

function clampColor(hex, fallback) {
  return typeof hex === 'string' && /^#[0-9a-fA-F]{6}$/.test(hex) ? hex : fallback;
}

function sanitizeSetup(raw, prev) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const f0 = FORMATIONS[src.formations?.[0]] ? src.formations[0] : prev.formations[0];
  const f1 = FORMATIONS[src.formations?.[1]] ? src.formations[1] : prev.formations[1];
  const n0 = typeof src.teamNames?.[0] === 'string'
    ? src.teamNames[0].trim().slice(0, 12) || TEAM_NAMES[0]
    : prev.teamNames[0];
  const n1 = typeof src.teamNames?.[1] === 'string'
    ? src.teamNames[1].trim().slice(0, 12) || TEAM_NAMES[1]
    : prev.teamNames[1];
  const c0 = clampColor(src.teamColors?.[0], prev.teamColors[0]);
  const c1 = clampColor(src.teamColors?.[1], prev.teamColors[1]);
  const hm = [3, 5, 10].includes(Number(src.halfMinutes)) ? Number(src.halfMinutes) : prev.halfMinutes;
  return {
    formations: [f0, f1],
    teamNames: [n0, n1],
    teamColors: [c0, c1],
    halfMinutes: hm,
    offside: src.offside !== undefined ? !!src.offside : prev.offside,
    fouls: src.fouls !== undefined ? !!src.fouls : prev.fouls,
  };
}

export class MatchRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.roomId = DEFAULT_ROOM_ID;
    this.clients = new Map(); // clientId -> { ws, clientId, team, slot }
    this.nextClientSeq = 1;
    this.mode = 'menu';       // 'menu' | 'play' | 'fulltime'
    this.paused = false;
    this.setup = {
      formations: ['1-2-1', '2-2'],
      teamNames: ['Home', 'Away'],
      teamColors: [CFG.COLORS.home, CFG.COLORS.away],
      halfMinutes: 3,
      offside: false,
      fouls: true,
    };
    this.S = null;
    this.loopTimer = null;
    this.lastTickMs = 0;
    this.accumulator = 0;
    this.ticksSinceBroadcast = 0;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const roomParam = url.searchParams.get('room');
    if (roomParam) this.roomId = sanitizeRoomId(roomParam);

    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected WebSocket upgrade', { status: 426 });
    }

    const pair = new WebSocketPair();
    const [clientWs, serverWs] = Object.values(pair);

    const clientId = `p${this.nextClientSeq++}-${crypto.randomUUID().slice(0, 6)}`;
    const slotPick = this.findFreeSlot();
    const client = {
      ws: serverWs,
      clientId,
      team: slotPick ? slotPick.team : null,
      slot: slotPick ? slotPick.slot : null,
    };

    this.ctx.acceptWebSocket(serverWs);
    serverWs.serializeAttachment({ clientId });
    this.clients.set(clientId, client);

    if (this.S && client.team !== null && client.slot !== null) {
      assignPlayerClient(this.S, client.team, client.slot, clientId);
    }
    if (this.mode === 'play' && this.S && !this.paused && !this.loopTimer) {
      this.startLoop();
    }

    this.sendTo(serverWs, {
      type: 'welcome',
      clientId,
      roomId: this.roomId,
      roomState: this.getRoomState(),
      snapshot: this.S ? serializeState(this.S) : null,
    });

    this.broadcast({
      type: 'room_state',
      roomState: this.getRoomState(),
    }, clientId);

    return new Response(null, { status: 101, webSocket: clientWs });
  }

  async webSocketMessage(ws, raw) {
    const meta = ws.deserializeAttachment();
    const clientId = meta?.clientId;
    const client = clientId ? this.clients.get(clientId) : null;
    if (!client) return;

    let msg;
    try {
      const text = typeof raw === 'string' ? raw : new TextDecoder().decode(raw);
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    switch (msg.type) {
      case 'input': {
        if (this.S && this.mode === 'play' && !this.paused) {
          setPlayerInput(this.S, clientId, msg);
        }
        break;
      }

      case 'select_slot': {
        const team = msg.team === null || msg.team === undefined ? null : Number(msg.team);
        const slot = msg.slot === null || msg.slot === undefined ? null : Number(msg.slot);
        if (team === null || slot === null) {
          client.team = null;
          client.slot = null;
          if (this.S) unassignClient(this.S, clientId);
          this.broadcastRoomState();
          break;
        }
        if ((team !== 0 && team !== 1) || !Number.isInteger(slot) || slot < 0 || slot > 4) {
          this.sendTo(ws, { type: 'slot_rejected', reason: 'Invalid team or slot' });
          break;
        }
        if (this.isSlotTaken(team, slot, clientId)) {
          this.sendTo(ws, { type: 'slot_rejected', reason: 'Slot already occupied by another player' });
          break;
        }
        client.team = team;
        client.slot = slot;
        if (this.S) {
          assignPlayerClient(this.S, team, slot, clientId);
        }
        this.broadcastRoomState();
        break;
      }

      case 'update_setup': {
        if (this.mode !== 'menu') break;
        this.setup = sanitizeSetup(msg.setup, this.setup);
        this.broadcastRoomState();
        break;
      }

      case 'start_match': {
        if (this.mode === 'menu' && msg.setup) {
          this.setup = sanitizeSetup(msg.setup, this.setup);
        }
        this.startMatch();
        break;
      }

      case 'end_match': {
        this.stopLoop();
        this.S = null;
        this.mode = 'menu';
        this.paused = false;
        this.broadcastRoomState();
        break;
      }

      case 'set_paused': {
        if (this.mode !== 'play' || !this.S) break;
        const nextPaused = !!msg.paused;
        if (this.paused === nextPaused) break;
        this.paused = nextPaused;
        if (this.paused) {
          this.stopLoop();
        } else {
          this.startLoop();
        }
        this.broadcastRoomState();
        break;
      }

      case 'ping': {
        this.sendTo(ws, { type: 'pong', t: msg.t, serverTime: Date.now() });
        break;
      }
    }
  }

  async webSocketClose(ws) {
    this.handleDisconnect(ws);
  }

  async webSocketError(ws) {
    this.handleDisconnect(ws);
  }

  handleDisconnect(ws) {
    const meta = ws.deserializeAttachment();
    const clientId = meta?.clientId;
    if (!clientId || !this.clients.has(clientId)) return;
    this.clients.delete(clientId);
    if (this.S) {
      unassignClient(this.S, clientId);
    }
    if (this.clients.size === 0) {
      this.stopLoop();
    } else {
      this.broadcastRoomState();
    }
  }

  isSlotTaken(team, slot, excludeClientId = null) {
    for (const c of this.clients.values()) {
      if (c.clientId !== excludeClientId && c.team === team && c.slot === slot) {
        return true;
      }
    }
    return false;
  }

  findFreeSlot() {
    // Prefer outfield attackers first, alternating Home / Away, then GK
    const preferredOrder = [
      [0, 4], [1, 4],
      [0, 3], [1, 3],
      [0, 2], [1, 2],
      [0, 1], [1, 1],
      [0, 0], [1, 0],
    ];
    for (const [team, slot] of preferredOrder) {
      if (!this.isSlotTaken(team, slot)) return { team, slot };
    }
    return null;
  }

  getRoomState() {
    const clients = [];
    for (const c of this.clients.values()) {
      clients.push({
        clientId: c.clientId,
        team: c.team,
        slot: c.slot,
      });
    }
    return {
      roomId: this.roomId,
      mode: this.mode,
      paused: this.paused,
      setup: {
        formations: [...this.setup.formations],
        teamNames: [...this.setup.teamNames],
        teamColors: [...this.setup.teamColors],
        halfMinutes: this.setup.halfMinutes,
        offside: this.setup.offside,
        fouls: this.setup.fouls,
      },
      clients,
    };
  }

  startMatch() {
    this.stopLoop();
    const assignments = [];
    for (const c of this.clients.values()) {
      if (c.team !== null && c.slot !== null) {
        assignments.push({ clientId: c.clientId, team: c.team, slot: c.slot });
      }
    }
    this.S = createMatch({
      ...this.setup,
      assignments,
    });
    this.mode = 'play';
    this.paused = false;
    this.ticksSinceBroadcast = 0;

    this.broadcast({
      type: 'match_started',
      roomState: this.getRoomState(),
      snapshot: serializeState(this.S),
    });

    if (this.clients.size > 0) {
      this.startLoop();
    }
  }

  startLoop() {
    this.stopLoop();
    this.lastTickMs = Date.now();
    this.accumulator = 0;
    this.loopTimer = setInterval(() => this.tick(), 16);
  }

  stopLoop() {
    if (this.loopTimer !== null) {
      clearInterval(this.loopTimer);
      this.loopTimer = null;
    }
  }

  tick() {
    if (!this.S || this.mode !== 'play' || this.paused) {
      this.stopLoop();
      return;
    }

    const now = Date.now();
    const elapsed = Math.min(0.1, Math.max(0, (now - this.lastTickMs) / 1000));
    this.lastTickMs = now;
    this.accumulator += elapsed;

    let steps = 0;
    let prevPhase = this.S.phase;
    const allEvents = [];

    while (this.accumulator >= CFG.DT && steps < 5) {
      step(this.S, CFG.DT);
      this.accumulator -= CFG.DT;
      steps++;
      this.ticksSinceBroadcast++;
      const evs = consumeEvents(this.S);
      if (evs.length) allEvents.push(...evs);
    }
    if (steps === 5) this.accumulator = 0;

    if (steps === 0) return;

    const phaseChanged = this.S.phase !== prevPhase;
    const reachedFulltime = this.S.phase === 'fulltime' && this.S.phaseTimer > 1.5;

    if (this.ticksSinceBroadcast >= BROADCAST_EVERY_TICKS || allEvents.length > 0 || phaseChanged || reachedFulltime) {
      this.ticksSinceBroadcast = 0;
      this.broadcast({
        type: 'state',
        tick: this.S.tickCount,
        snapshot: serializeState(this.S),
        events: allEvents,
      });
    }

    if (reachedFulltime) {
      this.mode = 'fulltime';
      this.stopLoop();
      this.broadcastRoomState();
    }
  }

  broadcastRoomState() {
    this.broadcast({
      type: 'room_state',
      roomState: this.getRoomState(),
    });
  }

  sendTo(ws, payload) {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // Ignore closed socket errors; close/error handler cleans up.
    }
  }

  broadcast(payload, excludeClientId = null) {
    const encoded = JSON.stringify(payload);
    for (const c of this.clients.values()) {
      if (excludeClientId && c.clientId === excludeClientId) continue;
      try {
        c.ws.send(encoded);
      } catch {
        // Ignore send error on closing socket.
      }
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/ws') {
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return new Response('Expected WebSocket upgrade', { status: 426 });
      }
      const roomId = sanitizeRoomId(url.searchParams.get('room'));
      const stub = env.MATCH_ROOM.getByName(roomId);
      return stub.fetch(request);
    }
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response('Not Found', { status: 404 });
  },
};
