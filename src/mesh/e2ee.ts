/**
 * Zero-Knowledge Per-Frame End-to-End Encryption (AES-GCM-256 + HKDF-SHA256)
 *
 * Per-sender keys are derived from the URL fragment secret (#k=...), roomId,
 * rotating epoch counter, and sender peerId. The fragment secret never leaves
 * participants' browsers or crosses Cloudflare signaling infrastructure.
 */

const FRAME_MAGIC_BYTE = 0xa7;
const IV_LENGTH = 12;
const META_HEADER_LENGTH = 3; // [magic, epochByte, unencryptedHeaderLen]

function fromBase64Url(input: string): Uint8Array {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  const binary = atob(padded + '='.repeat(padLen));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Derives a distinct 256-bit AES-GCM CryptoKey per (room, epoch, senderId) via
 * HKDF-SHA256. Including `senderId` guarantees that no two peers ever encrypt
 * under the same AES-GCM key, preventing cross-peer nonce reuse.
 */
export async function deriveEpochCryptoKey(
  fragmentSecret: string,
  roomId: string,
  epoch: number,
  senderId = 'room'
): Promise<CryptoKey> {
  const subtle = globalThis.crypto.subtle;
  const rawSecret = fromBase64Url(fragmentSecret);
  if (rawSecret.byteLength < 16) {
    throw new Error('Fragment secret must be at least 128 bits');
  }

  const baseKey = await subtle.importKey(
    'raw',
    rawSecret.buffer as ArrayBuffer,
    'HKDF',
    false,
    ['deriveKey']
  );

  const encoder = new TextEncoder();
  const salt = encoder.encode(`meshline:room:${roomId.toLowerCase()}`);
  const info = encoder.encode(`meshline:e2ee:aes-gcm:epoch:${epoch}:peer:${senderId}`);

  return subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: salt.buffer as ArrayBuffer,
      info: info.buffer as ArrayBuffer,
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * Encrypts a media frame while keeping `unencryptedBytes` leading codec header
 * bytes intact (required for WebRTC packetizers) and authenticating those
 * header bytes as AES-GCM Additional Authenticated Data.
 */
export async function encryptMediaFrame(
  frameData: Uint8Array,
  key: CryptoKey,
  epoch: number,
  unencryptedBytes: number,
  frameCounter: number,
  instanceSalt?: number
): Promise<Uint8Array> {
  const headerLen = Math.max(0, Math.min(unencryptedBytes, frameData.byteLength, 255));
  const clearHeader = frameData.subarray(0, headerLen);
  const plaintext = frameData.subarray(headerLen);

  // 12-byte non-repeating IV: 4-byte instance salt + 4-byte epoch + 4-byte monotonic counter.
  // Combined with per-sender HKDF keys, this prevents both intra-sender and cross-peer IV reuse.
  const iv = new Uint8Array(IV_LENGTH);
  const view = new DataView(iv.buffer);
  if (typeof instanceSalt === 'number') {
    view.setUint32(0, instanceSalt >>> 0, false);
  } else {
    globalThis.crypto.getRandomValues(iv.subarray(0, 4));
  }
  view.setUint32(4, epoch >>> 0, false);
  view.setUint32(8, frameCounter >>> 0, false);

  const meta = new Uint8Array([FRAME_MAGIC_BYTE, epoch & 0xff, headerLen]);
  const aad = new Uint8Array(META_HEADER_LENGTH + headerLen);
  aad.set(meta, 0);
  aad.set(clearHeader, META_HEADER_LENGTH);

  const ciphertextBuf = await globalThis.crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: iv.buffer as ArrayBuffer,
      additionalData: aad.buffer as ArrayBuffer,
    },
    key,
    plaintext.slice().buffer as ArrayBuffer
  );
  const ciphertext = new Uint8Array(ciphertextBuf);

  // Wire layout: [clearHeader | ciphertext+tag | iv(12) | meta(3)]
  const out = new Uint8Array(headerLen + ciphertext.byteLength + IV_LENGTH + META_HEADER_LENGTH);
  out.set(clearHeader, 0);
  out.set(ciphertext, headerLen);
  out.set(iv, headerLen + ciphertext.byteLength);
  out.set(meta, headerLen + ciphertext.byteLength + IV_LENGTH);
  return out;
}

/**
 * Decrypts a media frame produced by `encryptMediaFrame`. Supports both sync
 * and async `keyLookup` so receivers can lazily derive keys across epoch transitions.
 */
export async function decryptMediaFrame(
  encryptedData: Uint8Array,
  keyLookup: (epochByte: number) => CryptoKey | undefined | Promise<CryptoKey | undefined>
): Promise<Uint8Array | null> {
  if (encryptedData.byteLength < IV_LENGTH + META_HEADER_LENGTH + 16) {
    return null;
  }

  const metaStart = encryptedData.byteLength - META_HEADER_LENGTH;
  const ivStart = metaStart - IV_LENGTH;

  const magic = encryptedData[metaStart];
  const epochByte = encryptedData[metaStart + 1];
  const headerLen = encryptedData[metaStart + 2];

  if (magic !== FRAME_MAGIC_BYTE || headerLen > ivStart) {
    return null;
  }

  const key = await keyLookup(epochByte);
  if (!key) {
    return null;
  }

  const clearHeader = encryptedData.subarray(0, headerLen);
  const ciphertext = encryptedData.subarray(headerLen, ivStart);
  const iv = encryptedData.subarray(ivStart, metaStart);
  const meta = encryptedData.subarray(metaStart);

  const aad = new Uint8Array(META_HEADER_LENGTH + headerLen);
  aad.set(meta, 0);
  aad.set(clearHeader, META_HEADER_LENGTH);

  try {
    const plainBuf = await globalThis.crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: iv.slice().buffer as ArrayBuffer,
        additionalData: aad.buffer as ArrayBuffer,
      },
      key,
      ciphertext.slice().buffer as ArrayBuffer
    );
    const plain = new Uint8Array(plainBuf);
    const restored = new Uint8Array(headerLen + plain.byteLength);
    restored.set(clearHeader, 0);
    restored.set(plain, headerLen);
    return restored;
  } catch {
    return null;
  }
}

export function getUnencryptedHeaderLength(
  kind: 'audio' | 'video',
  isKeyFrame: boolean,
  frameBytes?: Uint8Array
): number {
  if (kind === 'audio') return 1; // Opus TOC byte
  // Detect H.264 Annex-B start codes (00 00 00 01 + 1-byte NAL header, or 00 00 01 + 1-byte NAL)
  if (frameBytes && frameBytes.byteLength >= 5) {
    if (
      frameBytes[0] === 0 &&
      frameBytes[1] === 0 &&
      frameBytes[2] === 0 &&
      frameBytes[3] === 1
    ) {
      return 5;
    }
    if (frameBytes[0] === 0 && frameBytes[1] === 0 && frameBytes[2] === 1) {
      return 4;
    }
  }
  return isKeyFrame ? 10 : 3; // VP8 uncompressed data chunk prefix
}
