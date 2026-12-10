// GIF frame planner tests (Task 8) + v2 phase lookups (Task 3).
//
// `GifFramePlanner` drives the decoded GIF frames against the practice
// clock purely: a nearest-neighbour 32×32 diff series, a bilateral/unilateral
// classification, and an eased frame lookup. Synthetic diff series keep these
// tests about the arithmetic, not about a specific GIF decoder.
//
// v2: picture, text and sound all read ONE timeline — `phases[]` /
// `introCues[]` of data/exercises.json — so `phaseAt` / `phaseLabel` /
// `setLabel` and the v2 branch of `currentFrameIndex` are pinned here
// against the shipped library.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadClient } from './helpers/load-client.mjs';

const plannerClient = loadClient();
const { computeDiffSeries, analyze, currentFrameIndex } = plannerClient.GifFramePlanner;

const LIB = JSON.parse(readFileSync(new URL('../data/exercises.json', import.meta.url), 'utf8'));
const byId = (id) => LIB.exercises.find((ex) => ex.id === id);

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
// ═════════════════════════════════════════════════════════════════════════
// v2 timeline lookups (Task 3) — the phases[] table is the single time
// source for the picture, the phase label and the set badge.
// ═════════════════════════════════════════════════════════════════════════

test('phase-at-boundaries', () => {
  const { phaseAt } = plannerClient;
  assert.equal(typeof phaseAt, 'function', 'phaseAt is exposed on __test');
  const neck = byId('neck_side_stretch');
  // onboarding (before the first phase) and the done bell (endSec is
  // exclusive) are outside every phase
  assert.equal(phaseAt(neck, 0), null, 'onboarding has no phase');
  assert.equal(phaseAt(neck, 21.78), null, 'just before practiceStartSec');
  assert.equal(phaseAt(neck, 21.79).kind, 'move', 'exactly at startSec the NEW phase wins');
  assert.equal(phaseAt(neck, 25.239).kind, 'move', 'just before the hold');
  assert.equal(phaseAt(neck, 25.24).kind, 'hold', 'hold starts exactly at its startSec');
  assert.equal(phaseAt(neck, 45.239).kind, 'hold');
  assert.equal(phaseAt(neck, 45.24).kind, 'relax');
  assert.equal(phaseAt(neck, 47.44).kind, 'rest');
  assert.equal(phaseAt(neck, 49.44).kind, 'move', 'second set');
  assert.equal(phaseAt(neck, 60).set, 2);
  assert.equal(phaseAt(neck, 60).side, 'right', 'set 2 is the right side (M60: side = the stretched side)');
  assert.equal(phaseAt(neck, 77.29), null, 'at bellDoneAtSec the practice is over');
  assert.equal(phaseAt(neck, 400), null);
  // it returns the phases[] element itself (identity), not a copy
  assert.equal(phaseAt(neck, 30), neck.phases[1]);
  // degenerate inputs never throw
  assert.equal(phaseAt(neck, NaN), null);
  assert.equal(phaseAt(neck, -1), null);
  assert.equal(phaseAt({}, 5), null);
  assert.equal(phaseAt(null, 5), null);
  assert.equal(phaseAt({ phases: [] }, 5), null);
  assert.equal(phaseAt({ phases: [{ kind: 'walk', startSec: 1, endSec: 2 }] }, 1.5).kind, 'walk');
  // the whole library: every phase is reachable at its own startSec and
  // one tick before its endSec, and nothing is reachable past bellDoneAtSec
  for (const ex of LIB.exercises) {
    ex.phases.forEach((phase, i) => {
      assert.equal(phaseAt(ex, phase.startSec), phase, `${ex.id} phases[${i}] at startSec`);
      assert.equal(phaseAt(ex, phase.endSec - 1e-3), phase, `${ex.id} phases[${i}] before endSec`);
      if (i > 0) assert.equal(phaseAt(ex, phase.startSec - 1e-3), ex.phases[i - 1], `${ex.id} phases[${i}] −ε`);
    });
    assert.equal(phaseAt(ex, ex.timeline.bellDoneAtSec), null, `${ex.id} at bellDoneAtSec`);
    assert.equal(phaseAt(ex, ex.timeline.practiceStartSec), ex.phases[0], `${ex.id} at practiceStartSec`);
  }
});

