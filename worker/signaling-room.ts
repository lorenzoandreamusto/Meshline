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
  isHost: boolean;
  status: 'admitted' | 'waiting';
  hostToken?: string;
}

interface SignalingEnvelope {
  type: string;
  targetPeerId?: string;
  hostToken?: string;
  payload?: Record<string, unknown>;
}

const MAX_PEERS_PER_ROOM = 50;
const MAX_MESSAGE_BYTES = 64 * 1024;
const PEER_ID_PATTERN = /^[a-zA-Z0-9_-]{6,48}$/;
const RATE_LIMIT_CAPACITY = 45;
const RATE_LIMIT_WINDOW_MS = 10_000;

function sanitizeName(raw: string | null): string {
  const cleaned = (raw ?? 'Participant').replace(/[<>]/g, '').trim().slice(0, 32);
  return cleaned.length > 0 ? cleaned : 'Participant';
}

function mintHostToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Hardened SignalingRoom Durable Object using the WebSocket Hibernation API.
 * Features:
 * - Per-socket token-bucket rate limiting (45 msgs / 10s)
 * - Cryptographic hostToken verification for host actions
 * - Room Lock + Waiting Room admission queue
 * - E2EE key epoch increment on peer departure (re-keying trigger)
 */
export class SignalingRoom extends DurableObject {
  private roomLocked = false;
  private waitingRoomEnabled = false;
  private e2eeEpoch = 1;
  private readonly rateBuckets = new Map<string, { tokens: number; lastRefill: number }>();

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('WebSocket upgrade required', { status: 426 });
    }

    const url = new URL(request.url);
    const peerId = url.searchParams.get('peerId')?.trim() ?? '';
    const displayName = sanitizeName(url.searchParams.get('name'));

    if (!PEER_ID_PATTERN.test(peerId)) {
      return new Response('Invalid peerId', { status: 400 });
    }

    const activeSockets = this.ctx.getWebSockets();
    if (activeSockets.length >= MAX_PEERS_PER_ROOM) {
      return new Response('Room capacity reached', { status: 503 });
    }

    const admittedCount = this.collectPeers('admitted').length;
    if (this.roomLocked && admittedCount > 0) {
      return new Response('Room is locked by host', { status: 403 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    for (const existing of activeSockets) {
      const meta = existing.deserializeAttachment() as PeerAttachment | null;
      if (meta?.peerId === peerId) {
        existing.close(4001, 'Replaced by newer session');
      }
    }

    const isHost = admittedCount === 0;
    const initialStatus: 'admitted' | 'waiting' =
      !isHost && this.waitingRoomEnabled ? 'waiting' : 'admitted';

    const attachment: PeerAttachment = {
      peerId,
      name: displayName,
      joinedAt: Date.now(),
      audioEnabled: true,
      videoEnabled: true,
      screenSharing: false,
      handRaised: false,
      uplinkKbps: 4500,
      rttMs: 28,
      isHost,
      status: initialStatus,
      hostToken: isHost ? mintHostToken() : undefined,
    };

    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(attachment);

    if (initialStatus === 'waiting') {
      server.send(
        JSON.stringify({
          type: 'waiting-room-status',
          selfPeerId: peerId,
          status: 'waiting',
        })
      );
      this.sendToHost({
        type: 'waiting-peer-joined',
        peer: this.publicPeer(attachment),
      });
      return new Response(null, { status: 101, webSocket: client });
    }

    this.sendAdmittedSnapshot(server, attachment);
    this.broadcastAdmitted(
      { type: 'peer-joined', peer: this.publicPeer(attachment) },
      peerId
    );

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const raw = typeof message === 'string' ? message : new TextDecoder().decode(message);
    if (raw.length > MAX_MESSAGE_BYTES) {
      ws.send(JSON.stringify({ type: 'error', message: 'Payload exceeds 64KB limit' }));
      return;
    }

    const sender = ws.deserializeAttachment() as PeerAttachment | null;
    if (!sender) return;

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

    // Waiting peers cannot relay signals, chat, or host actions until admitted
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
        const updated: PeerAttachment = {
          ...sender,
          audioEnabled: typeof p.audioEnabled === 'boolean' ? p.audioEnabled : sender.audioEnabled,
          videoEnabled: typeof p.videoEnabled === 'boolean' ? p.videoEnabled : sender.videoEnabled,
          screenSharing: typeof p.screenSharing === 'boolean' ? p.screenSharing : sender.screenSharing,
          handRaised: typeof p.handRaised === 'boolean' ? p.handRaised : sender.handRaised,
          uplinkKbps:
            typeof p.uplinkKbps === 'number' && Number.isFinite(p.uplinkKbps)
              ? Math.max(100, Math.min(100000, Math.round(p.uplinkKbps)))
              : sender.uplinkKbps,
          rttMs:
            typeof p.rttMs === 'number' && Number.isFinite(p.rttMs)
              ? Math.max(1, Math.min(5000, Math.round(p.rttMs)))
              : sender.rttMs,
        };
        ws.serializeAttachment(updated);
        this.broadcastAdmitted({ type: 'peer-updated', peer: this.publicPeer(updated) });
        break;
      }

      case 'host-action': {
        if (!sender.isHost || !sender.hostToken || parsed.hostToken !== sender.hostToken) {
          ws.send(JSON.stringify({ type: 'error', message: 'Unauthorized host action' }));
          return;
        }
        const p = parsed.payload ?? {};
        if (p.action === 'toggle-lock' && typeof p.locked === 'boolean') {
          this.roomLocked = p.locked;
          this.broadcastAdmitted({ type: 'room-lock', locked: this.roomLocked });
        } else if (p.action === 'toggle-waiting-room' && typeof p.enabled === 'boolean') {
          this.waitingRoomEnabled = p.enabled;
          this.broadcastAdmitted({ type: 'waiting-room-config', enabled: this.waitingRoomEnabled });
        } else if (p.action === 'admit-peer' && typeof parsed.targetPeerId === 'string') {
          this.admitWaitingPeer(parsed.targetPeerId);
        } else if (p.action === 'deny-peer' && typeof parsed.targetPeerId === 'string') {
          this.denyWaitingPeer(parsed.targetPeerId);
        } else if (p.action === 'mute-peer' && typeof parsed.targetPeerId === 'string') {
          this.sendToPeer(parsed.targetPeerId, {
            type: 'host-mute-request',
            fromPeerId: sender.peerId,
          });
        }
        break;
      }

      case 'chat-fallback': {
        const text = typeof parsed.payload?.text === 'string' ? parsed.payload.text.trim().slice(0, 1000) : '';
        const id = typeof parsed.payload?.id === 'string' ? parsed.payload.id.slice(0, 64) : crypto.randomUUID();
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
        const label = typeof parsed.payload?.label === 'string' ? parsed.payload.label.slice(0, 24) : '';
        if (!label) return;
        this.broadcastAdmitted(
          {
            type: 'reaction-fallback',
            reaction: {
              id: crypto.randomUUID(),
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
        if (kind !== 'stroke' && kind !== 'clear') return;
        this.broadcastAdmitted(
          {
            type: 'whiteboard-fallback',
            senderId: sender.peerId,
            payload: parsed.payload,
          },
          sender.peerId
        );
        break;
      }

      default:
        break;
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    this.handleDisconnect(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.handleDisconnect(ws);
  }

  private admitWaitingPeer(targetPeerId: string): void {
    for (const socket of this.ctx.getWebSockets()) {
      const meta = socket.deserializeAttachment() as PeerAttachment | null;
      if (meta?.peerId === targetPeerId && meta.status === 'waiting') {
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
      if (meta?.peerId === targetPeerId && meta.status === 'waiting') {
        socket.send(JSON.stringify({ type: 'waiting-room-status', status: 'denied' }));
        socket.close(4003, 'Denied by host');
        this.sendToHost({ type: 'waiting-peer-left', peerId: targetPeerId });
        return;
      }
    }
  }

  private handleDisconnect(ws: WebSocket): void {
    const departed = ws.deserializeAttachment() as PeerAttachment | null;
    if (!departed) return;
    this.rateBuckets.delete(departed.peerId);

    if (departed.status === 'waiting') {
      this.sendToHost({ type: 'waiting-peer-left', peerId: departed.peerId });
      return;
    }

    // Increment E2EE key epoch on member departure so remaining peers rotate AES-GCM keys
    this.e2eeEpoch = (this.e2eeEpoch % 250) + 1;
    this.broadcastAdmitted(
      { type: 'peer-left', peerId: departed.peerId, e2eeEpoch: this.e2eeEpoch },
      departed.peerId
    );

    const remainingAdmitted = this.ctx
      .getWebSockets()
      .filter((socket) => {
        const meta = socket.deserializeAttachment() as PeerAttachment | null;
        return meta && meta.status === 'admitted' && meta.peerId !== departed.peerId;
      })
      .sort((a, b) => {
        const ma = a.deserializeAttachment() as PeerAttachment;
        const mb = b.deserializeAttachment() as PeerAttachment;
        return ma.joinedAt - mb.joinedAt;
      });

    if (remainingAdmitted.length === 0) {
      this.roomLocked = false;
      this.waitingRoomEnabled = false;
      this.e2eeEpoch = 1;
      return;
    }

    if (departed.isHost) {
      const nextHostSocket = remainingAdmitted[0];
      const nextToken = mintHostToken();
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

  private publicPeer(p: PeerAttachment): Omit<PeerAttachment, 'hostToken' | 'status'> {
    const { hostToken: _ht, status: _st, ...rest } = p;
    return rest;
  }

  private collectPeers(status: 'admitted' | 'waiting') {
    const list: Array<Omit<PeerAttachment, 'hostToken' | 'status'>> = [];
    for (const socket of this.ctx.getWebSockets()) {
      const meta = socket.deserializeAttachment() as PeerAttachment | null;
      if (meta && meta.status === status) list.push(this.publicPeer(meta));
    }
    return list.sort((a, b) => a.joinedAt - b.joinedAt);
  }

  private sendToHost(message: unknown): void {
    const encoded = JSON.stringify(message);
    for (const socket of this.ctx.getWebSockets()) {
      const meta = socket.deserializeAttachment() as PeerAttachment | null;
      if (meta?.isHost && meta.status === 'admitted') {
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
      if (meta?.peerId === targetPeerId && meta.status === 'admitted') {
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
      if (!meta || meta.status !== 'admitted' || meta.peerId === excludePeerId) continue;
      try {
        socket.send(encoded);
      } catch {
        // Ignore stale sockets
      }
    }
  }
}
