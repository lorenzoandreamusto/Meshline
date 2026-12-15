package topology

import (
	"math"
	"sort"
)

const (
	// FullMeshThreshold is the maximum participant count before transitioning
	// from direct full-mesh to a Super-Node Hybrid Mesh tree.
	FullMeshThreshold = 6
	// MaxSuperNodes bounds the full-mesh backbone size so each super-node's
	// inter-backbone fan-out stays predictable.
	MaxSuperNodes = 6
	// MaxLeavesPerSuperNode caps how many leaf peers a single super-node relays.
	MaxLeavesPerSuperNode = 4
)

type Mode string

const (
	ModeFullMesh   Mode = "full-mesh"
	ModeHybridTree Mode = "hybrid-tree"
)

type PeerRole string

const (
	RoleMeshPeer  PeerRole = "mesh-peer"
	RoleSuperNode PeerRole = "super-node"
	RoleLeaf      PeerRole = "leaf"
)

type PeerMetrics struct {
	PeerID       string  `json:"peerId"`
	Name         string  `json:"name"`
	UplinkKbps   int     `json:"uplinkKbps"`
	RttMs        int     `json:"rttMs"`
	PacketLoss   float64 `json:"packetLoss"`
	JoinedAtMs   int64   `json:"joinedAt"`
	IsHost       bool    `json:"isHost"`
	ScreenShare  bool    `json:"screenSharing"`
}

type MeshEdge struct {
	From     string `json:"from"`
	To       string `json:"to"`
	Kind     string `json:"kind"` // "direct" | "backbone" | "relay"
	RelayVia string `json:"relayVia,omitempty"`
}

type NodeAssignment struct {
	PeerID           string   `json:"peerId"`
	Role             PeerRole `json:"role"`
	Score            float64  `json:"score"`
	ParentSuperNode  string   `json:"parentSuperNode,omitempty"`
	AssignedLeaves   []string `json:"assignedLeaves,omitempty"`
	OutboundStreams  int      `json:"outboundStreams"`
	TargetVideoLayer string   `json:"targetVideoLayer"` // "720p" | "360p" | "180p"
}

type MeshPlan struct {
	Mode              Mode             `json:"mode"`
	PeerCount         int              `json:"peerCount"`
	SuperNodeIDs      []string         `json:"superNodeIds"`
	Nodes             []NodeAssignment `json:"nodes"`
	Edges             []MeshEdge       `json:"edges"`
	TotalConnections  int              `json:"totalConnections"`
	FullMeshBaseline  int              `json:"fullMeshBaseline"`
	MaxOutboundDegree int              `json:"maxOutboundDegree"`
}

// ScorePeer computes a deterministic capability score (0..100) used to elect
// Super-Nodes. Higher uplink, lower RTT, and lower packet loss win.
func ScorePeer(p PeerMetrics) float64 {
	uplinkNorm := math.Min(float64(maxInt(p.UplinkKbps, 250))/10000.0, 1.0)
	rttClamped := math.Max(10.0, math.Min(float64(maxInt(p.RttMs, 10)), 300.0))
	rttNorm := 1.0 - (rttClamped-10.0)/290.0
	lossPenalty := math.Min(math.Max(p.PacketLoss, 0.0), 0.25) * 2.4

	score := (uplinkNorm*0.55 + rttNorm*0.35 + 0.10) - lossPenalty
	if p.IsHost {
		score += 0.04
	}
	if score < 0 {
		score = 0
	}
	if score > 1 {
		score = 1
	}
	return math.Round(score*1000) / 10.0
}

