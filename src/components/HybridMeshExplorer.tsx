import React, { useMemo, useState } from 'react';
import {
  computeHybridMeshPlan,
  generateSimulatedPeers,
  FULL_MESH_THRESHOLD,
} from '../mesh/hybridMesh';

type NetworkProfile = 'balanced' | 'mixed-fiber-lte' | 'constrained';

interface PositionedNode {
  peerId: string;
  label: string;
  role: 'mesh-peer' | 'super-node' | 'leaf';
  score: number;
  x: number;
  y: number;
  outboundStreams: number;
  uplinkKbps: number;
  rttMs: number;
}

export const HybridMeshExplorer: React.FC = () => {
  const [peerCount, setPeerCount] = useState<number>(12);
  const [profile, setProfile] = useState<NetworkProfile>('mixed-fiber-lte');

  const peers = useMemo(() => generateSimulatedPeers(peerCount, profile), [peerCount, profile]);
  const plan = useMemo(() => computeHybridMeshPlan(peers), [peers]);

  const positionedNodes = useMemo<PositionedNode[]>(() => {
    const cx = 360;
    const cy = 208;
    const peerLookup = new Map(peers.map((p) => [p.peerId, p]));

    if (plan.mode === 'full-mesh') {
      const r = 132;
      return plan.nodes.map((node, idx) => {
        const angle = (idx / Math.max(1, plan.nodes.length)) * Math.PI * 2 - Math.PI / 2;
        const meta = peerLookup.get(node.peerId);
        return {
          peerId: node.peerId,
          label: meta?.name ?? node.peerId,
          role: node.role,
          score: node.score,
          x: cx + Math.cos(angle) * r,
          y: cy + Math.sin(angle) * r,
          outboundStreams: node.outboundStreams,
          uplinkKbps: meta?.uplinkKbps ?? 4000,
          rttMs: meta?.rttMs ?? 30,
        };
      });
    }

    const superNodes = plan.nodes.filter((n) => n.role === 'super-node');
    const innerRadius = superNodes.length <= 2 ? 72 : 88;
    const outerRadius = 156;
    const result: PositionedNode[] = [];

    superNodes.forEach((sn, sIdx) => {
      const baseAngle = (sIdx / superNodes.length) * Math.PI * 2 - Math.PI / 2;
      const sx = cx + Math.cos(baseAngle) * innerRadius;
      const sy = cy + Math.sin(baseAngle) * innerRadius;
      const meta = peerLookup.get(sn.peerId);

      result.push({
        peerId: sn.peerId,
        label: meta?.name ?? sn.peerId,
        role: sn.role,
        score: sn.score,
        x: sx,
        y: sy,
        outboundStreams: sn.outboundStreams,
        uplinkKbps: meta?.uplinkKbps ?? 8000,
        rttMs: meta?.rttMs ?? 20,
      });

      const leaves = sn.assignedLeaves ?? [];
      const sectorSpan = (Math.PI * 2) / superNodes.length;
      leaves.forEach((leafId, lIdx) => {
        const leafNode = plan.nodes.find((n) => n.peerId === leafId);
        const leafMeta = peerLookup.get(leafId);
        const spread = leaves.length === 1 ? 0 : (lIdx / (leaves.length - 1) - 0.5) * (sectorSpan * 0.72);
        const leafAngle = baseAngle + spread;
        result.push({
          peerId: leafId,
          label: leafMeta?.name ?? leafId,
          role: 'leaf',
          score: leafNode?.score ?? 50,
          x: cx + Math.cos(leafAngle) * outerRadius,
          y: cy + Math.sin(leafAngle) * outerRadius,
          outboundStreams: leafNode?.outboundStreams ?? 1,
          uplinkKbps: leafMeta?.uplinkKbps ?? 1800,
          rttMs: leafMeta?.rttMs ?? 70,
        });
      });
    });

    return result;
  }, [peers, plan]);

  const nodeById = useMemo(
    () => new Map(positionedNodes.map((n) => [n.peerId, n])),
    [positionedNodes]
  );

  const savingsPercent =
    plan.fullMeshBaseline > 0
      ? Math.round(((plan.fullMeshBaseline - plan.totalConnections) / plan.fullMeshBaseline) * 100)
      : 0;

  return (
    <div className="rounded-xl border border-slate-200 bg-white">
      {/* Control Toolbar */}
      <div className="flex flex-col gap-5 border-b border-slate-200 p-6 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex-1 max-w-md">
          <div className="flex items-center justify-between text-sm">
            <label htmlFor="mesh-peer-slider" className="font-medium text-slate-900">
              Simulated room participants
            </label>
            <span className="font-mono font-semibold tabular-nums text-[#1D4ED8]">
              {peerCount} peers
            </span>
          </div>
          <input
            id="mesh-peer-slider"
            type="range"
            min={2}
            max={24}
            value={peerCount}
            onChange={(e) => setPeerCount(Number(e.target.value))}
            className="mt-2.5 h-2 w-full cursor-pointer appearance-none rounded-lg bg-slate-200 accent-[#1D4ED8]"
          />
          <div className="mt-1.5 flex justify-between font-mono text-[11px] tabular-nums text-slate-400">
            <span>2 (1:1)</span>
            <span>{FULL_MESH_THRESHOLD} (switch threshold)</span>
            <span>24 (hybrid tree)</span>
          </div>
        </div>

        <div className="space-y-1.5">
          <span className="block text-xs font-medium text-slate-600">Peer link quality mix</span>
          <div
            role="group"
            aria-label="Network quality profile"
            className="inline-flex items-center gap-1 rounded-lg bg-slate-100 p-1"
          >
            {(
              [
                ['mixed-fiber-lte', 'Mixed Fiber / LTE'],
                ['balanced', 'Balanced Office'],
                ['constrained', 'Constrained'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setProfile(key)}
                aria-pressed={profile === key}
                className={`rounded-md px-3 py-1.5 text-xs font-medium whitespace-nowrap transition-colors cursor-pointer ${
                  profile === key
                    ? 'bg-white text-slate-950 shadow-xs'
                    : 'text-slate-600 hover:text-slate-950'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Topology Canvas + Metrics Table */}
      <div className="grid grid-cols-1 divide-y divide-slate-200 lg:grid-cols-12 lg:divide-x lg:divide-y-0">
        {/* Live SVG Graph */}
        <div className="p-6 lg:col-span-7">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
            <span className="font-semibold text-slate-900" data-testid="mesh-active-mode">
              Active topology:{' '}
              {plan.mode === 'full-mesh' ? 'Full Mesh (1-hop direct)' : 'Hybrid Super-Node Tree'}
            </span>
            <span className="font-mono text-[11px] text-slate-500">
              Blue = Super-Node · Slate = Leaf / Mesh Peer
            </span>
          </div>

          <div className="mt-4 overflow-hidden rounded-lg border border-slate-200 bg-[#FAFAFB]">
            <svg
              viewBox="0 0 720 424"
              role="img"
              aria-label={`Hybrid mesh graph with ${peerCount} participants in ${plan.mode} mode`}
              className="h-auto w-full"
            >
              {/* Edges */}
              {plan.edges.map((edge) => {
                const a = nodeById.get(edge.from);
                const b = nodeById.get(edge.to);
                if (!a || !b) return null;
                const isBackbone = edge.kind === 'backbone';
                const isDirect = edge.kind === 'direct';
                return (
                  <line
                    key={`${edge.from}-${edge.to}`}
                    x1={a.x}
                    y1={a.y}
                    x2={b.x}
                    y2={b.y}
                    stroke={isBackbone ? '#1D4ED8' : isDirect ? '#64748B' : '#94A3B8'}
                    strokeWidth={isBackbone ? 2.2 : 1.35}
                    strokeDasharray={edge.kind === 'relay' ? '4 4' : undefined}
                    opacity={isBackbone ? 0.9 : 0.7}
                  />
                );
              })}

              {/* Nodes */}
              {positionedNodes.map((node) => {
                const isSuper = node.role === 'super-node';
                const radius = isSuper ? 18 : 13;
                return (
                  <g key={node.peerId} transform={`translate(${node.x}, ${node.y})`}>
                    <circle
                      r={radius}
                      fill={isSuper ? '#1D4ED8' : '#0F172A'}
                      stroke="#FFFFFF"
                      strokeWidth={2.5}
                    />
                    <text
                      y={3.5}
                      textAnchor="middle"
                      fill="#FFFFFF"
                      fontSize={isSuper ? '10' : '9'}
                      fontFamily="JetBrains Mono, monospace"
                      fontWeight="600"
                    >
                      {isSuper ? 'SN' : node.label.slice(0, 2).toUpperCase()}
                    </text>
                    <text
                      y={radius + 13}
                      textAnchor="middle"
                      fill="#334155"
                      fontSize="10"
                      fontFamily="DM Sans, sans-serif"
                      fontWeight="500"
                    >
                      {node.label}
                    </text>
                  </g>
                );
              })}
            </svg>
          </div>
        </div>

        {/* Live Quantitative Comparison */}
        <div className="flex flex-col justify-between p-6 lg:col-span-5">
          <div>
            <h4 className="font-display text-base font-semibold text-slate-950">
              Computed Topology Budget
            </h4>
            <p className="mt-1 text-xs text-slate-600">
              Calculated directly by the deterministic Go-compatible Hybrid Mesh planner.
            </p>

            <dl className="mt-5 divide-y divide-slate-100 text-sm">
              <div className="flex items-center justify-between py-2.5">
                <dt className="text-slate-600">Active WebRTC connections</dt>
                <dd
                  data-testid="mesh-total-edges"
                  className="font-mono font-semibold tabular-nums text-slate-950"
                >
                  {plan.totalConnections}
                </dd>
              </div>
              <div className="flex items-center justify-between py-2.5">
                <dt className="text-slate-600">Full-mesh baseline (N×(N-1)/2)</dt>
                <dd className="font-mono tabular-nums text-slate-500">{plan.fullMeshBaseline}</dd>
              </div>
              <div className="flex items-center justify-between py-2.5">
                <dt className="text-slate-600">Connection overhead saved</dt>
                <dd className="font-mono font-semibold tabular-nums text-[#16A34A]">
                  {savingsPercent}%
                </dd>
              </div>
              <div className="flex items-center justify-between py-2.5">
                <dt className="text-slate-600">Elected super-nodes</dt>
                <dd className="font-mono font-semibold tabular-nums text-[#1D4ED8]">
                  {plan.superNodeIds.length}
                </dd>
              </div>
              <div className="flex items-center justify-between py-2.5">
                <dt className="text-slate-600">Max outbound streams (any peer)</dt>
                <dd className="font-mono font-semibold tabular-nums text-slate-950">
                  {plan.maxOutboundDegree}
                </dd>
              </div>
              <div className="flex items-center justify-between py-2.5">
                <dt className="text-slate-600">Outbound streams per leaf peer</dt>
                <dd className="font-mono font-semibold tabular-nums text-slate-950">
                  {plan.mode === 'hybrid-tree' ? '1' : String(Math.max(0, peerCount - 1))}
                </dd>
              </div>
            </dl>
          </div>

          <div className="mt-5 border-t border-slate-200 pt-4 text-xs leading-relaxed text-slate-600">
            {plan.mode === 'full-mesh'
              ? `At ${peerCount} participants (≤ ${FULL_MESH_THRESHOLD}), every browser maintains direct 1-hop peer connections for minimal latency.`
              : `Above ${FULL_MESH_THRESHOLD} participants, the top ${plan.superNodeIds.length} peers by uplink/RTT score form a full-mesh backbone while ${
                  peerCount - plan.superNodeIds.length
                } leaf peers upload only a single stream to their assigned super-node.`}
          </div>
        </div>
      </div>
    </div>
  );
};
