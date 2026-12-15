export interface SkeletonFileEntry {
  id: string;
  path: string;
  layer: string;
  summary: string;
  language: string;
  code: string;
}

export const SKELETON_FILES: SkeletonFileEntry[] = [
  {
    id: 'wrangler',
    path: 'wrangler.jsonc',
    layer: 'Cloudflare Edge Configuration',
    summary:
      'Binds Vite static assets (including /engine.wasm and SPA fallback for /architecture) alongside the SignalingRoom Durable Object.',
    language: 'jsonc',
    code: `{
  "name": "meshline-p2p",
  "main": "worker/index.ts",
  "compatibility_date": "2025-05-01",
  "assets": {
    "directory": "./dist",
    "binding": "ASSETS",
    "not_found_handling": "single-page-application",
    "run_worker_first": ["/ws/*", "/api/*"]
  },
  "durable_objects": {
    "bindings": [
      { "name": "SIGNALING_ROOM", "class_name": "SignalingRoom" }
    ]
  },
  "migrations": [
    { "tag": "v1", "new_sqlite_classes": ["SignalingRoom"] }
  ]
}`,
  },
  {
    id: 'worker-index',
    path: 'worker/index.ts',
    layer: 'Cloudflare Worker Router',
    summary:
      'Routes /ws/:roomId WebSocket upgrades to the room Durable Object, serves STUN-only ICE config (no TURN), and delegates all UI & WASM assets to CDN.',
    language: 'typescript',
    code: `import { SignalingRoom } from './signaling-room';
export { SignalingRoom };

const STUN_ONLY_ICE_SERVERS = [
  { urls: ['stun:stun.cloudflare.com:3478'] },
  { urls: ['stun:stun.l.google.com:19302'] },
];

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/api/ice-config') {
      return Response.json({
        iceServers: STUN_ONLY_ICE_SERVERS,
        relayMode: 'stun-only',
      });
    }

    if (url.pathname.startsWith('/ws/')) {
      const roomId = url.pathname.slice('/ws/'.length).trim().toLowerCase();
      if (!/^[a-z0-9-]{4,32}$/.test(roomId)) {
        return new Response('Invalid room identifier', { status: 400 });
      }
      const id = env.SIGNALING_ROOM.idFromName(roomId);
      return env.SIGNALING_ROOM.get(id).fetch(request);
    }

    return env.ASSETS.fetch(request);
  },
};`,
  },
  {
    id: 'durable-object',
    path: 'worker/signaling-room.ts',
    layer: 'Cloudflare Durable Object',
    summary:
      'Uses the WebSocket Hibernation API so idle rooms cost zero compute while relaying SDP offers, answers, ICE candidates, and host transitions.',
    language: 'typescript',
    code: `import { DurableObject } from 'cloudflare:workers';

export class SignalingRoom extends DurableObject {
  private roomLocked = false;

  async fetch(request: Request): Promise<Response> {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    const isHost = this.ctx.getWebSockets().length === 0;
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ peerId, name, joinedAt: Date.now(), isHost });

    server.send(JSON.stringify({
      type: 'room-state',
      selfPeerId: peerId,
      roomLocked: this.roomLocked,
      peers: this.collectPeers(),
    }));

    this.broadcast({ type: 'peer-joined', peer: attachment }, peerId);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    // Unicast SDP & ICE candidates between peers; media never touches Edge
    if (parsed.type === 'signal' && parsed.targetPeerId) {
      this.sendToPeer(parsed.targetPeerId, {
        type: 'signal',
        fromPeerId: sender.peerId,
        payload: parsed.payload,
      });
    }
  }
}`,
  },
  {
    id: 'go-hybrid-mesh',
    path: 'engine/internal/topology/hybrid_mesh.go',
    layer: 'Go WebAssembly Core',
    summary:
      'Deterministic Hybrid Mesh algorithm compiled to /public/engine.wasm. Keeps rooms <= 6 peers in full-mesh and elects a Super-Node backbone above 6 peers.',
    language: 'go',
    code: `package topology

const (
    FullMeshThreshold     = 6
    MaxSuperNodes         = 6
    MaxLeavesPerSuperNode = 4
)

func ScorePeer(p PeerMetrics) float64 {
    uplinkNorm := math.Min(float64(maxInt(p.UplinkKbps, 250))/10000.0, 1.0)
    rttClamped := math.Max(10.0, math.Min(float64(maxInt(p.RttMs, 10)), 300.0))
    rttNorm := 1.0 - (rttClamped-10.0)/290.0
    lossPenalty := math.Min(math.Max(p.PacketLoss, 0.0), 0.25) * 2.4

    score := (uplinkNorm*0.55 + rttNorm*0.35 + 0.10) - lossPenalty
    if p.IsHost { score += 0.04 }
    return math.Round(math.Max(0, math.Min(1, score))*1000) / 10.0
}

func ComputePlan(peers []PeerMetrics) MeshPlan {
    // 1. Canonical sort by ScorePeer desc, PeerID asc (identical on all browsers)
    // 2. If len(peers) <= 6 -> full-mesh (N*(N-1)/2 direct edges)
    // 3. If len(peers) > 6  -> elect top Super-Nodes into a compact backbone,
    //    attach remaining peers as single-uplink Leaves via round-robin balancing
}`,
  },
  {
    id: 'go-wasm-main',
    path: 'engine/cmd/wasm/main.go',
    layer: 'Go -> Browser syscall/js Bridge',
    summary:
      'Compiles with GOOS=js GOARCH=wasm or TinyGo and exposes initEngine, computeTopology, validateDataFrame, and deriveEpochKey to TypeScript.',
    language: 'go',
    code: `//go:build js && wasm
package main

import (
    "encoding/json"
    "syscall/js"
    "github.com/meshline/engine/internal/topology"
)

func computeTopology(_ js.Value, args []js.Value) any {
    var peers []topology.PeerMetrics
    if err := json.Unmarshal([]byte(args[0].String()), &peers); err != nil {
        return jsonError(err.Error())
    }
    plan := activeRoom.ReplacePeers(peers)
    b, _ := json.Marshal(plan)
    return string(b)
}

func main() {
    api := js.Global().Get("Object").New()
    api.Set("initEngine", js.FuncOf(initEngine))
    api.Set("computeTopology", js.FuncOf(computeTopology))
    api.Set("validateDataFrame", js.FuncOf(validateDataFrame))
    api.Set("deriveEpochKey", js.FuncOf(deriveEpochKey))
    js.Global().Set("__meshlineWasm", api)
    select {}
}`,
  },
  {
    id: 'e2ee-worker',
    path: 'src/mesh/e2ee.worker.ts',
    layer: 'Per-Frame E2EE Encoded Transform',
    summary:
      'Runs AES-GCM-256 frame encryption/decryption inside an RTCRtpScriptTransform worker using HKDF epoch keys derived from the URL fragment (#k=...).',
    language: 'typescript',
    code: `// Standard WebRTC Encoded Transform handler (RTCRtpScriptTransform)
self.onrtctransform = (event) => {
  const { readable, writable, options } = event.transformer;
  const transformStream = new TransformStream({
    async transform(frame, controller) {
      const bytes = new Uint8Array(frame.data);
      if (options.operation === 'encrypt') {
        const key = await ensureEpochKey(currentEpoch);
        const headerLen = getUnencryptedHeaderLength(options.kind, frame.type === 'key');
        const encrypted = await encryptMediaFrame(bytes, key, currentEpoch, headerLen, ++counter);
        frame.data = encrypted.buffer;
        controller.enqueue(frame);
      } else {
        const plain = await decryptMediaFrame(bytes, (epoch) => epochKeys.get(epoch));
        if (plain) {
          frame.data = plain.buffer;
          controller.enqueue(frame);
        }
      }
    },
  });
  readable.pipeThrough(transformStream).pipeTo(writable);
};`,
  },
  {
    id: 'go-relay',
    path: 'engine/internal/topology/relay.go',
    layer: 'Super-Node Loop-Free Forwarding',
    summary:
      'Computes deterministic media relay routes so Super-Nodes forward leaf streams across the backbone and backbone streams strictly downward to leaves.',
    language: 'go',
    code: `func ComputeRelayForwardingTable(plan MeshPlan, selfPeerID string) RelayForwardingTable {
    // 1. Streams from attached leaves -> forward to peer Super-Nodes + sibling leaves
    // 2. Streams arriving from peer Super-Nodes (1 or 2 hops) -> forward strictly
    //    downward to attached leaves (never back across backbone -> zero loops)
    // 3. Leaf peers return zero forwarding routes and upload only 1 stream
}`,
  },
  {
    id: 'makefile',
    path: 'engine/Makefile',
    layer: 'WASM Build Pipeline',
    summary:
      'Builds /public/engine.wasm and copies wasm_exec.js using standard Go or TinyGo before bundling static assets into Cloudflare Workers.',
    language: 'makefile',
    code: `WASM_OUT := ../public/engine.wasm
WASM_EXEC_OUT := ../public/wasm_exec.js

build:
\tmkdir -p ../public
\tGOOS=js GOARCH=wasm go build -ldflags="-s -w" -o $(WASM_OUT) ./cmd/wasm
\tcp "$$(go env GOROOT)/lib/wasm/wasm_exec.js" $(WASM_EXEC_OUT)

build-tinygo:
\tmkdir -p ../public
\ttinygo build -o $(WASM_OUT) -target wasm -no-debug ./cmd/wasm
\tcp "$$(tinygo env TINYGOROOT)/targets/wasm_exec.js" $(WASM_EXEC_OUT)

test:
\tgo test -v ./...`,
  },
];
