import type { MeshEdge, MeshPlan, NodeAssignment, PeerMetrics } from './types';

export const FULL_MESH_THRESHOLD = 6;
export const MAX_SUPER_NODES = 6;
export const MAX_LEAVES_PER_SUPER_NODE = 4;

/**
 * Deterministic capability score (0..100) mirroring engine/internal/topology/hybrid_mesh.go.
 * Higher uplink bandwidth, lower RTT, and lower packet loss earn Super-Node eligibility.
 */
export function scorePeer(peer: PeerMetrics): number {
  const uplinkNorm = Math.min(Math.max(peer.uplinkKbps, 250) / 10000, 1);
  const rttClamped = Math.max(10, Math.min(Math.max(peer.rttMs, 10), 300));
  const rttNorm = 1 - (rttClamped - 10) / 290;
  const lossPenalty = Math.min(Math.max(peer.packetLoss, 0), 0.25) * 2.4;

  let score = uplinkNorm * 0.55 + rttNorm * 0.35 + 0.1 - lossPenalty;
  if (peer.isHost) {
    score += 0.04;
  }
  score = Math.max(0, Math.min(1, score));
  return Math.round(score * 1000) / 10;
}

/**
 * Computes the deterministic Hybrid Mesh topology plan from the room's peer metrics.
 * Produces identical output to Go's topology.ComputePlan().
 */
export function computeHybridMeshPlan(peers: PeerMetrics[]): MeshPlan {
  const n = peers.length;
  const fullMeshBaseline = n > 1 ? (n * (n - 1)) / 2 : 0;

  if (n === 0) {
    return {
      mode: 'full-mesh',
      peerCount: 0,
      superNodeIds: [],
      nodes: [],
      edges: [],
      totalConnections: 0,
      fullMeshBaseline: 0,
      maxOutboundDegree: 0,
    };
  }

  const ranked = peers
    .map((peer) => ({ peer, score: scorePeer(peer) }))
    .sort((a, b) => {
      if (a.score !== b.score) return b.score - a.score;
      return a.peer.peerId.localeCompare(b.peer.peerId);
    });

  if (n <= FULL_MESH_THRESHOLD) {
    const targetVideoLayer = n >= 5 ? '360p' : '720p';
    const nodes: NodeAssignment[] = ranked.map(({ peer, score }) => ({
      peerId: peer.peerId,
      role: 'mesh-peer',
      score,
      outboundStreams: Math.max(0, n - 1),
      targetVideoLayer,
    }));

    const edges: MeshEdge[] = [];
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        edges.push({
          from: ranked[i].peer.peerId,
          to: ranked[j].peer.peerId,
          kind: 'direct',
        });
      }
    }

    return {
      mode: 'full-mesh',
      peerCount: n,
      superNodeIds: [],
      nodes,
      edges,
      totalConnections: edges.length,
      fullMeshBaseline,
      maxOutboundDegree: Math.max(0, n - 1),
    };
  }

  let neededSuperNodes = Math.ceil(n / (MAX_LEAVES_PER_SUPER_NODE + 1));
  neededSuperNodes = Math.max(2, Math.min(MAX_SUPER_NODES, neededSuperNodes, n - 1));

  const superNodes = ranked.slice(0, neededSuperNodes);
  const leaves = ranked.slice(neededSuperNodes);

  const superNodeIds = superNodes.map((sn) => sn.peer.peerId);
  const leafBuckets: string[][] = superNodes.map(() => []);
  const edges: MeshEdge[] = [];

  // 1. Full-mesh backbone between elected Super-Nodes
  for (let i = 0; i < neededSuperNodes; i++) {
    for (let j = i + 1; j < neededSuperNodes; j++) {
      edges.push({
        from: superNodes[i].peer.peerId,
        to: superNodes[j].peer.peerId,
        kind: 'backbone',
      });
    }
  }

  // 2. Round-robin leaf attachment to balance relay fan-out evenly
  const leafAssignments: NodeAssignment[] = leaves.map((lf, idx) => {
    const bucketIdx = idx % neededSuperNodes;
    const parentSuperNode = superNodes[bucketIdx].peer.peerId;
    leafBuckets[bucketIdx].push(lf.peer.peerId);

    edges.push({
      from: lf.peer.peerId,
      to: parentSuperNode,
      kind: 'relay',
      relayVia: parentSuperNode,
    });

    return {
      peerId: lf.peer.peerId,
      role: 'leaf',
      score: lf.score,
      parentSuperNode,
      outboundStreams: 1,
      targetVideoLayer: '180p',
    };
  });

  let maxOutboundDegree = 1;
  const superNodeAssignments: NodeAssignment[] = superNodes.map((sn, idx) => {
    const outboundStreams = neededSuperNodes - 1 + leafBuckets[idx].length;
    if (outboundStreams > maxOutboundDegree) {
      maxOutboundDegree = outboundStreams;
    }
    return {
      peerId: sn.peer.peerId,
      role: 'super-node',
      score: sn.score,
      assignedLeaves: leafBuckets[idx],
      outboundStreams,
      targetVideoLayer: '360p',
    };
  });

  return {
    mode: 'hybrid-tree',
    peerCount: n,
    superNodeIds,
    nodes: [...superNodeAssignments, ...leafAssignments],
    edges,
    totalConnections: edges.length,
    fullMeshBaseline,
    maxOutboundDegree,
  };
}

