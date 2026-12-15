import crypto from 'crypto';
import express from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { WebSocketServer, WebSocket } from 'ws';
import { TokenBucketLimiter } from './src/mesh/reconnectingSocket';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT ?? 3000);
const ROOM_ID_PATTERN = /^[a-z0-9-]{4,32}$/;
const PEER_ID_PATTERN = /^[a-zA-Z0-9_-]{6,48}$/;
const MAX_PEERS_PER_ROOM = 50;
const MAX_MESSAGE_BYTES = 64 * 1024;
const RATE_LIMIT_CAPACITY = 45;
const RATE_LIMIT_WINDOW_MS = 10_000;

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
  isHost: boolean;
  status: 'admitted' | 'waiting';
  hostToken?: string;
}

interface ClientEntry {
  socket: WebSocket;
  meta: PeerState;
  limiter: TokenBucketLimiter;
}

interface RoomRecord {
  locked: boolean;
  waitingRoomEnabled: boolean;
  e2eeEpoch: number;
  clients: Map<string, ClientEntry>;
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

function mintHostToken(): string {
  return crypto.randomBytes(24).toString('hex');
}

function publicPeer(p: PeerState): Omit<PeerState, 'hostToken' | 'status'> {
  const { hostToken: _ht, status: _st, ...rest } = p;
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
    };
    rooms.set(roomId, room);
  }
  return room;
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
      roomLocked: room.locked,
      waitingRoomEnabled: room.waitingRoomEnabled,
      e2eeEpoch: room.e2eeEpoch,
      hostToken: entry.meta.isHost ? entry.meta.hostToken : undefined,
      peers: collectPeers(room, 'admitted'),
      waitingPeers: entry.meta.isHost ? collectPeers(room, 'waiting') : [],
    })
  );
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
      features: ['hybrid-mesh', 'waiting-room', 'host-token-auth', 'rate-limiting', 'e2ee-epochs'],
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

    if (!ROOM_ID_PATTERN.test(roomId) || !PEER_ID_PATTERN.test(peerId)) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    const room = getOrCreateRoom(roomId);
    if (room.clients.size >= MAX_PEERS_PER_ROOM) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      socket.destroy();
      return;
    }

    const admittedCount = collectPeers(room, 'admitted').length;
    if (room.locked && admittedCount > 0 && !room.clients.has(peerId)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      const existing = room.clients.get(peerId);
      if (existing) {
        existing.socket.close(4001, 'Replaced by newer session');
        room.clients.delete(peerId);
      }

      const isHost = collectPeers(room, 'admitted').length === 0;
      const initialStatus: 'admitted' | 'waiting' =
        !isHost && room.waitingRoomEnabled ? 'waiting' : 'admitted';

      const meta: PeerState = {
        peerId,
        name: displayName,
        joinedAt: Date.now(),
        audioEnabled: true,
        videoEnabled: true,
        screenSharing: false,
        handRaised: false,
        uplinkKbps: 4500,
        rttMs: 24,
        isHost,
        status: initialStatus,
        hostToken: isHost ? mintHostToken() : undefined,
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
            status: 'waiting',
          })
        );
        sendToHost(room, {
          type: 'waiting-peer-joined',
          peer: publicPeer(meta),
        });
      } else {
        sendAdmittedSnapshot(room, entry);
        broadcastAdmitted(room, { type: 'peer-joined', peer: publicPeer(meta) }, peerId);
      }

      ws.on('message', (data) => {
        const raw = typeof data === 'string' ? data : data.toString('utf8');
        if (raw.length > MAX_MESSAGE_BYTES) {
          ws.send(JSON.stringify({ type: 'error', message: 'Payload exceeds 64KB limit' }));
          return;
        }

        const currentEntry = room.clients.get(peerId);
        if (!currentEntry) return;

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
            currentEntry.meta = {
              ...cur,
              audioEnabled: typeof p.audioEnabled === 'boolean' ? p.audioEnabled : cur.audioEnabled,
              videoEnabled: typeof p.videoEnabled === 'boolean' ? p.videoEnabled : cur.videoEnabled,
              screenSharing: typeof p.screenSharing === 'boolean' ? p.screenSharing : cur.screenSharing,
              handRaised: typeof p.handRaised === 'boolean' ? p.handRaised : cur.handRaised,
              uplinkKbps:
                typeof p.uplinkKbps === 'number' && Number.isFinite(p.uplinkKbps)
                  ? Math.max(100, Math.min(100000, Math.round(p.uplinkKbps)))
                  : cur.uplinkKbps,
              rttMs:
                typeof p.rttMs === 'number' && Number.isFinite(p.rttMs)
                  ? Math.max(1, Math.min(5000, Math.round(p.rttMs)))
                  : cur.rttMs,
            };
            broadcastAdmitted(room, { type: 'peer-updated', peer: publicPeer(currentEntry.meta) });
            break;
          }

          case 'host-action': {
            if (
              !currentEntry.meta.isHost ||
              !currentEntry.meta.hostToken ||
              parsed.hostToken !== currentEntry.meta.hostToken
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
              sendToPeer(room, parsed.targetPeerId, {
                type: 'host-mute-request',
                fromPeerId: peerId,
              });
            }
            break;
          }

          case 'chat-fallback': {
            const text =
              typeof parsed.payload?.text === 'string' ? parsed.payload.text.trim().slice(0, 1000) : '';
            const id =
              typeof parsed.payload?.id === 'string' ? parsed.payload.id.slice(0, 64) : `msg_${Date.now()}`;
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
            broadcastAdmitted(
              room,
              {
                type: 'reaction-fallback',
                reaction: {
                  id: `rx_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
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
            if (kind !== 'stroke' && kind !== 'clear') return;
            broadcastAdmitted(
              room,
              {
                type: 'whiteboard-fallback',
                senderId: peerId,
                payload: parsed.payload,
              },
              peerId
            );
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
        room.clients.delete(peerId);

        if (wasWaiting) {
          sendToHost(room, { type: 'waiting-peer-left', peerId });
          if (room.clients.size === 0) rooms.delete(roomId);
          return;
        }

        room.e2eeEpoch = (room.e2eeEpoch % 250) + 1;
        broadcastAdmitted(room, { type: 'peer-left', peerId, e2eeEpoch: room.e2eeEpoch });

        const remainingAdmitted = Array.from(room.clients.values())
          .filter((c) => c.meta.status === 'admitted')
          .sort((a, b) => a.meta.joinedAt - b.meta.joinedAt);

        if (remainingAdmitted.length === 0) {
          if (room.clients.size === 0) {
            rooms.delete(roomId);
          } else {
            room.locked = false;
            room.waitingRoomEnabled = false;
            room.e2eeEpoch = 1;
          }
          return;
        }

        if (wasHost) {
          const next = remainingAdmitted[0];
          const nextToken = mintHostToken();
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