test('phase-label-vocabulary', () => {
  const { phaseLabel } = plannerClient;
  assert.equal(typeof phaseLabel, 'function', 'phaseLabel is exposed on __test');
  const EXPECTED = {
    move: '慢慢到位',
    hold: '定格保持',
    relax: '慢慢回正', // stretch skeleton
    rest: '休息',
    contract: '收',
    inhale: '吸',
    exhale: '呼',
    raise: '抬',
    lower: '落',
    walk: '走动',
    gaze_blink: '远眺眨眼',
    rub_hands: '搓手',
    cup_warm: '温敷',
  };
  // every kind of the vocabulary, on a neutral skeleton
  for (const [kind, label] of Object.entries(EXPECTED)) {
    assert.equal(phaseLabel({ skeleton: 'stretch_bilateral2' }, { kind }), label, `kind ${kind}`);
  }
  // `relax` is overloaded: the isometric skeleton releases (放), a stretch
  // returns to neutral (慢慢回正)
  const chin = byId('chin_tuck');
  assert.equal(chin.skeleton, 'isometric10');
  assert.equal(phaseLabel(chin, chin.phases[1]), '放', 'isometric relax → 放');
  assert.equal(phaseLabel(chin, { kind: 'relax' }), '放');
  assert.equal(phaseLabel({ skeleton: 'isometric10' }, { kind: 'relax' }), '放');
  assert.equal(phaseLabel(byId('neck_side_stretch'), { kind: 'relax' }), '慢慢回正');
  // the shipped library, end to end: every phase maps onto the vocabulary
  // and no label leaks Latin letters (no English in the UI)
  const seen = new Set();
  for (const ex of LIB.exercises) {
    for (const phase of ex.phases) {
      const label = phaseLabel(ex, phase);
      assert.ok(!/[A-Za-z]/.test(label), `${ex.id} ${phase.kind} → "${label}" has no English`);
      assert.ok(Object.values(EXPECTED).includes(label) || (phase.kind === 'relax' && label === '放'), `${ex.id} ${phase.kind} → "${label}"`);
      seen.add(`${phase.kind}=${label}`);
    }
  }
  assert.equal(seen.size, 14, 'all 13 kinds of the library + the isometric relax variant are covered');
  // nothing to label
  assert.equal(phaseLabel(chin, null), '');
  assert.equal(phaseLabel(chin, {}), '');
  assert.equal(phaseLabel(chin, { kind: 'something_new' }), '');
});

test('set-label-bilateral', () => {
  const { setLabel } = plannerClient;
  assert.equal(typeof setLabel, 'function', 'setLabel is exposed on __test');
  // M60: `side` names the STRETCHED side. The neck script pulls the head to
  // the right shoulder first (「带向右肩，感到左侧脖子拉长」), so set 1 is the
  // left side and set 2 the right one.
  const neck = byId('neck_side_stretch');
  assert.equal(setLabel(neck.phases[0], neck), '左 · 1/2');
  assert.equal(setLabel(neck.phases[1], neck), '左 · 1/2', 'the whole first set');
  assert.equal(setLabel(neck.phases[4], neck), '右 · 2/2');
  assert.equal(setLabel(neck.phases[7], neck), '右 · 2/2');
  // side only → just the side; set only / neither → nothing
  assert.equal(setLabel({ side: 'left' }), '左');
  assert.equal(setLabel({ side: 'right' }), '右');
  assert.equal(setLabel({ set: 1 }), '');
  assert.equal(setLabel({}), '');
  assert.equal(setLabel(null), '');
  // without the exercise the set count is unknown: the side alone
  assert.equal(setLabel({ set: 1, side: 'right' }), '右');
  // unknown side words never leak English
  assert.equal(setLabel({ side: 'RIGHT', set: 1 }), '');
});

