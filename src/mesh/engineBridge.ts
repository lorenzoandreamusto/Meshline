import { computeHybridMeshPlan } from './hybridMesh';
import { computeRelayForwardingTable, type RelayForwardingTable } from './relayRouter';
import type { MeshPlan, PeerMetrics } from './types';

export type EngineRuntimeKind = 'go-wasm-worker' | 'ts-worker' | 'ts-main-fallback';

export interface TopologyComputationResult {
  plan: MeshPlan;
  relayTable: RelayForwardingTable;
  runtimeKind: EngineRuntimeKind;
}

/**
 * Offloads Hybrid Mesh topology scoring and Super-Node relay table computation
 * to a dedicated Web Worker (loading compiled Go engine.wasm when present,
 * otherwise running the isomorphic TypeScript planner off the main thread).
 */
export class MeshEngineBridge {
  private worker: Worker | null = null;
  private runtimeKind: EngineRuntimeKind = 'ts-main-fallback';
  private reqId = 0;
  private pending = new Map<number, (data: Record<string, unknown>) => void>();
  private selfPeerId = '';

  getRuntimeKind(): EngineRuntimeKind {
    return this.runtimeKind;
  }

  async initialize(roomId: string, selfPeerId: string): Promise<EngineRuntimeKind> {
    this.selfPeerId = selfPeerId;

    if (typeof window !== 'undefined' && typeof Worker !== 'undefined') {
      try {
        const worker = new Worker(new URL('./engine.worker.ts', import.meta.url), {
          type: 'module',
        });
        worker.onmessage = (event: MessageEvent) => {
          const data = event.data as Record<string, unknown>;
          const id = Number(data.id);
          const resolver = this.pending.get(id);
          if (resolver) {
            this.pending.delete(id);
            resolver(data);
          }
        };
        worker.onerror = () => {
          this.worker?.terminate();
          this.worker = null;
          this.runtimeKind = 'ts-main-fallback';
        };
        this.worker = worker;

        const resp = await this.callWorker<{ runtimeKind?: EngineRuntimeKind }>('init', {
          roomId,
          selfPeerId,
        });
        this.runtimeKind = resp.runtimeKind ?? 'ts-worker';
        return this.runtimeKind;
      } catch {
        this.worker = null;
        this.runtimeKind = 'ts-main-fallback';
      }
    }

    return this.runtimeKind;
  }

  async computeAsync(peers: PeerMetrics[]): Promise<TopologyComputationResult> {
    if (this.worker) {
      try {
        const resp = await this.callWorker<{
          plan: MeshPlan;
          relayTable: RelayForwardingTable;
          runtimeKind: EngineRuntimeKind;
        }>('compute', { peers, selfPeerId: this.selfPeerId });
        if (resp.plan && resp.relayTable) {
          this.runtimeKind = resp.runtimeKind ?? this.runtimeKind;
          return resp;
        }
      } catch {
        // Fall through to synchronous computation
      }
    }

    const plan = computeHybridMeshPlan(peers);
    const relayTable = computeRelayForwardingTable(plan, this.selfPeerId);
    return { plan, relayTable, runtimeKind: this.runtimeKind };
  }

  computeSync(peers: PeerMetrics[]): TopologyComputationResult {
    const plan = computeHybridMeshPlan(peers);
    const relayTable = computeRelayForwardingTable(plan, this.selfPeerId);
    return { plan, relayTable, runtimeKind: this.runtimeKind };
  }

  destroy(): void {
    this.worker?.terminate();
    this.worker = null;
    this.pending.clear();
  }

  private callWorker<T>(type: 'init' | 'compute', payload: Record<string, unknown>): Promise<T> {
    return new Promise((resolve, reject) => {
      if (!this.worker) {
        reject(new Error('Worker not initialized'));
        return;
      }
      const id = ++this.reqId;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Worker RPC timed out'));
      }, 3000);

      this.pending.set(id, (data) => {
        clearTimeout(timer);
        resolve(data as T);
      });

      this.worker.postMessage({ id, type, payload });
    });
  }
}
