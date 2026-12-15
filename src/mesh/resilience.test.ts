import test from 'node:test';
import assert from 'node:assert/strict';
import { getBitrateProfileForLayer } from './bitrateControl';
import {
  TERMINAL_CLOSE_CODES,
  TokenBucketLimiter,
  computeReconnectDelayMs,
} from './reconnectingSocket';

test('computeReconnectDelayMs grows exponentially and caps at maxMs', () => {
  assert.equal(computeReconnectDelayMs(0, 500, 15000), 500);
  assert.equal(computeReconnectDelayMs(1, 500, 15000), 1000);
  assert.equal(computeReconnectDelayMs(2, 500, 15000), 2000);
  assert.equal(computeReconnectDelayMs(5, 500, 15000), 15000);
  assert.equal(computeReconnectDelayMs(9, 500, 15000), 15000);
});

test('TERMINAL_CLOSE_CODES covers all permanent rejections and excludes transient closes', () => {
  for (const code of [4001, 4003, 4004, 4008, 4009]) {
    assert.equal(TERMINAL_CLOSE_CODES.has(code), true);
  }
  for (const code of [1000, 1006, 1011]) {
    assert.equal(TERMINAL_CLOSE_CODES.has(code), false);
  }
});

test('TokenBucketLimiter allows bursts up to capacity and refills over time', () => {
  const limiter = new TokenBucketLimiter(3, 1000, 0);
  assert.equal(limiter.allow(0), true);
  assert.equal(limiter.allow(0), true);
  assert.equal(limiter.allow(0), true);
  assert.equal(limiter.allow(0), false); // Exhausted

  // After 400ms, 1.2 tokens refilled
  assert.equal(limiter.allow(400), true);
  assert.equal(limiter.allow(400), false);
});

test('adaptive bitrate layers map monotonically from 720p down to 180p', () => {
  const p720 = getBitrateProfileForLayer('720p');
  const p360 = getBitrateProfileForLayer('360p');
  const p180 = getBitrateProfileForLayer('180p');

  assert.ok(p720.maxBitrateBps > p360.maxBitrateBps);
  assert.ok(p360.maxBitrateBps > p180.maxBitrateBps);
  assert.equal(p720.scaleResolutionDownBy, 1);
  assert.equal(p360.scaleResolutionDownBy, 2);
  assert.equal(p180.scaleResolutionDownBy, 4);
});