/**
 * Returns the set of remote peer IDs that `selfPeerId` should hold direct
 * WebRTC RTCPeerConnections with according to the active Hybrid Mesh plan.
 */
export function getDirectNeighborsForPeer(plan: MeshPlan, selfPeerId: string): string[] {
  const neighbors = new Set<string>();
  for (const edge of plan.edges) {
    if (edge.from === selfPeerId) {
      neighbors.add(edge.to);
    } else if (edge.to === selfPeerId) {
      neighbors.add(edge.from);
    }
  }
  return Array.from(neighbors).sort();
}

/**
 * Generates deterministic simulated peer profiles for the interactive Architecture
 * Hybrid Mesh topology explorer.
 */
export function generateSimulatedPeers(
  count: number,
  profile: 'balanced' | 'mixed-fiber-lte' | 'constrained' = 'mixed-fiber-lte'
): PeerMetrics[] {
  const clamped = Math.max(2, Math.min(24, Math.round(count)));
  const names = [
    'Host', 'Elena', 'Marcus', 'Priya', 'Noah', 'Sora', 'Liam', 'Amara',
    'Devon', 'Clara', 'Hana', 'Mateo', 'Tariq', 'Freya', 'Owen', 'Yuki',
    'Nadia', 'Lucas', 'Mei', 'Samir', 'Iris', 'Felix', 'Zara', 'Theo',
  ];

  const peers: PeerMetrics[] = [];
  for (let i = 0; i < clamped; i++) {
    let uplinkKbps = 5000;
    let rttMs = 30;
    let packetLoss = 0.002;

    if (profile === 'balanced') {
      uplinkKbps = 6500 - (i % 4) * 700;
      rttMs = 20 + (i % 5) * 8;
      packetLoss = 0.001 * (i % 3);
    } else if (profile === 'mixed-fiber-lte') {
      const isFiber = i % 3 === 0;
      uplinkKbps = isFiber ? 9500 - (i % 3) * 800 : 1800 + (i % 4) * 500;
      rttMs = isFiber ? 16 + (i % 4) * 5 : 58 + (i % 5) * 18;
      packetLoss = isFiber ? 0.001 : 0.012 + (i % 3) * 0.006;
    } else {
      uplinkKbps = i < 3 ? 4200 : 950 + (i % 4) * 300;
      rttMs = i < 3 ? 35 + i * 8 : 95 + (i % 5) * 28;
      packetLoss = i < 3 ? 0.005 : 0.025 + (i % 3) * 0.01;
    }

    peers.push({
      peerId: `peer-${String(i + 1).padStart(2, '0')}`,
      name: names[i] ?? `Peer ${i + 1}`,
      uplinkKbps,
      rttMs,
      packetLoss,
      joinedAt: 1000 + i * 200,
      isHost: i === 0,
      screenSharing: false,
    });
  }
  return peers;
}
