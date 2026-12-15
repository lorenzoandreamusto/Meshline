/// <reference lib="webworker" />
import { computeHybridMeshPlan } from './hybridMesh';
import { computeRelayForwardingTable, type RelayForwardingTable } from './relayRouter';
import type { MeshPlan, PeerMetrics } from './types';

interface GoWasmGlobal {
  initEngine: (roomId: string, selfPeerId: string) => string;
  computeTopology: (peersJson: string) => string;
}

type WorkerGlobal = typeof self & {
  Go?: new () => {
    importObject: WebAssembly.Imports;
    run: (instance: WebAssembly.Instance) => Promise<void>;
  };
  __meshlineWasm?: GoWasmGlobal;
};

const scope = self as WorkerGlobal;
let runtimeKind: 'go-wasm-worker' | 'ts-worker' = 'ts-worker';
let selfPeerId = '';

async function tryLoadGoWasm(roomId: string, peerId: string): Promise<void> {
  try {
    const resp = await fetch('/engine.wasm', { method: 'HEAD' });
    const ct = resp.headers.get('content-type') ?? '';
    if (!resp.ok || !ct.includes('wasm')) return;

    const execScript = await fetch('/wasm_exec.js');
    if (!execScript.ok) return;
    const code = await execScript.text();
    // Load Go's wasm_exec runtime inside the isolated Worker scope
    const loader = new Function(code);
    loader();

    if (scope.Go) {
      const go = new scope.Go();
      const result = await WebAssembly.instantiateStreaming(
        fetch('/engine.wasm'),
        go.importObject
      );
      void go.run(result.instance);
      if (scope.__meshlineWasm) {
        scope.__meshlineWasm.initEngine(roomId, peerId);
        runtimeKind = 'go-wasm-worker';
      }
    }
  } catch {
    runtimeKind = 'ts-worker';
  }
}

scope.onmessage = async (event: MessageEvent) => {
  const { id, type, payload } = event.data as {
    id: number;
    type: 'init' | 'compute';
    payload: { roomId?: string; selfPeerId?: string; peers?: PeerMetrics[] };
  };

  if (type === 'init') {
    selfPeerId = payload.selfPeerId ?? '';
    await tryLoadGoWasm(payload.roomId ?? '', selfPeerId);
    scope.postMessage({ id, ok: true, runtimeKind });
    return;
  }

  if (type === 'compute') {
    const peers = payload.peers ?? [];
    let plan: MeshPlan;

    if (runtimeKind === 'go-wasm-worker' && scope.__meshlineWasm) {
      try {
        const raw = scope.__meshlineWasm.computeTopology(JSON.stringify(peers));
        const parsed = JSON.parse(raw) as MeshPlan & { error?: string };
        plan = parsed.error ? computeHybridMeshPlan(peers) : parsed;
      } catch {
        plan = computeHybridMeshPlan(peers);
      }
    } else {
      plan = computeHybridMeshPlan(peers);
    }

    const relayTable: RelayForwardingTable = computeRelayForwardingTable(
      plan,
      payload.selfPeerId ?? selfPeerId
    );
    scope.postMessage({ id, ok: true, plan, relayTable, runtimeKind });
  }
};
