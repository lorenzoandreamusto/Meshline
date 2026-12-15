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
