import { applyVideoBitrateProfile } from './bitrateControl';
import { decodeDataFrame, encodeDataFrame, type DataChannelFrame } from './protocol';
import type { RelayForwardingTable } from './relayRouter';
import type { PeerConnectionStatus, VideoLayer } from './types';

export interface SignalPayload {
  description?: RTCSessionDescriptionInit;
  candidate?: RTCIceCandidateInit;
}

export interface PeerManagerCallbacks {
  onSignal: (targetPeerId: string, payload: SignalPayload) => void;
  onRemoteStream: (originPeerId: string, stream: MediaStream, relayed: boolean) => void;
  onPeerStatus: (peerId: string, status: PeerConnectionStatus) => void;
  onDataFrame: (peerId: string, frame: DataChannelFrame) => void;
  onStatsUpdate?: (avgRttMs: number, estimatedUplinkKbps: number) => void;
  onE2eeStatusChange?: (active: boolean, epoch: number) => void;
}

interface ManagedPeer {
  pc: RTCPeerConnection;
  dataChannel: RTCDataChannel | null;
  polite: boolean;
  makingOffer: boolean;
  ignoreOffer: boolean;
  status: PeerConnectionStatus;
  /** Tracks forwarded by this peer as a Super-Node: key = `${originPeerId}:${trackKind}` */
  relayedSenders: Map<string, RTCRtpSender>;
}

const DEFAULT_STUN_SERVERS: RTCIceServer[] = [
  { urls: ['stun:stun.cloudflare.com:3478'] },
  { urls: ['stun:stun.l.google.com:19302'] },
];

type RtpScriptTransformCtor = new (
  worker: Worker,
  options?: Record<string, unknown>
) => unknown;

/**
 * Full-featured Hybrid Mesh WebRTC PeerManager:
 * - Public STUN-only ICE (no TURN relay)
 * - Deterministic Super-Node media track forwarding + StreamManifest mapping
 * - Per-frame AES-GCM-256 E2EE via RTCRtpScriptTransform Web Worker with epoch rotation
 * - Dynamic adaptive bitrate enforcement (720p / 360p / 180p)
 * - Automatic ICE restart on signaling reconnection
 */
export class PeerManager {
  private readonly selfPeerId: string;
  private readonly selfName: string;
  private readonly callbacks: PeerManagerCallbacks;
  private readonly peers = new Map<string, ManagedPeer>();
  private readonly incomingStreamsByOrigin = new Map<string, MediaStream>();
  /** Maps remote MediaStream.id -> true originPeerId (populated via DataChannel stream-manifest) */
  private readonly streamOriginManifest = new Map<string, string>();

  private iceServers: RTCIceServer[] = DEFAULT_STUN_SERVERS;
  private localStream: MediaStream | null = null;
  private activeVideoLayer: VideoLayer = '720p';
  private activeRelayTable: RelayForwardingTable | null = null;
  private statsTimer: ReturnType<typeof setInterval> | null = null;

  private e2eeWorker: Worker | null = null;
  private e2eeEnabled = false;
  private e2eeEpoch = 1;

  constructor(selfPeerId: string, selfName: string, callbacks: PeerManagerCallbacks) {
    this.selfPeerId = selfPeerId;
    this.selfName = selfName;
    this.callbacks = callbacks;
  }

  /**
   * Initializes the per-frame AES-GCM-256 E2EE worker if the URL fragment key
   * is present and the browser exposes RTCRtpScriptTransform.
   */
  enableE2ee(roomId: string, fragmentKey: string | null, epoch = 1): boolean {
    if (!fragmentKey || typeof window === 'undefined' || typeof Worker === 'undefined') {
      this.callbacks.onE2eeStatusChange?.(false, epoch);
      return false;
    }

    const supportsTransform = 'RTCRtpScriptTransform' in window;
    if (!supportsTransform) {
      this.callbacks.onE2eeStatusChange?.(false, epoch);
      return false;
    }

    try {
      if (!this.e2eeWorker) {
        this.e2eeWorker = new Worker(new URL('./e2ee.worker.ts', import.meta.url), {
          type: 'module',
        });
      }
      this.e2eeEpoch = epoch;
      this.e2eeEnabled = true;
      this.e2eeWorker.postMessage({
        type: 'init-key',
        fragmentSecret: fragmentKey,
        roomId,
        epoch,
      });
      this.callbacks.onE2eeStatusChange?.(true, epoch);
      return true;
    } catch {
      this.e2eeEnabled = false;
      this.callbacks.onE2eeStatusChange?.(false, epoch);
      return false;
    }
  }

