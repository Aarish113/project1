import { DurableObject } from 'cloudflare:workers';
import {
  CFG,
  FORMATIONS,
  TEAM_NAMES,
  SHIRT_NUMBERS,
  clamp,
  createMatch,
  step,
  assignPlayerClient,
  unassignClient,
  setPlayerInput,
  takeRestartShot,
  resolvePenalty,
  consumeEvents,
  serializeState,
} from './sim.js';

const DEFAULT_ROOM_ID = 'main';
const BROADCAST_EVERY_TICKS = 2; // 30 Hz snapshots from 60 Hz fixed-timestep simulation
const AFK_TIMEOUT_MS = 20_000;
const RESTART_IDLE_TIMEOUT_MS = 10_000;
const REACTIONS = new Set(['👏', '🙌', '❤️', '⚽', '🥅', '😠', '🎉']);

function sanitizeRoomId(raw) {
  const cleaned = String(raw || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
  return cleaned.slice(0, 48) || DEFAULT_ROOM_ID;
}

function clampColor(hex, fallback) {
  return typeof hex === 'string' && /^#[0-9a-fA-F]{6}$/.test(hex) ? hex : fallback;
}

function parseCustomFormation(rawStr) {
  const cleaned = String(rawStr || '').trim().replace(/\s+/g, '');
  if (FORMATIONS[cleaned]) return cleaned;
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
        return cleaned;
      }
    }
  }
  return null;
}

function sanitizeSetup(raw, prev) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const parsed0 = parseCustomFormation(src.formations?.[0]);
  const parsed1 = parseCustomFormation(src.formations?.[1]);
  const f0 = parsed0 || (FORMATIONS[src.formations?.[0]] ? src.formations[0] : prev.formations[0]);
  const f1 = parsed1 || (FORMATIONS[src.formations?.[1]] ? src.formations[1] : prev.formations[1]);
  const n0 = typeof src.teamNames?.[0] === 'string'
    ? src.teamNames[0].trim().slice(0, 12) || TEAM_NAMES[0]
    : prev.teamNames[0];
  const n1 = typeof src.teamNames?.[1] === 'string'
    ? src.teamNames[1].trim().slice(0, 12) || TEAM_NAMES[1]
    : prev.teamNames[1];
  const c0 = clampColor(src.teamColors?.[0], prev.teamColors[0]);
  const c1 = clampColor(src.teamColors?.[1], prev.teamColors[1]);
  const hm = [3, 5, 10].includes(Number(src.halfMinutes)) ? Number(src.halfMinutes) : prev.halfMinutes;
  const maxHumans = clamp(Number(src.maxHumans) || prev.maxHumans || 10, 1, 10);
  return {
    formations: [f0, f1],
    teamNames: [n0, n1],
    teamColors: [c0, c1],
    halfMinutes: hm,
    maxHumans,
    offside: src.offside !== undefined ? !!src.offside : prev.offside,
    fouls: src.fouls !== undefined ? !!src.fouls : prev.fouls,
  };
}

