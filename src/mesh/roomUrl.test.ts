import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildRoomPath,
  extractKeyFromHash,
  generateFragmentKey,
  generateRoomId,
  isValidRoomId,
  parseJoinInput,
} from './roomUrl';

test('generateRoomId produces valid xxx-xxxx-xxx format', () => {
  const id = generateRoomId();
  assert.match(id, /^[a-z0-9]{3}-[a-z0-9]{4}-[a-z0-9]{3}$/);
  assert.equal(isValidRoomId(id), true);
});

test('generateFragmentKey creates high-entropy URL-safe key extractable from hash', () => {
  const key = generateFragmentKey();
  assert.ok(key.length >= 32);
  assert.equal(extractKeyFromHash(`#k=${key}`), key);
  assert.equal(extractKeyFromHash('#k=too-short'), null);
});

test('parseJoinInput accepts plain room code and full invite URL with fragment key', () => {
  const key = generateFragmentKey();
  const parsedCode = parseJoinInput('  abc-1234-xyz  ');
  assert.deepEqual(parsedCode, { roomId: 'abc-1234-xyz', fragmentKey: null });

  const fullUrl = `https://meshline.workers.dev${buildRoomPath('abc-1234-xyz', key)}`;
  const parsedUrl = parseJoinInput(fullUrl);
  assert.deepEqual(parsedUrl, { roomId: 'abc-1234-xyz', fragmentKey: key });
});

test('parseJoinInput rejects empty, malformed, or path-traversal room inputs', () => {
  assert.equal(parseJoinInput(''), null);
  assert.equal(parseJoinInput('ab'), null);
  assert.equal(parseJoinInput('../../etc/passwd'), null);
  assert.equal(parseJoinInput('https://example.com/not-a-room'), null);
});
