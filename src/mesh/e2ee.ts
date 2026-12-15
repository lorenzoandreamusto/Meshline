/**
 * Zero-Knowledge Per-Frame End-to-End Encryption (AES-GCM-256 + HKDF-SHA256)
 *
 * Keys are derived purely from the URL fragment secret (#k=...), roomId, and
 * rotating epoch counter. Even elected Super-Nodes relaying tracks in Hybrid
 * Mesh mode cannot decrypt audio or video payloads.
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

export async function deriveEpochCryptoKey(
  fragmentSecret: string,
  roomId: string,
  epoch: number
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
  const info = encoder.encode(`meshline:e2ee:aes-gcm:epoch:${epoch}`);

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
 * bytes intact (required for WebRTC VP8/H.264/Opus packetizers & Super-Node relays)
 * and authenticating those header bytes as AES-GCM Additional Authenticated Data.
 */
export async function encryptMediaFrame(
  frameData: Uint8Array,
  key: CryptoKey,
  epoch: number,
  unencryptedBytes: number,
  frameCounter: number
): Promise<Uint8Array> {
  const headerLen = Math.max(0, Math.min(unencryptedBytes, frameData.byteLength, 255));
  const clearHeader = frameData.subarray(0, headerLen);
  const plaintext = frameData.subarray(headerLen);

  // Deterministic non-repeating 12-byte IV: 4-byte random salt + 8-byte counter/epoch
  const iv = new Uint8Array(IV_LENGTH);
  globalThis.crypto.getRandomValues(iv.subarray(0, 4));
  const view = new DataView(iv.buffer);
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
  // Keeping clearHeader at byte 0 allows WebRTC RTP packetizers to parse codec framing untouched.
  const out = new Uint8Array(headerLen + ciphertext.byteLength + IV_LENGTH + META_HEADER_LENGTH);
  out.set(clearHeader, 0);
  out.set(ciphertext, headerLen);
  out.set(iv, headerLen + ciphertext.byteLength);
  out.set(meta, headerLen + ciphertext.byteLength + IV_LENGTH);
  return out;
}

/**
 * Decrypts a media frame produced by `encryptMediaFrame`. Verifies both the
 * ciphertext authentication tag and the unencrypted codec header bytes (AAD).
 */
export async function decryptMediaFrame(
  encryptedData: Uint8Array,
  keyLookup: (epochByte: number) => CryptoKey | undefined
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

  const key = keyLookup(epochByte);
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

export function getUnencryptedHeaderLength(kind: 'audio' | 'video', isKeyFrame: boolean): number {
  if (kind === 'audio') return 1; // Opus TOC byte
  return isKeyFrame ? 10 : 3; // VP8/VP9/AV1 safe header prefix
}
