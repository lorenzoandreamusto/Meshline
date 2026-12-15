/// <reference lib="webworker" />
import { computeHybridMeshPlan } from './hybridMesh';
import { computeRelayForwardingTable, type RelayForwardingTable } from './relayRouter';
import type { MeshPlan, PeerMetrics } from './types';

interface GoWasmGlobal {
  initEngine: (roomId: string, selfPeerId: string) => string;
  computeTopology: (peersJson: string) => string;
  computeRelayForwardingTable?: (planJson: string, selfPeerId: string) => string;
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
let lastSuperNodeIds: ReadonlySet<string> | undefined;

async function tryLoadGoWasm(roomId: string, peerId: string): Promise<void> {
  try {
    const resp = await fetch('/engine.wasm', { method: 'HEAD' });
    const ct = resp.headers.get('content-type') ?? '';
    if (!resp.ok || !ct.includes('wasm')) return;

    const execScript = await fetch('/wasm_exec.js');
    if (!execScript.ok) return;
    const code = await execScript.text();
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
    lastSuperNodeIds = undefined;
    await tryLoadGoWasm(payload.roomId ?? '', selfPeerId);
    scope.postMessage({ id, ok: true, runtimeKind });
    return;
  }

  if (type === 'compute') {
    const peers = payload.peers ?? [];
    const targetSelfId = payload.selfPeerId ?? selfPeerId;
    let plan: MeshPlan;

    if (runtimeKind === 'go-wasm-worker' && scope.__meshlineWasm) {
      try {
        const raw = scope.__meshlineWasm.computeTopology(JSON.stringify(peers));
        const parsed = JSON.parse(raw) as MeshPlan & { error?: string };
        plan = parsed.error ? computeHybridMeshPlan(peers, lastSuperNodeIds) : parsed;
      } catch {
        plan = computeHybridMeshPlan(peers, lastSuperNodeIds);
      }
    } else {
      plan = computeHybridMeshPlan(peers, lastSuperNodeIds);
    }

    lastSuperNodeIds = plan.superNodeIds.length > 0 ? new Set(plan.superNodeIds) : undefined;

    let relayTable: RelayForwardingTable;
    if (
      runtimeKind === 'go-wasm-worker' &&
      scope.__meshlineWasm?.computeRelayForwardingTable
    ) {
      try {
        const rawTable = scope.__meshlineWasm.computeRelayForwardingTable(
          JSON.stringify(plan),
          targetSelfId
        );
        const parsedTable = JSON.parse(rawTable) as RelayForwardingTable & { error?: string };
        relayTable = parsedTable.error
          ? computeRelayForwardingTable(plan, targetSelfId)
          : parsedTable;
      } catch {
        relayTable = computeRelayForwardingTable(plan, targetSelfId);
      }
    } else {
      relayTable = computeRelayForwardingTable(plan, targetSelfId);
    }

    scope.postMessage({ id, ok: true, plan, relayTable, runtimeKind });
  }
};
