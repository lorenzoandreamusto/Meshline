import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeDataFrame,
  encodeDataFrame,
  reassembleBase64Chunks,
  sanitizeFileName,
  splitBase64Chunks,
} from './protocol';

test('encodeDataFrame and decodeDataFrame round-trip valid chat frames', () => {
  const encoded = encodeDataFrame({
    type: 'chat',
    id: 'msg-1',
    senderId: 'p_alpha123',
    senderName: 'Elena',
    timestamp: 1700000000000,
    payload: { text: 'Hello over P2P DataChannel' },
  });

  const decoded = decodeDataFrame(encoded);
  assert.ok(decoded);
  assert.equal(decoded.type, 'chat');
  assert.equal(decoded.senderName, 'Elena');
  assert.equal(decoded.payload.text, 'Hello over P2P DataChannel');
});

test('decodeDataFrame rejects invalid JSON and disallowed frame types', () => {
  assert.equal(decodeDataFrame('not-json'), null);
  assert.equal(
    decodeDataFrame(
      JSON.stringify({
        type: 'eval-script',
        id: 'x',
        senderId: 'p_1',
        payload: {},
      })
    ),
    null
  );
});

test('sanitizeFileName strips path traversal segments and unsafe characters', () => {
  assert.equal(sanitizeFileName('../../secrets/report (final).pdf'), 'report _final_.pdf');
  assert.equal(sanitizeFileName('C:\\Users\\demo\\notes.txt'), 'notes.txt');
});

test('splitBase64Chunks and reassembleBase64Chunks preserve binary payload bytes', () => {
  const payload = new Uint8Array(40000);
  for (let i = 0; i < payload.length; i++) {
    payload[i] = (i * 31) % 256;
  }

  const chunks = splitBase64Chunks(payload, 8192);
  assert.equal(chunks.length, 5);
  const restored = reassembleBase64Chunks(chunks);
  assert.deepEqual(restored, payload);
});

test('reassembleBase64Chunks returns null on malformed base64 without throwing', () => {
  assert.equal(reassembleBase64Chunks(['!!!not-valid-base64!!!']), null);
});

test('whiteboard-stroke-batch frame round-trips and multi-byte UTF-8 > 64KB is rejected', () => {
  const encoded = encodeDataFrame({
    type: 'whiteboard-stroke-batch',
    id: 'wbb-1',
    senderId: 'p_1',
    senderName: 'Alex',
    timestamp: 1700000000000,
    payload: {
      strokes: [{ x0: 0.1, y0: 0.2, x1: 0.3, y1: 0.4, color: '#F8FAFC', width: 2.5 }],
    },
  });
  const decoded = decodeDataFrame(encoded);
  assert.ok(decoded && decoded.type === 'whiteboard-stroke-batch');

  // 20,000 4-byte emoji chars = 40,000 UTF-16 units (< 65536) but 80,000 UTF-8 bytes (> 65536)
  const hugeUtf8 = JSON.stringify({
    type: 'chat',
    id: 'big-1',
    senderId: 'p_1',
    senderName: 'Alex',
    timestamp: 1,
    payload: { text: '🚀'.repeat(20000) },
  });
  assert.equal(decodeDataFrame(hugeUtf8), null);
});