// ═════════════════════════════════════════════════════════════════════════
// Lock plan: which decoded frame is the peak POSE the hold freezes on.
// Synthetic diff series model real single-rep GIFs.
// ═════════════════════════════════════════════════════════════════════════

// diffs[from..to] = value
function segments(N, parts) {
  const diffs = new Float64Array(N - 1);
  for (const [from, to, value] of parts) for (let i = from; i <= to; i++) diffs[i] = value;
  return diffs;
}

// 30 frames: neutral 0..5 | motion 5→15 | HOLD at the peak 15..20 | return 20→28 | neutral 28..29
const SINGLE_REP = () =>
  segments(30, [
    [0, 4, 2],
    [5, 14, 100],
    [15, 19, 1],
    [20, 27, 90],
    [28, 28, 2],
  ]);

test('plan-lock-hold-pose-nearest-the-hint', () => {
  const { planLock } = plannerClient.GifFramePlanner;
  assert.equal(typeof planLock, 'function', 'planLock is on GifFramePlanner');
  const diffs = SINGLE_REP();
  const plan = planLock(diffs, 30, 0.5);
  assert.equal(plan.peakIdx, 15, 'the frame the motion settles on before the hold nearest to 50%');
  assert.equal(plan.source, 'static');
  // analyze()'s reading of a move–hold–return loop: a mid valley flanked by motion
  assert.equal(plan.kind, 'bilateral');
  assert.equal(plan.split, 15, 'the valley IS the hold (diagnostic; the lock uses peakIdx)');
  // the prior decides between two static poses: hint 10% → the opening neutral pose
  const early = planLock(diffs, 30, 0.1);
  assert.equal(early.peakIdx, 0);
  // and 95% → the closing neutral pose (frames 28–29 are the same pose; its first frame)
  const late = planLock(diffs, 30, 0.95);
  assert.equal(late.peakIdx, 28);
  // a real bilateral series keeps analyze()'s classification and split
  const bilateral = new Float64Array(49).fill(20);
  bilateral[5] = 100;
  bilateral[40] = 100;
  bilateral[25] = 1;
  const bi = planLock(bilateral, 50, 0.5);
  assert.equal(bi.kind, 'bilateral');
  assert.equal(bi.split, 25);
});

test('plan-lock-continuous-motion-turns-at-the-slowest-frame', () => {
  const { planLock } = plannerClient.GifFramePlanner;
  const N = 20;
  // out and back with no static frame at all: V-shaped, 60..100
  const diffs = new Float64Array(N - 1);
  for (let i = 0; i < N - 1; i++) diffs[i] = 60 + (40 * Math.abs(i - 9.5)) / 9.5;
  const plan = planLock(diffs, N, 0.5);
  assert.equal(plan.source, 'turn');
  assert.equal(plan.peakIdx, 10, 'the apex is the frame after the slowest transition');
});

test('plan-lock-prefers-the-authored-hint-over-a-ghosted-turn', () => {
  const { planLock } = plannerClient.GifFramePlanner;
  // The shipped 12-frame loops (shoulder_1 etc.) hold the clean peak pose at
  // frame 6 for 1s; the motion-trail frames around it (the source art draws a
  // ghosted head) make the diff "turn" land on frame 4. `visual.peakFrameHint`
  // is 0.5 → round(0.5 · 11) = 6, and that authored prior must win.
  const shoulder1 = [1918, 1233, 597, 596, 1238, 1789, 1845, 1182, 595, 598, 1284];
  const plan = planLock(Float64Array.from(shoulder1), 12, 0.5);
  assert.equal(plan.peakIdx, 6, 'the authored 0.5 hint frame, not the ghosted turn at 4');
  assert.equal(plan.source, 'hint');
  // A hint that agrees with the turn (within one frame) leaves the diff
  // evidence in charge — the turn is still the pose.
  const symmetric = new Float64Array(19);
  for (let i = 0; i < symmetric.length; i++) symmetric[i] = 60 + (40 * Math.abs(i - 9)) / 9;
  const agreed = planLock(symmetric, 20, 0.5);
  assert.equal(agreed.peakIdx, 10);
  assert.equal(agreed.source, 'turn');
});

