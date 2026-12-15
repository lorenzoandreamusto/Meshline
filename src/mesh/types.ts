export type MeshMode = 'full-mesh' | 'hybrid-tree';
export type PeerRole = 'mesh-peer' | 'super-node' | 'leaf';
export type EdgeKind = 'direct' | 'backbone' | 'relay';
export type VideoLayer = '720p' | '360p' | '180p';

export interface PeerMetrics {
  peerId: string;
  name: string;
  uplinkKbps: number;
  rttMs: number;
  packetLoss: number;
  joinedAt: number;
  isHost: boolean;
  screenSharing: boolean;
  audioEnabled?: boolean;
  videoEnabled?: boolean;
  handRaised?: boolean;
}

export interface MeshEdge {
  from: string;
  to: string;
  kind: EdgeKind;
  relayVia?: string;
}

export interface NodeAssignment {
  peerId: string;
  role: PeerRole;
  score: number;
  parentSuperNode?: string;
  assignedLeaves?: string[];
  outboundStreams: number;
  targetVideoLayer: VideoLayer;
}

export interface MeshPlan {
  mode: MeshMode;
  peerCount: number;
  superNodeIds: string[];
  nodes: NodeAssignment[];
  edges: MeshEdge[];
  totalConnections: number;
  fullMeshBaseline: number;
  maxOutboundDegree: number;
}

export interface ChatMessage {
  id: string;
  senderId: string;
  senderName: string;
  text: string;
  sentAt: number;
  transport: 'p2p-datachannel' | 'signaling-fallback';
}

export interface SharedFileItem {
  transferId: string;
  senderId: string;
  senderName: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  receivedChunks: number;
  totalChunks: number;
  complete: boolean;
  downloadUrl?: string;
  sentAt: number;
}

export type PeerConnectionStatus = 'local' | 'connecting' | 'p2p-connected' | 'signaling-only' | 'failed';
