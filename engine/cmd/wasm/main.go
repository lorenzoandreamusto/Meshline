//go:build js && wasm

package main

import (
	"encoding/json"
	"syscall/js"

	"github.com/meshline/engine/internal/crypto"
	"github.com/meshline/engine/internal/protocol"
	"github.com/meshline/engine/internal/state"
	"github.com/meshline/engine/internal/topology"
)

var activeRoom *state.RoomState

func jsonError(msg string) string {
	b, _ := json.Marshal(map[string]string{"error": msg})
	return string(b)
}

func initEngine(_ js.Value, args []js.Value) any {
	if len(args) < 2 {
		return jsonError("roomId and selfPeerId are required")
	}
	activeRoom = state.NewRoomState(args[0].String(), args[1].String())
	b, _ := json.Marshal(map[string]any{"ok": true, "engine": "go-wasm"})
	return string(b)
}

func computeTopology(_ js.Value, args []js.Value) any {
	if len(args) < 1 {
		return jsonError("peers JSON array is required")
	}
	var peers []topology.PeerMetrics
	if err := json.Unmarshal([]byte(args[0].String()), &peers); err != nil {
		return jsonError(err.Error())
	}
	var plan topology.MeshPlan
	if activeRoom != nil {
		plan = activeRoom.ReplacePeers(peers)
	} else {
		plan = topology.ComputePlan(peers)
	}
	b, _ := json.Marshal(plan)
	return string(b)
}

func computeRelayForwardingTable(_ js.Value, args []js.Value) any {
	if len(args) < 2 {
		return jsonError("plan JSON and selfPeerId are required")
	}
	var plan topology.MeshPlan
	if err := json.Unmarshal([]byte(args[0].String()), &plan); err != nil {
		return jsonError(err.Error())
	}
	table := topology.ComputeRelayForwardingTable(plan, args[1].String())
	b, _ := json.Marshal(table)
	return string(b)
}

func validateDataFrame(_ js.Value, args []js.Value) any {
	if len(args) < 1 {
		return jsonError("raw frame JSON is required")
	}
	frame, err := protocol.DecodeFrame([]byte(args[0].String()))
	if err != nil {
		return jsonError(err.Error())
	}
	b, _ := json.Marshal(frame)
	return string(b)
}

func deriveEpochKey(_ js.Value, args []js.Value) any {
	if len(args) < 3 {
		return jsonError("fragmentSecret, roomId, and epoch are required")
	}
	epoch := args[2].Int()
	if epoch < 0 {
		return jsonError("epoch must be non-negative")
	}
	senderID := "room"
	if len(args) >= 4 && args[3].Type() == js.TypeString {
		senderID = args[3].String()
	}
	derived, err := crypto.DeriveEpochKey(args[0].String(), args[1].String(), uint32(epoch), senderID)
	if err != nil {
		return jsonError(err.Error())
	}
	b, _ := json.Marshal(map[string]string{"keyHex": derived})
	return string(b)
}

func main() {
	api := js.Global().Get("Object").New()
	api.Set("initEngine", js.FuncOf(initEngine))
	api.Set("computeTopology", js.FuncOf(computeTopology))
	api.Set("computeRelayForwardingTable", js.FuncOf(computeRelayForwardingTable))
	api.Set("validateDataFrame", js.FuncOf(validateDataFrame))
	api.Set("deriveEpochKey", js.FuncOf(deriveEpochKey))
	js.Global().Set("__meshlineWasm", api)

	// Keep the Go WASM runtime alive for incoming JS/Worker bridge calls
	select {}
}