  rotateE2eeEpoch(nextEpoch: number): void {
    this.e2eeEpoch = nextEpoch;
    if (this.e2eeWorker && this.e2eeEnabled) {
      this.e2eeWorker.postMessage({ type: 'rotate-epoch', epoch: nextEpoch });
    }
    this.callbacks.onE2eeStatusChange?.(this.e2eeEnabled, nextEpoch);
  }

  setIceServers(servers: RTCIceServer[]): void {
    if (servers.length > 0) {
      this.iceServers = servers;
    }
  }

  setLocalStream(stream: MediaStream | null): void {
    this.localStream = stream;
    for (const entry of this.peers.values()) {
      this.syncLocalTracksToConnection(entry.pc);
    }
  }

  setTargetVideoLayer(layer: VideoLayer): void {
    if (this.activeVideoLayer === layer) return;
    this.activeVideoLayer = layer;
    for (const entry of this.peers.values()) {
      for (const sender of entry.pc.getSenders()) {
        if (sender.track?.kind === 'video') {
          void applyVideoBitrateProfile(sender, layer);
        }
      }
    }
  }

  /**
   * Reconciles both direct RTCPeerConnection neighbors AND Super-Node media
   * relay senders according to the latest Hybrid Mesh forwarding table.
   */
  applyRelayTable(table: RelayForwardingTable): void {
    this.activeRelayTable = table;
    const desired = new Set(table.directNeighbors.filter((id) => id !== this.selfPeerId));

    for (const existingId of Array.from(this.peers.keys())) {
      if (!desired.has(existingId)) {
        this.removePeer(existingId);
      }
    }

    for (const peerId of desired) {
      if (!this.peers.has(peerId)) {
        this.ensurePeer(peerId);
      }
    }

    this.reconcileSuperNodeRelays();
    this.ensureStatsLoop();
  }

  /**
   * Triggers ICE restart on all active peer connections after a signaling
   * WebSocket reconnection (e.g., Wi-Fi <-> cellular network handoff).
   */
  restartAllIce(): void {
    for (const [peerId, entry] of this.peers.entries()) {
      try {
        if (typeof entry.pc.restartIce === 'function') {
          entry.pc.restartIce();
        }
        this.updateStatus(peerId, entry, 'connecting');
      } catch {
        // Ignore closed connections
      }
    }
  }

  async handleSignal(fromPeerId: string, payload: SignalPayload): Promise<void> {
    if (fromPeerId === this.selfPeerId) return;
    const managed = this.ensurePeer(fromPeerId);
    const { pc } = managed;

    try {
      if (payload.description) {
        const offerCollision =
          payload.description.type === 'offer' &&
          (managed.makingOffer || pc.signalingState !== 'stable');

        managed.ignoreOffer = !managed.polite && offerCollision;
        if (managed.ignoreOffer) return;

        await pc.setRemoteDescription(payload.description);
        if (payload.description.type === 'offer') {
          await pc.setLocalDescription();
          if (pc.localDescription) {
            this.callbacks.onSignal(fromPeerId, {
              description: pc.localDescription.toJSON(),
            });
          }
        }
      } else if (payload.candidate) {
        try {
          await pc.addIceCandidate(payload.candidate);
        } catch {
          // Transient candidate arrival before remote description
        }
      }
    } catch {
      this.updateStatus(fromPeerId, managed, 'signaling-only');
    }
  }

