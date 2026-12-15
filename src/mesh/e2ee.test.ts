import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decryptMediaFrame,
  deriveEpochCryptoKey,
  encryptMediaFrame,
  getUnencryptedHeaderLength,
} from './e2ee';
import { generateFragmentKey } from './roomUrl';

test('HKDF + AES-GCM-256 encrypts and decrypts media frames while keeping codec header intact', async () => {
  const secret = generateFragmentKey();
  const roomId = 'k4m-9x2p-q7r';
  const key = await deriveEpochCryptoKey(secret, roomId, 1);

  const rawFrame = new Uint8Array(256);
  for (let i = 0; i < rawFrame.length; i++) rawFrame[i] = (i * 17) & 0xff;

  const headerLen = getUnencryptedHeaderLength('video', true);
  const encrypted = await encryptMediaFrame(rawFrame, key, 1, headerLen, 42);

  // Leading codec header bytes must remain plaintext for WebRTC packetization
  assert.deepEqual(encrypted.subarray(0, headerLen), rawFrame.subarray(0, headerLen));
  // Encrypted payload must differ from plaintext
  assert.notDeepEqual(
    encrypted.subarray(headerLen, rawFrame.length),
    rawFrame.subarray(headerLen)
  );

  const decrypted = await decryptMediaFrame(encrypted, (epoch) => (epoch === 1 ? key : undefined));
  assert.ok(decrypted);
  assert.deepEqual(decrypted, rawFrame);
});

test('epoch rotation prevents departed peers with old keys from decrypting new frames', async () => {
  const secret = generateFragmentKey();
  const roomId = 'abc-1234-xyz';
  const epoch1Key = await deriveEpochCryptoKey(secret, roomId, 1);
  const epoch2Key = await deriveEpochCryptoKey(secret, roomId, 2);

  const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
  const encryptedEpoch2 = await encryptMediaFrame(payload, epoch2Key, 2, 1, 7);

  // Attempt to decrypt epoch 2 frame using only epoch 1 key -> must fail
  const rejected = await decryptMediaFrame(encryptedEpoch2, () => epoch1Key);
  assert.equal(rejected, null);

  // Decrypt with epoch 2 key -> succeeds
  const accepted = await decryptMediaFrame(encryptedEpoch2, (e) => (e === 2 ? epoch2Key : undefined));
  assert.deepEqual(accepted, payload);
});

test('tampering with unencrypted codec header bytes breaks AES-GCM AAD verification', async () => {
  const secret = generateFragmentKey();
  const key = await deriveEpochCryptoKey(secret, 'room-tamper', 1);
  const payload = new Uint8Array(64).fill(9);

  const encrypted = await encryptMediaFrame(payload, key, 1, 3, 1);
  encrypted[0] ^= 0xff; // Flip a bit in unencrypted header byte

  const decrypted = await decryptMediaFrame(encrypted, () => key);
  assert.equal(decrypted, null);
});

test('per-sender HKDF key isolation prevents cross-sender key reuse and supports async keyLookup', async () => {
  const secret = generateFragmentKey();
  const roomId = 'room-senders';
  const keyPeerA = await deriveEpochCryptoKey(secret, roomId, 1, 'peer-A');
  const keyPeerB = await deriveEpochCryptoKey(secret, roomId, 1, 'peer-B');

  const frame = new Uint8Array(48).fill(0x5a);
  const encryptedByA = await encryptMediaFrame(frame, keyPeerA, 1, 3, 1, 0x12345678);

  const wrongSender = await decryptMediaFrame(encryptedByA, async () => keyPeerB);
  assert.equal(wrongSender, null);

  const rightSender = await decryptMediaFrame(encryptedByA, async () => keyPeerA);
  assert.deepEqual(rightSender, frame);
});

test('getUnencryptedHeaderLength preserves H.264 Annex-B 4-byte start code + NAL header', () => {
  const annexBFrame = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x99, 0xaa]);
  assert.equal(getUnencryptedHeaderLength('video', true, annexBFrame), 5);
  const shortStartCode = new Uint8Array([0x00, 0x00, 0x01, 0x41, 0x11, 0x22]);
  assert.equal(getUnencryptedHeaderLength('video', false, shortStartCode), 4);
});