// ComputePlan deterministically produces the same topology plan on every browser
// given the same peer telemetry snapshot.
func ComputePlan(peers []PeerMetrics) MeshPlan {
	n := len(peers)
	fullBaseline := 0
	if n > 1 {
		fullBaseline = n * (n - 1) / 2
	}

	if n == 0 {
		return MeshPlan{
			Mode:             ModeFullMesh,
			PeerCount:        0,
			SuperNodeIDs:     []string{},
			Nodes:            []NodeAssignment{},
			Edges:            []MeshEdge{},
			FullMeshBaseline: 0,
		}
	}

	// Deterministic canonical ordering by capability score desc, then PeerID asc
	type scoredPeer struct {
		peer  PeerMetrics
		score float64
	}
	ranked := make([]scoredPeer, n)
	for i, p := range peers {
		ranked[i] = scoredPeer{peer: p, score: ScorePeer(p)}
	}
	sort.Slice(ranked, func(i, j int) bool {
		if ranked[i].score != ranked[j].score {
			return ranked[i].score > ranked[j].score
		}
		return ranked[i].peer.PeerID < ranked[j].peer.PeerID
	})

	// Small room: pure Full-Mesh gives lowest possible latency (1 hop)
	if n <= FullMeshThreshold {
		nodes := make([]NodeAssignment, n)
		edges := make([]MeshEdge, 0, fullBaseline)
		layer := "720p"
		if n >= 5 {
			layer = "360p"
		}
		for i, sp := range ranked {
			nodes[i] = NodeAssignment{
				PeerID:           sp.peer.PeerID,
				Role:             RoleMeshPeer,
				Score:            sp.score,
				OutboundStreams:  maxInt(0, n-1),
				TargetVideoLayer: layer,
			}
		}
		for i := 0; i < n; i++ {
			for j := i + 1; j < n; j++ {
				edges = append(edges, MeshEdge{
					From: ranked[i].peer.PeerID,
					To:   ranked[j].peer.PeerID,
					Kind: "direct",
				})
			}
		}
		return MeshPlan{
			Mode:              ModeFullMesh,
			PeerCount:         n,
			SuperNodeIDs:      []string{},
			Nodes:             nodes,
			Edges:             edges,
			TotalConnections:  len(edges),
			FullMeshBaseline:  fullBaseline,
			MaxOutboundDegree: maxInt(0, n-1),
		}
	}

	// Large room (> FullMeshThreshold): elect Super-Nodes to form a compact
	// full-mesh backbone and attach remaining peers as single-uplink Leaves.
	neededSuperNodes := int(math.Ceil(float64(n) / float64(MaxLeavesPerSuperNode+1)))
	if neededSuperNodes < 2 {
		neededSuperNodes = 2
	}
	if neededSuperNodes > MaxSuperNodes {
		neededSuperNodes = MaxSuperNodes
	}
	if neededSuperNodes >= n {
		neededSuperNodes = n - 1
	}

	superNodes := ranked[:neededSuperNodes]
	leaves := ranked[neededSuperNodes:]

	superNodeIDs := make([]string, neededSuperNodes)
	leafBuckets := make([][]string, neededSuperNodes)
	for i, sn := range superNodes {
		superNodeIDs[i] = sn.peer.PeerID
		leafBuckets[i] = []string{}
	}

	edges := make([]MeshEdge, 0)

	// 1. Full-mesh backbone among elected Super-Nodes
	for i := 0; i < neededSuperNodes; i++ {
		for j := i + 1; j < neededSuperNodes; j++ {
			edges = append(edges, MeshEdge{
				From: superNodes[i].peer.PeerID,
				To:   superNodes[j].peer.PeerID,
				Kind: "backbone",
			})
		}
	}

	// 2. Round-robin balanced assignment of Leaves to Super-Nodes
	leafAssignments := make([]NodeAssignment, len(leaves))
	for i, lf := range leaves {
		bucketIdx := i % neededSuperNodes
		parentID := superNodes[bucketIdx].peer.PeerID
		leafBuckets[bucketIdx] = append(leafBuckets[bucketIdx], lf.peer.PeerID)

		edges = append(edges, MeshEdge{
			From:     lf.peer.PeerID,
			To:       parentID,
			Kind:     "relay",
			RelayVia: parentID,
		})

		leafAssignments[i] = NodeAssignment{
			PeerID:           lf.peer.PeerID,
			Role:             RoleLeaf,
			Score:            lf.score,
			ParentSuperNode:  parentID,
			OutboundStreams:  1, // Leaf only uploads once to its parent super-node
			TargetVideoLayer: "180p",
		}
	}

	nodes := make([]NodeAssignment, 0, n)
	maxDeg := 1
	for i, sn := range superNodes {
		out := (neededSuperNodes - 1) + len(leafBuckets[i])
		if out > maxDeg {
			maxDeg = out
		}
		nodes = append(nodes, NodeAssignment{
			PeerID:           sn.peer.PeerID,
			Role:             RoleSuperNode,
			Score:            sn.score,
			AssignedLeaves:   leafBuckets[i],
			OutboundStreams:  out,
			TargetVideoLayer: "360p",
		})
	}
	nodes = append(nodes, leafAssignments...)

	return MeshPlan{
		Mode:              ModeHybridTree,
		PeerCount:         n,
		SuperNodeIDs:      superNodeIDs,
		Nodes:             nodes,
		Edges:             edges,
		TotalConnections:  len(edges),
		FullMeshBaseline:  fullBaseline,
		MaxOutboundDegree: maxDeg,
	}
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}
