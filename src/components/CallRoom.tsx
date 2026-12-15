import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Mic,
  MicOff,
  Video,
  VideoOff,
  MonitorUp,
  Hand,
  MessageSquare,
  Users,
  Copy,
  Check,
  PhoneOff,
  Lock,
  Unlock,
  Send,
  Paperclip,
  Download,
  LayoutGrid,
  Maximize2,
  X,
  CircleDot,
  Square,
  PenTool,
  ShieldCheck,
  Smile,
  ChevronLeft,
  ChevronRight,
} from 'lucide-react';
import { MeshEngineBridge, type EngineRuntimeKind } from '../mesh/engineBridge';
import { PeerManager, type SignalPayload } from '../mesh/peerManager';
import {
  MAX_SHARED_FILE_BYTES,
  formatBytes,
  reassembleBase64Chunks,
  sanitizeFileName,
  splitBase64Chunks,
  type DataChannelFrame,
} from '../mesh/protocol';
import { ReconnectingSignalingSocket } from '../mesh/reconnectingSocket';
import { LocalCallRecorder, type RecordingResult } from '../mesh/recorder';
import { computeRelayForwardingTable, type RelayForwardingTable } from '../mesh/relayRouter';
import { buildRoomPath, generatePeerId } from '../mesh/roomUrl';
import type {
  ChatMessage,
  MeshPlan,
  PeerConnectionStatus,
  PeerMetrics,
  SharedFileItem,
} from '../mesh/types';
import { VoiceActivityMonitor } from '../mesh/vad';
import { PreCallLobby, type PreCallSettings } from './PreCallLobby';
import { WhiteboardPanel, type WhiteboardStroke } from './WhiteboardPanel';

interface CallRoomProps {
  roomId: string;
  fragmentKey: string | null;
  displayName: string;
  onDisplayNameChange: (name: string) => void;
  skipLobby?: boolean;
  onLeave: () => void;
}

type DrawerTab = 'chat' | 'whiteboard' | 'participants';
type LayoutMode = 'grid' | 'spotlight';

interface IncomingFileBuffer {
  meta: SharedFileItem;
  chunks: Map<number, string>;
}

interface FloatingReaction {
  id: string;
  senderName: string;
  label: string;
}

const REACTION_OPTIONS = ['Agree', 'Clap', 'Thanks', 'Question'];
const TILES_PER_PAGE = 9;

type AdmissionState =
  | 'admitted'
  | 'waiting'
  | 'denied'
  | 'locked'
  | 'full'
  | 'conflict'
  | 'replaced';

function isValidWhiteboardStroke(raw: unknown): raw is WhiteboardStroke {
  if (!raw || typeof raw !== 'object') return false;
  const s = raw as Record<string, unknown>;
  const inUnit = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
  return (
    inUnit(s.x0) &&
    inUnit(s.y0) &&
    inUnit(s.x1) &&
    inUnit(s.y1) &&
    typeof s.color === 'string' &&
    s.color.length > 0 &&
    s.color.length <= 32 &&
    typeof s.width === 'number' &&
    Number.isFinite(s.width) &&
    s.width > 0 &&
    s.width <= 32
  );
}

const VideoSurface: React.FC<{
  stream: MediaStream | null;
  mirrored?: boolean;
}> = ({ stream, mirrored = false }) => {
  const ref = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.srcObject = stream;
  }, [stream]);

  return (
    <video
      ref={ref}
      autoPlay
      playsInline
      muted
      className={`h-full w-full object-cover ${mirrored ? '-scale-x-100' : ''}`}
    />
  );
};

/**
 * Dedicated audio element mounted for every remote stream so remote audio plays
 * reliably even when a participant turns off video, enters Spotlight, or moves
 * onto another grid page.
 */
const AudioSurface: React.FC<{
  stream: MediaStream;
  outputDeviceId?: string;
}> = ({ stream, outputDeviceId }) => {
  const ref = useRef<HTMLAudioElement | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.srcObject = stream;
    if (outputDeviceId) {
      const sinkEl = el as HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> };
      if (typeof sinkEl.setSinkId === 'function') {
        void sinkEl.setSinkId(outputDeviceId).catch(() => {});
      }
    }
    void el.play().catch(() => {});
  }, [stream, outputDeviceId]);

  return <audio ref={ref} autoPlay playsInline className="hidden" />;
};

export const CallRoom: React.FC<CallRoomProps> = ({
  roomId,
  fragmentKey,
  displayName,
  onDisplayNameChange,
  skipLobby = false,
  onLeave,
}) => {
  const [inLobby, setInLobby] = useState(!skipLobby);
  const [joinedSettings, setJoinedSettings] = useState<PreCallSettings | null>(
    skipLobby
      ? {
          displayName: displayName.trim() || 'Host',
          audioEnabled: true,
          videoEnabled: false,
          audioDeviceId: '',
          videoDeviceId: '',
          outputDeviceId: '',
          stream: null,
        }
      : null
  );

  if (inLobby || !joinedSettings) {
    return (
      <PreCallLobby
        roomId={roomId}
        fragmentKey={fragmentKey}
        initialDisplayName={displayName}
        onDisplayNameChange={onDisplayNameChange}
        onBack={onLeave}
        onJoinCall={(settings) => {
          setJoinedSettings(settings);
          setInLobby(false);
        }}
      />
    );
  }

  return (
    <ActiveCallSession
      roomId={roomId}
      fragmentKey={fragmentKey}
      settings={joinedSettings}
      onLeave={onLeave}
    />
  );
};

