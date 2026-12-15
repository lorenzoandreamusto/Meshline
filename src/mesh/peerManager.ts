import { applyVideoBitrateProfile } from './bitrateControl';
import { decodeDataFrame, encodeDataFrame, type DataChannelFrame } from './protocol';
import type { RelayForwardingTable } from './relayRouter';
import type { PeerConnectionStatus, VideoLayer } from './types';

export interface SignalPayload {
  description?: RTCSessionDescriptionInit;
  candidate?: RTCIceCandidateInit;
  streamManifest?: Record<string, string>;
}

export interface PeerManagerCallbacks {
  onSignal: (targetPeerId: string, payload: SignalPayload) => void;
  onRemoteStream: (originPeerId: string, stream: MediaStream, relayed: boolean) => void;
  onRemoteStreamRemoved?: (originPeerId: string) => void;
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
  pendingCandidates: RTCIceCandidateInit[];
  /** Tracks forwarded by this peer as a Super-Node: key = `${originPeerId}:${trackKind}` */
  relayedSenders: Map<string, RTCRtpSender>;
  /** Streams received over this connection: key = stream.id */
  receivedStreams: Map<string, { stream: MediaStream; attributedOrigin: string }>;
}

const DEFAULT_STUN_SERVERS: RTCIceServer[] = [
  { urls: ['stun:stun.cloudflare.com:3478'] },
  { urls: ['stun:stun.l.google.com:19302'] },
];

const DC_HIGH_WATER_BYTES = 256 * 1024;
const DC_LOW_WATER_BYTES = 64 * 1024;
const MAX_SEEN_FRAME_IDS = 2000;
const STATS_POLL_INTERVAL_MS = 15_000;

type RtpScriptTransformCtor = new (
  worker: Worker,
  options?: Record<string, unknown>
) => unknown;

/**
 * Full-featured Hybrid Mesh WebRTC PeerManager:
 * - Public STUN-only ICE (no TURN relay) with ICE candidate queuing
 * - Deterministic Super-Node media track forwarding + StreamManifest sync (signaling + DC)
 * - Loop-free Super-Node DataChannel frame forwarding with frame.id deduplication
 * - Per-sender AES-GCM-256 E2EE via RTCRtpScriptTransform Web Worker
 * - Dynamic adaptive bitrate enforcement (720p / 360p / 180p)
 * - DataChannel bufferedAmount backpressure for reliable chunked file transfer
 */
export class PeerManager {
  private readonly selfPeerId: string;
  private readonly selfName: string;
  private readonly callbacks: PeerManagerCallbacks;
  private readonly peers = new Map<string, ManagedPeer>();
  private readonly incomingStreamsByOrigin = new Map<string, MediaStream>();
  /** Maps remote MediaStream.id -> true originPeerId */
  private readonly streamOriginManifest = new Map<string, string>();
  private readonly seenFrameIds = new Set<string>();

