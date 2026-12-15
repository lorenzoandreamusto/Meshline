package topology

import (
	"fmt"
	"testing"
)

func makePeers(count int) []PeerMetrics {
	peers := make([]PeerMetrics, count)
	for i := 0; i < count; i++ {
		peers[i] = PeerMetrics{
			PeerID:     fmt.Sprintf("peer-%02d", i+1),
			Name:       fmt.Sprintf("User %d", i+1),
			UplinkKbps: 2000 + (i%5)*2000,
			RttMs:      20 + (i%4)*15,
			PacketLoss: 0.002 * float64(i%3),
			JoinedAtMs: int64(1000 + i*100),
			IsHost:     i == 0,
		}
	}
	return peers
}

func TestFullMeshUpToThreshold(t *testing.T) {
	plan := ComputePlan(makePeers(6))
	if plan.Mode != ModeFullMesh {
		t.Fatalf("expected full-mesh mode for 6 peers, got %s", plan.Mode)
	}
	if plan.TotalConnections != 15 {
		t.Fatalf("expected 15 edges for 6 peers, got %d", plan.TotalConnections)
	}
	if plan.MaxOutboundDegree != 5 {
		t.Fatalf("expected max outbound degree 5, got %d", plan.MaxOutboundDegree)
	}
}

func TestHybridTreeTransition(t *testing.T) {
	plan := ComputePlan(makePeers(14))
	if plan.Mode != ModeHybridTree {
		t.Fatalf("expected hybrid-tree mode for 14 peers, got %s", plan.Mode)
	}
	if len(plan.SuperNodeIDs) < 2 {
		t.Fatalf("expected at least 2 super-nodes, got %d", len(plan.SuperNodeIDs))
	}
	if plan.TotalConnections >= plan.FullMeshBaseline {
		t.Fatalf("expected hybrid edges (%d) < full-mesh baseline (%d)", plan.TotalConnections, plan.FullMeshBaseline)
	}
	for _, node := range plan.Nodes {
		if node.Role == RoleLeaf && node.OutboundStreams != 1 {
			t.Fatalf("expected leaf %s to have 1 outbound stream, got %d", node.PeerID, node.OutboundStreams)
		}
	}
}
