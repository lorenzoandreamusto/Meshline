package topology

import "sort"

// RelayRoute defines a loop-free forwarding instruction for an elected Super-Node.
type RelayRoute struct {
	SourcePeerID     string   `json:"sourcePeerId"`
	ForwardToPeerIDs []string `json:"forwardToPeerIds"`
	HopCount         int      `json:"hopCount"`
}

// RelayForwardingTable describes every media stream a peer must re-forward.
type RelayForwardingTable struct {
	SelfPeerID      string       `json:"selfPeerId"`
	IsSuperNode     bool         `json:"isSuperNode"`
	DirectNeighbors []string     `json:"directNeighbors"`
	Routes          []RelayRoute `json:"routes"`
}

// ComputeRelayForwardingTable produces loop-free Super-Node forwarding routes
// matching src/mesh/relayRouter.ts so Go WASM and TS stay 1:1 deterministic.
func ComputeRelayForwardingTable(plan MeshPlan, selfPeerID string) RelayForwardingTable {
	neighborSet := make(map[string]bool)
	for _, edge := range plan.Edges {
		if edge.From == selfPeerID {
			neighborSet[edge.To] = true
		} else if edge.To == selfPeerID {
			neighborSet[edge.From] = true
		}
	}
	neighbors := make([]string, 0, len(neighborSet))
	for id := range neighborSet {
		neighbors = append(neighbors, id)
	}
	sort.Strings(neighbors)

	if plan.Mode != ModeHybridTree {
		return RelayForwardingTable{
			SelfPeerID:      selfPeerID,
			IsSuperNode:     false,
			DirectNeighbors: neighbors,
			Routes:          []RelayRoute{},
		}
	}

	var selfNode *NodeAssignment
	nodeByID := make(map[string]NodeAssignment, len(plan.Nodes))
	for i := range plan.Nodes {
		nodeByID[plan.Nodes[i].PeerID] = plan.Nodes[i]
		if plan.Nodes[i].PeerID == selfPeerID {
			selfNode = &plan.Nodes[i]
		}
	}

	if selfNode == nil || selfNode.Role != RoleSuperNode {
		return RelayForwardingTable{
			SelfPeerID:      selfPeerID,
			IsSuperNode:     false,
			DirectNeighbors: neighbors,
			Routes:          []RelayRoute{},
		}
	}

	ownLeaves := append([]string(nil), selfNode.AssignedLeaves...)
	sort.Strings(ownLeaves)

	otherSupers := make([]string, 0, len(plan.SuperNodeIDs))
	for _, id := range plan.SuperNodeIDs {
		if id != selfPeerID {
			otherSupers = append(otherSupers, id)
		}
	}
	sort.Strings(otherSupers)

	routes := make([]RelayRoute, 0)

	for _, leafID := range ownLeaves {
		targets := make([]string, 0, len(otherSupers)+len(ownLeaves))
		targets = append(targets, otherSupers...)
		for _, sib := range ownLeaves {
			if sib != leafID {
				targets = append(targets, sib)
			}
		}
		sort.Strings(targets)
		if len(targets) > 0 {
			routes = append(routes, RelayRoute{
				SourcePeerID:     leafID,
				ForwardToPeerIDs: targets,
				HopCount:         1,
			})
		}
	}

	if len(ownLeaves) > 0 {
		for _, remoteSuperID := range otherSupers {
			routes = append(routes, RelayRoute{
				SourcePeerID:     remoteSuperID,
				ForwardToPeerIDs: ownLeaves,
				HopCount:         1,
			})
			if remoteNode, ok := nodeByID[remoteSuperID]; ok {
				remoteLeaves := append([]string(nil), remoteNode.AssignedLeaves...)
				sort.Strings(remoteLeaves)
				for _, rl := range remoteLeaves {
					routes = append(routes, RelayRoute{
						SourcePeerID:     rl,
						ForwardToPeerIDs: ownLeaves,
						HopCount:         2,
					})
				}
			}
		}
	}

	return RelayForwardingTable{
		SelfPeerID:      selfPeerID,
		IsSuperNode:     true,
		DirectNeighbors: neighbors,
		Routes:          routes,
	}
}
