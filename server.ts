import crypto from 'crypto';
import express from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { WebSocketServer, WebSocket } from 'ws';
import { TokenBucketLimiter } from './src/mesh/reconnectingSocket.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT ?? 3000);
const ROOM_ID_PATTERN = /^[a-z0-9-]{4,32}$/;
const PEER_ID_PATTERN = /^[a-zA-Z0-9_-]{6,48}$/;
const COLOR_HEX_PATTERN = /^#[0-9a-fA-F]{3,8}$/;
const MAX_PEERS_PER_ROOM = 50;
const MAX_MESSAGE_BYTES = 64 * 1024;
const RATE_LIMIT_CAPACITY = 45;
const RATE_LIMIT_WINDOW_MS = 10_000;
const RECONNECT_GRACE_MS = 120_000;
const MAX_STROKE_BATCH = 60;

interface PeerState {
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
}

interface ClientEntry {
  socket: WebSocket;
  meta: PeerState;
  limiter: TokenBucketLimiter;
}

interface ReconnectGrant {
  token: string;
  expiresAt: number;
}

interface RoomRecord {
  locked: boolean;
  waitingRoomEnabled: boolean;
  e2eeEpoch: number;
  clients: Map<string, ClientEntry>;
  reconnectGrants: Map<string, ReconnectGrant>;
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

const rooms = new Map<string, RoomRecord>();

const STUN_ONLY_ICE_SERVERS = [
  { urls: ['stun:stun.cloudflare.com:3478'] },
  { urls: ['stun:stun.l.google.com:19302'] },
];

function sanitizeName(raw: string | null): string {
  const cleaned = (raw ?? 'Participant').replace(/[<>]/g, '').trim().slice(0, 32);
  return cleaned.length > 0 ? cleaned : 'Participant';
}

function mintToken(): string {
  return crypto.randomBytes(24).toString('hex');
}

function tokensMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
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

function publicPeer(p: PeerState): Omit<PeerState, 'hostToken' | 'sessionToken' | 'status'> {
  const { hostToken: _ht, sessionToken: _st2, status: _st, ...rest } = p;
  return rest;
}

function getOrCreateRoom(roomId: string): RoomRecord {
  let room = rooms.get(roomId);
  if (!room) {
    room = {
      locked: false,
      waitingRoomEnabled: false,
      e2eeEpoch: 1,
      clients: new Map(),
      reconnectGrants: new Map(),
    };
    rooms.set(roomId, room);
  }
  return room;
}

function pruneExpiredGrants(room: RoomRecord): void {
  const now = Date.now();
  for (const [id, grant] of room.reconnectGrants.entries()) {
    if (grant.expiresAt <= now) {
      room.reconnectGrants.delete(id);
    }
  }
}

function collectPeers(room: RoomRecord, status: 'admitted' | 'waiting') {
  return Array.from(room.clients.values())
    .filter((c) => c.meta.status === status)
    .map((c) => publicPeer(c.meta))
    .sort((a, b) => a.joinedAt - b.joinedAt);
}

function broadcastAdmitted(room: RoomRecord, message: unknown, excludePeerId?: string): void {
  const encoded = JSON.stringify(message);
  for (const [id, entry] of room.clients.entries()) {
    if (id === excludePeerId || entry.meta.status !== 'admitted') continue;
    if (entry.socket.readyState === WebSocket.OPEN) {
      entry.socket.send(encoded);
    }
  }
}

function sendToPeer(room: RoomRecord, targetPeerId: string, message: unknown): void {
  const target = room.clients.get(targetPeerId);
  if (
    target &&
    target.meta.status === 'admitted' &&
    target.socket.readyState === WebSocket.OPEN
  ) {
    target.socket.send(JSON.stringify(message));
  }
}

function sendToHost(room: RoomRecord, message: unknown): void {
  const encoded = JSON.stringify(message);
  for (const entry of room.clients.values()) {
    if (
      entry.meta.isHost &&
      entry.meta.status === 'admitted' &&
      entry.socket.readyState === WebSocket.OPEN
    ) {
      entry.socket.send(encoded);
      return;
    }
  }
}

function sendAdmittedSnapshot(room: RoomRecord, entry: ClientEntry): void {
  entry.socket.send(
    JSON.stringify({
      type: 'room-state',
      selfPeerId: entry.meta.peerId,
      sessionToken: entry.meta.sessionToken,
      roomLocked: room.locked,
      waitingRoomEnabled: room.waitingRoomEnabled,
      e2eeEpoch: room.e2eeEpoch,
      hostToken: entry.meta.isHost ? entry.meta.hostToken : undefined,
      peers: collectPeers(room, 'admitted'),
      waitingPeers: entry.meta.isHost ? collectPeers(room, 'waiting') : [],
    })
  );
}

function rejectSocket(ws: WebSocket, code: number, reason: string, message: string): void {
  try {
    ws.send(JSON.stringify({ type: 'room-rejected', reason, message }));
  } catch {
    // Ignore closing socket
  }
  ws.close(code, message);
}

async function startServer() {
  const app = express();
  const server = http.createServer(app);

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      runtime: 'local-durable-object-parity',
      signaling: 'websocket-room-hub',
      natTraversal: 'stun-only',
      features: [
        'hybrid-mesh',
        'waiting-room',
        'host-token-auth',
        'session-token-auth',
        'rate-limiting',
        'e2ee-epochs',
      ],
    });
  });

  app.get('/api/ice-config', (_req, res) => {
    res.json({
      iceServers: STUN_ONLY_ICE_SERVERS,
      relayMode: 'stun-only',
    });
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });

  server.on('upgrade', (request, socket, head) => {
    const baseUrl = `http://${request.headers.host ?? 'localhost:3000'}`;
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(request.url ?? '/', baseUrl);
    } catch {
      socket.destroy();
      return;
    }

    if (!parsedUrl.pathname.startsWith('/ws/')) {
      socket.destroy();
      return;
    }

    const roomId = parsedUrl.pathname.slice('/ws/'.length).trim().toLowerCase();
    const peerId = parsedUrl.searchParams.get('peerId')?.trim() ?? '';
    const displayName = sanitizeName(parsedUrl.searchParams.get('name'));
    const incomingSessionToken = parsedUrl.searchParams.get('sessionToken')?.trim() ?? '';
    const initialAudio = parsedUrl.searchParams.get('audio') !== '0';
    const initialVideo = parsedUrl.searchParams.get('video') !== '0';

    if (!ROOM_ID_PATTERN.test(roomId) || !PEER_ID_PATTERN.test(peerId)) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      const room = getOrCreateRoom(roomId);
      pruneExpiredGrants(room);

      const existing = room.clients.get(peerId);
      const isAuthorizedReplacement =
        Boolean(existing) && tokensMatch(incomingSessionToken, existing!.meta.sessionToken);

      if (existing && !isAuthorizedReplacement) {
        rejectSocket(ws, 4009, 'conflict', 'Peer identifier is already active in this room');
        return;
      }

      if (!existing && room.clients.size >= MAX_PEERS_PER_ROOM) {
        rejectSocket(ws, 4008, 'full', 'Room capacity reached');
        return;
      }

      const grant = room.reconnectGrants.get(peerId);
      const hasReconnectGrant =
        Boolean(grant) &&
        grant!.expiresAt > Date.now() &&
        tokensMatch(incomingSessionToken, grant!.token);

      const otherAdmittedCount = Array.from(room.clients.values()).filter(
        (c) => c.meta.status === 'admitted' && c.meta.peerId !== peerId
      ).length;

      if (room.locked && otherAdmittedCount > 0 && !isAuthorizedReplacement && !hasReconnectGrant) {
        rejectSocket(ws, 4004, 'locked', 'Room is locked by host');
        return;
      }

      let preservedHost = false;
      let preservedHostToken: string | undefined;
      let preservedStatus: 'admitted' | 'waiting' | null = null;
      let preservedSessionToken: string | null = null;

      if (existing && isAuthorizedReplacement) {
        preservedHost = existing.meta.isHost;
        preservedHostToken = existing.meta.hostToken;
        preservedStatus = existing.meta.status;
        preservedSessionToken = existing.meta.sessionToken;
        existing.socket.close(4001, 'Replaced by newer session');
        room.clients.delete(peerId);
      }

      if (hasReconnectGrant) {
        room.reconnectGrants.delete(peerId);
      }

      const isHost = preservedHost || otherAdmittedCount === 0;
      const initialStatus: 'admitted' | 'waiting' =
        preservedStatus ??
        (!isHost && !hasReconnectGrant && room.waitingRoomEnabled ? 'waiting' : 'admitted');

      const sessionToken = preservedSessionToken ?? (hasReconnectGrant ? incomingSessionToken : mintToken());

      const meta: PeerState = {
        peerId,
        name: displayName,
        joinedAt: existing?.meta.joinedAt ?? Date.now(),
        audioEnabled: initialAudio,
        videoEnabled: initialVideo,
        screenSharing: false,
        handRaised: false,
        uplinkKbps: existing?.meta.uplinkKbps ?? 4500,
        rttMs: existing?.meta.rttMs ?? 24,
        packetLoss: existing?.meta.packetLoss ?? 0,
        isHost,
        status: initialStatus,
        sessionToken,
        hostToken: isHost ? preservedHostToken ?? mintToken() : undefined,
      };

      const entry: ClientEntry = {
        socket: ws,
        meta,
        limiter: new TokenBucketLimiter(RATE_LIMIT_CAPACITY, RATE_LIMIT_WINDOW_MS),
      };
      room.clients.set(peerId, entry);

      if (initialStatus === 'waiting') {
        ws.send(
          JSON.stringify({
            type: 'waiting-room-status',
            selfPeerId: peerId,
            sessionToken,
            status: 'waiting',
          })
        );
        if (!isAuthorizedReplacement) {
          sendToHost(room, {
            type: 'waiting-peer-joined',
            peer: publicPeer(meta),
          });
        }
      } else {
        sendAdmittedSnapshot(room, entry);
        if (!isAuthorizedReplacement) {
          broadcastAdmitted(room, { type: 'peer-joined', peer: publicPeer(meta) }, peerId);
        } else {
          broadcastAdmitted(room, { type: 'peer-updated', peer: publicPeer(meta) }, peerId);
        }
      }

      ws.on('message', (data) => {
        const raw = typeof data === 'string' ? data : data.toString('utf8');
        if (Buffer.byteLength(raw, 'utf8') > MAX_MESSAGE_BYTES) {
          ws.send(JSON.stringify({ type: 'error', message: 'Payload exceeds 64KB limit' }));
          return;
        }

        const currentEntry = room.clients.get(peerId);
        if (!currentEntry || currentEntry.socket !== ws) return;

        if (!currentEntry.limiter.allow()) {
          ws.send(JSON.stringify({ type: 'rate-limited', retryAfterMs: 1000 }));
          return;
        }

        let parsed: {
          type?: string;
          targetPeerId?: string;
          hostToken?: string;
          payload?: Record<string, unknown>;
        };
        try {
          parsed = JSON.parse(raw);
        } catch {
          return;
        }

        if (parsed.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
          return;
        }

        if (currentEntry.meta.status !== 'admitted') {
          return;
        }

        switch (parsed.type) {
          case 'signal': {
            if (!parsed.targetPeerId || !parsed.payload) return;
            sendToPeer(room, parsed.targetPeerId, {
              type: 'signal',
              fromPeerId: peerId,
              payload: parsed.payload,
            });
            break;
          }

          case 'peer-state': {
            const p = parsed.payload ?? {};
            const cur = currentEntry.meta;
            const nextAudio =
              typeof p.audioEnabled === 'boolean' ? p.audioEnabled : cur.audioEnabled;
            const nextVideo =
              typeof p.videoEnabled === 'boolean' ? p.videoEnabled : cur.videoEnabled;
            const nextScreen =
              typeof p.screenSharing === 'boolean' ? p.screenSharing : cur.screenSharing;
            const nextHand =
              typeof p.handRaised === 'boolean' ? p.handRaised : cur.handRaised;
            const nextUplink =
              typeof p.uplinkKbps === 'number' && Number.isFinite(p.uplinkKbps)
                ? Math.max(100, Math.min(100000, Math.round(p.uplinkKbps)))
                : cur.uplinkKbps;
            const nextRtt =
              typeof p.rttMs === 'number' && Number.isFinite(p.rttMs)
                ? Math.max(1, Math.min(5000, Math.round(p.rttMs)))
                : cur.rttMs;
            const nextLoss =
              typeof p.packetLoss === 'number' && Number.isFinite(p.packetLoss)
                ? Math.max(0, Math.min(1, Number(p.packetLoss.toFixed(4))))
                : cur.packetLoss;

            const changed =
              nextAudio !== cur.audioEnabled ||
              nextVideo !== cur.videoEnabled ||
              nextScreen !== cur.screenSharing ||
              nextHand !== cur.handRaised ||
              nextUplink !== cur.uplinkKbps ||
              nextRtt !== cur.rttMs ||
              nextLoss !== cur.packetLoss;

            if (!changed) break;

            currentEntry.meta = {
              ...cur,
              audioEnabled: nextAudio,
              videoEnabled: nextVideo,
              screenSharing: nextScreen,
              handRaised: nextHand,
              uplinkKbps: nextUplink,
              rttMs: nextRtt,
              packetLoss: nextLoss,
            };
            broadcastAdmitted(room, { type: 'peer-updated', peer: publicPeer(currentEntry.meta) });
            break;
          }

          case 'host-action': {
            if (
              !currentEntry.meta.isHost ||
              !tokensMatch(parsed.hostToken, currentEntry.meta.hostToken)
            ) {
              ws.send(JSON.stringify({ type: 'error', message: 'Unauthorized host action' }));
              return;
            }
            const p = parsed.payload ?? {};
            if (p.action === 'toggle-lock' && typeof p.locked === 'boolean') {
              room.locked = p.locked;
              broadcastAdmitted(room, { type: 'room-lock', locked: room.locked });
            } else if (p.action === 'toggle-waiting-room' && typeof p.enabled === 'boolean') {
              room.waitingRoomEnabled = p.enabled;
              broadcastAdmitted(room, {
                type: 'waiting-room-config',
                enabled: room.waitingRoomEnabled,
              });
            } else if (p.action === 'admit-peer' && typeof parsed.targetPeerId === 'string') {
              const waiting = room.clients.get(parsed.targetPeerId);
              if (waiting && waiting.meta.status === 'waiting') {
                waiting.meta = { ...waiting.meta, status: 'admitted' };
                sendAdmittedSnapshot(room, waiting);
                broadcastAdmitted(
                  room,
                  { type: 'peer-joined', peer: publicPeer(waiting.meta) },
                  waiting.meta.peerId
                );
                sendToHost(room, { type: 'waiting-peer-left', peerId: waiting.meta.peerId });
              }
            } else if (p.action === 'deny-peer' && typeof parsed.targetPeerId === 'string') {
              const waiting = room.clients.get(parsed.targetPeerId);
              if (waiting && waiting.meta.status === 'waiting') {
                waiting.socket.send(
                  JSON.stringify({ type: 'waiting-room-status', status: 'denied' })
                );
                waiting.socket.close(4003, 'Denied by host');
                room.clients.delete(waiting.meta.peerId);
                sendToHost(room, { type: 'waiting-peer-left', peerId: waiting.meta.peerId });
              }
            } else if (p.action === 'mute-peer' && typeof parsed.targetPeerId === 'string') {
              const target = room.clients.get(parsed.targetPeerId);
              if (target && target.meta.status === 'admitted') {
                target.meta = { ...target.meta, audioEnabled: false };
                sendToPeer(room, parsed.targetPeerId, {
                  type: 'host-mute-request',
                  fromPeerId: peerId,
                });
                broadcastAdmitted(room, { type: 'peer-updated', peer: publicPeer(target.meta) });
              }
            }
            break;
          }

          case 'chat-fallback': {
            const text =
              typeof parsed.payload?.text === 'string'
                ? parsed.payload.text.trim().slice(0, 1000)
                : '';
            const id =
              typeof parsed.payload?.id === 'string'
                ? parsed.payload.id.slice(0, 64)
                : `msg_${Date.now()}`;
            if (!text) return;
            broadcastAdmitted(room, {
              type: 'chat-fallback',
              message: {
                id,
                senderId: peerId,
                senderName: currentEntry.meta.name,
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
                : `rx_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
            broadcastAdmitted(
              room,
              {
                type: 'reaction-fallback',
                reaction: {
                  id,
                  senderId: peerId,
                  senderName: currentEntry.meta.name,
                  label,
                  sentAt: Date.now(),
                },
              },
              peerId
            );
            break;
          }

          case 'whiteboard-fallback': {
            const kind = parsed.payload?.kind;
            if (kind === 'clear') {
              broadcastAdmitted(
                room,
                {
                  type: 'whiteboard-fallback',
                  senderId: peerId,
                  payload: { kind: 'clear' },
                },
                peerId
              );
            } else if (kind === 'stroke') {
              const valid = sanitizeStroke(parsed.payload?.stroke);
              if (!valid) return;
              broadcastAdmitted(
                room,
                {
                  type: 'whiteboard-fallback',
                  senderId: peerId,
                  payload: { kind: 'stroke', stroke: valid },
                },
                peerId
              );
            } else if (kind === 'stroke-batch' && Array.isArray(parsed.payload?.strokes)) {
              const validStrokes = parsed.payload.strokes
                .slice(0, MAX_STROKE_BATCH)
                .map(sanitizeStroke)
                .filter((s): s is ValidatedStroke => s !== null);
              if (validStrokes.length === 0) return;
              broadcastAdmitted(
                room,
                {
                  type: 'whiteboard-fallback',
                  senderId: peerId,
                  payload: { kind: 'stroke-batch', strokes: validStrokes },
                },
                peerId
              );
            }
            break;
          }

          default:
            break;
        }
      });

      const cleanup = () => {
        const cur = room.clients.get(peerId);
        if (!cur || cur.socket !== ws) return;
        const wasHost = cur.meta.isHost;
        const wasWaiting = cur.meta.status === 'waiting';
        const departedToken = cur.meta.sessionToken;
        room.clients.delete(peerId);

        if (wasWaiting) {
          sendToHost(room, { type: 'waiting-peer-left', peerId });
          if (room.clients.size === 0) rooms.delete(roomId);
          return;
        }

        // Allow this admitted peer to reconnect briefly even if the room is locked
        room.reconnectGrants.set(peerId, {
          token: departedToken,
          expiresAt: Date.now() + RECONNECT_GRACE_MS,
        });

        room.e2eeEpoch = (room.e2eeEpoch % 250) + 1;
        broadcastAdmitted(room, { type: 'peer-left', peerId, e2eeEpoch: room.e2eeEpoch });

        const remainingAdmitted = Array.from(room.clients.values())
          .filter((c) => c.meta.status === 'admitted')
          .sort((a, b) => a.meta.joinedAt - b.meta.joinedAt);

        if (remainingAdmitted.length === 0) {
          const waitingQueue = Array.from(room.clients.values())
            .filter((c) => c.meta.status === 'waiting')
            .sort((a, b) => a.meta.joinedAt - b.meta.joinedAt);

          if (waitingQueue.length > 0) {
            // Promote earliest waiting peer to admitted Host so nobody is stranded
            const promoted = waitingQueue[0];
            const nextToken = mintToken();
            room.locked = false;
            promoted.meta = {
              ...promoted.meta,
              status: 'admitted',
              isHost: true,
              hostToken: nextToken,
            };
            sendAdmittedSnapshot(room, promoted);
            return;
          }

          rooms.delete(roomId);
          return;
        }

        if (wasHost) {
          const next = remainingAdmitted[0];
          const nextToken = mintToken();
          next.meta = { ...next.meta, isHost: true, hostToken: nextToken };
          next.socket.send(
            JSON.stringify({
              type: 'host-promoted',
              hostToken: nextToken,
              waitingPeers: collectPeers(room, 'waiting'),
            })
          );
          broadcastAdmitted(room, { type: 'peer-updated', peer: publicPeer(next.meta) });
        }
      };

      ws.on('close', cleanup);
      ws.on('error', cleanup);
    });
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Meshline server listening on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