  broadcastDataFrame<T extends Record<string, unknown>>(frame: DataChannelFrame<T>): number {
    const encoded = encodeDataFrame(frame);
    let sentCount = 0;
    for (const entry of this.peers.values()) {
      if (entry.dataChannel && entry.dataChannel.readyState === 'open') {
        try {
          entry.dataChannel.send(encoded);
          sentCount++;
        } catch {
          // Ignore transient buffer full
        }
      }
    }
    return sentCount;
  }

  getOpenDataChannelCount(): number {
    let count = 0;
    for (const entry of this.peers.values()) {
      if (entry.dataChannel?.readyState === 'open') count++;
    }
    return count;
  }

  removePeer(peerId: string): void {
    const entry = this.peers.get(peerId);
    if (entry) {
      try {
        entry.dataChannel?.close();
        entry.pc.close();
      } catch {
        // Already closed
      }
      this.peers.delete(peerId);
    }
    this.incomingStreamsByOrigin.delete(peerId);
    this.reconcileSuperNodeRelays();
  }

  destroy(): void {
    if (this.statsTimer) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    for (const peerId of Array.from(this.peers.keys())) {
      this.removePeer(peerId);
    }
    this.e2eeWorker?.terminate();
    this.e2eeWorker = null;
    this.incomingStreamsByOrigin.clear();
    this.streamOriginManifest.clear();
  }

  private ensurePeer(remotePeerId: string): ManagedPeer {
    const existing = this.peers.get(remotePeerId);
    if (existing) return existing;

    const polite = this.selfPeerId.localeCompare(remotePeerId) > 0;
    const pc = new RTCPeerConnection({
      iceServers: this.iceServers,
      bundlePolicy: 'max-bundle',
      rtcpMuxPolicy: 'require',
    });

    const managed: ManagedPeer = {
      pc,
      dataChannel: null,
      polite,
      makingOffer: false,
      ignoreOffer: false,
      status: 'connecting',
      relayedSenders: new Map(),
    };

    this.peers.set(remotePeerId, managed);
    this.callbacks.onPeerStatus(remotePeerId, 'connecting');
    this.syncLocalTracksToConnection(pc);

    if (!polite) {
      const dc = pc.createDataChannel('meshline-data', { ordered: true });
      this.attachDataChannel(remotePeerId, managed, dc);
    } else {
      pc.ondatachannel = (event) => {
        this.attachDataChannel(remotePeerId, managed, event.channel);
      };
    }

    pc.onnegotiationneeded = async () => {
      try {
        managed.makingOffer = true;
        await pc.setLocalDescription();
        if (pc.localDescription) {
          this.callbacks.onSignal(remotePeerId, {
            description: pc.localDescription.toJSON(),
          });
        }
      } catch {
        // Ignore negotiation race
      } finally {
        managed.makingOffer = false;
      }
    };

    pc.onicecandidate = ({ candidate }) => {
      if (candidate) {
        this.callbacks.onSignal(remotePeerId, {
          candidate: candidate.toJSON(),
        });
      }
    };

    pc.ontrack = (event) => {
      this.attachReceiverE2ee(event.receiver, event.track.kind as 'audio' | 'video');
      const [stream] = event.streams;
      if (!stream) return;

      const mappedOrigin = this.streamOriginManifest.get(stream.id) ?? remotePeerId;
      const isRelayed = mappedOrigin !== remotePeerId;
      this.incomingStreamsByOrigin.set(mappedOrigin, stream);
      this.callbacks.onRemoteStream(mappedOrigin, stream, isRelayed);

      // If we are an elected Super-Node, forward this newly arrived stream per our relay table
      if (this.activeRelayTable?.isSuperNode) {
        this.reconcileSuperNodeRelays();
      }
    };

    pc.onconnectionstatechange = () => {
      switch (pc.connectionState) {
        case 'connected':
          this.updateStatus(remotePeerId, managed, 'p2p-connected');
          break;
        case 'connecting':
        case 'new':
          this.updateStatus(remotePeerId, managed, 'connecting');
          break;
        case 'failed':
        case 'disconnected':
          this.updateStatus(remotePeerId, managed, 'signaling-only');
          break;
        default:
          break;
      }
    };

    return managed;
  }

