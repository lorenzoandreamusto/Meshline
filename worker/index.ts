import { SignalingRoom } from './signaling-room';

export { SignalingRoom };

export interface Env {
  ASSETS: {
    fetch(request: Request): Promise<Response>;
  };
  SIGNALING_ROOM: DurableObjectNamespace;
}

const ROOM_ID_PATTERN = /^[a-z0-9-]{4,32}$/;

const STUN_ONLY_ICE_SERVERS = [
  { urls: ['stun:stun.cloudflare.com:3478'] },
  { urls: ['stun:stun.l.google.com:19302'] },
];

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/api/health') {
      return Response.json({
        ok: true,
        runtime: 'cloudflare-worker',
        signaling: 'durable-objects-hibernation',
        natTraversal: 'stun-only',
      });
    }

    if (url.pathname === '/api/ice-config') {
      return Response.json(
        {
          iceServers: STUN_ONLY_ICE_SERVERS,
          relayMode: 'stun-only',
        },
        {
          headers: {
            'Cache-Control': 'public, max-age=300',
          },
        }
      );
    }

    if (url.pathname.startsWith('/ws/')) {
      const roomId = url.pathname.slice('/ws/'.length).trim().toLowerCase();
      if (!ROOM_ID_PATTERN.test(roomId)) {
        return new Response('Invalid room identifier', { status: 400 });
      }

      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return new Response('Expected WebSocket upgrade', { status: 426 });
      }

      const id = env.SIGNALING_ROOM.idFromName(roomId);
      const stub = env.SIGNALING_ROOM.get(id);
      return stub.fetch(request);
    }

    // Serve static frontend assets (including /engine.wasm and /architecture SPA route)
    return env.ASSETS.fetch(request);
  },
};