test('plan-lock-fallbacks-never-throw', () => {
  const { planLock } = plannerClient.GifFramePlanner;
  assert.deepEqual(plain(planLock(new Float64Array(29), 30, 0.5)), { kind: 'unilateral', peakIdx: 15, split: null, source: 'prior' }, 'flat series → the prior');
  assert.equal(planLock(new Float64Array(29), 30).peakIdx, 15, 'hint defaults to 0.5');
  assert.equal(planLock(new Float64Array(9), 10, 0.3).peakIdx, 3, 'round(hint·(N−1))');
  assert.equal(planLock(new Float64Array(29), 30, 2).peakIdx, 29, 'hint clamped to 1');
  assert.equal(planLock(new Float64Array(29), 30, -3).peakIdx, 0, 'hint clamped to 0');
  assert.equal(planLock(new Float64Array(29), 30, NaN).peakIdx, 15, 'NaN hint → 0.5');
  assert.equal(planLock(new Float64Array(0), 1, 0.5).peakIdx, 0, 'a single frame is its own peak');
  assert.equal(planLock(new Float64Array(0), 0, 0.5).peakIdx, 0, 'no frames');
  assert.equal(planLock([], 0, 0.5).peakIdx, 0);
  assert.equal(planLock(null, 0, 0.5).peakIdx, 0);
  assert.equal(planLock(undefined, undefined, undefined).peakIdx, 0);
});

// ═════════════════════════════════════════════════════════════════════════
// v2 branch of currentFrameIndex: the frame follows phases[] (absolute
// timeline seconds), the v1 `practice` branch above stays as it was.
// ═════════════════════════════════════════════════════════════════════════

test('current-frame-index-follows-v2-phases', () => {
  const neck = byId('neck_side_stretch');
  const plan = { kind: 'unilateral', peakIdx: 40, split: null, source: 'static' };
  assert.equal(currentFrameIndex(plan, neck, 21.79), 0, 'move starts at the opening frame');
  const move = [21.79, 22.29, 22.79, 23.29, 23.79, 24.29, 24.79, 25.239].map((t) => currentFrameIndex(plan, neck, t));
  for (let i = 1; i < move.length; i++) assert.ok(move[i] >= move[i - 1], `monotonic toward the peak (${move})`);
  assert.equal(move[move.length - 1], 40, 'reaches the peak by the end of move');
  for (const t of [25.24, 26, 30, 35, 40, 45.239]) assert.equal(currentFrameIndex(plan, neck, t), 40, `hold locks the peak at t=${t}`);
  assert.equal(currentFrameIndex(plan, neck, 45.24), 40, 'relax starts at the peak');
  assert.equal(currentFrameIndex(plan, neck, 46.34), 20, 'relax midpoint is halfway back (ease-in-out sine)');
  assert.equal(currentFrameIndex(plan, neck, 47.439), 0, 'relax ends on the opening frame');
  assert.equal(currentFrameIndex(plan, neck, 48), 0, 'rest stays on the opening frame');
  // second set: the same curve, on the other side
  assert.equal(currentFrameIndex(plan, neck, 49.44), 0);
  assert.equal(currentFrameIndex(plan, neck, 60), 40);
  // outside every phase (onboarding, done bell) the figure waits at the start
  assert.equal(currentFrameIndex(plan, neck, 10), 0, 'onboarding');
  assert.equal(currentFrameIndex(plan, neck, 77.29), 0, 'done bell');
  assert.equal(currentFrameIndex(plan, neck, 400), 0);
  // a bilateral plan carries one peak pose too (left/right share the GIF)
  assert.equal(currentFrameIndex({ kind: 'bilateral', split: 20, peakIdx: 33 }, neck, 60), 33);
  // no usable plan → frame 0, never NaN
  assert.equal(currentFrameIndex(null, neck, 30), 0);
  assert.equal(currentFrameIndex({}, neck, 30), 0);
});

// ── move easing: the pose lands on the beat, not ahead of it ──
//
// The voice says 慢慢到位 across the whole move phase. A cubic ease is ~73%
// done at 35% of the phase, so the figure arrives while the voice is still
// talking; these two tests pin the gradual sine instead.

