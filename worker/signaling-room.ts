import { DurableObject } from 'cloudflare:workers';

interface PeerAttachment {
  peerId: string;
  name: string;
  joinedAt: number;
  audioEnabled: boolean;
  videoEnabled: boolean;
  screenSharing: boolean;
  handRaised: boolean;
  uplinkKbps: number;
  rttMs: number;
  packetLoss: number;
  isHost: boolean;
  status: 'admitted' | 'waiting';
  sessionToken: string;
  hostToken?: string;
  replaced?: boolean;
}

interface SignalingEnvelope {
  type: string;
  targetPeerId?: string;
  hostToken?: string;
  payload?: Record<string, unknown>;
}

interface PersistedRoomState {
  roomLocked: boolean;
  waitingRoomEnabled: boolean;
  e2eeEpoch: number;
  reconnectGrants: Record<string, { token: string; expiresAt: number }>;
}

interface ValidatedStroke {
  id?: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  color: string;
  width: number;
}

const MAX_PEERS_PER_ROOM = 50;
const MAX_MESSAGE_BYTES = 64 * 1024;
const PEER_ID_PATTERN = /^[a-zA-Z0-9_-]{6,48}$/;
const COLOR_HEX_PATTERN = /^#[0-9a-fA-F]{3,8}$/;
const RATE_LIMIT_CAPACITY = 45;
const RATE_LIMIT_WINDOW_MS = 10_000;
const RECONNECT_GRACE_MS = 120_000;
const MAX_STROKE_BATCH = 60;
const ROOM_STATE_STORAGE_KEY = 'room_state_v1';

const textEncoder = new TextEncoder();

function sanitizeName(raw: string | null): string {
  const cleaned = (raw ?? 'Participant').replace(/[<>]/g, '').trim().slice(0, 32);
  return cleaned.length > 0 ? cleaned : 'Participant';
}

function mintToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function tokensMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function sanitizeStroke(raw: unknown): ValidatedStroke | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as Record<string, unknown>;
  const x0 = Number(s.x0);
  const y0 = Number(s.y0);
  const x1 = Number(s.x1);
  const y1 = Number(s.y1);
  const width = Number(s.width ?? 2.5);
  if (
    !Number.isFinite(x0) ||
    !Number.isFinite(y0) ||
    !Number.isFinite(x1) ||
    !Number.isFinite(y1) ||
    !Number.isFinite(width)
  ) {
    return null;
  }
  const color =
    typeof s.color === 'string' && COLOR_HEX_PATTERN.test(s.color) ? s.color : '#F8FAFC';
  const id = typeof s.id === 'string' && s.id.trim().length > 0 ? s.id.slice(0, 64) : undefined;
  return {
    ...(id ? { id } : {}),
    x0: Math.max(0, Math.min(1, x0)),
    y0: Math.max(0, Math.min(1, y0)),
    x1: Math.max(0, Math.min(1, x1)),
    y1: Math.max(0, Math.min(1, y1)),
    color,
    width: Math.max(1, Math.min(20, width)),
  };
}

/**
 * Hardened SignalingRoom Durable Object using the WebSocket Hibernation API.
 * Persists room lock, waiting-room mode, E2EE epoch, and reconnect grants in
 * Durable Object storage so state survives hibernation seamlessly.
 */
export class SignalingRoom extends DurableObject<Record<string, unknown>> {
  private roomLocked = false;
  private waitingRoomEnabled = false;
  private e2eeEpoch = 1;
  private reconnectGrants: Record<string, { token: string; expiresAt: number }> = {};
  private readonly rateBuckets = new Map<string, { tokens: number; lastRefill: number }>();

  constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      const saved = await ctx.storage.get<PersistedRoomState>(ROOM_STATE_STORAGE_KEY);
      if (saved) {
        this.roomLocked = Boolean(saved.roomLocked);
        this.waitingRoomEnabled = Boolean(saved.waitingRoomEnabled);
        this.e2eeEpoch = typeof saved.e2eeEpoch === 'number' && saved.e2eeEpoch >= 1 ? saved.e2eeEpoch : 1;
        this.reconnectGrants = saved.reconnectGrants ?? {};
      }
    });
  }

  private async persistRoomState(): Promise<void> {
    this.pruneExpiredGrants();
    await this.ctx.storage.put<PersistedRoomState>(ROOM_STATE_STORAGE_KEY, {
      roomLocked: this.roomLocked,
      waitingRoomEnabled: this.waitingRoomEnabled,
      e2eeEpoch: this.e2eeEpoch,
      reconnectGrants: this.reconnectGrants,
    });
  }

  private pruneExpiredGrants(): void {
    const now = Date.now();
    for (const [id, grant] of Object.entries(this.reconnectGrants)) {
      if (grant.expiresAt <= now) {
        delete this.reconnectGrants[id];
      }
    }
  }

  private rejectUpgrade(code: number, reason: string, message: string): Response {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();
    try {
      server.send(JSON.stringify({ type: 'room-rejected', reason, message }));
    } catch {
      // Ignore
    }
    server.close(code, message);
    return new Response(null, { status: 101, webSocket: client });
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('WebSocket upgrade required', { status: 426 });
    }

    const url = new URL(request.url);
    const peerId = url.searchParams.get('peerId')?.trim() ?? '';
    const displayName = sanitizeName(url.searchParams.get('name'));
    const incomingSessionToken = url.searchParams.get('sessionToken')?.trim() ?? '';
    const initialAudio = url.searchParams.get('audio') !== '0';
    const initialVideo = url.searchParams.get('video') !== '0';

    if (!PEER_ID_PATTERN.test(peerId)) {
      return new Response('Invalid peerId', { status: 400 });
    }

    this.pruneExpiredGrants();
    const activeSockets = this.ctx.getWebSockets();

    let existingSocket: WebSocket | null = null;
    let existingMeta: PeerAttachment | null = null;
    let otherAdmittedCount = 0;

    for (const sock of activeSockets) {
      const meta = sock.deserializeAttachment() as PeerAttachment | null;
      if (!meta || meta.replaced) continue;
      if (meta.peerId === peerId) {
        existingSocket = sock;
        existingMeta = meta;
      } else if (meta.status === 'admitted') {
        otherAdmittedCount++;
      }
    }

    const isAuthorizedReplacement =
      Boolean(existingMeta) && tokensMatch(incomingSessionToken, existingMeta!.sessionToken);

    if (existingMeta && !isAuthorizedReplacement) {
      return this.rejectUpgrade(4009, 'conflict', 'Peer identifier is already active in this room');
    }

    if (!existingMeta && activeSockets.length >= MAX_PEERS_PER_ROOM) {
      return this.rejectUpgrade(4008, 'full', 'Room capacity reached');
    }

    const grant = this.reconnectGrants[peerId];
    const hasReconnectGrant =
      Boolean(grant) &&
      grant.expiresAt > Date.now() &&
      tokensMatch(incomingSessionToken, grant.token);

    if (this.roomLocked && otherAdmittedCount > 0 && !isAuthorizedReplacement && !hasReconnectGrant) {
      return this.rejectUpgrade(4004, 'locked', 'Room is locked by host');
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    let preservedHost = false;
    let preservedHostToken: string | undefined;
    let preservedStatus: 'admitted' | 'waiting' | null = null;
    let preservedSessionToken: string | null = null;

    if (existingSocket && existingMeta && isAuthorizedReplacement) {
      preservedHost = existingMeta.isHost;
      preservedHostToken = existingMeta.hostToken;
      preservedStatus = existingMeta.status;
      preservedSessionToken = existingMeta.sessionToken;
      // Mark old socket as replaced BEFORE closing so handleDisconnect ignores it
      existingSocket.serializeAttachment({ ...existingMeta, replaced: true });
      existingSocket.close(4001, 'Replaced by newer session');
    }

    if (hasReconnectGrant) {
      delete this.reconnectGrants[peerId];
      await this.persistRoomState();
    }

    const isHost = preservedHost || otherAdmittedCount === 0;
    const initialStatus: 'admitted' | 'waiting' =
      preservedStatus ??
      (!isHost && !hasReconnectGrant && this.waitingRoomEnabled ? 'waiting' : 'admitted');

    const sessionToken =
      preservedSessionToken ?? (hasReconnectGrant ? incomingSessionToken : mintToken());

    const attachment: PeerAttachment = {
      peerId,
      name: displayName,
      joinedAt: existingMeta?.joinedAt ?? Date.now(),
      audioEnabled: initialAudio,
      videoEnabled: initialVideo,
      screenSharing: false,
      handRaised: false,
      uplinkKbps: existingMeta?.uplinkKbps ?? 4500,
      rttMs: existingMeta?.rttMs ?? 28,
      packetLoss: existingMeta?.packetLoss ?? 0,
      isHost,
      status: initialStatus,
      sessionToken,
      hostToken: isHost ? preservedHostToken ?? mintToken() : undefined,
    };

    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(attachment);

    if (initialStatus === 'waiting') {
      server.send(
        JSON.stringify({
          type: 'waiting-room-status',
          selfPeerId: peerId,
          sessionToken,
          status: 'waiting',
        })
      );
      if (!isAuthorizedReplacement) {
        this.sendToHost({
          type: 'waiting-peer-joined',
          peer: this.publicPeer(attachment),
        });
      }
      return new Response(null, { status: 101, webSocket: client });
    }

    this.sendAdmittedSnapshot(server, attachment);
    if (!isAuthorizedReplacement) {
      this.broadcastAdmitted(
        { type: 'peer-joined', peer: this.publicPeer(attachment) },
        peerId
      );
    } else {
      this.broadcastAdmitted(
        { type: 'peer-updated', peer: this.publicPeer(attachment) },
        peerId
      );
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const raw = typeof message === 'string' ? message : new TextDecoder().decode(message);
    if (textEncoder.encode(raw).byteLength > MAX_MESSAGE_BYTES) {
      ws.send(JSON.stringify({ type: 'error', message: 'Payload exceeds 64KB limit' }));
      return;
    }

    const sender = ws.deserializeAttachment() as PeerAttachment | null;
    if (!sender || sender.replaced) return;

    if (!this.allowMessage(sender.peerId)) {
      ws.send(JSON.stringify({ type: 'rate-limited', retryAfterMs: 1000 }));
      return;
    }

    let parsed: SignalingEnvelope;
    try {
      parsed = JSON.parse(raw) as SignalingEnvelope;
    } catch {
      return;
    }

    if (parsed.type === 'ping') {
      ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
      return;
    }

    if (sender.status !== 'admitted') {
      return;
    }

    switch (parsed.type) {
      case 'signal': {
        if (!parsed.targetPeerId || !parsed.payload) return;
        this.sendToPeer(parsed.targetPeerId, {
          type: 'signal',
          fromPeerId: sender.peerId,
          payload: parsed.payload,
        });
        break;
      }

      case 'peer-state': {
        const p = parsed.payload ?? {};
        const nextAudio =
          typeof p.audioEnabled === 'boolean' ? p.audioEnabled : sender.audioEnabled;
        const nextVideo =
          typeof p.videoEnabled === 'boolean' ? p.videoEnabled : sender.videoEnabled;
        const nextScreen =
          typeof p.screenSharing === 'boolean' ? p.screenSharing : sender.screenSharing;
        const nextHand =
          typeof p.handRaised === 'boolean' ? p.handRaised : sender.handRaised;
        const nextUplink =
          typeof p.uplinkKbps === 'number' && Number.isFinite(p.uplinkKbps)
            ? Math.max(100, Math.min(100000, Math.round(p.uplinkKbps)))
            : sender.uplinkKbps;
        const nextRtt =
          typeof p.rttMs === 'number' && Number.isFinite(p.rttMs)
            ? Math.max(1, Math.min(5000, Math.round(p.rttMs)))
            : sender.rttMs;
        const nextLoss =
          typeof p.packetLoss === 'number' && Number.isFinite(p.packetLoss)
            ? Math.max(0, Math.min(1, Number(p.packetLoss.toFixed(4))))
            : sender.packetLoss;

        const changed =
          nextAudio !== sender.audioEnabled ||
          nextVideo !== sender.videoEnabled ||
          nextScreen !== sender.screenSharing ||
          nextHand !== sender.handRaised ||
          nextUplink !== sender.uplinkKbps ||
          nextRtt !== sender.rttMs ||
          nextLoss !== sender.packetLoss;

        if (!changed) break;

        const updated: PeerAttachment = {
          ...sender,
          audioEnabled: nextAudio,
          videoEnabled: nextVideo,
          screenSharing: nextScreen,
          handRaised: nextHand,
          uplinkKbps: nextUplink,
          rttMs: nextRtt,
          packetLoss: nextLoss,
        };
        ws.serializeAttachment(updated);
        this.broadcastAdmitted({ type: 'peer-updated', peer: this.publicPeer(updated) });
        break;
      }

      case 'host-action': {
        if (!sender.isHost || !tokensMatch(parsed.hostToken, sender.hostToken)) {
          ws.send(JSON.stringify({ type: 'error', message: 'Unauthorized host action' }));
          return;
        }
        const p = parsed.payload ?? {};
        if (p.action === 'toggle-lock' && typeof p.locked === 'boolean') {
          this.roomLocked = p.locked;
          await this.persistRoomState();
          this.broadcastAdmitted({ type: 'room-lock', locked: this.roomLocked });
        } else if (p.action === 'toggle-waiting-room' && typeof p.enabled === 'boolean') {
          this.waitingRoomEnabled = p.enabled;
          await this.persistRoomState();
          this.broadcastAdmitted({ type: 'waiting-room-config', enabled: this.waitingRoomEnabled });
        } else if (p.action === 'admit-peer' && typeof parsed.targetPeerId === 'string') {
          this.admitWaitingPeer(parsed.targetPeerId);
        } else if (p.action === 'deny-peer' && typeof parsed.targetPeerId === 'string') {
          this.denyWaitingPeer(parsed.targetPeerId);
        } else if (p.action === 'mute-peer' && typeof parsed.targetPeerId === 'string') {
          this.muteAdmittedPeer(parsed.targetPeerId, sender.peerId);
        }
        break;
      }

      case 'chat-fallback': {
        const text =
          typeof parsed.payload?.text === 'string' ? parsed.payload.text.trim().slice(0, 1000) : '';
        const id =
          typeof parsed.payload?.id === 'string' ? parsed.payload.id.slice(0, 64) : crypto.randomUUID();
        if (!text) return;
        this.broadcastAdmitted({
          type: 'chat-fallback',
          message: {
            id,
            senderId: sender.peerId,
            senderName: sender.name,
            text,
            sentAt: Date.now(),
            transport: 'signaling-fallback',
          },
        });
        break;
      }

      case 'reaction-fallback': {
        const label =
          typeof parsed.payload?.label === 'string' ? parsed.payload.label.slice(0, 24) : '';
        if (!label) return;
        const id =
          typeof parsed.payload?.id === 'string' && parsed.payload.id.trim().length > 0
            ? parsed.payload.id.slice(0, 64)
            : crypto.randomUUID();
        this.broadcastAdmitted(
          {
            type: 'reaction-fallback',
            reaction: {
              id,
              senderId: sender.peerId,
              senderName: sender.name,
              label,
              sentAt: Date.now(),
            },
          },
          sender.peerId
        );
        break;
      }

      case 'whiteboard-fallback': {
        const kind = parsed.payload?.kind;
        if (kind === 'clear') {
          this.broadcastAdmitted(
            {
              type: 'whiteboard-fallback',
              senderId: sender.peerId,
              payload: { kind: 'clear' },
            },
            sender.peerId
          );
        } else if (kind === 'stroke') {
          const valid = sanitizeStroke(parsed.payload?.stroke);
          if (!valid) return;
          this.broadcastAdmitted(
            {
              type: 'whiteboard-fallback',
              senderId: sender.peerId,
              payload: { kind: 'stroke', stroke: valid },
            },
            sender.peerId
          );
        } else if (kind === 'stroke-batch' && Array.isArray(parsed.payload?.strokes)) {
          const validStrokes = parsed.payload.strokes
            .slice(0, MAX_STROKE_BATCH)
            .map(sanitizeStroke)
            .filter((s): s is ValidatedStroke => s !== null);
          if (validStrokes.length === 0) return;
          this.broadcastAdmitted(
            {
              type: 'whiteboard-fallback',
              senderId: sender.peerId,
              payload: { kind: 'stroke-batch', strokes: validStrokes },
            },
            sender.peerId
          );
        }
        break;
      }

      default:
        break;
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    await this.handleDisconnect(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.handleDisconnect(ws);
  }

  private muteAdmittedPeer(targetPeerId: string, hostPeerId: string): void {
    for (const socket of this.ctx.getWebSockets()) {
      const meta = socket.deserializeAttachment() as PeerAttachment | null;
      if (meta && !meta.replaced && meta.peerId === targetPeerId && meta.status === 'admitted') {
        const updated: PeerAttachment = { ...meta, audioEnabled: false };
        socket.serializeAttachment(updated);
        try {
          socket.send(JSON.stringify({ type: 'host-mute-request', fromPeerId: hostPeerId }));
        } catch {
          // Ignore closing socket
        }
        this.broadcastAdmitted({ type: 'peer-updated', peer: this.publicPeer(updated) });
        return;
      }
    }
  }

  private admitWaitingPeer(targetPeerId: string): void {
    for (const socket of this.ctx.getWebSockets()) {
      const meta = socket.deserializeAttachment() as PeerAttachment | null;
      if (meta && !meta.replaced && meta.peerId === targetPeerId && meta.status === 'waiting') {
        const admitted: PeerAttachment = { ...meta, status: 'admitted' };
        socket.serializeAttachment(admitted);
        this.sendAdmittedSnapshot(socket, admitted);
        this.broadcastAdmitted(
          { type: 'peer-joined', peer: this.publicPeer(admitted) },
          targetPeerId
        );
        this.sendToHost({ type: 'waiting-peer-left', peerId: targetPeerId });
        return;
      }
    }
  }

  private denyWaitingPeer(targetPeerId: string): void {
    for (const socket of this.ctx.getWebSockets()) {
      const meta = socket.deserializeAttachment() as PeerAttachment | null;
      if (meta && !meta.replaced && meta.peerId === targetPeerId && meta.status === 'waiting') {
        socket.serializeAttachment({ ...meta, replaced: true });
        try {
          socket.send(JSON.stringify({ type: 'waiting-room-status', status: 'denied' }));
        } catch {
          // Ignore
        }
        socket.close(4003, 'Denied by host');
        this.sendToHost({ type: 'waiting-peer-left', peerId: targetPeerId });
        return;
      }
    }
  }

  private async handleDisconnect(ws: WebSocket): Promise<void> {
    const departed = ws.deserializeAttachment() as PeerAttachment | null;
    if (!departed || departed.replaced) return;

    // Check if another active socket already replaced this peerId
    const hasNewerSocket = this.ctx.getWebSockets().some((sock) => {
      if (sock === ws) return false;
      const meta = sock.deserializeAttachment() as PeerAttachment | null;
      return Boolean(meta && !meta.replaced && meta.peerId === departed.peerId);
    });
    if (hasNewerSocket) return;

    this.rateBuckets.delete(departed.peerId);

    if (departed.status === 'waiting') {
      this.sendToHost({ type: 'waiting-peer-left', peerId: departed.peerId });
      return;
    }

    // Grant brief reconnect token so legitimate peers can rejoin even when room is locked
    this.reconnectGrants[departed.peerId] = {
      token: departed.sessionToken,
      expiresAt: Date.now() + RECONNECT_GRACE_MS,
    };

    // Increment E2EE key epoch on member departure so remaining peers rotate AES-GCM keys
    this.e2eeEpoch = (this.e2eeEpoch % 250) + 1;
    this.broadcastAdmitted(
      { type: 'peer-left', peerId: departed.peerId, e2eeEpoch: this.e2eeEpoch },
      departed.peerId
    );

    const activeSockets = this.ctx.getWebSockets().filter((sock) => {
      if (sock === ws) return false;
      const meta = sock.deserializeAttachment() as PeerAttachment | null;
      return Boolean(meta && !meta.replaced && meta.peerId !== departed.peerId);
    });

    const remainingAdmitted = activeSockets
      .filter((sock) => (sock.deserializeAttachment() as PeerAttachment).status === 'admitted')
      .sort((a, b) => {
        const ma = a.deserializeAttachment() as PeerAttachment;
        const mb = b.deserializeAttachment() as PeerAttachment;
        return ma.joinedAt - mb.joinedAt;
      });

    if (remainingAdmitted.length === 0) {
      const waitingQueue = activeSockets
        .filter((sock) => (sock.deserializeAttachment() as PeerAttachment).status === 'waiting')
        .sort((a, b) => {
          const ma = a.deserializeAttachment() as PeerAttachment;
          const mb = b.deserializeAttachment() as PeerAttachment;
          return ma.joinedAt - mb.joinedAt;
        });

      if (waitingQueue.length > 0) {
        const promotedSocket = waitingQueue[0];
        const nextToken = mintToken();
        this.roomLocked = false;
        const promoted: PeerAttachment = {
          ...(promotedSocket.deserializeAttachment() as PeerAttachment),
          status: 'admitted',
          isHost: true,
          hostToken: nextToken,
        };
        promotedSocket.serializeAttachment(promoted);
        await this.persistRoomState();
        this.sendAdmittedSnapshot(promotedSocket, promoted);
        return;
      }

      this.roomLocked = false;
      this.waitingRoomEnabled = false;
      this.e2eeEpoch = 1;
      this.reconnectGrants = {};
      await this.ctx.storage.delete(ROOM_STATE_STORAGE_KEY);
      return;
    }

    await this.persistRoomState();

    if (departed.isHost) {
      const nextHostSocket = remainingAdmitted[0];
      const nextToken = mintToken();
      const nextHost: PeerAttachment = {
        ...(nextHostSocket.deserializeAttachment() as PeerAttachment),
        isHost: true,
        hostToken: nextToken,
      };
      nextHostSocket.serializeAttachment(nextHost);
      nextHostSocket.send(
        JSON.stringify({
          type: 'host-promoted',
          hostToken: nextToken,
          waitingPeers: this.collectPeers('waiting'),
        })
      );
      this.broadcastAdmitted({ type: 'peer-updated', peer: this.publicPeer(nextHost) });
    }
  }

  private sendAdmittedSnapshot(ws: WebSocket, attachment: PeerAttachment): void {
    ws.send(
      JSON.stringify({
        type: 'room-state',
        selfPeerId: attachment.peerId,
        sessionToken: attachment.sessionToken,
        roomLocked: this.roomLocked,
        waitingRoomEnabled: this.waitingRoomEnabled,
        e2eeEpoch: this.e2eeEpoch,
        hostToken: attachment.isHost ? attachment.hostToken : undefined,
        peers: this.collectPeers('admitted'),
        waitingPeers: attachment.isHost ? this.collectPeers('waiting') : [],
      })
    );
  }

  private allowMessage(peerId: string): boolean {
    const now = Date.now();
    const bucket = this.rateBuckets.get(peerId) ?? {
      tokens: RATE_LIMIT_CAPACITY,
      lastRefill: now,
    };
    const elapsed = Math.max(0, now - bucket.lastRefill);
    bucket.tokens = Math.min(
      RATE_LIMIT_CAPACITY,
      bucket.tokens + (elapsed * RATE_LIMIT_CAPACITY) / RATE_LIMIT_WINDOW_MS
    );
    bucket.lastRefill = now;
    if (bucket.tokens < 1) {
      this.rateBuckets.set(peerId, bucket);
      return false;
    }
    bucket.tokens -= 1;
    this.rateBuckets.set(peerId, bucket);
    return true;
  }

  private publicPeer(p: PeerAttachment): Omit<PeerAttachment, 'hostToken' | 'sessionToken' | 'status' | 'replaced'> {
    const { hostToken: _ht, sessionToken: _st2, status: _st, replaced: _rep, ...rest } = p;
    return rest;
  }

  private collectPeers(status: 'admitted' | 'waiting') {
    const list: Array<Omit<PeerAttachment, 'hostToken' | 'sessionToken' | 'status' | 'replaced'>> = [];
    for (const socket of this.ctx.getWebSockets()) {
      const meta = socket.deserializeAttachment() as PeerAttachment | null;
      if (meta && !meta.replaced && meta.status === status) list.push(this.publicPeer(meta));
    }
    return list.sort((a, b) => a.joinedAt - b.joinedAt);
  }

  private sendToHost(message: unknown): void {
    const encoded = JSON.stringify(message);
    for (const socket of this.ctx.getWebSockets()) {
      const meta = socket.deserializeAttachment() as PeerAttachment | null;
      if (meta && !meta.replaced && meta.isHost && meta.status === 'admitted') {
        try {
          socket.send(encoded);
        } catch {
          // Ignore closing socket
        }
        return;
      }
    }
  }

  private sendToPeer(targetPeerId: string, message: unknown): void {
    const encoded = JSON.stringify(message);
    for (const socket of this.ctx.getWebSockets()) {
      const meta = socket.deserializeAttachment() as PeerAttachment | null;
      if (meta && !meta.replaced && meta.peerId === targetPeerId && meta.status === 'admitted') {
        try {
          socket.send(encoded);
        } catch {
          // Ignore closing socket
        }
        return;
      }
    }
  }

  private broadcastAdmitted(message: unknown, excludePeerId?: string): void {
    const encoded = JSON.stringify(message);
    for (const socket of this.ctx.getWebSockets()) {
      const meta = socket.deserializeAttachment() as PeerAttachment | null;
      if (!meta || meta.replaced || meta.status !== 'admitted' || meta.peerId === excludePeerId) continue;
      try {
        socket.send(encoded);
      } catch {
        // Ignore stale sockets
      }
    }
  }
}
