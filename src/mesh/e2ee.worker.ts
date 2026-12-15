/// <reference lib="webworker" />
import {
  decryptMediaFrame,
  deriveEpochCryptoKey,
  encryptMediaFrame,
  getUnencryptedHeaderLength,
} from './e2ee';

interface RTCRtpEncodedFrame {
  data: ArrayBuffer;
  type?: 'key' | 'delta' | 'empty';
}

interface RTCTransformEvent extends Event {
  transformer: {
    readable: ReadableStream<RTCRtpEncodedFrame>;
    writable: WritableStream<RTCRtpEncodedFrame>;
    options: {
      operation: 'encrypt' | 'decrypt';
      kind: 'audio' | 'video';
      peerId?: string;
    };
  };
}

let fragmentSecret: string | null = null;
let roomId = '';
let selfPeerId = 'room';
let currentEpoch = 1;
let frameCounter = 0;

// Random per-worker 32-bit salt so reconnects within the same epoch never reuse an IV
const saltBytes = new Uint32Array(1);
globalThis.crypto.getRandomValues(saltBytes);
const instanceSalt = saltBytes[0] >>> 0;

const MAX_CACHED_KEYS = 64;
const epochKeys = new Map<string, CryptoKey>();

function epochDistance(a: number, b: number): number {
  const diff = Math.abs((a & 0xff) - (b & 0xff));
  return Math.min(diff, 250 - diff);
}

async function ensureEpochKey(epoch: number, senderId: string): Promise<CryptoKey | undefined> {
  const byteEpoch = epoch & 0xff;
  const cacheKey = `${senderId}:${byteEpoch}`;
  const cached = epochKeys.get(cacheKey);
  if (cached) return cached;
  if (!fragmentSecret || !roomId) return undefined;

  const derived = await deriveEpochCryptoKey(fragmentSecret, roomId, byteEpoch, senderId);
  epochKeys.set(cacheKey, derived);
  if (epochKeys.size > MAX_CACHED_KEYS) {
    const oldest = epochKeys.keys().next().value;
    if (typeof oldest === 'string' && oldest !== cacheKey) {
      epochKeys.delete(oldest);
    }
  }
  return derived;
}

self.onmessage = async (event: MessageEvent) => {
  const msg = event.data as {
    type: 'init-key' | 'rotate-epoch';
    fragmentSecret?: string;
    roomId?: string;
    selfPeerId?: string;
    epoch?: number;
  };

  if (msg.type === 'init-key' && msg.fragmentSecret && msg.roomId) {
    fragmentSecret = msg.fragmentSecret;
    roomId = msg.roomId;
    selfPeerId = msg.selfPeerId || 'room';
    currentEpoch = msg.epoch ?? 1;
    epochKeys.clear();
    await ensureEpochKey(currentEpoch, selfPeerId);
    self.postMessage({ type: 'e2ee-ready', epoch: currentEpoch });
    return;
  }

  if (msg.type === 'rotate-epoch' && typeof msg.epoch === 'number') {
    currentEpoch = msg.epoch;
    await ensureEpochKey(currentEpoch, selfPeerId);
    self.postMessage({ type: 'e2ee-rotated', epoch: currentEpoch });
  }
};

// Standard WebRTC Encoded Transform handler (RTCRtpScriptTransform)
(self as unknown as { onrtctransform?: (ev: RTCTransformEvent) => void }).onrtctransform = (
  event: RTCTransformEvent
) => {
  const { readable, writable, options } = event.transformer;
  const operation = options?.operation ?? 'encrypt';
  const kind = options?.kind ?? 'video';
  const transformPeerId = options?.peerId;

  const transformStream = new TransformStream<RTCRtpEncodedFrame, RTCRtpEncodedFrame>({
    async transform(frame, controller) {
      if (!frame.data || frame.data.byteLength === 0) {
        return;
      }

      // Fail-closed: never emit plaintext or raw ciphertext before keys are initialized
      if (!fragmentSecret) {
        return;
      }

      const bytes = new Uint8Array(frame.data);

      if (operation === 'encrypt') {
        const senderKeyId = transformPeerId || selfPeerId;
        const key = await ensureEpochKey(currentEpoch, senderKeyId);
        if (!key) {
          return;
        }
        const headerLen = getUnencryptedHeaderLength(kind, frame.type === 'key', bytes);
        const encrypted = await encryptMediaFrame(
          bytes,
          key,
          currentEpoch,
          headerLen,
          ++frameCounter,
          instanceSalt
        );
        frame.data = encrypted.buffer.slice(
          encrypted.byteOffset,
          encrypted.byteOffset + encrypted.byteLength
        ) as ArrayBuffer;
        controller.enqueue(frame);
      } else {
        const senderKeyId = transformPeerId || 'room';
        const decrypted = await decryptMediaFrame(bytes, async (epochByte) => {
          // Only derive/accept epochs within +/-2 of active epoch to block stale departed keys
          if (epochDistance(epochByte, currentEpoch) > 2) return undefined;
          return ensureEpochKey(epochByte, senderKeyId);
        });
        if (decrypted) {
          frame.data = decrypted.buffer.slice(
            decrypted.byteOffset,
            decrypted.byteOffset + decrypted.byteLength
          ) as ArrayBuffer;
          controller.enqueue(frame);
        }
        // Drop unauthenticated or out-of-window epoch frames silently
      }
    },
  });

  void readable.pipeThrough(transformStream).pipeTo(writable).catch(() => {});
};
