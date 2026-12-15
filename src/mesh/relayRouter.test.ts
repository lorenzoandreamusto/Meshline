import test from 'node:test';
import assert from 'node:assert/strict';
import { computeHybridMeshPlan, generateSimulatedPeers } from './hybridMesh';
import { computeRelayForwardingTable } from './relayRouter';

test('full-mesh rooms produce zero relay forwarding routes', () => {
  const peers = generateSimulatedPeers(5, 'balanced');
  const plan = computeHybridMeshPlan(peers);
  const table = computeRelayForwardingTable(plan, peers[0].peerId);

  assert.equal(table.isSuperNode, false);
  assert.equal(table.routes.length, 0);
  assert.equal(table.directNeighbors.length, 4);
});

test('super-nodes forward leaf streams to backbone + sibling leaves without routing loops', () => {
  const peers = generateSimulatedPeers(12, 'mixed-fiber-lte');
  const plan = computeHybridMeshPlan(peers);
  assert.equal(plan.mode, 'hybrid-tree');

  const superNodeId = plan.superNodeIds[0];
  const superNode = plan.nodes.find((n) => n.peerId === superNodeId)!;
  const table = computeRelayForwardingTable(plan, superNodeId);

  assert.equal(table.isSuperNode, true);
  assert.ok(table.routes.length > 0);

  // Verify no route forwards a stream back to its own source or to self
  for (const route of table.routes) {
    assert.ok(!route.forwardToPeerIds.includes(route.sourcePeerId));
    assert.ok(!route.forwardToPeerIds.includes(superNodeId));
  }

  // Verify streams arriving from another super-node are ONLY forwarded down to own leaves (loop-free)
  const otherSuperId = plan.superNodeIds[1];
  const backboneRoute = table.routes.find((r) => r.sourcePeerId === otherSuperId);
  assert.ok(backboneRoute);
  assert.deepEqual(backboneRoute.forwardToPeerIds, [...(superNode.assignedLeaves ?? [])].sort());
});

test('leaf peers never forward media and only hold 1 direct neighbor', () => {
  const peers = generateSimulatedPeers(14, 'mixed-fiber-lte');
  const plan = computeHybridMeshPlan(peers);
  const leaf = plan.nodes.find((n) => n.role === 'leaf')!;
  const table = computeRelayForwardingTable(plan, leaf.peerId);

  assert.equal(table.isSuperNode, false);
  assert.equal(table.routes.length, 0);
  assert.equal(table.directNeighbors.length, 1);
  assert.equal(table.directNeighbors[0], leaf.parentSuperNode);
});

test('super-node departure cleanly rebalances relay forwarding routes', () => {
  const peers = generateSimulatedPeers(10, 'mixed-fiber-lte');
  const initialPlan = computeHybridMeshPlan(peers);
  const departedSuper = initialPlan.superNodeIds[0];

  const remainingPeers = peers.filter((p) => p.peerId !== departedSuper);
  const nextPlan = computeHybridMeshPlan(remainingPeers);

  assert.ok(!nextPlan.superNodeIds.includes(departedSuper));
  const nextSuperTable = computeRelayForwardingTable(nextPlan, nextPlan.superNodeIds[0]);
  assert.equal(nextSuperTable.isSuperNode, true);
  assert.ok(!nextSuperTable.directNeighbors.includes(departedSuper));
});
