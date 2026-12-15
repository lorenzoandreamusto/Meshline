import React, { useState } from 'react';
import { ArrowRight, Video, Lock, Network } from 'lucide-react';
import { parseJoinInput } from '../mesh/roomUrl';

const HERO_IMAGE_SRC = '/src/assets/images/hero_mesh_studio_1797345096048.jpg';

interface LandingPageProps {
  displayName: string;
  onDisplayNameChange: (name: string) => void;
  onCreateRoom: () => void;
  onJoinRoom: (roomId: string, fragmentKey: string | null) => void;
  onNavigate: (path: string) => void;
}

export const LandingPage: React.FC<LandingPageProps> = ({
  displayName,
  onDisplayNameChange,
  onCreateRoom,
  onJoinRoom,
  onNavigate,
}) => {
  const [joinInput, setJoinInput] = useState('');
  const [joinError, setJoinError] = useState<string | null>(null);
  const [imgFailed, setImgFailed] = useState(false);

  const handleJoinSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = parseJoinInput(joinInput);
    if (!parsed) {
      setJoinError('Enter a valid room code (for example, k4m-9x2p-q7r) or full invite link.');
      return;
    }
    setJoinError(null);
    onJoinRoom(parsed.roomId, parsed.fragmentKey);
  };

  return (
    <main className="bg-[#FAFAFB]">
      {/* Hero Split */}
      <section className="mx-auto max-w-6xl px-6 pt-12 pb-12 lg:pt-16 lg:pb-16">
        <div className="grid grid-cols-1 items-stretch gap-10 lg:grid-cols-12">
          {/* Left Column: Value Proposition + Room Launcher */}
          <div className="flex flex-col justify-between lg:col-span-6">
            <div>
              <p className="text-xs font-medium text-slate-500">
                Cloudflare Workers · Durable Objects · Go WebAssembly · STUN-only P2P
              </p>
              <h1 className="mt-4 text-balance font-display text-[clamp(2.25rem,4vw,3.35rem)] font-bold leading-[1.08] tracking-tight text-slate-950">
                Serverless video calls over a browser-native hybrid mesh.
              </h1>
              <p className="mt-5 max-w-xl text-base leading-relaxed text-slate-600">
                Host the static interface and Go WebAssembly engine on Cloudflare Edge. Durable
                Objects handle the brief WebSocket handshake while audio, video, screen share, and
                files flow directly between participants.
              </p>
            </div>

            {/* Single-elevation Room Launcher Surface */}
            <div className="mt-8 rounded-xl border border-slate-200 bg-white p-6">
              <div className="space-y-4">
                <div>
                  <label
                    htmlFor="display-name-input"
                    className="block text-xs font-medium text-slate-700"
                  >
                    Display name
                  </label>
                  <input
                    id="display-name-input"
                    type="text"
                    value={displayName}
                    onChange={(e) => onDisplayNameChange(e.target.value)}
                    placeholder="Alex Rivera"
                    maxLength={32}
                    className="mt-1.5 h-11 w-full rounded-lg border border-slate-300 bg-white px-3.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-[#1D4ED8] focus:outline-none focus:ring-2 focus:ring-[#1D4ED8]/15"
                  />
                </div>

                <button
                  type="button"
                  onClick={onCreateRoom}
                  className="flex h-11 w-full items-center justify-center gap-2 rounded-lg bg-[#1D4ED8] px-5 text-sm font-semibold text-white transition-colors hover:bg-[#1E40AF] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1D4ED8] cursor-pointer"
                >
                  <Video className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span className="whitespace-nowrap">Start Instant Room</span>
                </button>
              </div>

              <div className="my-5 flex items-center gap-3">
                <div className="h-px flex-1 bg-slate-200" />
                <span className="text-xs text-slate-400">or join with a code</span>
                <div className="h-px flex-1 bg-slate-200" />
              </div>

              <form onSubmit={handleJoinSubmit} noValidate>
                <label
                  htmlFor="room-code-input"
                  className="block text-xs font-medium text-slate-700"
                >
                  Room code or invite link
                </label>
                <div className="mt-1.5 flex flex-col gap-2.5 sm:flex-row">
                  <input
                    id="room-code-input"
                    type="text"
                    value={joinInput}
                    onChange={(e) => {
                      setJoinInput(e.target.value);
                      if (joinError) setJoinError(null);
                    }}
                    placeholder="k4m-9x2p-q7r or https://.../r/..."
                    aria-invalid={joinError ? 'true' : 'false'}
                    aria-describedby={joinError ? 'room-code-error' : undefined}
                    className="h-11 w-full rounded-lg border border-slate-300 bg-white px-3.5 font-mono text-sm text-slate-900 placeholder:font-sans placeholder:text-slate-400 focus:border-[#1D4ED8] focus:outline-none focus:ring-2 focus:ring-[#1D4ED8]/15 sm:flex-1"
                  />
                  <button
                    type="submit"
                    className="h-11 rounded-lg border border-slate-300 bg-slate-50 px-5 text-sm font-medium text-slate-900 whitespace-nowrap shrink-0 transition-colors hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 cursor-pointer"
                  >
                    Join Room
                  </button>
                </div>
                {joinError && (
                  <p id="room-code-error" role="alert" className="mt-2 text-xs font-medium text-red-700">
                    {joinError}
                  </p>
                )}
              </form>
            </div>
          </div>

          {/* Right Column: Editorial Architectural Studio Visual */}
          <div className="lg:col-span-6">
            <div className="relative h-full min-h-[320px] overflow-hidden rounded-xl border border-slate-200 bg-slate-100">
              {!imgFailed ? (
                <img
                  src={HERO_IMAGE_SRC}
                  alt="Minimalist engineering studio workstation designed for low-latency peer-to-peer communication"
                  referrerPolicy="no-referrer"
                  onError={() => setImgFailed(true)}
                  className="h-full w-full object-cover"
                />
              ) : (
                <div className="flex h-full w-full flex-col items-center justify-center bg-gradient-to-br from-slate-100 to-slate-200 p-8 text-center">
                  <Network className="h-10 w-10 text-slate-500" aria-hidden="true" />
                  <p className="mt-3 font-display text-lg font-semibold text-slate-800">
                    Browser-Native Hybrid Mesh
                  </p>
                </div>
              )}
              <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-slate-950/85 via-slate-950/45 to-transparent p-6 text-white">
                <p className="font-display text-base font-semibold">
                  Zero media servers in the call path
                </p>
                <p className="mt-1 text-xs leading-relaxed text-slate-200">
                  Every browser downloads the static Go WebAssembly engine once, negotiates ICE over
                  public STUN, and adapts from full-mesh to a super-node tree as rooms grow.
                </p>
              </div>
            </div>
          </div>
        </div>

        {/* Full-Width 4-Column Technical Specification Strip below Hero Split */}
        <div className="mt-12 grid grid-cols-1 divide-y divide-slate-200 border-y border-slate-200 sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x">
          <div className="py-5 sm:pr-6">
            <p className="text-xs text-slate-500">Edge Signaling</p>
            <p className="mt-1 font-display text-base font-semibold text-slate-950">
              Cloudflare Durable Objects
            </p>
            <p className="mt-1 text-xs text-slate-600">
              Hibernating WebSockets per room ID; idle rooms consume zero compute.
            </p>
          </div>
          <div className="py-5 sm:px-6">
            <p className="text-xs text-slate-500">Topology Engine</p>
            <p className="mt-1 font-display text-base font-semibold text-slate-950">
              Go compiled to WebAssembly
            </p>
            <p className="mt-1 text-xs text-slate-600">
              Deterministic peer scoring and routing shipped as a cached static asset.
            </p>
          </div>
          <div className="py-5 sm:pr-6 lg:px-6">
            <p className="text-xs text-slate-500">Scaling Strategy</p>
            <p className="mt-1 font-display text-base font-semibold text-slate-950">
              Adaptive Hybrid Mesh
            </p>
            <p className="mt-1 text-xs text-slate-600">
              Full-mesh up to 6 peers; automatic super-node relay backbone beyond 6.
            </p>
          </div>
          <div className="py-5 sm:pl-6">
            <p className="text-xs text-slate-500">NAT Traversal</p>
            <p className="mt-1 font-display text-base font-semibold text-slate-950">
              Public STUN only
            </p>
            <p className="mt-1 text-xs text-slate-600">
              Direct UDP hole punching with no Cloudflare Calls TURN relay configured.
            </p>
          </div>
        </div>
      </section>

      {/* Asymmetric Capabilities Grid */}
      <section className="mx-auto max-w-6xl px-6 pb-20">
        <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
          <div>
            <p className="text-xs font-medium text-slate-500">System Mechanics</p>
            <h2 className="mt-2 font-display text-2xl font-bold tracking-tight text-slate-950 sm:text-3xl">
              How serverless P2P conferencing works in practice
            </h2>
          </div>
          <a
            href="/architecture"
            onClick={(e) => {
              e.preventDefault();
              onNavigate('/architecture');
            }}
            className="inline-flex items-center gap-1.5 text-sm font-semibold text-[#1D4ED8] whitespace-nowrap hover:underline"
          >
            Read full architecture guide
            <ArrowRight className="h-4 w-4" aria-hidden="true" />
          </a>
        </div>

        <div className="mt-8 grid grid-cols-1 gap-6 lg:grid-cols-3">
          {/* Wide panel (col-span-2) */}
          <article className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-7 lg:col-span-2">
            <div>
              <h3 className="font-display text-xl font-semibold text-slate-950">
                01. Hybrid Mesh Load Distribution
              </h3>
              <p className="mt-3 max-w-2xl text-sm leading-relaxed text-slate-600">
                Pure full-mesh scales quadratically: a 12-person call opens 66 peer connections and
                forces every browser to encode 11 outbound video streams. Meshline evaluates
                uplink bandwidth, round-trip time, and packet loss deterministically inside the
                WASM engine. Up to 6 participants stay in 1-hop full-mesh; from the 7th peer
                onward, top-scoring browsers form a compact Super-Node backbone while remaining
                peers attach as single-uplink leaves.
              </p>
            </div>
            <div className="mt-6 grid grid-cols-3 gap-4 border-t border-slate-100 pt-5">
              <div>
                <p className="font-mono text-xl font-semibold tabular-nums text-slate-950">≤ 6</p>
                <p className="mt-0.5 text-xs text-slate-500">Peers in direct full-mesh</p>
              </div>
              <div>
                <p className="font-mono text-xl font-semibold tabular-nums text-slate-950">1</p>
                <p className="mt-0.5 text-xs text-slate-500">Outbound upload per leaf</p>
              </div>
              <div>
                <p className="font-mono text-xl font-semibold tabular-nums text-slate-950">0 KB</p>
                <p className="mt-0.5 text-xs text-slate-500">Media relayed by Cloudflare</p>
              </div>
            </div>
          </article>

          {/* Narrow panel (col-span-1) */}
          <article className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-7">
            <div>
              <h3 className="font-display text-xl font-semibold text-slate-950">
                02. Zero-Knowledge Invite Links
              </h3>
              <p className="mt-3 text-sm leading-relaxed text-slate-600">
                Creating a room generates a readable room code and a 256-bit key stored strictly
                in the URL fragment (<code className="text-xs text-slate-800">#k=...</code>).
                Browsers never send URL fragments in HTTP requests or WebSocket upgrades, so the
                Cloudflare Worker cannot read room keys.
              </p>
            </div>
            <div className="mt-6 flex items-center gap-2 border-t border-slate-100 pt-5 text-xs text-slate-600">
              <Lock className="h-4 w-4 shrink-0 text-slate-700" aria-hidden="true" />
              <span className="truncate font-mono">/r/k4m-9x2p-q7r#k=8f9a...</span>
            </div>
          </article>

          {/* Full-width bottom panel */}
          <article className="flex flex-col justify-between gap-6 rounded-xl border border-slate-200 bg-white p-7 lg:col-span-3 lg:flex-row lg:items-center">
            <div className="max-w-2xl">
              <h3 className="font-display text-xl font-semibold text-slate-950">
                03. Ready-to-Deploy Worker &amp; Go WebAssembly Skeleton
              </h3>
              <p className="mt-2 text-sm leading-relaxed text-slate-600">
                Inspect the interactive Hybrid Mesh simulator, Cloudflare Durable Objects
                Hibernation signaling implementation, and Go WebAssembly source layout directly
                on the static architecture documentation page.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-3 shrink-0">
              <button
                type="button"
                onClick={() => onNavigate('/architecture#hybrid-mesh')}
                className="h-10 rounded-lg border border-slate-300 bg-white px-4 text-sm font-medium text-slate-900 whitespace-nowrap transition-colors hover:bg-slate-50 cursor-pointer"
              >
                Open Mesh Simulator
              </button>
              <button
                type="button"
                onClick={() => onNavigate('/architecture#skeleton')}
                className="h-10 rounded-lg bg-[#0F172A] px-4 text-sm font-medium text-white whitespace-nowrap transition-colors hover:bg-[#1D4ED8] cursor-pointer"
              >
                Inspect Repository Skeleton
              </button>
            </div>
          </article>
        </div>
      </section>
    </main>
  );
};
