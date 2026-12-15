export const MAX_DATACHANNEL_BYTES = 64 * 1024;
export const FILE_CHUNK_RAW_BYTES = 16 * 1024;
export const MAX_SHARED_FILE_BYTES = 5 * 1024 * 1024; // 5 MB P2P browser limit

export type DataFrameType =
  | 'chat'
  | 'file-meta'
  | 'file-chunk'
  | 'reaction'
  | 'active-speaker'
  | 'topology-sync'
  | 'stream-manifest'
  | 'whiteboard-stroke'
  | 'whiteboard-stroke-batch'
  | 'whiteboard-clear'
  | 'e2ee-epoch';

export interface DataChannelFrame<TPayload = Record<string, unknown>> {
  type: DataFrameType;
  id: string;
  senderId: string;
  senderName: string;
  timestamp: number;
  payload: TPayload;
}

const ALLOWED_FRAME_TYPES = new Set<string>([
  'chat',
  'file-meta',
  'file-chunk',
  'reaction',
  'active-speaker',
  'topology-sync',
  'stream-manifest',
  'whiteboard-stroke',
  'whiteboard-stroke-batch',
  'whiteboard-clear',
  'e2ee-epoch',
]);

const textEncoder = new TextEncoder();

export function sanitizeFileName(raw: string): string {
  const base = raw.split(/[/\\]/).pop() ?? 'shared-file';
  const cleaned = base.replace(/[^a-zA-Z0-9._ -]/g, '_').trim().slice(0, 96);
  return cleaned.length > 0 ? cleaned : 'shared-file';
}

export function encodeDataFrame<T extends Record<string, unknown>>(
  frame: DataChannelFrame<T>
): string {
  if (!ALLOWED_FRAME_TYPES.has(frame.type)) {
    throw new Error(`Unsupported DataChannel frame type: ${frame.type}`);
  }
  const encoded = JSON.stringify(frame);
  if (textEncoder.encode(encoded).byteLength > MAX_DATACHANNEL_BYTES) {
    throw new Error('Encoded DataChannel frame exceeds 64KB bound');
  }
  return encoded;
}

export function decodeDataFrame(raw: string): DataChannelFrame | null {
  if (!raw || textEncoder.encode(raw).byteLength > MAX_DATACHANNEL_BYTES) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<DataChannelFrame>;
    if (!parsed || typeof parsed !== 'object') return null;
    if (typeof parsed.type !== 'string' || !ALLOWED_FRAME_TYPES.has(parsed.type)) return null;
    if (typeof parsed.senderId !== 'string' || parsed.senderId.trim().length === 0) return null;
    if (typeof parsed.id !== 'string' || parsed.id.trim().length === 0) return null;
    if (!parsed.payload || typeof parsed.payload !== 'object') return null;

    return {
      type: parsed.type as DataFrameType,
      id: parsed.id.slice(0, 64),
      senderId: parsed.senderId.slice(0, 64),
      senderName:
        typeof parsed.senderName === 'string' && parsed.senderName.trim().length > 0
          ? parsed.senderName.trim().slice(0, 32)
          : 'Participant',
      timestamp: typeof parsed.timestamp === 'number' ? parsed.timestamp : Date.now(),
      payload: parsed.payload as Record<string, unknown>,
    };
  } catch {
    return null;
  }
}

export function splitBase64Chunks(bytes: Uint8Array, chunkSize = FILE_CHUNK_RAW_BYTES): string[] {
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length));
    let bin = '';
    for (let i = 0; i < slice.length; i++) {
      bin += String.fromCharCode(slice[i]);
    }
    chunks.push(btoa(bin));
  }
  return chunks.length > 0 ? chunks : [''];
}

export function reassembleBase64Chunks(chunks: string[]): Uint8Array | null {
  try {
    const decodedParts = chunks.map((b64) => {
      const bin = atob(b64);
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) {
        arr[i] = bin.charCodeAt(i);
      }
      return arr;
    });

    const totalLength = decodedParts.reduce((acc, part) => acc + part.length, 0);
    const output = new Uint8Array(totalLength);
    let cursor = 0;
    for (const part of decodedParts) {
      output.set(part, cursor);
      cursor += part.length;
    }
    return output;
  } catch {
    return null;
  }
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