  private attachDataChannel(
    remotePeerId: string,
    managed: ManagedPeer,
    channel: RTCDataChannel
  ): void {
    managed.dataChannel = channel;
    channel.onopen = () => {
      this.updateStatus(remotePeerId, managed, 'p2p-connected');
      this.sendStreamManifest(managed);
    };
    channel.onmessage = (event) => {
      if (typeof event.data !== 'string') return;
      const frame = decodeDataFrame(event.data);
      if (!frame) return;

      if (frame.type === 'stream-manifest') {
        const entries = frame.payload.streams as Record<string, string> | undefined;
        if (entries && typeof entries === 'object') {
          for (const [streamId, originId] of Object.entries(entries)) {
            if (typeof streamId === 'string' && typeof originId === 'string') {
              this.streamOriginManifest.set(streamId, originId);
            }
          }
        }
        return;
      }

      // If Super-Node receives a chat/reaction/whiteboard frame from a direct neighbor,
      // forward it to other neighbors with deduplication handled by frame.id on receivers
      this.callbacks.onDataFrame(remotePeerId, frame);
    };
  }

  private sendStreamManifest(managed: ManagedPeer): void {
    if (!managed.dataChannel || managed.dataChannel.readyState !== 'open') return;
    const streams: Record<string, string> = {};
    if (this.localStream) {
      streams[this.localStream.id] = this.selfPeerId;
    }
    for (const [originId, stream] of this.incomingStreamsByOrigin.entries()) {
      streams[stream.id] = originId;
    }
    if (Object.keys(streams).length === 0) return;

    try {
      managed.dataChannel.send(
        encodeDataFrame({
          type: 'stream-manifest',
          id: `mf_${Date.now()}`,
          senderId: this.selfPeerId,
          senderName: this.selfName,
          timestamp: Date.now(),
          payload: { streams },
        })
      );
    } catch {
      // Ignore transient send error
    }
  }

  /**
   * Executes real Super-Node track forwarding: adds incoming remote streams onto
   * target neighbor RTCPeerConnections and removes stale relayed senders cleanly
   * whenever topology changes or a Super-Node fails over.
   */
  private reconcileSuperNodeRelays(): void {
    const table = this.activeRelayTable;
    const desiredByTarget = new Map<string, Set<string>>();

    if (table?.isSuperNode) {
      for (const route of table.routes) {
        const sourceStream = this.incomingStreamsByOrigin.get(route.sourcePeerId);
        if (!sourceStream) continue;

        for (const targetPeerId of route.forwardToPeerIds) {
          const target = this.peers.get(targetPeerId);
          if (!target) continue;

          if (!desiredByTarget.has(targetPeerId)) {
            desiredByTarget.set(targetPeerId, new Set());
          }

          for (const track of sourceStream.getTracks()) {
            if (track.readyState !== 'live') continue;
            const key = `${route.sourcePeerId}:${track.kind}`;
            desiredByTarget.get(targetPeerId)!.add(key);

            if (!target.relayedSenders.has(key)) {
              try {
                const sender = target.pc.addTrack(track, sourceStream);
                target.relayedSenders.set(key, sender);
                this.attachSenderE2ee(sender, track.kind as 'audio' | 'video');
                if (track.kind === 'video') {
                  void applyVideoBitrateProfile(sender, '180p');
                }
                this.sendStreamManifest(target);
              } catch {
                // Track already attached
              }
            }
          }
        }
      }
    }

    // Prune any relayed senders no longer in the active forwarding table
    for (const [targetPeerId, target] of this.peers.entries()) {
      const keep = desiredByTarget.get(targetPeerId) ?? new Set<string>();
      for (const [key, sender] of Array.from(target.relayedSenders.entries())) {
        if (!keep.has(key)) {
          try {
            target.pc.removeTrack(sender);
          } catch {
            // Already removed
          }
          target.relayedSenders.delete(key);
        }
      }
    }
  }

