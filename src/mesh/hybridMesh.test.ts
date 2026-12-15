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
