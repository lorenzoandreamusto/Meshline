import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FULL_MESH_THRESHOLD,
  computeHybridMeshPlan,
  generateSimulatedPeers,
  getDirectNeighborsForPeer,
  scorePeer,
} from './hybridMesh';

test('peers up to FullMeshThreshold stay in full-mesh mode with N*(N-1)/2 edges', () => {
  const peers = generateSimulatedPeers(FULL_MESH_THRESHOLD, 'balanced');
  const plan = computeHybridMeshPlan(peers);

  assert.equal(plan.mode, 'full-mesh');
  assert.equal(plan.peerCount, 6);
  assert.equal(plan.totalConnections, 15);
  assert.equal(plan.fullMeshBaseline, 15);
  assert.equal(plan.superNodeIds.length, 0);
  assert.equal(plan.maxOutboundDegree, 5);
  assert.ok(plan.nodes.every((node) => node.role === 'mesh-peer'));
});

test('rooms above FullMeshThreshold transition cleanly to hybrid-tree with bounded load', () => {
  const peers = generateSimulatedPeers(14, 'mixed-fiber-lte');
  const plan = computeHybridMeshPlan(peers);

  assert.equal(plan.mode, 'hybrid-tree');
  assert.equal(plan.peerCount, 14);
  assert.equal(plan.fullMeshBaseline, 91);
  assert.ok(plan.totalConnections < plan.fullMeshBaseline, 'hybrid connections must beat full-mesh');
  assert.ok(plan.superNodeIds.length >= 2 && plan.superNodeIds.length <= 6);

  const leaves = plan.nodes.filter((n) => n.role === 'leaf');
  const superNodes = plan.nodes.filter((n) => n.role === 'super-node');

  assert.equal(leaves.length + superNodes.length, 14);
  for (const leaf of leaves) {
    assert.equal(leaf.outboundStreams, 1);
    assert.ok(leaf.parentSuperNode && plan.superNodeIds.includes(leaf.parentSuperNode));
  }
});

test('scorePeer prioritizes higher uplink and lower RTT over constrained links', () => {
  const fiberScore = scorePeer({
    peerId: 'fiber',
    name: 'Fiber',
    uplinkKbps: 10000,
    rttMs: 14,
    packetLoss: 0.001,
    joinedAt: 1000,
    isHost: false,
    screenSharing: false,
  });

  const lteScore = scorePeer({
    peerId: 'lte',
    name: 'LTE',
    uplinkKbps: 1200,
    rttMs: 120,
    packetLoss: 0.04,
    joinedAt: 1000,
    isHost: false,
    screenSharing: false,
  });

  assert.ok(fiberScore > lteScore + 25, `expected fiber (${fiberScore}) >> lte (${lteScore})`);
});

test('getDirectNeighborsForPeer returns symmetric neighbor edges for leaves and super-nodes', () => {
  const peers = generateSimulatedPeers(10, 'mixed-fiber-lte');
  const plan = computeHybridMeshPlan(peers);
  const leaf = plan.nodes.find((n) => n.role === 'leaf');
  assert.ok(leaf && leaf.parentSuperNode);

  const leafNeighbors = getDirectNeighborsForPeer(plan, leaf.peerId);
  assert.deepEqual(leafNeighbors, [leaf.parentSuperNode]);

  const parentNeighbors = getDirectNeighborsForPeer(plan, leaf.parentSuperNode);
  assert.ok(parentNeighbors.includes(leaf.peerId));
});

test('topology computation is deterministic regardless of input array permutation', () => {
  const peers = generateSimulatedPeers(12, 'mixed-fiber-lte');
  const reversed = [...peers].reverse();

  const planA = computeHybridMeshPlan(peers);
  const planB = computeHybridMeshPlan(reversed);

  assert.deepEqual(planA.superNodeIds, planB.superNodeIds);
  assert.deepEqual(planA.edges, planB.edges);
});

test('scorePeer never returns NaN when packetLoss or metrics are missing/NaN', () => {
  const score = scorePeer({
    peerId: 'p_missing',
    name: 'Missing',
    uplinkKbps: 5000,
    rttMs: 25,
    packetLoss: undefined as unknown as number,
    joinedAt: 1000,
    isHost: false,
    screenSharing: false,
  });
  assert.ok(Number.isFinite(score) && score > 0, `expected finite positive score, got ${score}`);
});

test('tie-breaking uses ASCII byte order matching Go rather than localeCompare', () => {
  const base = {
    name: 'Same',
    uplinkKbps: 5000,
    rttMs: 25,
    packetLoss: 0,
    joinedAt: 1000,
    isHost: false,
    screenSharing: false,
  };
  const peers = [
    { ...base, peerId: 'p_a' },
    { ...base, peerId: 'p_B' },
    { ...base, peerId: 'p_c' },
    { ...base, peerId: 'p_d' },
    { ...base, peerId: 'p_e' },
    { ...base, peerId: 'p_f' },
    { ...base, peerId: 'p_g' },
  ];
  const plan = computeHybridMeshPlan(peers);
  // In ASCII, 'B' (66) < 'a' (97), so 'p_B' must be elected ahead of 'p_a'
  assert.equal(plan.superNodeIds[0], 'p_B');
});

test('previousSuperNodeIds hysteresis prevents flapping on minor RTT jitter', () => {
  const peers = generateSimulatedPeers(10, 'balanced');
  const initialPlan = computeHybridMeshPlan(peers);
  const firstSuper = initialPlan.superNodeIds[0];

  // Slightly degrade firstSuper by 10ms RTT (less than 5pt hysteresis bonus)
  const jittered = peers.map((p) =>
    p.peerId === firstSuper ? { ...p, rttMs: p.rttMs + 10 } : p
  );
  const stabilized = computeHybridMeshPlan(jittered, new Set(initialPlan.superNodeIds));
  assert.ok(
    stabilized.superNodeIds.includes(firstSuper),
    'hysteresis should keep previous super-node elected under minor jitter'
  );
});