const ActiveCallSession: React.FC<{
  roomId: string;
  fragmentKey: string | null;
  settings: PreCallSettings;
  onLeave: () => void;
}> = ({ roomId, fragmentKey, settings, onLeave }) => {
  const selfPeerId = useMemo(() => generatePeerId(), []);
  const cleanName = settings.displayName.trim() || 'Participant';

  const [signalingState, setSignalingState] = useState<
    'connecting' | 'connected' | 'reconnecting' | 'closed'
  >('connecting');
  const [admissionState, setAdmissionState] = useState<AdmissionState>('admitted');
  const [engineKind, setEngineKind] = useState<EngineRuntimeKind>('ts-worker');
  const [roomLocked, setRoomLocked] = useState(false);
  const [waitingRoomEnabled, setWaitingRoomEnabled] = useState(false);
  const [waitingPeers, setWaitingPeers] = useState<PeerMetrics[]>([]);
  const [e2eeActive, setE2eeActive] = useState(false);
  const [e2eeEpoch, setE2eeEpoch] = useState(1);

  const [peers, setPeers] = useState<PeerMetrics[]>([
    {
      peerId: selfPeerId,
      name: cleanName,
      uplinkKbps: 5200,
      rttMs: 18,
      packetLoss: 0.001,
      joinedAt: Date.now(),
      isHost: true,
      screenSharing: false,
      audioEnabled: settings.audioEnabled,
      videoEnabled: settings.videoEnabled,
      handRaised: false,
    },
  ]);

  const [meshPlan, setMeshPlan] = useState<MeshPlan>(() => {
    const bridge = new MeshEngineBridge();
    return bridge.computeSync([
      {
        peerId: selfPeerId,
        name: cleanName,
        uplinkKbps: 5200,
        rttMs: 18,
        packetLoss: 0.001,
        joinedAt: Date.now(),
        isHost: true,
        screenSharing: false,
      },
    ]).plan;
  });

  const [relayTable, setRelayTable] = useState<RelayForwardingTable>(() =>
    computeRelayForwardingTable(meshPlan, selfPeerId)
  );

  const [peerStatuses, setPeerStatuses] = useState<Record<string, PeerConnectionStatus>>({
    [selfPeerId]: 'local',
  });
  const [remoteStreams, setRemoteStreams] = useState<Record<string, MediaStream>>({});
  const [relayedOrigins, setRelayedOrigins] = useState<Record<string, boolean>>({});
  const [localStream, setLocalStream] = useState<MediaStream | null>(settings.stream);
  const [activeSpeakerId, setActiveSpeakerId] = useState<string | null>(null);
  const [mediaNotice, setMediaNotice] = useState<string | null>(
    settings.stream
      ? null
      : 'Camera or microphone unavailable. Joined in avatar mode with full P2P chat, whiteboard, files, and mesh signaling.'
  );

  const [audioEnabled, setAudioEnabled] = useState(settings.audioEnabled);
  const [videoEnabled, setVideoEnabled] = useState(settings.videoEnabled);
  const [screenSharing, setScreenSharing] = useState(false);
  const [handRaised, setHandRaised] = useState(false);
  const [layoutMode, setLayoutMode] = useState<LayoutMode>('grid');
  const [spotlightPeerId, setSpotlightPeerId] = useState<string>(selfPeerId);
  const [gridPage, setGridPage] = useState(0);

  const [drawerOpen, setDrawerOpen] = useState<boolean>(true);
  const [drawerTab, setDrawerTab] = useState<DrawerTab>('chat');
  const [chatInput, setChatInput] = useState('');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [sharedFiles, setSharedFiles] = useState<SharedFileItem[]>([]);
  const [strokes, setStrokes] = useState<WhiteboardStroke[]>([]);
  const [reactions, setReactions] = useState<FloatingReaction[]>([]);
  const [showReactionPicker, setShowReactionPicker] = useState(false);

  const [isRecording, setIsRecording] = useState(false);
  const [lastRecording, setLastRecording] = useState<RecordingResult | null>(null);
  const [copiedLink, setCopiedLink] = useState(false);
  const [actionBanner, setActionBanner] = useState<string | null>(null);

  const socketRef = useRef<ReconnectingSignalingSocket | null>(null);
  const hostTokenRef = useRef<string | null>(null);
  const engineRef = useRef<MeshEngineBridge>(new MeshEngineBridge());
  const peerManagerRef = useRef<PeerManager | null>(null);
  const vadRef = useRef<VoiceActivityMonitor | null>(null);
  const recorderRef = useRef<LocalCallRecorder>(new LocalCallRecorder());
  const localStreamRef = useRef<MediaStream | null>(settings.stream);
  const remoteStreamsRef = useRef<Record<string, MediaStream>>({});
  const cameraTrackRef = useRef<MediaStreamTrack | null>(
    settings.stream?.getVideoTracks()[0] ?? null
  );
  const screenTrackRef = useRef<MediaStreamTrack | null>(null);
  const fileBuffersRef = useRef<Map<string, IncomingFileBuffer>>(new Map());
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const seenMsgIdsRef = useRef<Set<string>>(new Set());
  const seenReactionIdsRef = useRef<Set<string>>(new Set());
  const seenStrokeIdsRef = useRef<Set<string>>(new Set());
  const wbFallbackQueueRef = useRef<WhiteboardStroke[]>([]);
  const wbFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const bannerTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const objectUrlsRef = useRef<Set<string>>(new Set());

  const selfPeer = useMemo(
    () => peers.find((p) => p.peerId === selfPeerId) ?? peers[0],
    [peers, selfPeerId]
  );

  const trackObjectUrl = useCallback((url: string) => {
    objectUrlsRef.current.add(url);
  }, []);

  const revokeObjectUrl = useCallback((url: string | undefined) => {
    if (!url) return;
    if (objectUrlsRef.current.delete(url)) {
      URL.revokeObjectURL(url);
    }
  }, []);

  const showBanner = useCallback((message: string, durationMs = 3500) => {
    if (bannerTimerRef.current) {
      clearTimeout(bannerTimerRef.current);
      bannerTimerRef.current = null;
    }
    setActionBanner(message);
    if (durationMs > 0) {
      bannerTimerRef.current = setTimeout(() => {
        bannerTimerRef.current = null;
        setActionBanner(null);
      }, durationMs);
    }
  }, []);

  const sendWs = useCallback((payload: Record<string, unknown>) => {
    socketRef.current?.send(payload);
  }, []);

  const syncLocalPeerState = useCallback(
    (patch: Partial<PeerMetrics>) => {
      setPeers((prev) =>
        prev.map((p) => (p.peerId === selfPeerId ? { ...p, ...patch } : p))
      );
      sendWs({ type: 'peer-state', payload: patch });
    },
    [selfPeerId, sendWs]
  );

  const appendChatMessage = useCallback((msg: ChatMessage) => {
    if (seenMsgIdsRef.current.has(msg.id)) return;
    seenMsgIdsRef.current.add(msg.id);
    setMessages((prev) => [...prev, msg]);
  }, []);

  const appendWhiteboardStrokes = useCallback((incoming: unknown[]) => {
    const accepted: WhiteboardStroke[] = [];
    for (const raw of incoming) {
      if (!isValidWhiteboardStroke(raw)) continue;
      if (raw.id) {
        if (seenStrokeIdsRef.current.has(raw.id)) continue;
        seenStrokeIdsRef.current.add(raw.id);
        if (seenStrokeIdsRef.current.size > 4000) {
          const oldest = seenStrokeIdsRef.current.values().next().value;
          if (oldest) seenStrokeIdsRef.current.delete(oldest);
        }
      }
      accepted.push({
        id: raw.id,
        x0: raw.x0,
        y0: raw.y0,
        x1: raw.x1,
        y1: raw.y1,
        color: raw.color,
        width: raw.width,
      });
    }
    if (accepted.length > 0) {
      setStrokes((prev) => [...prev.slice(-(1200 - accepted.length)), ...accepted]);
    }
  }, []);

  const flushWhiteboardFallback = useCallback(() => {
    if (wbFallbackTimerRef.current) {
      clearTimeout(wbFallbackTimerRef.current);
      wbFallbackTimerRef.current = null;
    }
    if (wbFallbackQueueRef.current.length === 0) return;
    const queued = wbFallbackQueueRef.current.splice(0, wbFallbackQueueRef.current.length);
    for (let i = 0; i < queued.length; i += 40) {
      const batch = queued.slice(i, i + 40);
      sendWs({
        type: 'whiteboard-fallback',
        payload: { kind: 'stroke-batch', strokes: batch },
      });
    }
  }, [sendWs]);

  const pushReaction = useCallback((senderName: string, label: string, reactionId?: string) => {
    if (reactionId) {
      if (seenReactionIdsRef.current.has(reactionId)) return;
      seenReactionIdsRef.current.add(reactionId);
      if (seenReactionIdsRef.current.size > 500) {
        const oldest = seenReactionIdsRef.current.values().next().value;
        if (oldest) seenReactionIdsRef.current.delete(oldest);
      }
    }
    const id = reactionId || `rx_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    setReactions((prev) => [...prev.slice(-4), { id, senderName, label }]);
    setTimeout(() => {
      setReactions((prev) => prev.filter((r) => r.id !== id));
    }, 3600);
  }, []);

  const handleIncomingDataFrame = useCallback(
    (fromPeerId: string, frame: DataChannelFrame) => {
      if (frame.type === 'chat') {
        const text = typeof frame.payload.text === 'string' ? frame.payload.text.trim() : '';
        if (!text) return;
        appendChatMessage({
          id: frame.id,
          senderId: fromPeerId,
          senderName: frame.senderName,
          text,
          sentAt: frame.timestamp,
          transport: 'p2p-datachannel',
        });
        return;
      }

      if (frame.type === 'reaction') {
        const label = typeof frame.payload.label === 'string' ? frame.payload.label : '';
        if (label) pushReaction(frame.senderName, label, frame.id);
        return;
      }

      if (frame.type === 'active-speaker') {
        const speaker = typeof frame.payload.peerId === 'string' ? frame.payload.peerId : null;
        if (speaker) setActiveSpeakerId(speaker);
        return;
      }

      if (frame.type === 'whiteboard-stroke') {
        appendWhiteboardStrokes([frame.payload]);
        return;
      }

      if (frame.type === 'whiteboard-stroke-batch') {
        if (Array.isArray(frame.payload.strokes)) {
          appendWhiteboardStrokes(frame.payload.strokes);
        }
        return;
      }

      if (frame.type === 'whiteboard-clear') {
        seenStrokeIdsRef.current.clear();
        setStrokes([]);
        return;
      }

      if (frame.type === 'file-meta') {
        const transferId = String(frame.payload.transferId ?? '');
        if (!transferId) return;
        const meta: SharedFileItem = {
          transferId,
          senderId: fromPeerId,
          senderName: frame.senderName,
          fileName: sanitizeFileName(String(frame.payload.fileName ?? 'file')),
          mimeType: String(frame.payload.mimeType ?? 'application/octet-stream'),
          sizeBytes: Number(frame.payload.sizeBytes ?? 0),
          receivedChunks: 0,
          totalChunks: Math.max(1, Number(frame.payload.totalChunks ?? 1)),
          complete: false,
          sentAt: frame.timestamp,
        };
        fileBuffersRef.current.set(transferId, { meta, chunks: new Map() });
        setSharedFiles((prev) => [meta, ...prev.filter((f) => f.transferId !== transferId)]);
        return;
      }

      if (frame.type === 'file-chunk') {
        const transferId = String(frame.payload.transferId ?? '');
        const idx = Number(frame.payload.index ?? -1);
        const dataBase64 = String(frame.payload.dataBase64 ?? '');
        const buffer = fileBuffersRef.current.get(transferId);
        if (!buffer || idx < 0) return;

        buffer.chunks.set(idx, dataBase64);
        const receivedChunks = buffer.chunks.size;
        const complete = receivedChunks >= buffer.meta.totalChunks;

        let downloadUrl = buffer.meta.downloadUrl;
        if (complete && !downloadUrl) {
          const ordered: string[] = [];
          for (let i = 0; i < buffer.meta.totalChunks; i++) {
            ordered.push(buffer.chunks.get(i) ?? '');
          }
          const bytes = reassembleBase64Chunks(ordered);
          if (!bytes) {
            fileBuffersRef.current.delete(transferId);
            showBanner(`Received corrupted file payload for ${buffer.meta.fileName}.`, 4000);
            return;
          }
          const blob = new Blob([bytes.buffer as ArrayBuffer], { type: buffer.meta.mimeType });
          downloadUrl = URL.createObjectURL(blob);
          trackObjectUrl(downloadUrl);
          buffer.meta.downloadUrl = downloadUrl;
        }

        buffer.meta = { ...buffer.meta, receivedChunks, complete, downloadUrl };
        setSharedFiles((prev) =>
          prev.map((item) => (item.transferId === transferId ? buffer.meta : item))
        );
      }
    },
    [appendChatMessage, appendWhiteboardStrokes, pushReaction, showBanner, trackObjectUrl]
  );

  // Bootstrap Web Worker Hybrid Mesh Engine, E2EE Worker, Web Audio VAD, PeerManager, and Reconnecting Signaling Socket
  useEffect(() => {
    let disposed = false;

    const vad = new VoiceActivityMonitor({
      onActiveSpeakerChange: (speakerId) => {
        if (disposed) return;
        setActiveSpeakerId(speakerId);
        if (speakerId === selfPeerId) {
          peerManagerRef.current?.broadcastDataFrame({
            type: 'active-speaker',
            id: `as_${Date.now()}`,
            senderId: selfPeerId,
            senderName: cleanName,
            timestamp: Date.now(),
            payload: { peerId: selfPeerId },
          });
        }
      },
    });
    vadRef.current = vad;

    const manager = new PeerManager(selfPeerId, cleanName, {
      onSignal: (targetPeerId: string, payload: SignalPayload) => {
        sendWs({ type: 'signal', targetPeerId, payload });
      },
      onRemoteStream: (originPeerId, stream, relayed) => {
        setRemoteStreams((prev) => {
          const next = { ...prev, [originPeerId]: stream };
          remoteStreamsRef.current = next;
          return next;
        });
        setRelayedOrigins((prev) => ({ ...prev, [originPeerId]: relayed }));
        vad.attachStream(originPeerId, stream, false);
      },
      onRemoteStreamRemoved: (originPeerId) => {
        setRemoteStreams((prev) => {
          if (!(originPeerId in prev)) return prev;
          const next = { ...prev };
          delete next[originPeerId];
          remoteStreamsRef.current = next;
          return next;
        });
        setRelayedOrigins((prev) => {
          if (!(originPeerId in prev)) return prev;
          const next = { ...prev };
          delete next[originPeerId];
          return next;
        });
        vad.detachPeer(originPeerId);
      },
      onPeerStatus: (peerId, status) => {
        setPeerStatuses((prev) => ({ ...prev, [peerId]: status }));
      },
      onDataFrame: handleIncomingDataFrame,
      onStatsUpdate: (avgRttMs, uplinkKbps) => {
        sendWs({ type: 'peer-state', payload: { rttMs: avgRttMs, uplinkKbps } });
      },
      onE2eeStatusChange: (active, epoch) => {
        if (!disposed) {
          setE2eeActive(active);
          setE2eeEpoch(epoch);
        }
      },
    });
    peerManagerRef.current = manager;

    if (localStreamRef.current) {
      manager.setLocalStream(localStreamRef.current);
      vad.attachStream(selfPeerId, localStreamRef.current, true);
    }

    async function bootstrap() {
      const runtime = await engineRef.current.initialize(roomId, selfPeerId);
      if (!disposed) setEngineKind(runtime);

      manager.enableE2ee(roomId, fragmentKey, 1);

      try {
        const res = await fetch('/api/ice-config');
        if (res.ok) {
          const data = (await res.json()) as { iceServers?: RTCIceServer[] };
          if (Array.isArray(data.iceServers)) {
            manager.setIceServers(data.iceServers);
          }
        }
      } catch {
        // Default public STUN servers already set
      }

      if (disposed) return;

      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${protocol}//${window.location.host}/ws/${encodeURIComponent(
        roomId
      )}?peerId=${encodeURIComponent(selfPeerId)}&name=${encodeURIComponent(
        cleanName
      )}&audio=${settings.audioEnabled ? '1' : '0'}&video=${settings.videoEnabled ? '1' : '0'}`;

      const reconnectingSocket = new ReconnectingSignalingSocket(wsUrl, {
        onStatusChange: (status) => {
          if (!disposed) setSignalingState(status);
        },
        onTerminalClose: (code) => {
          if (disposed) return;
          if (code === 4004) setAdmissionState('locked');
          else if (code === 4008) setAdmissionState('full');
          else if (code === 4009) setAdmissionState('conflict');
          else if (code === 4001) setAdmissionState('replaced');
          else if (code === 4003) setAdmissionState('denied');
        },
        onOpen: (isReconnect) => {
          if (isReconnect) {
            manager.restartAllIce();
            showBanner('Connection restored. ICE renegotiated across active mesh peers.', 3500);
          }
        },
        onMessage: (raw) => {
          let msg: {
            type?: string;
            status?: 'waiting' | 'denied';
            reason?: 'locked' | 'full' | 'conflict' | 'replaced' | 'denied';
            roomLocked?: boolean;
            locked?: boolean;
            waitingRoomEnabled?: boolean;
            enabled?: boolean;
            e2eeEpoch?: number;
            hostToken?: string;
            sessionToken?: string;
            peers?: PeerMetrics[];
            waitingPeers?: PeerMetrics[];
            peer?: PeerMetrics;
            peerId?: string;
            fromPeerId?: string;
            payload?: Record<string, unknown>;
            message?: ChatMessage;
            reaction?: { id?: string; senderId?: string; senderName: string; label: string };
          };
          try {
            msg = JSON.parse(raw);
          } catch {
            return;
          }

          switch (msg.type) {
            case 'waiting-room-status': {
              if (typeof msg.sessionToken === 'string') {
                reconnectingSocket.setSessionToken(msg.sessionToken);
              }
              if (msg.status === 'waiting') setAdmissionState('waiting');
              if (msg.status === 'denied') setAdmissionState('denied');
              break;
            }
            case 'room-rejected': {
              if (
                msg.reason === 'locked' ||
                msg.reason === 'full' ||
                msg.reason === 'conflict' ||
                msg.reason === 'replaced' ||
                msg.reason === 'denied'
              ) {
                setAdmissionState(msg.reason);
              }
              break;
            }
            case 'room-state': {
              setAdmissionState('admitted');
              if (typeof msg.sessionToken === 'string') {
                reconnectingSocket.setSessionToken(msg.sessionToken);
              }
              if (typeof msg.roomLocked === 'boolean') setRoomLocked(msg.roomLocked);
              if (typeof msg.waitingRoomEnabled === 'boolean') {
                setWaitingRoomEnabled(msg.waitingRoomEnabled);
              }
              if (typeof msg.hostToken === 'string') {
                hostTokenRef.current = msg.hostToken;
              }
              if (typeof msg.e2eeEpoch === 'number') {
                manager.rotateE2eeEpoch(msg.e2eeEpoch);
              }
              if (Array.isArray(msg.peers)) setPeers(msg.peers);
              if (Array.isArray(msg.waitingPeers)) setWaitingPeers(msg.waitingPeers);
              break;
            }
            case 'host-promoted': {
              if (typeof msg.hostToken === 'string') hostTokenRef.current = msg.hostToken;
              if (Array.isArray(msg.waitingPeers)) setWaitingPeers(msg.waitingPeers);
              showBanner('You are now the room host.', 3500);
              break;
            }
            case 'waiting-peer-joined': {
              if (msg.peer) {
                setWaitingPeers((prev) =>
                  prev.some((p) => p.peerId === msg.peer!.peerId) ? prev : [...prev, msg.peer!]
                );
                setDrawerTab('participants');
                setDrawerOpen(true);
              }
              break;
            }
            case 'waiting-peer-left': {
              if (msg.peerId) {
                setWaitingPeers((prev) => prev.filter((p) => p.peerId !== msg.peerId));
              }
              break;
            }
            case 'peer-joined': {
              if (msg.peer) {
                setPeers((prev) =>
                  prev.some((p) => p.peerId === msg.peer!.peerId) ? prev : [...prev, msg.peer!]
                );
              }
              break;
            }
            case 'peer-updated': {
              if (msg.peer) {
                setPeers((prev) =>
                  prev.map((p) => (p.peerId === msg.peer!.peerId ? { ...p, ...msg.peer } : p))
                );
              }
              break;
            }
            case 'peer-left': {
              if (typeof msg.e2eeEpoch === 'number') {
                manager.rotateE2eeEpoch(msg.e2eeEpoch);
              }
              if (msg.peerId) {
                const departedId = msg.peerId;
                setPeers((prev) => prev.filter((p) => p.peerId !== departedId));
                setPeerStatuses((prev) => {
                  const next = { ...prev };
                  delete next[departedId];
                  return next;
                });
                setRemoteStreams((prev) => {
                  const next = { ...prev };
                  delete next[departedId];
                  remoteStreamsRef.current = next;
                  return next;
                });
                setRelayedOrigins((prev) => {
                  const next = { ...prev };
                  delete next[departedId];
                  return next;
                });
                vad.detachPeer(departedId);
                manager.removePeer(departedId);
              }
              break;
            }
            case 'signal': {
              if (msg.fromPeerId && msg.payload) {
                void manager.handleSignal(msg.fromPeerId, msg.payload as SignalPayload);
              }
              break;
            }
            case 'room-lock': {
              if (typeof msg.locked === 'boolean') setRoomLocked(msg.locked);
              break;
            }
            case 'waiting-room-config': {
              if (typeof msg.enabled === 'boolean') setWaitingRoomEnabled(msg.enabled);
              break;
            }
            case 'host-mute-request': {
              setAudioEnabled(false);
              localStreamRef.current?.getAudioTracks().forEach((t) => {
                t.enabled = false;
              });
              syncLocalPeerState({ audioEnabled: false });
              showBanner('The room host muted your microphone.', 4000);
              break;
            }
            case 'chat-fallback': {
              if (msg.message) appendChatMessage(msg.message);
              break;
            }
            case 'reaction-fallback': {
              const rx = msg.reaction;
              if (rx && rx.senderId !== selfPeerId) {
                pushReaction(rx.senderName, rx.label, rx.id);
              }
              break;
            }
            case 'whiteboard-fallback': {
              if (msg.payload?.kind === 'clear') {
                seenStrokeIdsRef.current.clear();
                setStrokes([]);
              } else if (msg.payload?.kind === 'stroke' && msg.payload.stroke) {
                appendWhiteboardStrokes([msg.payload.stroke]);
              } else if (
                msg.payload?.kind === 'stroke-batch' &&
                Array.isArray(msg.payload.strokes)
              ) {
                appendWhiteboardStrokes(msg.payload.strokes);
              }
              break;
            }
            case 'rate-limited': {
              showBanner('Sending messages too quickly. Pausing briefly for rate limit.', 3000);
              break;
            }
            default:
              break;
          }
        },
      });

      socketRef.current = reconnectingSocket;
      reconnectingSocket.connect();
    }

    void bootstrap();

    return () => {
      disposed = true;
      if (bannerTimerRef.current) {
        clearTimeout(bannerTimerRef.current);
        bannerTimerRef.current = null;
      }
      if (wbFallbackTimerRef.current) {
        clearTimeout(wbFallbackTimerRef.current);
        wbFallbackTimerRef.current = null;
      }
      recorderRef.current.destroy();
      socketRef.current?.close();
      engineRef.current.destroy();
      vad.destroy();
      manager.destroy();
      if (screenTrackRef.current) {
        screenTrackRef.current.onended = null;
        screenTrackRef.current.stop();
        screenTrackRef.current = null;
      }
      if (cameraTrackRef.current) {
        cameraTrackRef.current.stop();
        cameraTrackRef.current = null;
      }
      localStreamRef.current?.getTracks().forEach((t) => t.stop());
      for (const url of objectUrlsRef.current) {
        URL.revokeObjectURL(url);
      }
      objectUrlsRef.current.clear();
    };
  }, [
    appendChatMessage,
    appendWhiteboardStrokes,
    cleanName,
    fragmentKey,
    handleIncomingDataFrame,
    pushReaction,
    roomId,
    selfPeerId,
    sendWs,
    settings.audioEnabled,
    settings.videoEnabled,
    showBanner,
    syncLocalPeerState,
  ]);

  // Offload Hybrid Mesh + Super-Node Relay Table computation to dedicated Web Worker whenever peers change
  useEffect(() => {
    let cancelled = false;
    void engineRef.current.computeAsync(peers).then((res) => {
      if (cancelled) return;
      setMeshPlan(res.plan);
      setRelayTable(res.relayTable);
      setEngineKind(res.runtimeKind);

      const manager = peerManagerRef.current;
      if (manager) {
        const selfNode = res.plan.nodes.find((n) => n.peerId === selfPeerId);
        if (selfNode) {
          manager.setTargetVideoLayer(selfNode.targetVideoLayer);
        }
        manager.applyRelayTable(res.relayTable);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [peers, selfPeerId]);

  const sendHostAction = (payload: Record<string, unknown>, targetPeerId?: string) => {
    if (!selfPeer?.isHost || !hostTokenRef.current) return;
    sendWs({
      type: 'host-action',
      hostToken: hostTokenRef.current,
      targetPeerId,
      payload,
    });
  };

  const stopScreenShare = useCallback(() => {
    const activeScreenTrack = screenTrackRef.current;
    if (activeScreenTrack) {
      activeScreenTrack.onended = null;
      activeScreenTrack.stop();
      screenTrackRef.current = null;
    }

    const audioTracks =
      localStreamRef.current?.getAudioTracks().filter((t) => t.readyState === 'live') ?? [];
    const camTrack =
      cameraTrackRef.current && cameraTrackRef.current.readyState === 'live'
        ? cameraTrackRef.current
        : null;

    const restoredTracks: MediaStreamTrack[] = [...audioTracks, ...(camTrack ? [camTrack] : [])];
    const nextStream = restoredTracks.length > 0 ? new MediaStream(restoredTracks) : null;
    localStreamRef.current = nextStream;
    setLocalStream(nextStream);
    peerManagerRef.current?.setLocalStream(nextStream);

    const restoredVideoEnabled = Boolean(camTrack && camTrack.enabled);
    setScreenSharing(false);
    setVideoEnabled(restoredVideoEnabled);
    syncLocalPeerState({ screenSharing: false, videoEnabled: restoredVideoEnabled });
  }, [syncLocalPeerState]);

  const handleToggleAudio = async () => {
    const next = !audioEnabled;
    const existingAudioTracks =
      localStreamRef.current?.getAudioTracks().filter((t) => t.readyState === 'live') ?? [];

    if (next && existingAudioTracks.length === 0) {
      if (!navigator.mediaDevices?.getUserMedia) {
        showBanner('Microphone capture is unavailable in this browser.', 3500);
        return;
      }
      try {
        const audioStream = await navigator.mediaDevices.getUserMedia({
          audio: settings.audioDeviceId ? { deviceId: { exact: settings.audioDeviceId } } : true,
          video: false,
        });
        const newAudioTrack = audioStream.getAudioTracks()[0];
        if (!newAudioTrack) return;
        const existingVideoTracks =
          localStreamRef.current?.getVideoTracks().filter((t) => t.readyState === 'live') ?? [];
        const combined = new MediaStream([newAudioTrack, ...existingVideoTracks]);
        localStreamRef.current = combined;
        setLocalStream(combined);
        setMediaNotice(null);
        peerManagerRef.current?.setLocalStream(combined);
        vadRef.current?.attachStream(selfPeerId, combined, true);
        setAudioEnabled(true);
        syncLocalPeerState({ audioEnabled: true });
      } catch {
        showBanner('No microphone available or permission denied.', 3500);
      }
      return;
    }

    setAudioEnabled(next);
    existingAudioTracks.forEach((t) => {
      t.enabled = next;
    });
    syncLocalPeerState({ audioEnabled: next });
  };

  const handleToggleVideo = async () => {
    const next = !videoEnabled;
    if (screenSharing) {
      localStreamRef.current?.getVideoTracks().forEach((t) => {
        t.enabled = next;
      });
      setVideoEnabled(next);
      syncLocalPeerState({ videoEnabled: next });
      return;
    }

    const existingVideoTracks =
      localStreamRef.current?.getVideoTracks().filter((t) => t.readyState === 'live') ?? [];

    if (next && existingVideoTracks.length === 0) {
      if (!navigator.mediaDevices?.getUserMedia) {
        showBanner('Camera capture is unavailable in this browser.', 3500);
        return;
      }
      try {
        const videoStream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: settings.videoDeviceId
            ? {
                deviceId: { exact: settings.videoDeviceId },
                width: { ideal: 1280 },
                height: { ideal: 720 },
              }
            : { width: { ideal: 1280 }, height: { ideal: 720 } },
        });
        const newVideoTrack = videoStream.getVideoTracks()[0];
        if (!newVideoTrack) return;
        cameraTrackRef.current = newVideoTrack;
        const existingAudioTracks =
          localStreamRef.current?.getAudioTracks().filter((t) => t.readyState === 'live') ?? [];
        const combined = new MediaStream([...existingAudioTracks, newVideoTrack]);
        localStreamRef.current = combined;
        setLocalStream(combined);
        setMediaNotice(null);
        peerManagerRef.current?.setLocalStream(combined);
        setVideoEnabled(true);
        syncLocalPeerState({ videoEnabled: true });
      } catch {
        showBanner('No camera available or permission denied.', 3500);
      }
      return;
    }

    existingVideoTracks.forEach((t) => {
      t.enabled = next;
    });
    setVideoEnabled(next);
    syncLocalPeerState({ videoEnabled: next });
  };

  const handleToggleScreenShare = async () => {
    if (screenSharing) {
      stopScreenShare();
      return;
    }

    if (!navigator.mediaDevices?.getDisplayMedia) {
      showBanner('Screen sharing is not supported in this browser environment.', 4000);
      return;
    }

    try {
      const displayStream = await navigator.mediaDevices.getDisplayMedia({ video: true });
      const screenTrack = displayStream.getVideoTracks()[0];
      if (!screenTrack) return;

      screenTrackRef.current = screenTrack;
      const combined = new MediaStream([
        ...(localStreamRef.current?.getAudioTracks().filter((t) => t.readyState === 'live') ?? []),
        screenTrack,
      ]);
      localStreamRef.current = combined;
      setLocalStream(combined);
      setScreenSharing(true);
      setVideoEnabled(true);
      peerManagerRef.current?.setLocalStream(combined);
      syncLocalPeerState({ screenSharing: true, videoEnabled: true });

      screenTrack.onended = () => {
        stopScreenShare();
      };
    } catch {
      showBanner('Screen sharing permission was dismissed.', 3500);
    }
  };

  const handleToggleRecording = async () => {
    if (isRecording) {
      const result = await recorderRef.current.stop(roomId);
      setIsRecording(false);
      if (result) {
        revokeObjectUrl(lastRecording?.blobUrl);
        trackObjectUrl(result.blobUrl);
        setLastRecording(result);
        showBanner(
          `Local recording saved (${formatBytes(result.sizeBytes)}). Click Download to keep it.`,
          0
        );
      }
      return;
    }
    const started = recorderRef.current.start(
      localStreamRef.current,
      Object.values(remoteStreamsRef.current)
    );
    if (started) {
      revokeObjectUrl(lastRecording?.blobUrl);
      setLastRecording(null);
      setIsRecording(true);
    } else {
      showBanner('Local MediaRecorder is unavailable in this browser.', 3500);
    }
  };

  const handleToggleHand = () => {
    const next = !handRaised;
    setHandRaised(next);
    syncLocalPeerState({ handRaised: next });
  };

  const handleSendReaction = (label: string) => {
    setShowReactionPicker(false);
    const id = `rx_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    pushReaction(cleanName, label, id);
    peerManagerRef.current?.broadcastDataFrame({
      type: 'reaction',
      id,
      senderId: selfPeerId,
      senderName: cleanName,
      timestamp: Date.now(),
      payload: { label },
    });
    sendWs({ type: 'reaction-fallback', payload: { id, label } });
  };

  const handleLocalWhiteboardStroke = (stroke: WhiteboardStroke) => {
    const stampedStroke: WhiteboardStroke = {
      ...stroke,
      id: stroke.id || `wb_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    };
    if (stampedStroke.id) {
      seenStrokeIdsRef.current.add(stampedStroke.id);
    }
    setStrokes((prev) => [...prev.slice(-1199), stampedStroke]);

    peerManagerRef.current?.broadcastDataFrame({
      type: 'whiteboard-stroke',
      id: stampedStroke.id!,
      senderId: selfPeerId,
      senderName: cleanName,
      timestamp: Date.now(),
      payload: stampedStroke as unknown as Record<string, unknown>,
    });

    // Batch WebSocket fallback strokes so continuous drawing never triggers signaling rate limits
    wbFallbackQueueRef.current.push(stampedStroke);
    if (wbFallbackQueueRef.current.length >= 30) {
      flushWhiteboardFallback();
    } else if (!wbFallbackTimerRef.current) {
      wbFallbackTimerRef.current = setTimeout(() => {
        flushWhiteboardFallback();
      }, 120);
    }
  };

  const handleClearWhiteboard = () => {
    if (wbFallbackTimerRef.current) {
      clearTimeout(wbFallbackTimerRef.current);
      wbFallbackTimerRef.current = null;
    }
    wbFallbackQueueRef.current = [];
    seenStrokeIdsRef.current.clear();
    setStrokes([]);
    peerManagerRef.current?.broadcastDataFrame({
      type: 'whiteboard-clear',
      id: `wbc_${Date.now()}`,
      senderId: selfPeerId,
      senderName: cleanName,
      timestamp: Date.now(),
      payload: {},
    });
    sendWs({ type: 'whiteboard-fallback', payload: { kind: 'clear' } });
  };

  const handleCopyInviteLink = async () => {
    const inviteUrl = `${window.location.origin}${buildRoomPath(roomId, fragmentKey)}`;
    try {
      await navigator.clipboard.writeText(inviteUrl);
    } catch {
      // Clipboard blocked in headless context
    }
    setCopiedLink(true);
    setTimeout(() => setCopiedLink(false), 2200);
  };

  const handleSendChat = (e: React.FormEvent) => {
    e.preventDefault();
    const text = chatInput.trim();
    if (!text) return;

    const id = `msg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const sentAt = Date.now();
    const openChannels = peerManagerRef.current?.getOpenDataChannelCount() ?? 0;

    if (openChannels > 0) {
      peerManagerRef.current?.broadcastDataFrame({
        type: 'chat',
        id,
        senderId: selfPeerId,
        senderName: cleanName,
        timestamp: sentAt,
        payload: { text },
      });
    }

    sendWs({ type: 'chat-fallback', payload: { id, text } });

    appendChatMessage({
      id,
      senderId: selfPeerId,
      senderName: cleanName,
      text,
      sentAt,
      transport: openChannels > 0 ? 'p2p-datachannel' : 'signaling-fallback',
    });
    setChatInput('');
  };

  const handleFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    if (file.size > MAX_SHARED_FILE_BYTES) {
      showBanner('P2P browser file transfer is capped at 5 MB per file.', 4000);
      return;
    }

    const bytes = new Uint8Array(await file.arrayBuffer());
    const chunks = splitBase64Chunks(bytes);
    const transferId = `file_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const safeName = sanitizeFileName(file.name);
    const sentAt = Date.now();

    const localUrl = URL.createObjectURL(file);
    trackObjectUrl(localUrl);
    const item: SharedFileItem = {
      transferId,
      senderId: selfPeerId,
      senderName: cleanName,
      fileName: safeName,
      mimeType: file.type || 'application/octet-stream',
      sizeBytes: file.size,
      receivedChunks: chunks.length,
      totalChunks: chunks.length,
      complete: true,
      downloadUrl: localUrl,
      sentAt,
    };
    setSharedFiles((prev) => [item, ...prev]);

    const manager = peerManagerRef.current;
    if (!manager) return;

    await manager.broadcastDataFrameWithBackpressure({
      type: 'file-meta',
      id: `${transferId}_meta`,
      senderId: selfPeerId,
      senderName: cleanName,
      timestamp: sentAt,
      payload: {
        transferId,
        fileName: safeName,
        mimeType: item.mimeType,
        sizeBytes: item.sizeBytes,
        totalChunks: chunks.length,
      },
    });

    for (let index = 0; index < chunks.length; index++) {
      await manager.broadcastDataFrameWithBackpressure({
        type: 'file-chunk',
        id: `${transferId}_${index}`,
        senderId: selfPeerId,
        senderName: cleanName,
        timestamp: sentAt,
        payload: { transferId, index, dataBase64: chunks[index] },
      });
    }
  };

  // Waiting Room / Denied / Locked / Full / Replaced terminal status screens
  if (admissionState !== 'admitted') {
    const statusCopy: Record<Exclude<AdmissionState, 'admitted'>, { title: string; body: string }> = {
      waiting: {
        title: 'Waiting for host approval',
        body: `The host of room ${roomId} has enabled the waiting room. You will join automatically once admitted.`,
      },
      denied: {
        title: 'Entry declined',
        body: `The host declined your request to join room ${roomId}.`,
      },
      locked: {
        title: 'Room is locked',
        body: `Room ${roomId} has been locked by the host and is not accepting new participants.`,
      },
      full: {
        title: 'Room is at capacity',
        body: `Room ${roomId} has reached the maximum of 50 simultaneous participants.`,
      },
      conflict: {
        title: 'Session conflict',
        body: `This participant ID is already active in room ${roomId}. Return home to start a fresh session.`,
      },
      replaced: {
        title: 'Session moved to another tab',
        body: `Your connection to room ${roomId} was replaced by a newer session.`,
      },
    };
    const copy = statusCopy[admissionState];
    return (
      <div className="flex min-h-screen flex-col items-center justify-center bg-[#0B0F17] px-6 text-center text-slate-100">
        <div className="w-full max-w-md rounded-xl border border-[#243044] bg-[#0F1521] p-8">
          <ShieldCheck className="mx-auto h-10 w-10 text-[#3B82F6]" aria-hidden="true" />
          <h1 className="mt-4 font-display text-xl font-bold text-white">{copy.title}</h1>
          <p className="mt-2 text-sm leading-relaxed text-slate-400">{copy.body}</p>
          <button
            type="button"
            onClick={onLeave}
            className="mt-6 h-10 rounded-lg border border-[#243044] bg-[#161F30] px-5 text-xs font-medium text-white hover:bg-[#1F2B42] cursor-pointer"
          >
            Return to Home
          </button>
        </div>
      </div>
    );
  }

  const nodeRoleById = new Map(meshPlan.nodes.map((n) => [n.peerId, n]));
  const totalPages = Math.max(1, Math.ceil(peers.length / TILES_PER_PAGE));
  const safePage = Math.min(gridPage, totalPages - 1);

  const visiblePeers =
    layoutMode === 'spotlight'
      ? [
          peers.find((p) => p.peerId === (activeSpeakerId ?? spotlightPeerId)) ??
            peers.find((p) => p.peerId === spotlightPeerId) ??
            peers[0],
        ].filter(Boolean)
      : peers.slice(safePage * TILES_PER_PAGE, (safePage + 1) * TILES_PER_PAGE);

  const gridClass =
    visiblePeers.length <= 1
      ? 'grid-cols-1'
      : visiblePeers.length === 2
        ? 'grid-cols-1 md:grid-cols-2'
        : visiblePeers.length <= 4
          ? 'grid-cols-1 sm:grid-cols-2'
          : 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3';

  return (
    <div className="flex h-screen flex-col bg-[#0B0F17] text-slate-100">
      {/* Call Top Bar */}
      <header className="flex h-14 shrink-0 items-center justify-between gap-4 border-b border-[#1E293B] bg-[#0F1521] px-4 sm:px-6">
        <div className="flex min-w-0 items-center gap-3">
          <span className="font-display text-base font-bold tracking-tight text-white whitespace-nowrap">
            Meshline
          </span>
          <span className="text-slate-600" aria-hidden="true">/</span>
          <span className="truncate font-mono text-xs text-slate-300" data-testid="room-code-label">
            {roomId}
          </span>
          {fragmentKey && (
            <span
              data-testid="e2ee-indicator"
              className="hidden items-center gap-1 text-xs text-slate-300 sm:inline-flex whitespace-nowrap"
            >
              <Lock className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
              <span>
                {e2eeActive ? `E2EE Epoch ${e2eeEpoch}` : `Fragment Key (Epoch ${e2eeEpoch})`}
              </span>
            </span>
          )}
        </div>

        <div className="flex items-center gap-2.5 shrink-0">
          <div className="hidden items-center gap-2 text-xs text-slate-300 lg:flex whitespace-nowrap">
            <span
              className={`h-2 w-2 rounded-full ${
                signalingState === 'connected'
                  ? 'bg-emerald-500'
                  : signalingState === 'closed'
                    ? 'bg-red-500'
                    : 'bg-amber-400'
              }`}
              aria-hidden="true"
            />
            <span>
              {signalingState === 'connected'
                ? 'Signaling connected'
                : signalingState === 'reconnecting'
                  ? 'Reconnecting'
                  : signalingState === 'closed'
                    ? 'Disconnected'
                    : 'Connecting'}
            </span>
            <span aria-hidden="true" className="text-slate-600">·</span>
            <span className="font-mono text-slate-400">
              {meshPlan.mode === 'full-mesh' ? 'Full Mesh' : 'Hybrid Tree'}
            </span>
          </div>

          <button
            type="button"
            onClick={() => setLayoutMode((m) => (m === 'grid' ? 'spotlight' : 'grid'))}
            aria-label={layoutMode === 'grid' ? 'Switch to spotlight layout' : 'Switch to grid layout'}
            className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-[#243044] bg-[#131A26] px-3 text-xs font-medium text-slate-200 whitespace-nowrap hover:bg-[#1B2435] cursor-pointer"
          >
            {layoutMode === 'grid' ? (
              <>
                <Maximize2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span className="hidden sm:inline">Spotlight</span>
              </>
            ) : (
              <>
                <LayoutGrid className="h-3.5 w-3.5" aria-hidden="true" />
                <span className="hidden sm:inline">Grid</span>
              </>
            )}
          </button>

          <button
            type="button"
            onClick={handleCopyInviteLink}
            className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-[#1D4ED8] px-3 text-xs font-semibold text-white whitespace-nowrap hover:bg-[#2563EB] cursor-pointer"
          >
            {copiedLink ? (
              <>
                <Check className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Link Copied</span>
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Copy Invite Link</span>
              </>
            )}
          </button>
        </div>
      </header>

      {/* Non-blocking Notice / Local Recording Download Banner */}
      {(mediaNotice || actionBanner || lastRecording) && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-3 border-b border-[#1E293B] bg-[#131A26] px-5 py-2 text-xs text-slate-300"
        >
          <span>{actionBanner ?? mediaNotice ?? 'Local recording ready.'}</span>
          <div className="flex items-center gap-3">
            {lastRecording && (
              <a
                href={lastRecording.blobUrl}
                download={lastRecording.fileName}
                className="inline-flex items-center gap-1 font-semibold text-[#60A5FA] hover:underline"
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Download WebM ({formatBytes(lastRecording.sizeBytes)})</span>
              </a>
            )}
            <button
              type="button"
              onClick={() => {
                if (bannerTimerRef.current) {
                  clearTimeout(bannerTimerRef.current);
                  bannerTimerRef.current = null;
                }
                revokeObjectUrl(lastRecording?.blobUrl);
                setActionBanner(null);
                setMediaNotice(null);
                setLastRecording(null);
              }}
              aria-label="Dismiss notice"
              className="rounded p-1 text-slate-400 hover:text-white cursor-pointer"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        </div>
      )}

      {/* Stage + Drawer */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <main className="relative flex min-w-0 flex-1 flex-col p-4">
          {/* Ephemeral Reaction Toast Overlay */}
          {reactions.length > 0 && (
            <div
              aria-live="polite"
              className="pointer-events-none absolute top-6 left-6 z-20 flex flex-col gap-1.5"
            >
              {reactions.map((rx) => (
                <div
                  key={rx.id}
                  className="rounded-lg border border-[#2D3B52] bg-[#0F1521]/90 px-3 py-1.5 text-xs text-slate-100"
                >
                  <span className="font-semibold">{rx.senderName}</span> · {rx.label}
                </div>
              ))}
            </div>
          )}

          {/* Unconditional remote audio playback independent of video tiles, Spotlight, or pagination */}
          {Object.entries(remoteStreams).map(([peerId, stream]) => (
            <AudioSurface
              key={`audio-${peerId}`}
              stream={stream}
              outputDeviceId={settings.outputDeviceId}
            />
          ))}

          <div className={`grid min-h-0 flex-1 gap-4 ${gridClass}`}>
            {visiblePeers.map((peer) => {
              const isLocal = peer.peerId === selfPeerId;
              const stream = isLocal ? localStream : remoteStreams[peer.peerId] ?? null;
              const hasActiveVideo = Boolean(
                stream &&
                  stream.getVideoTracks().some((t) => t.readyState === 'live' && t.enabled) &&
                  (isLocal ? videoEnabled : peer.videoEnabled !== false)
              );
              const assignment = nodeRoleById.get(peer.peerId);
              const status = peerStatuses[peer.peerId] ?? (isLocal ? 'local' : 'connecting');
              const isSpeaking = activeSpeakerId === peer.peerId;
              const isRelayed = Boolean(relayedOrigins[peer.peerId]);

              return (
                <div
                  key={peer.peerId}
                  onClick={() => setSpotlightPeerId(peer.peerId)}
                  className={`relative flex min-h-[200px] flex-col items-center justify-center overflow-hidden rounded-xl border bg-[#131A26] transition-colors ${
                    isSpeaking ? 'border-emerald-500 ring-1 ring-emerald-500/40' : 'border-[#243044]'
                  }`}
                >
                  {hasActiveVideo ? (
                    <VideoSurface
                      stream={stream}
                      mirrored={isLocal && !screenSharing}
                    />
                  ) : (
                    <div className="flex flex-col items-center justify-center p-6 text-center">
                      <div className="flex h-20 w-20 items-center justify-center rounded-full border border-[#2D3B52] bg-[#1B2538] font-display text-2xl font-bold text-slate-100">
                        {peer.name.slice(0, 2).toUpperCase()}
                      </div>
                      <p className="mt-3 text-sm font-medium text-slate-200">
                        {peer.name} {isLocal ? '(You)' : ''}
                      </p>
                      <p className="mt-0.5 text-xs text-slate-400">
                        {peer.screenSharing
                          ? 'Sharing screen'
                          : isLocal && !videoEnabled
                            ? 'Camera off'
                            : status === 'p2p-connected'
                              ? isRelayed
                                ? 'Relayed via Super-Node'
                                : 'Direct P2P audio'
                              : 'Waiting for media tracks'}
                      </p>
                    </div>
                  )}

                  <div className="pointer-events-none absolute inset-x-0 bottom-0 flex items-center justify-between gap-2 bg-gradient-to-t from-black/80 via-black/40 to-transparent px-4 py-3 text-xs">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="truncate font-medium text-white">
                        {peer.name}
                        {isLocal ? ' (You)' : ''}
                      </span>
                      {peer.isHost && <span className="text-slate-300">· Host</span>}
                      {assignment && (
                        <span className="font-mono text-[11px] text-slate-300">
                          ·{' '}
                          {assignment.role === 'super-node'
                            ? 'Super-Node'
                            : assignment.role === 'leaf'
                              ? 'Leaf'
                              : 'Mesh'}{' '}
                          ({assignment.targetVideoLayer})
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-2 shrink-0 text-slate-200">
                      {isSpeaking && <span className="font-medium text-emerald-400">Speaking</span>}
                      {peer.handRaised && <span className="font-medium text-amber-300">Hand raised</span>}
                      {(isLocal ? !audioEnabled : peer.audioEnabled === false) && (
                        <MicOff className="h-3.5 w-3.5 text-red-400" aria-label="Muted" />
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Grid Pagination when > 9 peers */}
          {layoutMode === 'grid' && totalPages > 1 && (
            <div className="mt-3 flex items-center justify-center gap-3 text-xs text-slate-300">
              <button
                type="button"
                disabled={safePage === 0}
                onClick={() => setGridPage((p) => Math.max(0, p - 1))}
                className="inline-flex h-8 items-center gap-1 rounded-md border border-[#243044] bg-[#131A26] px-2.5 disabled:opacity-40 cursor-pointer"
              >
                <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Prev</span>
              </button>
              <span className="font-mono tabular-nums">
                Page {safePage + 1} / {totalPages}
              </span>
              <button
                type="button"
                disabled={safePage >= totalPages - 1}
                onClick={() => setGridPage((p) => Math.min(totalPages - 1, p + 1))}
                className="inline-flex h-8 items-center gap-1 rounded-md border border-[#243044] bg-[#131A26] px-2.5 disabled:opacity-40 cursor-pointer"
              >
                <span>Next</span>
                <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          )}
        </main>

        {/* Side Drawer: Chat & Files | Whiteboard | Participants & Mesh */}
        {drawerOpen && (
          <aside className="flex w-full max-w-sm shrink-0 flex-col border-l border-[#1E293B] bg-[#0F1521]">
            <div className="flex items-center justify-between border-b border-[#1E293B] px-3 py-2.5">
              <div role="tablist" aria-label="Room panel tabs" className="flex items-center gap-1">
                <button
                  role="tab"
                  type="button"
                  aria-selected={drawerTab === 'chat'}
                  onClick={() => setDrawerTab('chat')}
                  className={`rounded-md px-2.5 py-1.5 text-xs font-medium whitespace-nowrap cursor-pointer ${
                    drawerTab === 'chat'
                      ? 'bg-[#1D273A] text-white'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Chat ({messages.length})
                </button>
                <button
                  role="tab"
                  type="button"
                  aria-selected={drawerTab === 'whiteboard'}
                  onClick={() => setDrawerTab('whiteboard')}
                  className={`rounded-md px-2.5 py-1.5 text-xs font-medium whitespace-nowrap cursor-pointer ${
                    drawerTab === 'whiteboard'
                      ? 'bg-[#1D273A] text-white'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Board
                </button>
                <button
                  role="tab"
                  type="button"
                  aria-selected={drawerTab === 'participants'}
                  onClick={() => setDrawerTab('participants')}
                  className={`rounded-md px-2.5 py-1.5 text-xs font-medium whitespace-nowrap cursor-pointer ${
                    drawerTab === 'participants'
                      ? 'bg-[#1D273A] text-white'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Participants ({peers.length})
                  {waitingPeers.length > 0 ? ` +${waitingPeers.length}` : ''}
                </button>
              </div>
              <button
                type="button"
                onClick={() => setDrawerOpen(false)}
                aria-label="Close side panel"
                className="rounded p-1.5 text-slate-400 hover:bg-[#1D273A] hover:text-white cursor-pointer"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            {drawerTab === 'chat' && (
              <div className="flex min-h-0 flex-1 flex-col">
                <div className="flex-1 space-y-4 overflow-y-auto p-4">
                  {sharedFiles.length > 0 && (
                    <div className="space-y-2 border-b border-[#1E293B] pb-4">
                      <p className="text-xs font-medium text-slate-400">Shared P2P files</p>
                      {sharedFiles.map((file) => (
                        <div
                          key={file.transferId}
                          className="flex items-center justify-between gap-2 rounded-lg border border-[#243044] bg-[#131A26] px-3 py-2 text-xs"
                        >
                          <div className="min-w-0">
                            <p className="truncate font-medium text-slate-100">{file.fileName}</p>
                            <p className="font-mono text-[11px] text-slate-400">
                              {file.senderName} · {formatBytes(file.sizeBytes)}
                            </p>
                          </div>
                          {file.complete && file.downloadUrl ? (
                            <a
                              href={file.downloadUrl}
                              download={file.fileName}
                              aria-label={`Download ${file.fileName}`}
                              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-[#1D4ED8] text-white hover:bg-[#2563EB]"
                            >
                              <Download className="h-3.5 w-3.5" aria-hidden="true" />
                            </a>
                          ) : (
                            <span className="font-mono text-[11px] text-slate-400">
                              {file.receivedChunks}/{file.totalChunks}
                            </span>
                          )}
                        </div>
                      ))}
                    </div>
                  )}

                  {messages.length === 0 ? (
                    <div className="py-10 text-center text-xs text-slate-400">
                      <p className="font-medium text-slate-300">No messages yet</p>
                      <p className="mt-1 leading-relaxed">
                        Messages and files travel over direct RTCDataChannels when peers connect.
                      </p>
                    </div>
                  ) : (
                    messages.map((m) => (
                      <div key={m.id} className="space-y-1">
                        <div className="flex items-baseline justify-between gap-2 text-[11px]">
                          <span className="font-semibold text-slate-200">{m.senderName}</span>
                          <span className="font-mono text-slate-500">
                            {m.transport === 'p2p-datachannel' ? 'P2P' : 'Signaling'} ·{' '}
                            {new Date(m.sentAt).toLocaleTimeString([], {
                              hour: '2-digit',
                              minute: '2-digit',
                            })}
                          </span>
                        </div>
                        <p className="rounded-lg bg-[#161F30] px-3 py-2 text-xs leading-relaxed text-slate-100">
                          {m.text}
                        </p>
                      </div>
                    ))
                  )}
                </div>

                <form onSubmit={handleSendChat} className="border-t border-[#1E293B] p-3">
                  <div className="flex items-center gap-2">
                    <input
                      ref={fileInputRef}
                      type="file"
                      onChange={handleFileSelect}
                      className="hidden"
                      aria-label="Share file peer-to-peer"
                    />
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      aria-label="Attach file to share peer-to-peer"
                      className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-[#243044] bg-[#131A26] text-slate-300 hover:bg-[#1B2435] hover:text-white cursor-pointer"
                    >
                      <Paperclip className="h-4 w-4" aria-hidden="true" />
                    </button>
                    <label htmlFor="room-chat-input" className="sr-only">
                      Send a message to the room
                    </label>
                    <input
                      id="room-chat-input"
                      type="text"
                      value={chatInput}
                      onChange={(e) => setChatInput(e.target.value)}
                      placeholder="Write a message..."
                      maxLength={1000}
                      className="h-10 flex-1 rounded-lg border border-[#243044] bg-[#131A26] px-3 text-xs text-white placeholder:text-slate-500 focus:border-[#3B82F6] focus:outline-none"
                    />
                    <button
                      type="submit"
                      aria-label="Send chat message"
                      className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-[#1D4ED8] text-white hover:bg-[#2563EB] cursor-pointer"
                    >
                      <Send className="h-4 w-4" aria-hidden="true" />
                    </button>
                  </div>
                </form>
              </div>
            )}

            {drawerTab === 'whiteboard' && (
              <WhiteboardPanel
                strokes={strokes}
                onLocalStroke={handleLocalWhiteboardStroke}
                onClearBoard={handleClearWhiteboard}
              />
            )}

            {drawerTab === 'participants' && (
              <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-4">
                <div className="rounded-lg border border-[#243044] bg-[#131A26] p-3.5 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-white">Hybrid Mesh Engine</span>
                    <span className="font-mono text-[11px] text-slate-400">
                      {engineKind === 'go-wasm-worker'
                        ? 'Go WASM Worker'
                        : engineKind === 'ts-worker'
                          ? 'Web Worker'
                          : 'Isomorphic TS'}
                    </span>
                  </div>
                  <dl className="mt-2.5 space-y-1.5 text-slate-300">
                    <div className="flex justify-between">
                      <dt className="text-slate-400">Active topology</dt>
                      <dd className="font-mono">
                        {meshPlan.mode === 'full-mesh' ? 'Full Mesh (≤ 6)' : 'Hybrid Super-Node Tree'}
                      </dd>
                    </div>
                    <div className="flex justify-between">
                      <dt className="text-slate-400">Planned P2P edges</dt>
                      <dd className="font-mono tabular-nums">{meshPlan.totalConnections}</dd>
                    </div>
                    <div className="flex justify-between">
                      <dt className="text-slate-400">Relay routes (self)</dt>
                      <dd className="font-mono tabular-nums">{relayTable.routes.length}</dd>
                    </div>
                    <div className="flex justify-between">
                      <dt className="text-slate-400">E2EE key epoch</dt>
                      <dd className="font-mono tabular-nums">
                        {fragmentKey ? `Epoch ${e2eeEpoch}` : 'Disabled'}
                      </dd>
                    </div>
                    <div className="flex justify-between">
                      <dt className="text-slate-400">NAT traversal</dt>
                      <dd className="font-mono">STUN-only (No TURN)</dd>
                    </div>
                  </dl>
                </div>

                {/* Host Security Controls */}
                {selfPeer?.isHost && (
                  <div className="mt-3 grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        const next = !roomLocked;
                        setRoomLocked(next);
                        sendHostAction({ action: 'toggle-lock', locked: next });
                      }}
                      className="flex h-9 items-center justify-center gap-1.5 rounded-lg border border-[#243044] bg-[#131A26] px-2.5 text-xs font-medium text-slate-200 hover:bg-[#1B2435] cursor-pointer"
                    >
                      {roomLocked ? (
                        <>
                          <Unlock className="h-3.5 w-3.5 text-amber-400" aria-hidden="true" />
                          <span>Unlock</span>
                        </>
                      ) : (
                        <>
                          <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Lock Room</span>
                        </>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const next = !waitingRoomEnabled;
                        setWaitingRoomEnabled(next);
                        sendHostAction({ action: 'toggle-waiting-room', enabled: next });
                      }}
                      aria-pressed={waitingRoomEnabled}
                      className={`flex h-9 items-center justify-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium cursor-pointer ${
                        waitingRoomEnabled
                          ? 'border-blue-500/50 bg-[#1D4ED8]/20 text-blue-200'
                          : 'border-[#243044] bg-[#131A26] text-slate-200 hover:bg-[#1B2435]'
                      }`}
                    >
                      <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{waitingRoomEnabled ? 'Waiting On' : 'Waiting Room'}</span>
                    </button>
                  </div>
                )}

                {/* Pending Waiting Room Approvals (Host only) */}
                {selfPeer?.isHost && waitingPeers.length > 0 && (
                  <div className="mt-4 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3">
                    <p className="text-xs font-semibold text-amber-200">
                      Waiting for approval ({waitingPeers.length})
                    </p>
                    <ul className="mt-2 space-y-2">
                      {waitingPeers.map((wp) => (
                        <li
                          key={wp.peerId}
                          className="flex items-center justify-between gap-2 text-xs"
                        >
                          <span className="truncate font-medium text-white">{wp.name}</span>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              onClick={() =>
                                sendHostAction({ action: 'admit-peer' }, wp.peerId)
                              }
                              className="rounded bg-emerald-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-emerald-500 cursor-pointer"
                            >
                              Admit
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                sendHostAction({ action: 'deny-peer' }, wp.peerId)
                              }
                              className="rounded border border-[#243044] bg-[#131A26] px-2 py-1 text-[11px] text-slate-300 hover:bg-[#1B2435] cursor-pointer"
                            >
                              Decline
                            </button>
                          </div>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                <ul className="mt-4 divide-y divide-[#1E293B]">
                  {peers.map((peer) => {
                    const assignment = nodeRoleById.get(peer.peerId);
                    const status = peerStatuses[peer.peerId] ?? 'connecting';
                    const isLocal = peer.peerId === selfPeerId;
                    return (
                      <li key={peer.peerId} className="flex items-center justify-between gap-2 py-3">
                        <div className="min-w-0">
                          <p className="truncate text-xs font-medium text-slate-100">
                            {peer.name} {isLocal ? '(You)' : ''}
                          </p>
                          <p className="mt-0.5 font-mono text-[11px] text-slate-400">
                            {assignment?.role ?? 'mesh-peer'} · {peer.rttMs}ms ·{' '}
                            {status === 'local'
                              ? 'Local'
                              : status === 'p2p-connected'
                                ? 'Direct P2P'
                                : 'Signaling'}
                          </p>
                        </div>
                        {selfPeer?.isHost && !isLocal && (
                          <button
                            type="button"
                            onClick={() =>
                              sendHostAction({ action: 'mute-peer' }, peer.peerId)
                            }
                            className="rounded border border-[#243044] px-2 py-1 text-[11px] text-slate-300 hover:bg-[#1B2435] cursor-pointer"
                          >
                            Mute
                          </button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
          </aside>
        )}
      </div>

      {/* Bottom Call Control Dock */}
      <footer className="relative flex shrink-0 flex-wrap items-center justify-center gap-2 border-t border-[#1E293B] bg-[#0F1521] px-4 py-3">
        <button
          type="button"
          onClick={handleToggleAudio}
          aria-pressed={!audioEnabled}
          aria-label={audioEnabled ? 'Mute microphone' : 'Unmute microphone'}
          className={`inline-flex h-11 items-center gap-2 rounded-lg px-3.5 text-xs font-medium whitespace-nowrap cursor-pointer ${
            audioEnabled
              ? 'border border-[#243044] bg-[#161F30] text-white hover:bg-[#1F2B42]'
              : 'bg-red-600/20 text-red-300 border border-red-500/40 hover:bg-red-600/30'
          }`}
        >
          {audioEnabled ? <Mic className="h-4 w-4" aria-hidden="true" /> : <MicOff className="h-4 w-4" aria-hidden="true" />}
          <span>{audioEnabled ? 'Mute' : 'Unmute'}</span>
        </button>

        <button
          type="button"
          onClick={handleToggleVideo}
          aria-pressed={!videoEnabled}
          aria-label={videoEnabled ? 'Turn camera off' : 'Turn camera on'}
          className={`inline-flex h-11 items-center gap-2 rounded-lg px-3.5 text-xs font-medium whitespace-nowrap cursor-pointer ${
            videoEnabled
              ? 'border border-[#243044] bg-[#161F30] text-white hover:bg-[#1F2B42]'
              : 'bg-red-600/20 text-red-300 border border-red-500/40 hover:bg-red-600/30'
          }`}
        >
          {videoEnabled ? <Video className="h-4 w-4" aria-hidden="true" /> : <VideoOff className="h-4 w-4" aria-hidden="true" />}
          <span>{videoEnabled ? 'Stop Video' : 'Start Video'}</span>
        </button>

        <button
          type="button"
          onClick={handleToggleScreenShare}
          aria-pressed={screenSharing}
          className={`inline-flex h-11 items-center gap-2 rounded-lg px-3.5 text-xs font-medium whitespace-nowrap cursor-pointer ${
            screenSharing
              ? 'bg-[#1D4ED8] text-white hover:bg-[#2563EB]'
              : 'border border-[#243044] bg-[#161F30] text-slate-200 hover:bg-[#1F2B42]'
          }`}
        >
          <MonitorUp className="h-4 w-4" aria-hidden="true" />
          <span>{screenSharing ? 'Stop Share' : 'Share Screen'}</span>
        </button>

        <button
          type="button"
          onClick={handleToggleRecording}
          aria-pressed={isRecording}
          className={`inline-flex h-11 items-center gap-2 rounded-lg px-3.5 text-xs font-medium whitespace-nowrap cursor-pointer ${
            isRecording
              ? 'bg-red-600/25 text-red-200 border border-red-500/50'
              : 'border border-[#243044] bg-[#161F30] text-slate-200 hover:bg-[#1F2B42]'
          }`}
        >
          {isRecording ? (
            <Square className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
          ) : (
            <CircleDot className="h-4 w-4" aria-hidden="true" />
          )}
          <span>{isRecording ? 'Stop Recording' : 'Record'}</span>
        </button>

        <div className="relative">
          <button
            type="button"
            onClick={() => setShowReactionPicker((v) => !v)}
            aria-expanded={showReactionPicker}
            className="inline-flex h-11 items-center gap-2 rounded-lg border border-[#243044] bg-[#161F30] px-3.5 text-xs font-medium text-slate-200 whitespace-nowrap hover:bg-[#1F2B42] cursor-pointer"
          >
            <Smile className="h-4 w-4" aria-hidden="true" />
            <span>React</span>
          </button>
          {showReactionPicker && (
            <div
              role="menu"
              className="absolute bottom-13 left-0 z-30 flex items-center gap-1 rounded-lg border border-[#243044] bg-[#0F1521] p-1.5 shadow-lg"
            >
              {REACTION_OPTIONS.map((label) => (
                <button
                  key={label}
                  role="menuitem"
                  type="button"
                  onClick={() => handleSendReaction(label)}
                  className="rounded-md px-2.5 py-1.5 text-xs font-medium text-slate-200 whitespace-nowrap hover:bg-[#1D273A] cursor-pointer"
                >
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>

        <button
          type="button"
          onClick={handleToggleHand}
          aria-pressed={handRaised}
          className={`inline-flex h-11 items-center gap-2 rounded-lg px-3.5 text-xs font-medium whitespace-nowrap cursor-pointer ${
            handRaised
              ? 'bg-amber-500/20 text-amber-200 border border-amber-400/40'
              : 'border border-[#243044] bg-[#161F30] text-slate-200 hover:bg-[#1F2B42]'
          }`}
        >
          <Hand className="h-4 w-4" aria-hidden="true" />
          <span>{handRaised ? 'Lower Hand' : 'Raise Hand'}</span>
        </button>

        <button
          type="button"
          onClick={() => {
            if (drawerOpen && drawerTab === 'whiteboard') setDrawerOpen(false);
            else {
              setDrawerTab('whiteboard');
              setDrawerOpen(true);
            }
          }}
          className="inline-flex h-11 items-center gap-2 rounded-lg border border-[#243044] bg-[#161F30] px-3.5 text-xs font-medium text-slate-200 whitespace-nowrap hover:bg-[#1F2B42] cursor-pointer"
        >
          <PenTool className="h-4 w-4" aria-hidden="true" />
          <span>Board</span>
        </button>

        <button
          type="button"
          onClick={() => {
            if (drawerOpen && drawerTab === 'chat') setDrawerOpen(false);
            else {
              setDrawerTab('chat');
              setDrawerOpen(true);
            }
          }}
          className="inline-flex h-11 items-center gap-2 rounded-lg border border-[#243044] bg-[#161F30] px-3.5 text-xs font-medium text-slate-200 whitespace-nowrap hover:bg-[#1F2B42] cursor-pointer"
        >
          <MessageSquare className="h-4 w-4" aria-hidden="true" />
          <span>Chat</span>
        </button>

        <button
          type="button"
          onClick={() => {
            if (drawerOpen && drawerTab === 'participants') setDrawerOpen(false);
            else {
              setDrawerTab('participants');
              setDrawerOpen(true);
            }
          }}
          className="inline-flex h-11 items-center gap-2 rounded-lg border border-[#243044] bg-[#161F30] px-3.5 text-xs font-medium text-slate-200 whitespace-nowrap hover:bg-[#1F2B42] cursor-pointer"
        >
          <Users className="h-4 w-4" aria-hidden="true" />
          <span>Mesh ({peers.length})</span>
        </button>

        <button
          type="button"
          onClick={onLeave}
          className="inline-flex h-11 items-center gap-2 rounded-lg bg-[#DC2626] px-4 text-xs font-semibold text-white whitespace-nowrap hover:bg-[#B91C1C] cursor-pointer"
        >
          <PhoneOff className="h-4 w-4" aria-hidden="true" />
          <span>Leave Call</span>
        </button>
      </footer>
    </div>
  );
};