export class MatchRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.roomId = DEFAULT_ROOM_ID;
    this.clients = new Map(); // clientId -> { ws, clientId, playerName, shirtNumber, team, slot }
    this.nextClientSeq = 1;
    this.mode = 'menu';       // 'menu' | 'play' | 'fulltime'
    this.paused = false;
    this.setup = {
      formations: ['1-2-1', '2-2'],
      teamNames: ['Home', 'Away'],
      teamColors: [CFG.COLORS.home, CFG.COLORS.away],
      halfMinutes: 3,
      maxHumans: 10,
      offside: false,
      fouls: true,
    };
    this.S = null;
    this.loopTimer = null;
    this.lastTickMs = 0;
    this.accumulator = 0;
    this.ticksSinceBroadcast = 0;
    this.created = false;
    this.expired = false;
    this.maxHumans = 10;
    this.metaLoaded = false;
  }

  async ensureMeta() {
    if (this.metaLoaded) return;
    const saved = await this.ctx.storage.get('roomMeta');
    if (saved && typeof saved === 'object') {
      this.created = !!saved.created;
      this.expired = !!saved.expired;
      this.maxHumans = saved.maxHumans || 10;
      if (saved.setup) {
        this.setup = sanitizeSetup(saved.setup, this.setup);
      }
    }
    this.metaLoaded = true;
  }

  async saveMeta() {
    await this.ctx.storage.put('roomMeta', {
      created: this.created,
      expired: this.expired,
      maxHumans: this.maxHumans,
      setup: this.setup,
    });
  }

  async fetch(request) {
    const url = new URL(request.url);
    const roomParam = url.searchParams.get('room');
    if (roomParam) this.roomId = sanitizeRoomId(roomParam);

    await this.ensureMeta();

    if (url.pathname === '/status') {
      return Response.json({
        roomId: this.roomId,
        exists: this.created,
        expired: this.expired,
        maxHumans: this.maxHumans,
        humanCount: this.clients.size,
      });
    }

    const intent = url.searchParams.get('intent') || 'join';
    if (this.expired) {
      return new Response('Room expired', { status: 410 });
    }
    if (intent === 'create' && this.created) {
      return new Response('Room already exists', { status: 409 });
    }
    if (this.clients.size >= this.maxHumans) {
      return new Response('Room full', { status: 403 });
    }

    if (!this.created) {
      this.created = true;
      await this.saveMeta();
    }

    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected WebSocket upgrade', { status: 426 });
    }

    const pair = new WebSocketPair();
    const [clientWs, serverWs] = Object.values(pair);

    const clientId = `p${this.nextClientSeq++}-${crypto.randomUUID().slice(0, 6)}`;
    const slotPick = this.findFreeSlot();
    const usedNumbers = new Set(
      Array.from(this.clients.values())
        .filter((c) => slotPick && c.team === slotPick.team)
        .map((c) => c.shirtNumber)
    );
    const defaultNum = slotPick ? SHIRT_NUMBERS[slotPick.slot] : 10;
    const shirtNumber = !usedNumbers.has(defaultNum)
      ? defaultNum
      : ([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 99].find((n) => !usedNumbers.has(n)) || 10);

    const client = {
      ws: serverWs,
      clientId,
      playerName: `Player ${this.nextClientSeq - 1}`,
      shirtNumber,
      team: slotPick ? slotPick.team : null,
      slot: slotPick ? slotPick.slot : null,
      afk: false,
      lastActivityAt: Date.now(),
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

      case 'activity': {
        client.lastActivityAt = Date.now();
        if (client.afk) {
          client.afk = false;
          if (this.S && this.mode === 'play' && client.team !== null && client.slot !== null) {
            assignPlayerClient(this.S, client.team, client.slot, clientId);
          }
          this.broadcast({ type: 'player_active', playerName: client.playerName });
          this.broadcastRoomState();
        }
        break;
      }

      case 'leave': {
        await this.handleDisconnect(ws);
        try { ws.close(1000, 'Player left the match'); } catch { /* already closing */ }
        break;
      }

      case 'reaction': {
        if (this.mode === 'play' && REACTIONS.has(msg.emoji)) {
          this.broadcast({ type: 'reaction', emoji: msg.emoji, playerName: client.playerName });
        }
        break;
      }

      case 'set_profile': {
        if (this.expired) break;
        if (typeof msg.playerName === 'string') {
          const cleanName = msg.playerName.trim().slice(0, 16);
          if (cleanName) client.playerName = cleanName;
        }
        const num = Number(msg.shirtNumber);
        if (Number.isInteger(num) && num >= 1 && num <= 99) {
          const taken = Array.from(this.clients.values()).some(
            (c) => c.clientId !== clientId && c.team === client.team && c.shirtNumber === num
          );
          if (!taken) client.shirtNumber = num;
        }
        this.broadcastRoomState();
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
        if (this.mode !== 'menu' || this.expired) break;
        this.setup = sanitizeSetup(msg.setup, this.setup);
        this.maxHumans = this.setup.maxHumans;
        await this.saveMeta();
        this.broadcastRoomState();
        break;
      }

      case 'start_match': {
        if (this.expired) break;
        if (this.mode === 'menu' && msg.setup) {
          this.setup = sanitizeSetup(msg.setup, this.setup);
          this.maxHumans = this.setup.maxHumans;
          await this.saveMeta();
        }
        this.startMatch();
        break;
      }

      case 'end_match': {
        this.stopLoop();
        this.S = null;
        this.paused = false;
        this.expired = true;
        this.mode = 'fulltime';
        await this.saveMeta();
        this.broadcast({ type: 'room_expired', roomId: this.roomId, roomState: this.getRoomState() });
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

      case 'penalty_result': {
        client.lastActivityAt = Date.now();
        if (!this.S || this.mode !== 'play') break;
        if (!resolvePenalty(this.S, msg.outcome)) break;
        this.accumulator = 0;
        this.lastTickMs = Date.now();
        this.broadcast({
          type: 'state',
          tick: this.S.tickCount,
          snapshot: serializeState(this.S),
          events: consumeEvents(this.S),
        });
        break;
      }

      case 'ping': {
        this.sendTo(ws, { type: 'pong', t: msg.t, serverTime: Date.now() });
        break;
      }
    }
  }

  async webSocketClose(ws) {
    await this.handleDisconnect(ws);
  }

  async webSocketError(ws) {
    await this.handleDisconnect(ws);
  }

  async handleDisconnect(ws) {
    const meta = ws.deserializeAttachment();
    const clientId = meta?.clientId;
    if (!clientId || !this.clients.has(clientId)) return;
    const client = this.clients.get(clientId);
    this.clients.delete(clientId);
    if (this.S) {
      unassignClient(this.S, clientId);
    }
    if (this.mode === 'play') {
      this.broadcast({ type: 'player_left', playerName: client.playerName });
    }
    if (this.clients.size === 0 && this.mode === 'play' && this.S) {
      this.S.phase = 'fulltime';
      this.S.phaseTimer = 99;
      this.mode = 'fulltime';
      this.expired = true;
      this.paused = false;
      this.stopLoop();
      await this.saveMeta();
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
        playerName: c.playerName,
        shirtNumber: c.shirtNumber,
        team: c.team,
        slot: c.slot,
        afk: c.afk,
      });
    }
    return {
      roomId: this.roomId,
      created: this.created,
      expired: this.expired,
      maxHumans: this.maxHumans,
      mode: this.mode,
      paused: this.paused,
      setup: {
        formations: [...this.setup.formations],
        teamNames: [...this.setup.teamNames],
        teamColors: [...this.setup.teamColors],
        halfMinutes: this.setup.halfMinutes,
        maxHumans: this.setup.maxHumans,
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
    const now = Date.now();
    for (const c of this.clients.values()) {
      c.afk = false;
      c.lastActivityAt = now;
    }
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

  async tick() {
    if (!this.S || this.mode !== 'play' || this.paused) {
      this.stopLoop();
      return;
    }

    const now = Date.now();
    // A pending penalty freezes the match until the overlay reports its result.
    if (this.S.penalty && this.S.penalty.status === 'pending') {
      this.lastTickMs = now;
      this.accumulator = 0;
      return;
    }
    this.checkIdleClients(now);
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
      this.expired = true;
      this.mode = 'fulltime';
      this.stopLoop();
      await this.saveMeta();
      this.broadcast({ type: 'room_expired', roomId: this.roomId, roomState: this.getRoomState() });
    }
  }

  checkIdleClients(now) {
    if (!this.S || this.mode !== 'play' || this.paused) return;
    for (const client of this.clients.values()) {
      if (client.afk) continue;
      const player = this.S.players.find((p) => p.clientId === client.clientId);
      const restartTaker = player && this.S.phase === 'restart' && this.S.restart?.taker === player;
      const timeout = restartTaker ? RESTART_IDLE_TIMEOUT_MS : AFK_TIMEOUT_MS;
      if (now - client.lastActivityAt <= timeout) continue;

      if (restartTaker && this.S.restart.type === 'kickoff') {
        takeRestartShot(this.S, player.id);
      }
      unassignClient(this.S, client.clientId);
      client.afk = true;
      this.broadcast({ type: 'player_afk', playerName: client.playerName });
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
    if (url.pathname === '/api/room') {
      const roomId = sanitizeRoomId(url.searchParams.get('room'));
      const stub = env.MATCH_ROOM.getByName(roomId);
      return stub.fetch(new Request(`https://internal/status?room=${encodeURIComponent(roomId)}`));
    }
    if (url.pathname === '/ws') {
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return new Response('Expected WebSocket upgrade', { status: 426 });
      }
      const roomId = sanitizeRoomId(url.searchParams.get('room'));
      const intent = url.searchParams.get('intent') || 'join';
      const stub = env.MATCH_ROOM.getByName(roomId);
      return stub.fetch(new Request(`https://internal/ws?room=${encodeURIComponent(roomId)}&intent=${encodeURIComponent(intent)}`, {
        headers: request.headers,
      }));
    }
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response('Not Found', { status: 404 });
  },
};
