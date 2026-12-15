import React, { useState } from 'react';
import { Check, Copy, ArrowRight } from 'lucide-react';
import { SKELETON_FILES } from '../data/skeletonFiles';
import { HybridMeshExplorer } from './HybridMeshExplorer';

interface ArchitecturePageProps {
  onStartInstantCall: () => void;
}

export const ArchitecturePage: React.FC<ArchitecturePageProps> = ({ onStartInstantCall }) => {
  const [selectedFileId, setSelectedFileId] = useState<string>(SKELETON_FILES[0].id);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const activeFile =
    SKELETON_FILES.find((f) => f.id === selectedFileId) ?? SKELETON_FILES[0];

  const handleCopyCode = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 2000);
    } catch {
      // Clipboard unavailable in restricted contexts
    }
  };

  return (
    <main className="bg-[#FAFAFB]">
      {/* Header Band */}
      <section className="border-b border-slate-200 bg-white">
        <div className="mx-auto max-w-6xl px-6 py-14 lg:py-18">
          <p className="text-xs font-medium text-slate-500">
            System Specification · Serverless Edge · Browser-Native P2P
          </p>
          <h1 className="mt-3 max-w-3xl text-balance font-display text-[clamp(2rem,3.6vw,3.1rem)] font-bold leading-[1.1] tracking-tight text-slate-950">
            Architecture and Hybrid Mesh operating model
          </h1>
          <p className="mt-4 max-w-2xl text-base leading-relaxed text-slate-600">
            Meshline splits real-time video conferencing into three decoupled layers: static
            Cloudflare Edge delivery, hibernating Durable Object signaling, and a Go WebAssembly
            topology engine running inside every participant&apos;s browser.
          </p>

          <nav
            aria-label="Specification sections"
            className="mt-8 flex flex-wrap items-center gap-x-6 gap-y-2 border-t border-slate-100 pt-5 text-sm font-medium text-slate-600"
          >
            <a href="#system-diagram" className="hover:text-[#1D4ED8] whitespace-nowrap">
              01. System Diagram
            </a>
            <a href="#lifecycle" className="hover:text-[#1D4ED8] whitespace-nowrap">
              02. Connection Lifecycle
            </a>
            <a href="#hybrid-mesh" className="hover:text-[#1D4ED8] whitespace-nowrap">
              03. Hybrid Mesh Algorithm
            </a>
            <a href="#wasm-boundary" className="hover:text-[#1D4ED8] whitespace-nowrap">
              04. Go WASM Boundary
            </a>
            <a href="#skeleton" className="hover:text-[#1D4ED8] whitespace-nowrap">
              05. Repository Skeleton
            </a>
          </nav>
        </div>
      </section>

      <div className="mx-auto max-w-6xl space-y-20 px-6 py-16">
        {/* 01. End-to-End Architecture Diagram */}
        <section id="system-diagram" className="scroll-mt-24">
          <div className="max-w-3xl">
            <h2 className="font-display text-2xl font-bold tracking-tight text-slate-950">
              01. End-to-End System Topology
            </h2>
            <p className="mt-2.5 text-sm leading-relaxed text-slate-600">
              Media streams never touch Cloudflare servers. The Worker serves the static TypeScript
              application and compiled <code className="text-xs text-slate-900">engine.wasm</code>{' '}
              binary from the edge CDN, while a per-room Durable Object brokers the short SDP/ICE
              handshake over hibernating WebSockets.
            </p>
          </div>

          <div className="mt-6 overflow-x-auto rounded-xl border border-slate-200 bg-white p-6">
            <svg
              viewBox="0 0 960 410"
              role="img"
              aria-label="Meshline end-to-end architecture diagram showing Cloudflare Edge static assets and Durable Objects connected to browser WebRTC peers running the Go WebAssembly Hybrid Mesh core"
              className="mx-auto h-auto w-full min-w-[680px]"
            >
              {/* Cloudflare Edge Layer */}
              <rect
                x="24"
                y="18"
                width="912"
                height="120"
                rx="10"
                fill="#F8FAFC"
                stroke="#CBD5E1"
                strokeWidth="1.2"
              />
              <text
                x="44"
                y="44"
                fill="#0F172A"
                fontSize="13"
                fontFamily="Bricolage Grotesque, sans-serif"
                fontWeight="700"
              >
                Cloudflare Edge (Wrangler Worker)
              </text>

              {/* Static Assets box */}
              <rect
                x="44"
                y="58"
                width="420"
                height="64"
                rx="8"
                fill="#FFFFFF"
                stroke="#94A3B8"
                strokeWidth="1"
              />
              <text x="62" y="82" fill="#0F172A" fontSize="12" fontWeight="600">
                Static Assets CDN (env.ASSETS)
              </text>
              <text x="62" y="102" fill="#475569" fontSize="10.5" fontFamily="JetBrains Mono, monospace">
                Landing TS · Call UI · /architecture · engine.wasm
              </text>

              {/* Durable Object box */}
              <rect
                x="488"
                y="58"
                width="428"
                height="64"
                rx="8"
                fill="#EFF6FF"
                stroke="#1D4ED8"
                strokeWidth="1.2"
              />
              <text x="506" y="82" fill="#1E3A8A" fontSize="12" fontWeight="600">
                Durable Object: SignalingRoom (WebSocket Hibernation)
              </text>
              <text x="506" y="102" fill="#1E40AF" fontSize="10.5" fontFamily="JetBrains Mono, monospace">
                /ws/:roomId · SDP Offer/Answer · ICE · Zero Media
              </text>

              {/* Connectors Edge -> Browser */}
              <line x1="230" y1="138" x2="230" y2="188" stroke="#64748B" strokeWidth="1.5" />
              <polygon points="230,192 225,182 235,182" fill="#64748B" />
              <text x="242" y="168" fill="#475569" fontSize="11" fontFamily="JetBrains Mono, monospace">
                HTTPS (cached once)
              </text>

              <line
                x1="700"
                y1="138"
                x2="700"
                y2="188"
                stroke="#1D4ED8"
                strokeWidth="1.5"
                strokeDasharray="4 4"
              />
              <polygon points="700,192 695,182 705,182" fill="#1D4ED8" />
              <text x="712" y="168" fill="#1D4ED8" fontSize="11" fontFamily="JetBrains Mono, monospace">
                WSS signaling handshake
              </text>

              {/* Browser Peer A */}
              <rect
                x="24"
                y="194"
                width="576"
                height="194"
                rx="10"
                fill="#FFFFFF"
                stroke="#0F172A"
                strokeWidth="1.4"
              />
              <text
                x="44"
                y="220"
                fill="#0F172A"
                fontSize="13"
                fontFamily="Bricolage Grotesque, sans-serif"
                fontWeight="700"
              >
                Participant Browser (Peer A)
              </text>

              {/* Main Thread */}
              <rect
                x="44"
                y="236"
                width="260"
                height="132"
                rx="8"
                fill="#F8FAFC"
                stroke="#CBD5E1"
                strokeWidth="1"
              />
              <text x="60" y="258" fill="#0F172A" fontSize="12" fontWeight="600">
                TypeScript Media &amp; RTC Bridge
              </text>
              <text x="60" y="280" fill="#475569" fontSize="11">
                • getUserMedia / getDisplayMedia
              </text>
              <text x="60" y="299" fill="#475569" fontSize="11">
                • RTCPeerConnection pool (C++ codecs)
              </text>
              <text x="60" y="318" fill="#475569" fontSize="11">
                • Public STUN ICE (No TURN relay)
              </text>
              <text x="60" y="337" fill="#475569" fontSize="11">
                • RTCDataChannel chat &amp; chunked files
              </text>
              <text x="60" y="356" fill="#475569" fontSize="11">
                • getStats() RTT &amp; uplink telemetry
              </text>

              {/* Go WASM Engine */}
              <rect
                x="332"
                y="236"
                width="248"
                height="132"
                rx="8"
                fill="#0F172A"
              />
              <text x="348" y="258" fill="#FFFFFF" fontSize="12" fontWeight="600">
                Go WebAssembly Core (engine.wasm)
              </text>
              <text x="348" y="280" fill="#CBD5E1" fontSize="11">
                • Deterministic peer scoring
              </text>
              <text x="348" y="299" fill="#CBD5E1" fontSize="11">
                • Full-Mesh ↔ Super-Node Tree
              </text>
              <text x="348" y="318" fill="#CBD5E1" fontSize="11">
                • Balanced leaf relay assignment
              </text>
              <text x="348" y="337" fill="#CBD5E1" fontSize="11">
                • Frame validation &amp; room state
              </text>
              <text x="348" y="356" fill="#CBD5E1" fontSize="11">
                • HKDF key derivation from #k=
              </text>

              {/* Bridge arrow */}
              <line x1="304" y1="300" x2="332" y2="300" stroke="#1D4ED8" strokeWidth="1.8" />

              {/* Remote Peers Cloud */}
              <rect
                x="668"
                y="194"
                width="268"
                height="194"
                rx="10"
                fill="#F8FAFC"
                stroke="#CBD5E1"
                strokeWidth="1.2"
              />
              <text
                x="688"
                y="220"
                fill="#0F172A"
                fontSize="13"
                fontFamily="Bricolage Grotesque, sans-serif"
                fontWeight="700"
              >
                Remote Mesh Peers (B..N)
              </text>
              <rect x="688" y="240" width="228" height="40" rx="6" fill="#1D4ED8" />
              <text x="704" y="264" fill="#FFFFFF" fontSize="11" fontWeight="600">
                Super-Node Backbone (Full Mesh)
              </text>
              <rect
                x="688"
                y="294"
                width="108"
                height="74"
                rx="6"
                fill="#FFFFFF"
                stroke="#94A3B8"
              />
              <text x="702" y="324" fill="#0F172A" fontSize="11" fontWeight="600">
                Leaf Peers
              </text>
              <text x="702" y="344" fill="#475569" fontSize="10">
                1 uplink stream
              </text>
              <rect
                x="808"
                y="294"
                width="108"
                height="74"
                rx="6"
                fill="#FFFFFF"
                stroke="#94A3B8"
              />
              <text x="822" y="324" fill="#0F172A" fontSize="11" fontWeight="600">
                Public STUN
              </text>
              <text x="822" y="344" fill="#475569" fontSize="10">
                NAT reflection
              </text>

              {/* P2P Media Arrow */}
              <line x1="600" y1="286" x2="664" y2="286" stroke="#16A34A" strokeWidth="2.4" />
              <polygon points="668,286 658,281 658,291" fill="#16A34A" />
              <polygon points="600,286 610,281 610,291" fill="#16A34A" />
              <text x="606" y="274" fill="#15803D" fontSize="10" fontFamily="JetBrains Mono, monospace">
                DTLS/SRTP
              </text>
            </svg>
          </div>
        </section>

        {/* 02. Connection Lifecycle & STUN-Only Tradeoffs */}
        <section id="lifecycle" className="scroll-mt-24">
          <div className="max-w-3xl">
            <h2 className="font-display text-2xl font-bold tracking-tight text-slate-950">
              02. Connection Lifecycle &amp; STUN-Only Traversal
            </h2>
            <p className="mt-2.5 text-sm leading-relaxed text-slate-600">
              Every call starts from a stateless link and promotes directly to peer-to-peer UDP
              without routing audio or video through any relay server.
            </p>
          </div>

          <ol className="mt-6 grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-4">
            <li className="rounded-xl border border-slate-200 bg-white p-5">
              <p className="font-mono text-xs font-semibold text-[#1D4ED8]">Step 01</p>
              <h3 className="mt-2 font-display text-base font-semibold text-slate-950">
                Local Room &amp; Key Minting
              </h3>
              <p className="mt-2 text-xs leading-relaxed text-slate-600">
                The host generates a room ID (<code className="text-slate-900">xxx-xxxx-xxx</code>)
                and 256-bit fragment key (<code className="text-slate-900">#k=...</code>) locally.
                The fragment never leaves the browser.
              </p>
            </li>
            <li className="rounded-xl border border-slate-200 bg-white p-5">
              <p className="font-mono text-xs font-semibold text-[#1D4ED8]">Step 02</p>
              <h3 className="mt-2 font-display text-base font-semibold text-slate-950">
                Durable Object Handshake
              </h3>
              <p className="mt-2 text-xs leading-relaxed text-slate-600">
                Joining opens <code className="text-slate-900">/ws/:roomId</code> on the matching
                Durable Object. The object returns the peer list and forwards targeted SDP/ICE
                envelopes.
              </p>
            </li>
            <li className="rounded-xl border border-slate-200 bg-white p-5">
              <p className="font-mono text-xs font-semibold text-[#1D4ED8]">Step 03</p>
              <h3 className="mt-2 font-display text-base font-semibold text-slate-950">
                WASM Topology Computation
              </h3>
              <p className="mt-2 text-xs leading-relaxed text-slate-600">
                Every browser runs the exact same deterministic Go algorithm over peer metrics and
                opens WebRTC connections only to its assigned neighbors.
              </p>
            </li>
            <li className="rounded-xl border border-slate-200 bg-white p-5">
              <p className="font-mono text-xs font-semibold text-[#1D4ED8]">Step 04</p>
              <h3 className="mt-2 font-display text-base font-semibold text-slate-950">
                STUN Hole Punching
              </h3>
              <p className="mt-2 text-xs leading-relaxed text-slate-600">
                ICE gathers reflexive UDP candidates from Cloudflare and Google STUN servers. Once
                connected, media and DataChannels run P2P directly.
              </p>
            </li>
          </ol>

          <div className="mt-6 rounded-xl border border-slate-200 bg-white p-6">
            <h3 className="font-display text-base font-semibold text-slate-950">
              Operating without Cloudflare Calls TURN: practical expectations
            </h3>
            <p className="mt-2 text-sm leading-relaxed text-slate-600">
              This skeleton intentionally omits TURN relay credentials to stay 100% pure P2P with
              zero media egress costs. Roughly 80–85% of consumer residential, fiber, and standard
              NAT networks establish direct UDP paths via STUN. Networks behind strict corporate
              UDP-blocking firewalls or symmetric double-NAT carriers cannot complete direct ICE
              and will remain on signaling-only chat until a TURN relay is added to{' '}
              <code className="text-xs text-slate-900">/api/ice-config</code> later.
            </p>
          </div>
        </section>

        {/* 03. Interactive Hybrid Mesh Explorer */}
        <section id="hybrid-mesh" className="scroll-mt-24">
          <div className="max-w-3xl">
            <h2 className="font-display text-2xl font-bold tracking-tight text-slate-950">
              03. Hybrid Mesh Load Distribution
            </h2>
            <p className="mt-2.5 text-sm leading-relaxed text-slate-600">
              Adjust participant count and link quality below. The graph executes the exact
              deterministic scoring and election rules defined in{' '}
              <code className="text-xs text-slate-900">
                engine/internal/topology/hybrid_mesh.go
              </code>
              .
            </p>
          </div>

          <div className="mt-6">
            <HybridMeshExplorer />
          </div>
        </section>

        {/* 04. Go WebAssembly vs Browser WebRTC Responsibility Matrix */}
        <section id="wasm-boundary" className="scroll-mt-24">
          <div className="max-w-3xl">
            <h2 className="font-display text-2xl font-bold tracking-tight text-slate-950">
              04. Go WebAssembly vs. Browser WebRTC Boundary
            </h2>
            <p className="mt-2.5 text-sm leading-relaxed text-slate-600">
              WebAssembly inside browsers cannot open raw UDP sockets or invoke hardware video
              encoders directly. Clean separation of responsibilities maximizes performance and
              keeps GC pauses out of the media encoding path.
            </p>
          </div>

          <div className="mt-6 overflow-x-auto rounded-xl border border-slate-200 bg-white">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-700">
                  <th className="px-5 py-3.5">Subsystem</th>
                  <th className="px-5 py-3.5">Execution Layer</th>
                  <th className="px-5 py-3.5">Architectural Rationale</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-slate-700">
                <tr>
                  <td className="px-5 py-3.5 font-medium text-slate-950">
                    Hybrid Mesh topology &amp; Super-Node relay table
                  </td>
                  <td className="px-5 py-3.5 font-mono text-xs text-[#1D4ED8]">
                    Web Worker (Go → engine.wasm)
                  </td>
                  <td className="px-5 py-3.5 text-xs leading-relaxed text-slate-600">
                    Runs off the main thread so peer scoring, loop-free Super-Node forwarding
                    tables, and failover rebalancing never block video rendering.
                  </td>
                </tr>
                <tr>
                  <td className="px-5 py-3.5 font-medium text-slate-950">
                    Per-frame E2EE (HKDF + AES-GCM-256)
                  </td>
                  <td className="px-5 py-3.5 font-mono text-xs text-[#1D4ED8]">
                    RTCRtpScriptTransform Worker
                  </td>
                  <td className="px-5 py-3.5 text-xs leading-relaxed text-slate-600">
                    Encrypts audio/video payloads with per-sender HKDF epoch keys derived from the
                    URL fragment (#k=...) and header AAD protection so signaling servers never see
                    media keys and every hop verifies frame authenticity.
                  </td>
                </tr>
                <tr>
                  <td className="px-5 py-3.5 font-medium text-slate-950">
                    Media codecs, Super-Node track forwarding &amp; bitrate
                  </td>
                  <td className="px-5 py-3.5 font-mono text-xs text-slate-900">
                    Browser Native C++ WebRTC
                  </td>
                  <td className="px-5 py-3.5 text-xs leading-relaxed text-slate-600">
                    Hardware-accelerated codecs, STUN ICE hole punching, RTCRtpSender bitrate
                    scaling (720p/360p/180p), and Web Audio VAD active speaker detection.
                  </td>
                </tr>
                <tr>
                  <td className="px-5 py-3.5 font-medium text-slate-950">
                    DataChannel chat, whiteboard &amp; chunked files
                  </td>
                  <td className="px-5 py-3.5 font-mono text-xs text-[#1D4ED8]">
                    Go Protocol + TS Bridge
                  </td>
                  <td className="px-5 py-3.5 text-xs leading-relaxed text-slate-600">
                    Strict 64KB frame allowlist covering chat, chunked file transfer, reactions,
                    collaborative whiteboard strokes, and StreamManifest origin mapping.
                  </td>
                </tr>
                <tr>
                  <td className="px-5 py-3.5 font-medium text-slate-950">
                    Signaling, Waiting Room, Host Auth &amp; Rate Limits
                  </td>
                  <td className="px-5 py-3.5 font-mono text-xs text-slate-900">
                    Cloudflare Durable Object
                  </td>
                  <td className="px-5 py-3.5 text-xs leading-relaxed text-slate-600">
                    Per-socket token-bucket throttling (45 msgs/10s), cryptographic host tokens,
                    waiting-room admission queues, and automatic E2EE epoch bumps on peer exit.
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        {/* 05. Complete Repository Skeleton Explorer */}
        <section id="skeleton" className="scroll-mt-24">
          <div className="max-w-3xl">
            <h2 className="font-display text-2xl font-bold tracking-tight text-slate-950">
              05. Complete Repository Skeleton &amp; Deployment
            </h2>
            <p className="mt-2.5 text-sm leading-relaxed text-slate-600">
              Every file below is scaffolded in this repository. Build the Go WebAssembly artifact
              with Go 1.23+ or TinyGo, compile the TypeScript frontend, and deploy to Cloudflare
              Workers in a single command.
            </p>
          </div>

          <div className="mt-6 overflow-hidden rounded-xl border border-slate-200 bg-white">
            {/* File Selector Tabs */}
            <div
              role="tablist"
              aria-label="Skeleton source files"
              className="flex items-center gap-1 overflow-x-auto border-b border-slate-200 bg-slate-50 px-3 py-2"
            >
              {SKELETON_FILES.map((file) => {
                const active = file.id === activeFile.id;
                return (
                  <button
                    key={file.id}
                    role="tab"
                    type="button"
                    aria-selected={active}
                    onClick={() => setSelectedFileId(file.id)}
                    className={`rounded-md px-3 py-1.5 font-mono text-xs whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                      active
                        ? 'bg-white font-semibold text-slate-950 shadow-xs'
                        : 'text-slate-600 hover:text-slate-950'
                    }`}
                  >
                    {file.path}
                  </button>
                );
              })}
            </div>

            {/* Active File Header + Code */}
            <div className="flex flex-col justify-between gap-3 border-b border-slate-200 px-5 py-4 sm:flex-row sm:items-center">
              <div>
                <p className="text-xs font-medium text-[#1D4ED8]">{activeFile.layer}</p>
                <p className="mt-0.5 text-sm text-slate-700">{activeFile.summary}</p>
              </div>
              <button
                type="button"
                onClick={() => handleCopyCode(activeFile.id, activeFile.code)}
                className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium text-slate-800 whitespace-nowrap shrink-0 transition-colors hover:bg-slate-50 cursor-pointer"
              >
                {copiedId === activeFile.id ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-[#16A34A]" aria-hidden="true" />
                    Copied
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                    Copy snippet
                  </>
                )}
              </button>
            </div>

            <pre className="overflow-x-auto bg-[#0F172A] p-5 font-mono text-xs leading-relaxed text-slate-100">
              <code>{activeFile.code}</code>
            </pre>
          </div>

          {/* Build & Deploy Commands */}
          <div className="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-12">
            <div className="rounded-xl border border-slate-200 bg-white p-6 lg:col-span-8">
              <h3 className="font-display text-base font-semibold text-slate-950">
                Build WASM &amp; Deploy to Cloudflare Workers
              </h3>
              <pre className="mt-3 overflow-x-auto rounded-lg bg-[#0F172A] p-4 font-mono text-xs leading-6 text-slate-100">
                <code>{`# 1. Compile Go Hybrid Mesh engine to public/engine.wasm (+ wasm_exec.js)
make -C engine build        # or: make -C engine build-tinygo

# 2. Run Go & TypeScript Hybrid Mesh unit tests
make -C engine test
npx tsx --test src/mesh/*.test.ts

# 3. Build Vite static bundle + deploy Worker & SignalingRoom Durable Object
npm run build
npx wrangler deploy`}</code>
              </pre>
            </div>

            <div className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-6 lg:col-span-4">
              <div>
                <h3 className="font-display text-base font-semibold text-slate-950">
                  Test the live P2P room right now
                </h3>
                <p className="mt-2 text-xs leading-relaxed text-slate-600">
                  Start an instant room, copy the invite link with its fragment key, and open it
                  in a second browser tab to observe live WebSocket signaling and WebRTC P2P
                  DataChannel sync.
                </p>
              </div>
              <button
                type="button"
                onClick={onStartInstantCall}
                className="mt-5 inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-[#1D4ED8] px-4 text-sm font-semibold text-white whitespace-nowrap transition-colors hover:bg-[#1E40AF] cursor-pointer"
              >
                <span>Start Instant Room</span>
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
          </div>
        </section>
      </div>
    </main>
  );
};