test('move-easing-reaches-peak-only-at-phase-end', () => {
  const { phaseFrameIndex } = plannerClient;
  assert.equal(typeof phaseFrameIndex, 'function', 'phaseFrameIndex is exposed for the easing contract');
  const neck = byId('neck_side_stretch');
  const move = neck.phases.find((phase) => phase.kind === 'move');
  const plan = { kind: 'unilateral', peakIdx: 40, split: null, source: 'static' };
  const span = move.endSec - move.startSec;
  const at = (fraction) => phaseFrameIndex(plan, neck, move.startSec + span * fraction);
  const samples = [0, 0.25, 0.5, 0.75, 1].map(at);

  assert.equal(samples[0], 0, 'at 0% the figure is still on the rest frame');
  assert.equal(samples[samples.length - 1], 40, 'at 100% it is exactly the peak frame');
  for (let i = 1; i < samples.length; i++) {
    assert.ok(samples[i] >= samples[i - 1], `the move never goes backwards (${samples})`);
  }
  for (const value of samples.slice(0, -1)) {
    assert.ok(value < 40, `nothing short of the phase end is already at the peak (${samples})`);
  }
  // A cubic ease would be ~73% of the way here; the voice is still saying
  // 慢慢到位, so the figure must still be visibly travelling.
  assert.ok(at(0.35) < 40 * 0.5, `35% of the phase is still under half the travel (${at(0.35)} / 40)`);
});

test('move-midpoint-is-not-the-peak', () => {
  const { phaseFrameIndex } = plannerClient;
  const neck = byId('neck_side_stretch');
  const move = neck.phases.find((phase) => phase.kind === 'move');
  const plan = { kind: 'unilateral', peakIdx: 40, split: null, source: 'static' };
  const rest = phaseFrameIndex(plan, neck, move.startSec);
  const mid = phaseFrameIndex(plan, neck, (move.startSec + move.endSec) / 2);
  const peak = phaseFrameIndex(plan, neck, move.endSec);

  assert.equal(rest, 0, 'rest frame at the start');
  assert.equal(peak, 40, 'peak at the end');
  assert.ok(mid > rest && mid < peak, `the midpoint is strictly between rest and peak (${rest} < ${mid} < ${peak})`);
  assert.equal(mid, 20, 'ease-in-out sine covers half the travel at the midpoint');
});

test('current-frame-index-raise-lower-and-isometric', () => {
  const { planLock } = plannerClient.GifFramePlanner;
  const calf = byId('calf_raise');
  const plan = { kind: 'unilateral', peakIdx: 20, split: null, source: 'static' };
  assert.equal(currentFrameIndex(plan, calf, 19.2), 0, 'raise starts low');
  assert.equal(currentFrameIndex(plan, calf, 20.2), 10, 'raise midpoint (ease-in-out sine)');
  assert.equal(currentFrameIndex(plan, calf, 21.2), 20, 'top of the raise');
  assert.equal(currentFrameIndex(plan, calf, 22.2), 10, 'lower midpoint');
  assert.equal(currentFrameIndex(plan, calf, 23.2), 0, 'rep 2 starts low again');
  assert.equal(currentFrameIndex(plan, calf, 25.2), 20, 'rep 2 top');
  // isometric: contract holds the engaged pose, relax returns, every rep
  const chin = byId('chin_tuck');
  assert.equal(currentFrameIndex(plan, chin, 22.61), 20, 'contract → engaged pose');
  assert.equal(currentFrameIndex(plan, chin, 27.61), 20, 'relax starts engaged');
  assert.equal(currentFrameIndex(plan, chin, 28.11), 10, 'isometric relax is a 1s release');
  assert.equal(currentFrameIndex(plan, chin, 28.61), 20, 'rep 2 contracts again');
  // the v1 `practice` branch is untouched (see hold-locks-peak above)
  assert.equal(currentFrameIndex(plan, { practice: HOLD }, 4), 20);
  assert.equal(planLock(new Float64Array(29), 30, 0.5).peakIdx, 15);
});