  private iceServers: RTCIceServer[] = DEFAULT_STUN_SERVERS;
  private localStream: MediaStream | null = null;
  private activeVideoLayer: VideoLayer = '720p';
  private activeRelayTable: RelayForwardingTable | null = null;
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private lastReportedRttMs: number | null = null;
  private lastReportedUplinkKbps: number | null = null;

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
        selfPeerId: this.selfPeerId,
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
    for (const [peerId, entry] of this.peers.entries()) {
      this.sendStreamManifestOverSignaling(peerId);
      this.syncLocalTracksToConnection(entry.pc);
      this.sendStreamManifest(entry);
    }
  }

  setTargetVideoLayer(layer: VideoLayer): void {
    if (this.activeVideoLayer === layer) return;
    this.activeVideoLayer = layer;
    for (const entry of this.peers.values()) {
      for (const sender of entry.pc.getSenders()) {
        if (sender.track?.kind === 'video' && !this.isRelayedSender(entry.pc, sender)) {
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
        this.removePeer(existingId, false);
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

    if (payload.streamManifest && typeof payload.streamManifest === 'object') {
      this.applyStreamManifest(fromPeerId, payload.streamManifest);
    }

    if (!payload.description && !payload.candidate) return;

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
        await this.flushPendingCandidates(managed);

        if (payload.description.type === 'offer') {
          await pc.setLocalDescription();
          if (pc.localDescription) {
            this.callbacks.onSignal(fromPeerId, {
              description: pc.localDescription.toJSON(),
            });
          }
        }
      } else if (payload.candidate) {
        if (managed.ignoreOffer) return;
        if (!pc.remoteDescription) {
          managed.pendingCandidates.push(payload.candidate);
          return;
        }
        try {
          await pc.addIceCandidate(payload.candidate);
        } catch {
          // Ignore stale candidate after rollback
        }
      }
    } catch {
      this.updateStatus(fromPeerId, managed, 'signaling-only');
    }
  }

  broadcastDataFrame<T extends Record<string, unknown>>(frame: DataChannelFrame<T>): number {
    this.rememberFrameId(frame.id);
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

  /**
   * Sends a DataChannel frame to all open peers while honoring SCTP send-buffer
   * backpressure so multi-megabyte chunked file transfers never drop chunks.
   */
  async broadcastDataFrameWithBackpressure<T extends Record<string, unknown>>(
    frame: DataChannelFrame<T>
  ): Promise<number> {
    this.rememberFrameId(frame.id);
    const encoded = encodeDataFrame(frame);
    let sentCount = 0;

    for (const entry of this.peers.values()) {
      const dc = entry.dataChannel;
      if (!dc || dc.readyState !== 'open') continue;

      if (dc.bufferedAmount > DC_HIGH_WATER_BYTES) {
        await this.waitForBufferedAmountLow(dc);
      }
      if (dc.readyState !== 'open') continue;

      try {
        dc.send(encoded);
        sentCount++;
      } catch {
        // Channel closed mid-transfer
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

  removePeer(peerId: string, reconcile = true): void {
    const entry = this.peers.get(peerId);
    if (entry) {
      // Remove any streams (direct or relayed) that arrived over this closed connection
      for (const [streamId, info] of entry.receivedStreams.entries()) {
        this.streamOriginManifest.delete(streamId);
        if (this.incomingStreamsByOrigin.get(info.attributedOrigin) === info.stream) {
          this.incomingStreamsByOrigin.delete(info.attributedOrigin);
          this.callbacks.onRemoteStreamRemoved?.(info.attributedOrigin);
        }
      }
      entry.receivedStreams.clear();

      try {
        entry.dataChannel?.close();
        entry.pc.close();
      } catch {
        // Already closed
      }
      this.peers.delete(peerId);
    }

    if (this.incomingStreamsByOrigin.has(peerId)) {
      this.incomingStreamsByOrigin.delete(peerId);
      this.callbacks.onRemoteStreamRemoved?.(peerId);
    }

    if (reconcile) {
      this.reconcileSuperNodeRelays();
    }
  }

  destroy(): void {
    if (this.statsTimer) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    for (const peerId of Array.from(this.peers.keys())) {
      this.removePeer(peerId, false);
    }
    this.e2eeWorker?.terminate();
    this.e2eeWorker = null;
    this.incomingStreamsByOrigin.clear();
    this.streamOriginManifest.clear();
    this.seenFrameIds.clear();
  }

  private ensurePeer(remotePeerId: string): ManagedPeer {
    const existing = this.peers.get(remotePeerId);
    if (existing) return existing;

    // Deterministic ASCII comparison so both browsers always agree on polite/impolite roles
    const polite = this.selfPeerId > remotePeerId;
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
      pendingCandidates: [],
      relayedSenders: new Map(),
      receivedStreams: new Map(),
    };

    this.peers.set(remotePeerId, managed);
    this.callbacks.onPeerStatus(remotePeerId, 'connecting');
    this.sendStreamManifestOverSignaling(remotePeerId);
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
        this.preferVp8ForE2ee(pc);
        await pc.setLocalDescription();
        if (pc.localDescription) {
          this.callbacks.onSignal(remotePeerId, {
            description: pc.localDescription.toJSON(),
            streamManifest: this.buildStreamManifest(),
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
      this.attachReceiverE2ee(event.receiver, event.track.kind as 'audio' | 'video', remotePeerId);
      const [stream] = event.streams;
      if (!stream) return;

      const mappedOrigin = this.streamOriginManifest.get(stream.id) ?? remotePeerId;
      const isRelayed = mappedOrigin !== remotePeerId;
      managed.receivedStreams.set(stream.id, { stream, attributedOrigin: mappedOrigin });
      this.incomingStreamsByOrigin.set(mappedOrigin, stream);
      this.callbacks.onRemoteStream(mappedOrigin, stream, isRelayed);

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

  private async flushPendingCandidates(managed: ManagedPeer): Promise<void> {
    if (managed.pendingCandidates.length === 0) return;
    const queued = managed.pendingCandidates.splice(0, managed.pendingCandidates.length);
    for (const candidate of queued) {
      try {
        await managed.pc.addIceCandidate(candidate);
      } catch {
        // Skip invalid/stale candidate
      }
    }
  }

  private attachDataChannel(
    remotePeerId: string,
    managed: ManagedPeer,
    channel: RTCDataChannel
  ): void {
    managed.dataChannel = channel;
    try {
      channel.bufferedAmountLowThreshold = DC_LOW_WATER_BYTES;
    } catch {
      // Ignore if unsupported
    }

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
          this.applyStreamManifest(remotePeerId, entries);
        }
        return;
      }

      // Deduplicate frames across multi-hop Super-Node relays
      if (this.seenFrameIds.has(frame.id)) return;
      this.rememberFrameId(frame.id);

      // If Super-Node, forward DataChannel frames loop-free to other direct neighbors
      if (this.activeRelayTable?.isSuperNode) {
        this.forwardDataFrameToNeighbors(remotePeerId, event.data);
      }

      this.callbacks.onDataFrame(frame.senderId || remotePeerId, frame);
    };
  }

  private forwardDataFrameToNeighbors(excludePeerId: string, encodedFrame: string): void {
    for (const [peerId, entry] of this.peers.entries()) {
      if (peerId === excludePeerId) continue;
      if (entry.dataChannel && entry.dataChannel.readyState === 'open') {
        try {
          entry.dataChannel.send(encodedFrame);
        } catch {
          // Ignore transient send error
        }
      }
    }
  }

  private rememberFrameId(id: string): void {
    this.seenFrameIds.add(id);
    if (this.seenFrameIds.size > MAX_SEEN_FRAME_IDS) {
      const oldest = this.seenFrameIds.values().next().value;
      if (typeof oldest === 'string') {
        this.seenFrameIds.delete(oldest);
      }
    }
  }

  private applyStreamManifest(
    remotePeerId: string,
    entries: Record<string, string>
  ): void {
    let remappedAny = false;
    const managed = this.peers.get(remotePeerId);

    for (const [streamId, originId] of Object.entries(entries)) {
      if (typeof streamId !== 'string' || typeof originId !== 'string') continue;
      this.streamOriginManifest.set(streamId, originId);

      // Retroactively fix attribution if ontrack fired before stream-manifest arrived
      const received = managed?.receivedStreams.get(streamId);
      if (received && received.attributedOrigin !== originId) {
        const previousOrigin = received.attributedOrigin;
        received.attributedOrigin = originId;

        if (this.incomingStreamsByOrigin.get(previousOrigin) === received.stream) {
          this.incomingStreamsByOrigin.delete(previousOrigin);
          this.callbacks.onRemoteStreamRemoved?.(previousOrigin);
        }

        const isRelayed = originId !== remotePeerId;
        this.incomingStreamsByOrigin.set(originId, received.stream);
        this.callbacks.onRemoteStream(originId, received.stream, isRelayed);
        remappedAny = true;
      }
    }

    if (remappedAny && this.activeRelayTable?.isSuperNode) {
      this.reconcileSuperNodeRelays();
    }
  }

  private buildStreamManifest(): Record<string, string> {
    const streams: Record<string, string> = {};
    if (this.localStream) {
      streams[this.localStream.id] = this.selfPeerId;
    }
    for (const [originId, stream] of this.incomingStreamsByOrigin.entries()) {
      streams[stream.id] = originId;
    }
    return streams;
  }

  private sendStreamManifestOverSignaling(targetPeerId: string): void {
    const manifest = this.buildStreamManifest();
    if (Object.keys(manifest).length === 0) return;
    this.callbacks.onSignal(targetPeerId, { streamManifest: manifest });
  }

  private sendStreamManifest(managed: ManagedPeer): void {
    if (!managed.dataChannel || managed.dataChannel.readyState !== 'open') return;
    const streams = this.buildStreamManifest();
    if (Object.keys(streams).length === 0) return;

    try {
      managed.dataChannel.send(
        encodeDataFrame({
          type: 'stream-manifest',
          id: `mf_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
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
   * Executes Super-Node track forwarding: announces the streamManifest before
   * adding relayed tracks onto target RTCPeerConnections, and prunes stale
   * relayed senders cleanly on failover.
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

          let addedAny = false;
          for (const track of sourceStream.getTracks()) {
            if (track.readyState !== 'live') continue;
            const key = `${route.sourcePeerId}:${track.kind}`;
            desiredByTarget.get(targetPeerId)!.add(key);

            if (!target.relayedSenders.has(key)) {
              if (!addedAny) {
                // Announce streamId -> originPeerId before addTrack triggers SDP negotiation
                this.sendStreamManifestOverSignaling(targetPeerId);
                this.sendStreamManifest(target);
                addedAny = true;
              }
              try {
                const sender = target.pc.addTrack(track, sourceStream);
                target.relayedSenders.set(key, sender);
                this.attachSenderE2ee(sender, track.kind as 'audio' | 'video');
                if (track.kind === 'video') {
                  void applyVideoBitrateProfile(sender, '180p');
                }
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
    const senders = pc.getSenders();
    const desiredTracks = this.localStream ? this.localStream.getTracks() : [];
    const desiredKinds = new Set(desiredTracks.map((t) => t.kind));

    // Remove local non-relayed senders whose track kind was removed (e.g., stopped screen share in avatar mode)
    for (const sender of senders) {
      if (this.isRelayedSender(pc, sender)) continue;
      if (sender.track && !desiredKinds.has(sender.track.kind)) {
        try {
          pc.removeTrack(sender);
        } catch {
          void sender.replaceTrack(null).catch(() => {});
        }
      }
    }

    if (!this.localStream) return;
    for (const track of desiredTracks) {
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

  private preferVp8ForE2ee(pc: RTCPeerConnection): void {
    if (!this.e2eeEnabled) return;
    if (typeof RTCRtpReceiver === 'undefined' || typeof RTCRtpReceiver.getCapabilities !== 'function') {
      return;
    }
    try {
      const caps = RTCRtpReceiver.getCapabilities('video');
      if (!caps?.codecs?.length) return;
      const vp8 = caps.codecs.filter((c) => c.mimeType.toLowerCase() === 'video/vp8');
      if (vp8.length === 0) return;
      const others = caps.codecs.filter((c) => c.mimeType.toLowerCase() !== 'video/vp8');
      const ordered = [...vp8, ...others];
      for (const transceiver of pc.getTransceivers()) {
        if (
          transceiver.sender.track?.kind === 'video' &&
          typeof transceiver.setCodecPreferences === 'function'
        ) {
          transceiver.setCodecPreferences(ordered);
        }
      }
    } catch {
      // Codec preference unsupported in this browser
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
        s.transform = new TransformCtor(this.e2eeWorker, {
          operation: 'encrypt',
          kind,
          peerId: this.selfPeerId,
        });
      }
    } catch {
      // Browser rejected transform attachment
    }
  }

  private attachReceiverE2ee(
    receiver: RTCRtpReceiver,
    kind: 'audio' | 'video',
    remotePeerId: string
  ): void {
    if (!this.e2eeEnabled || !this.e2eeWorker) return;
    const TransformCtor = (window as unknown as { RTCRtpScriptTransform?: RtpScriptTransformCtor })
      .RTCRtpScriptTransform;
    if (!TransformCtor) return;
    try {
      const r = receiver as unknown as { transform?: unknown };
      if (!r.transform) {
        r.transform = new TransformCtor(this.e2eeWorker, {
          operation: 'decrypt',
          kind,
          peerId: remotePeerId,
        });
      }
    } catch {
      // Browser rejected transform attachment
    }
  }

  private waitForBufferedAmountLow(dc: RTCDataChannel): Promise<void> {
    return new Promise((resolve) => {
      if (dc.readyState !== 'open' || dc.bufferedAmount <= DC_LOW_WATER_BYTES) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        cleanup();
        resolve();
      }, 2000);

      const onLow = () => {
        cleanup();
        resolve();
      };
      const onClose = () => {
        cleanup();
        resolve();
      };
      const cleanup = () => {
        clearTimeout(timer);
        dc.removeEventListener('bufferedamountlow', onLow);
        dc.removeEventListener('close', onClose);
      };

      dc.addEventListener('bufferedamountlow', onLow, { once: true });
      dc.addEventListener('close', onClose, { once: true });
    });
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
        const avgRtt = Math.max(1, Math.round(rtts.reduce((a, b) => a + b, 0) / rtts.length));
        const uplink = totalKbps || 4500;

        // Only emit stats updates on meaningful deltas so signaling stays quiet and DOs can hibernate
        const rttDelta =
          this.lastReportedRttMs === null ? Infinity : Math.abs(avgRtt - this.lastReportedRttMs);
        const uplinkRatio =
          this.lastReportedUplinkKbps === null
            ? Infinity
            : Math.abs(uplink - this.lastReportedUplinkKbps) /
              Math.max(1, this.lastReportedUplinkKbps);

        if (rttDelta >= 15 || uplinkRatio >= 0.2) {
          this.lastReportedRttMs = avgRtt;
          this.lastReportedUplinkKbps = uplink;
          this.callbacks.onStatsUpdate(avgRtt, uplink);
        }
      }
    }, STATS_POLL_INTERVAL_MS);
  }
}
