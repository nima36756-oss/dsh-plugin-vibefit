// GIF frame planner tests (Task 8).
//
// `GifFramePlanner` drives the decoded GIF frames against the practice
// clock purely: a nearest-neighbour 32×32 diff series, a bilateral/unilateral
// classification, and an eased frame lookup. Synthetic diff series keep these
// tests about the arithmetic, not about a specific GIF decoder.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadClient } from './helpers/load-client.mjs';

const { computeDiffSeries, analyze, currentFrameIndex } = loadClient().GifFramePlanner;

// Results minted inside the vm sandbox carry a foreign Object.prototype, so
// deep-compare through JSON to normalise them.
const plain = (value) => JSON.parse(JSON.stringify(value));

const HOLD = { mode: 'hold', unilateral: true, reps: 2, moveSec: 4, holdSec: 8, relaxSec: 3.2 };
// Binary-exact timings keep cross-rep comparisons free of fp boundary noise.
const RHYTHMIC = { mode: 'rhythmic', unilateral: false, reps: 6, moveSec: 2, holdSec: 0, relaxSec: 2 };

test('compute-diff-series-nearest-thumbnail-sum', () => {
  // Two 4×4 grayscale frames differing only in the bottom-right two pixels.
  // Nearest-neighbour upsampling to 32×32 maps those pixels to the cells
  // where sy=3 (gy 24..31) and sx∈{2,3} (gx 16..31): 8 × 16 = 128 cells,
  // each contributing |200−0| = 200 → 25600.
  const w = 4;
  const h = 4;
  const a = new Uint8Array(16);
  const b = new Uint8Array(16);
  b[14] = 200;
  b[15] = 200;

  const diffs = computeDiffSeries([a, b], w, h);
  assert.ok(ArrayBuffer.isView(diffs), 'returns a typed-array (numeric) series');
  assert.equal(diffs.length, 1);
  assert.equal(diffs[0], 25600);

  // Empty / single-frame inputs are safe sentinels.
  assert.equal(computeDiffSeries([], w, h).length, 0);
  assert.equal(computeDiffSeries([a], w, h).length, 0);
});

test('bilateral-detected', () => {
  const N = 50;
  const diffs = new Float64Array(N - 1).fill(20);
  diffs[5] = 100; // left peak
  diffs[40] = 100; // right peak
  diffs[25] = 1; // unique mid valley
  const plan = analyze(diffs, N);
  assert.equal(plan.kind, 'bilateral');
  assert.ok(plan.split >= Math.floor(0.38 * N) && plan.split <= Math.ceil(0.62 * N), 'split in mid-section');
  assert.equal(plan.split, 25, 'split lands on the unique valley');
});

test('unilateral-peak-idx', () => {
  const N = 8;
  const diffs = new Float64Array([5, 10, 50, 20, 8, 6, 5]);
  const plan = analyze(diffs, N);
  assert.equal(plan.kind, 'unilateral');
  assert.equal(plan.peakIdx, 2, 'peak index is the argmax');
});

test('hold-locks-peak', () => {
  const plan = { kind: 'unilateral', peakIdx: 40 };
  const ex = { practice: HOLD };
  for (const t of [4, 6, 10, 11.9]) {
    assert.equal(currentFrameIndex(plan, ex, t), 40, `t=${t} locks peakIdx`);
  }
});

test('ease-monotonic-move', () => {
  const plan = { kind: 'unilateral', peakIdx: 60 };
  const ex = { practice: HOLD };
  const idxs = [0, 0.5, 1, 1.5, 2, 3, 3.9].map((t) => currentFrameIndex(plan, ex, t));
  for (let i = 1; i < idxs.length; i++) assert.ok(idxs[i] >= idxs[i - 1], 'monotonic toward peak');
  assert.equal(idxs[0], 0, 'starts at frame 0');
  assert.equal(idxs[idxs.length - 1], 60, 'reaches peak by move end (ease-out)');
});

test('rhythmic-repeats', () => {
  const plan = { kind: 'unilateral', peakIdx: 60 };
  const ex = { practice: RHYTHMIC };
  const repTotal = 4;
  assert.equal(currentFrameIndex(plan, ex, 0), 0);
  assert.equal(currentFrameIndex(plan, ex, 2), 60, 'move end is the peak');
  assert.equal(currentFrameIndex(plan, ex, 4), 0, 'rep end returns to 0');
  // A phase inside one rep maps identically in the next rep.
  assert.equal(currentFrameIndex(plan, ex, 1), currentFrameIndex(plan, ex, 1 + repTotal));
  assert.equal(currentFrameIndex(plan, ex, 1), currentFrameIndex(plan, ex, 1 + 2 * repTotal));
});

test('analyze-empty-and-flat-are-safe', () => {
  assert.deepEqual(plain(analyze([], 0)), { kind: 'unilateral', peakIdx: 0 });
  assert.deepEqual(plain(analyze([], 2)), { kind: 'unilateral', peakIdx: 0 });
  assert.equal(analyze(new Float64Array([0, 0, 0, 0]), 5).kind, 'unilateral');
});