  private syncLocalTracksToConnection(pc: RTCPeerConnection): void {
    if (!this.localStream) return;
    const senders = pc.getSenders();
    for (const track of this.localStream.getTracks()) {
      const existingSender = senders.find(
        (s) => s.track?.kind === track.kind && !this.isRelayedSender(pc, s)
      );
      if (existingSender) {
        void existingSender.replaceTrack(track);
        if (track.kind === 'video') {
          void applyVideoBitrateProfile(existingSender, this.activeVideoLayer);
        }
      } else {
        const sender = pc.addTrack(track, this.localStream);
        this.attachSenderE2ee(sender, track.kind as 'audio' | 'video');
        if (track.kind === 'video') {
          void applyVideoBitrateProfile(sender, this.activeVideoLayer);
        }
      }
    }
  }

  private isRelayedSender(pc: RTCPeerConnection, sender: RTCRtpSender): boolean {
    for (const entry of this.peers.values()) {
      if (entry.pc === pc) {
        for (const relayed of entry.relayedSenders.values()) {
          if (relayed === sender) return true;
        }
      }
    }
    return false;
  }

  private attachSenderE2ee(sender: RTCRtpSender, kind: 'audio' | 'video'): void {
    if (!this.e2eeEnabled || !this.e2eeWorker) return;
    const TransformCtor = (window as unknown as { RTCRtpScriptTransform?: RtpScriptTransformCtor })
      .RTCRtpScriptTransform;
    if (!TransformCtor) return;
    try {
      const s = sender as unknown as { transform?: unknown };
      if (!s.transform) {
        s.transform = new TransformCtor(this.e2eeWorker, { operation: 'encrypt', kind });
      }
    } catch {
      // Browser rejected transform attachment
    }
  }

  private attachReceiverE2ee(receiver: RTCRtpReceiver, kind: 'audio' | 'video'): void {
    if (!this.e2eeEnabled || !this.e2eeWorker) return;
    const TransformCtor = (window as unknown as { RTCRtpScriptTransform?: RtpScriptTransformCtor })
      .RTCRtpScriptTransform;
    if (!TransformCtor) return;
    try {
      const r = receiver as unknown as { transform?: unknown };
      if (!r.transform) {
        r.transform = new TransformCtor(this.e2eeWorker, { operation: 'decrypt', kind });
      }
    } catch {
      // Browser rejected transform attachment
    }
  }

  private updateStatus(
    peerId: string,
    managed: ManagedPeer,
    next: PeerConnectionStatus
  ): void {
    if (managed.status === next) return;
    managed.status = next;
    this.callbacks.onPeerStatus(peerId, next);
  }

  private ensureStatsLoop(): void {
    if (this.statsTimer || !this.callbacks.onStatsUpdate) return;
    this.statsTimer = setInterval(async () => {
      if (this.peers.size === 0) return;
      const rtts: number[] = [];
      let totalKbps = 0;

      for (const entry of this.peers.values()) {
        if (entry.pc.connectionState !== 'connected') continue;
        try {
          const report = await entry.pc.getStats();
          report.forEach((stat) => {
            if (stat.type === 'candidate-pair' && stat.state === 'succeeded') {
              if (typeof stat.currentRoundTripTime === 'number') {
                rtts.push(Math.round(stat.currentRoundTripTime * 1000));
              }
              if (typeof stat.availableOutgoingBitrate === 'number') {
                totalKbps = Math.max(totalKbps, Math.round(stat.availableOutgoingBitrate / 1000));
              }
            }
          });
        } catch {
          // Skip closed connection stats
        }
      }

      if (rtts.length > 0 && this.callbacks.onStatsUpdate) {
        const avgRtt = Math.round(rtts.reduce((a, b) => a + b, 0) / rtts.length);
        this.callbacks.onStatsUpdate(avgRtt, totalKbps || 4500);
      }
    }, 5000);
  }
}
