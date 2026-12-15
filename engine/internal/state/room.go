package state

import (
	"sync"

	"github.com/meshline/engine/internal/topology"
)

type RoomState struct {
	mu            sync.RWMutex
	RoomID        string
	SelfPeerID    string
	Locked        bool
	ActiveSpeaker string
	Peers         map[string]topology.PeerMetrics
}

func NewRoomState(roomID, selfPeerID string) *RoomState {
	return &RoomState{
		RoomID:     roomID,
		SelfPeerID: selfPeerID,
		Peers:      make(map[string]topology.PeerMetrics),
	}
}

func (r *RoomState) UpsertPeer(peer topology.PeerMetrics) topology.MeshPlan {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.Peers[peer.PeerID] = peer
	return r.computeLocked()
}

func (r *RoomState) RemovePeer(peerID string) topology.MeshPlan {
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.Peers, peerID)
	if r.ActiveSpeaker == peerID {
		r.ActiveSpeaker = ""
	}
	return r.computeLocked()
}

func (r *RoomState) ReplacePeers(peers []topology.PeerMetrics) topology.MeshPlan {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.Peers = make(map[string]topology.PeerMetrics, len(peers))
	for _, p := range peers {
		r.Peers[p.PeerID] = p
	}
	return r.computeLocked()
}

func (r *RoomState) ComputePlan() topology.MeshPlan {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.computeLocked()
}

func (r *RoomState) computeLocked() topology.MeshPlan {
	list := make([]topology.PeerMetrics, 0, len(r.Peers))
	for _, p := range r.Peers {
		list = append(list, p)
	}
	return topology.ComputePlan(list)
}
