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
    };
  };
}

let fragmentSecret: string | null = null;
let roomId = '';
let currentEpoch = 1;
let frameCounter = 0;
const epochKeys = new Map<number, CryptoKey>();

async function ensureEpochKey(epoch: number): Promise<CryptoKey | undefined> {
  const byteEpoch = epoch & 0xff;
  const cached = epochKeys.get(byteEpoch);
  if (cached) return cached;
  if (!fragmentSecret || !roomId) return undefined;

  const derived = await deriveEpochCryptoKey(fragmentSecret, roomId, byteEpoch);
  epochKeys.set(byteEpoch, derived);
  // Keep at most 4 recent epoch keys in memory during brief rotation overlap
  if (epochKeys.size > 4) {
    const oldest = epochKeys.keys().next().value;
    if (typeof oldest === 'number' && oldest !== (currentEpoch & 0xff)) {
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
    epoch?: number;
  };

  if (msg.type === 'init-key' && msg.fragmentSecret && msg.roomId) {
    fragmentSecret = msg.fragmentSecret;
    roomId = msg.roomId;
    currentEpoch = msg.epoch ?? 1;
    await ensureEpochKey(currentEpoch);
    self.postMessage({ type: 'e2ee-ready', epoch: currentEpoch });
    return;
  }

  if (msg.type === 'rotate-epoch' && typeof msg.epoch === 'number') {
    currentEpoch = msg.epoch;
    await ensureEpochKey(currentEpoch);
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

  const transformStream = new TransformStream<RTCRtpEncodedFrame, RTCRtpEncodedFrame>({
    async transform(frame, controller) {
      if (!fragmentSecret || !frame.data || frame.data.byteLength === 0) {
        controller.enqueue(frame);
        return;
      }

      const bytes = new Uint8Array(frame.data);

      if (operation === 'encrypt') {
        const key = await ensureEpochKey(currentEpoch);
        if (!key) {
          controller.enqueue(frame);
          return;
        }
        const headerLen = getUnencryptedHeaderLength(kind, frame.type === 'key');
        const encrypted = await encryptMediaFrame(
          bytes,
          key,
          currentEpoch,
          headerLen,
          ++frameCounter
        );
        frame.data = encrypted.buffer.slice(
          encrypted.byteOffset,
          encrypted.byteOffset + encrypted.byteLength
        ) as ArrayBuffer;
        controller.enqueue(frame);
      } else {
        const decrypted = await decryptMediaFrame(bytes, (epochByte) => epochKeys.get(epochByte));
        if (decrypted) {
          frame.data = decrypted.buffer.slice(
            decrypted.byteOffset,
            decrypted.byteOffset + decrypted.byteLength
          ) as ArrayBuffer;
          controller.enqueue(frame);
        }
        // Drop unauthenticated/wrong-epoch frames silently
      }
    },
  });

  void readable.pipeThrough(transformStream).pipeTo(writable).catch(() => {});
};
