import type { MeshPlan } from './types';

export interface RelayRoute {
  /** Peer ID whose incoming media stream should be forwarded */
  sourcePeerId: string;
  /** Target neighbor Peer IDs that should receive the relayed tracks */
  forwardToPeerIds: string[];
  /** Number of hops from original publisher when leaving this node */
  hopCount: 1 | 2;
}

export interface RelayForwardingTable {
  selfPeerId: string;
  isSuperNode: boolean;
  /** Direct neighbors this peer connects to via RTCPeerConnection */
  directNeighbors: string[];
  /** Outbound forwarding routes (empty unless selfPeerId is an elected Super-Node) */
  routes: RelayRoute[];
}

/**
 * Computes a deterministic, loop-free media forwarding table for `selfPeerId`.
 *
 * Routing invariant in Hybrid Super-Node Tree:
 * - Every Leaf uploads 1 stream to its parent Super-Node (hop 0 -> 1).
 * - That Super-Node forwards the Leaf's stream to:
 *     (a) all other Super-Nodes on the full-mesh backbone, and
 *     (b) its own other attached Leaves.
 * - When a Super-Node receives a stream from another Super-Node (either that
 *   Super-Node's own stream or a remote Leaf's stream), it forwards it ONLY
 *   downward to its own attached Leaves — never back across the backbone,
 *   guaranteeing zero routing loops and at most 2 relay hops.
 */
export function computeRelayForwardingTable(
  plan: MeshPlan,
  selfPeerId: string
): RelayForwardingTable {
  const directNeighborsSet = new Set<string>();
  for (const edge of plan.edges) {
    if (edge.from === selfPeerId) directNeighborsSet.add(edge.to);
    else if (edge.to === selfPeerId) directNeighborsSet.add(edge.from);
  }
  const directNeighbors = Array.from(directNeighborsSet).sort();

  if (plan.mode !== 'hybrid-tree') {
    return {
      selfPeerId,
      isSuperNode: false,
      directNeighbors,
      routes: [],
    };
  }

  const selfNode = plan.nodes.find((n) => n.peerId === selfPeerId);
  if (!selfNode || selfNode.role !== 'super-node') {
    return {
      selfPeerId,
      isSuperNode: false,
      directNeighbors,
      routes: [],
    };
  }

  const ownLeaves = [...(selfNode.assignedLeaves ?? [])].sort();
  const otherSuperNodes = plan.superNodeIds.filter((id) => id !== selfPeerId).sort();
  const routes: RelayRoute[] = [];

  // 1. Streams from our own attached leaves -> forward to other Super-Nodes + sibling leaves
  for (const leafId of ownLeaves) {
    const targets = [
      ...otherSuperNodes,
      ...ownLeaves.filter((siblingId) => siblingId !== leafId),
    ].sort();
    if (targets.length > 0) {
      routes.push({
        sourcePeerId: leafId,
        forwardToPeerIds: targets,
        hopCount: 1,
      });
    }
  }

  // 2. Streams arriving from peer Super-Nodes (both their own stream and their leaves)
  //    -> forward strictly downward to our own attached leaves (loop-free)
  if (ownLeaves.length > 0) {
    for (const remoteSuperId of otherSuperNodes) {
      routes.push({
        sourcePeerId: remoteSuperId,
        forwardToPeerIds: ownLeaves,
        hopCount: 1,
      });

      const remoteSuperNode = plan.nodes.find((n) => n.peerId === remoteSuperId);
      const remoteLeaves = [...(remoteSuperNode?.assignedLeaves ?? [])].sort();
      for (const remoteLeafId of remoteLeaves) {
        routes.push({
          sourcePeerId: remoteLeafId,
          forwardToPeerIds: ownLeaves,
          hopCount: 2,
        });
      }
    }
  }

  return {
    selfPeerId,
    isSuperNode: true,
    directNeighbors,
    routes,
  };
}
