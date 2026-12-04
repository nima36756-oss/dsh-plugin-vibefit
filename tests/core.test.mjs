// Core client state machine tests (Task 6).
//
// The reducer is pure and deterministic: every time source is injected
// (`opts.now`, tick events carry `now`), randomness is injected
// (`opts.random`), and no React/DOM/timers exist inside the factory core.
// The exercise library is an inline minimal Task-2-shaped fixture with two
// domains × two moves.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadClient } from './helpers/load-client.mjs';

const core = loadClient();

// ── deterministic time helpers (all local-midnight anchored: tz-robust) ──
const pad2 = (n) => String(n).padStart(2, '0');
const dayKeyOf = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};
const localMidnight = (dayOffset = 0) => {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + dayOffset);
  return d.getTime();
};

// noon today: tick deltas cannot cross a midnight boundary
const T0 = localMidnight(0) + 12 * 3600 * 1000;
const DAY = dayKeyOf(T0);

const OPTS_BASE = {
  graceSec: 8,
  idleSec: 3.5,
  autoCloseDelayMs: 850,
  hysteresisMs: 1000,
  random: () => 0, // first unfinished domain, first move — deterministic
};

// ── minimal Task-2-shaped fixture: two domains × two moves ──
function makeEx(id, domainId, timeline, gifId = id) {
  return {
    id,
    domainId,
    domainName: domainId,
    zhName: id,
    postureTag: '推椅站立',
    gifId,
    endpoints: [],
    exactNames: [],
    timeline: { totalSec: timeline.practiceEndSec + 4, ...timeline },
    practice: { mode: 'hold', unilateral: true, reps: 2, moveSec: 4, holdSec: 8, relaxSec: 3.2 },
    steps: [
      { tag: '1', title: 't1', detail: 'd1' },
      { tag: '2', title: 't2', detail: 'd2' },
      { tag: '3', title: 't3', detail: 'd3' },
    ],
  };
}

const FIX = {
  version: 1,
  graceSeconds: 8,
  idleSeconds: 3.5,
  autoCloseDelayMs: 850,
  jsdelivrBases: ['https://cdn.jsdelivr.net/gh/example/db@main'],
  blockedWords: ['bench'],
  painDomains: [
    { id: 'waist', name: '腰酸', sub: '腰椎减压', moves: ['waist_a', 'waist_b'] },
    { id: 'shoulder', name: '肩周疼', sub: '肩胛松解', moves: ['shoulder_a', 'shoulder_b'] },
  ],
  exercises: {
    waist_a: makeEx('waist_a', 'waist', { step2At: 7, step3At: 14, onboardingSec: 19, practiceEndSec: 48 }),
    waist_b: makeEx('waist_b', 'waist', { step2At: 6, step3At: 13, onboardingSec: 20, practiceEndSec: 50 }),
    shoulder_a: makeEx('shoulder_a', 'shoulder', { step2At: 8, step3At: 15, onboardingSec: 21, practiceEndSec: 50 }, null),
    shoulder_b: makeEx('shoulder_b', 'shoulder', { step2At: 7, step3At: 14, onboardingSec: 20, practiceEndSec: 48 }),
  },
};

const WAIST_A_END_MS = 48 * 1000;

// ── shared drivers ──
function makeState({ record, dayKey, now } = {}) {
  return core.createInitialState({
    record: record ?? {
      version: 1,
      dayKey: dayKey ?? dayKeyOf(now ?? T0),
      completedDomains: [],
      isMuted: true,
    },
    dayKey: dayKey ?? dayKeyOf(now ?? T0),
    now: now ?? T0,
  });
}

function step(s, event, now = T0) {
  return core.advance(s, event, { ...OPTS_BASE, now });
}

function hydrate(s, now = T0, data = FIX, record) {
  const event = { type: 'hydrate', data };
  if (record !== undefined) event.record = record;
  return step(s, event, now);
}

function status(s, running, pending = false, now = T0) {
  return step(s, { type: 'session-status', running, pending }, now);
}

function tickTo(s, now) {
  return core.advance(s, { type: 'tick', now }, { ...OPTS_BASE, now });
}

// A tick that also reports the healthy <audio> element's position (ms).
function tickAudio(s, now, audioMs) {
  return core.advance(s, { type: 'tick', now, audioMs }, { ...OPTS_BASE, now });
}

const puts = (r) => r.effects.filter((e) => e.to === 'store' && e.op === 'put');
const autoCloses = (r) => r.effects.filter((e) => e.to === 'ui' && e.op === 'auto-close');
const starts = (r) => r.effects.filter((e) => e.to === 'ui' && e.op === 'start');
const seeks = (r) => r.effects.filter((e) => e.to === 'ui' && e.op === 'seek');

const plain = (v) => JSON.parse(JSON.stringify(v));

function countEffects(results, predicate) {
  return results.reduce((n, r) => n + r.effects.filter(predicate).length, 0);
}

// ═══════════════════════════  trigger window  ═══════════════════════════

test('idle-long-running-triggers-after-8s', () => {
  // 7.9s → nothing; 8.5s visible + idle + running → exactly one ui:start
  let s = makeState({ now: T0 });
  let r = hydrate(s, T0);
  s = r.state;
  r = status(s, true, false, T0);
  s = r.state;

  let trigger = null;
  for (let t = T0 + 500; t <= T0 + 7900; t += 500) {
    r = tickTo(s, t);
    assert.equal(r.effects.length, 0, `no effects at ${t - T0}ms`);
    s = r.state;
  }
  r = tickTo(s, T0 + 8500);
  assert.equal(r.state.viewMode, 'practice');
  assert.equal(r.state.triggeredThisTurn, true);
  const startFX = starts(r);
  assert.equal(startFX.length, 1);
  assert.deepEqual(plain(startFX[0]), { to: 'ui', op: 'start', id: 'waist_a', elapsedMs: 0 });
  assert.equal(r.state.session.id, 'waist_a');
  assert.equal(r.state.session.elapsedMs, 0);
  trigger = r.state.session.id;
  assert.ok(trigger, 'a practice session started');
});

test('typing-resets-idle-window', () => {
  // input at 7.9s resets the idle window: no trigger at 8.5s (600ms idle),
  // none at idle===3.5s exactly (strict >), trigger at 3550ms idle.
  let s = makeState({ now: T0 });
  let r = hydrate(s, T0);
  s = r.state;
  r = status(s, true, false, T0);
  s = r.state;

  r = step(s, { type: 'input' }, T0 + 7900);
  s = r.state;
  r = tickTo(s, T0 + 8500);
  assert.equal(r.effects.length, 0, 'only 600ms since last input → no trigger');
  s = r.state;

  r = tickTo(s, T0 + 11400); // idle === 3500ms exactly
  assert.equal(r.effects.length, 0, 'exactly 3.5s idle does not satisfy the strict window');
  s = r.state;

  r = tickTo(s, T0 + 11450); // idle === 3550ms
  assert.equal(starts(r).length, 1, '…just past 3.5s of page-idle triggers');
  assert.equal(r.state.viewMode, 'practice');
});

test('hidden-page-never-triggers', () => {
  let s = makeState({ now: T0 });
  let r = hydrate(s, T0);
  s = r.state;
  r = status(s, true, false, T0);
  s = r.state;
  r = step(s, { type: 'visibility', visible: false }, T0);
  s = r.state;

  for (let t = T0 + 500; t <= T0 + 9000; t += 500) {
    r = tickTo(s, t);
    assert.equal(r.effects.length, 0, 'hidden page must never auto-trigger');
    s = r.state;
  }
  assert.equal(s.waitMs >= 9000, true, 'wait still accumulated while hidden');

  r = step(s, { type: 'visibility', visible: true }, T0 + 9000);
  s = r.state;
  r = tickTo(s, T0 + 13000);
  assert.equal(starts(r).length, 1, 'trigger fires once visible again');
});

test('one-pop-per-turn', () => {
  // lock held until ALL sessions idle >1s; a fresh turn may then pop again.
  let s = makeState({ now: T0 });
  let r = hydrate(s, T0);
  s = r.state;
  r = status(s, true, false, T0);
  s = r.state;

  const started = [];
  for (let t = T0 + 500; t <= T0 + 8500; t += 500) {
    r = tickTo(s, t);
    started.push(...starts(r));
    s = r.state;
  }
  assert.equal(started.length, 1, 'one pop for the turn');

  r = step(s, { type: 'close' }, T0 + 8500); // user dismissed mid-turn
  s = r.state;
  assert.equal(s.viewMode, 'pill');
  for (let t = T0 + 9000; t <= T0 + 12000; t += 500) {
    r = tickTo(s, t);
    assert.equal(starts(r).length, 0, 'same turn must not pop twice');
    s = r.state;
  }

  r = status(s, false, false, T0 + 12000); // turn ends
  s = r.state;
  for (let t = T0 + 12500; t <= T0 + 13500; t += 500) {
    r = tickTo(s, t);
    s = r.state;
  }
  assert.equal(s.triggeredThisTurn, false, 'all-idle >1s (hysteresis) releases the turn lock');
  assert.equal(s.waitMs, 0, 'idle hold also reset the wait accumulator');

  r = status(s, true, false, T0 + 13500); // next turn
  s = r.state;
  for (let t = T0 + 14000; t <= T0 + 22000; t += 500) {
    r = tickTo(s, t);
    started.push(...starts(r));
    s = r.state;
  }
  assert.equal(started.length, 2, 'the next turn may pop once more');
});

test('multi-session-any-running-triggers', () => {
  // consolidated anyRunning/anyPending booleans: sessions rotate, but as
  // long as ANY runs the wait accumulates — approval pending does not pause it.
  let s = makeState({ now: T0 });
  let r = hydrate(s, T0);
  s = r.state;
  r = status(s, true, false, T0); // session A starts
  s = r.state;
  r = status(s, true, true, T0 + 1000); // B asks for approval, A still running
  s = r.state;
  assert.equal(r.state.running, true);
  assert.equal(r.state.pending, true);

  let trigger = null;
  for (let t = T0 + 1500; t <= T0 + 8500; t += 500) {
    r = tickTo(s, t);
    trigger = trigger ?? starts(r)[0];
    s = r.state;
  }
  assert.ok(trigger, 'any-running still triggers past 8s even while pending');
  assert.equal(s.waitMs, 8500, 'pending did not pause the wait accumulation');
});

test('status-jitter-keeps-lock', () => {
  // sub-second running round-trips are jitter: they must NOT release the
  // turn lock nor be treated as a turn boundary.
  let s = makeState({ now: T0 });
  let r = hydrate(s, T0);
  s = r.state;
  r = status(s, true, false, T0);
  s = r.state;
  for (let t = T0 + 500; t <= T0 + 8500; t += 500) {
    r = tickTo(s, t);
    s = r.state;
  }
  assert.equal(s.triggeredThisTurn, true);
  r = step(s, { type: 'close' }, T0 + 8500);
  s = r.state;
  assert.equal(s.viewMode, 'pill');

  r = status(s, false, false, T0 + 8600); // brief blip…
  s = r.state;
  r = tickTo(s, T0 + 8900); // 300ms idle
  s = r.state;
  r = status(s, true, false, T0 + 8900); // …running again inside 1s
  s = r.state;
  assert.equal(s.triggeredThisTurn, true, 'sub-second blip keeps the lock');
  assert.equal(s.turnOver, false, 'sub-second blip is not a turn boundary');

  for (let t = T0 + 9400; t <= T0 + 12000; t += 500) {
    r = tickTo(s, t);
    assert.equal(starts(r).length, 0, 'locked turn must not re-pop after jitter');
    s = r.state;
  }
});

// ═══════════════════════════  practice / approval  ═══════════════════════════

test('approval-pauses-resumes', () => {
  let s = makeState({ now: T0 });
  let r = hydrate(s, T0);
  s = r.state;
  r = status(s, true, false, T0); // the practice runs inside a live turn
  s = r.state;
  r = step(s, { type: 'start', id: 'waist_a' }, T0);
  s = r.state;

  r = tickTo(s, T0 + 2000);
  assert.equal(r.state.session.elapsedMs, 2000);
  s = r.state;

  r = status(s, true, true, T0 + 2000); // approval opens
  s = r.state;
  r = tickTo(s, T0 + 5000); // 3s wall time passes
  assert.equal(r.state.session.elapsedMs, 2000, 'pending freezes the countdown');
  s = r.state;

  r = status(s, true, false, T0 + 5000); // approval cleared
  s = r.state;
  r = tickTo(s, T0 + 5500);
  assert.equal(r.state.session.elapsedMs, 2500, 'countdown resumes from the pause point');
});

test('tick-with-audio-ms-slaves-elapsed', () => {
  // Live bug ("tape getting stuck"): the session clock was a pure wall clock
  // while the audio planner compared it against the real element → constant
  // re-seeks. A tick that carries the element position (`audioMs`) makes the
  // element the master clock; without it nothing changes (+dt).
  let s = makeState({ now: T0 });
  let r = hydrate(s, T0);
  s = r.state;
  r = step(s, { type: 'start', id: 'waist_a' }, T0);
  s = r.state;

  r = tickAudio(s, T0 + 2000);
  assert.equal(r.state.session.elapsedMs, 2000, 'no audioMs → the wall clock (+dt) as before');
  s = r.state;

  r = tickAudio(s, T0 + 2250, 4200);
  assert.equal(r.state.session.elapsedMs, 4200, 'audioMs REPLACES +dt (the element is the clock)');
  assert.equal(r.state.viewMode, 'practice');
  assert.deepEqual(plain(r.effects), [], 'slaving emits nothing');
  s = r.state;

  // The element stalls for a second of wall time: the visual waits with it.
  r = tickAudio(s, T0 + 3250, 4200);
  assert.equal(r.state.session.elapsedMs, 4200, 'a stalled element freezes the countdown');
  s = r.state;

  // Element no longer healthy (muted/paused) → no audioMs → wall clock resumes.
  r = tickAudio(s, T0 + 3500);
  assert.equal(r.state.session.elapsedMs, 4450, 'without audioMs the wall clock takes over again');
  s = r.state;

  // Clamped to practiceEndSec, and completion fires exactly as before.
  r = tickAudio(s, T0 + 3750, WAIST_A_END_MS + 5000);
  assert.equal(r.state.session.elapsedMs, WAIST_A_END_MS, 'audio position is clamped to practiceEndSec');
  assert.equal(r.state.session.credited, true);
  assert.equal(r.state.viewMode, 'celebrating', 'completion fires on the clamped value');
  assert.equal(autoCloses(r).length, 1, 'exactly one auto-close');
  assert.equal(puts(r).length, 1, 'credited once');
  s = r.state;

  // celebrating keeps the frozen crossing clock: audioMs is ignored.
  r = tickAudio(s, T0 + 4000, 1000);
  assert.equal(r.state.session.elapsedMs, WAIST_A_END_MS, 'celebrating ignores audioMs');
  assert.equal(r.state.viewMode, 'celebrating');
  assert.deepEqual(plain(r.effects), []);
});

test('tick-with-invalid-audio-ms-falls-back-to-wall-clock', () => {
  const readings = [NaN, -5, '4200', null, Infinity];
  for (const audioMs of readings) {
    let s = makeState({ now: T0 });
    let r = hydrate(s, T0);
    s = r.state;
    r = step(s, { type: 'start', id: 'waist_a' }, T0);
    s = r.state;
    r = core.advance(s, { type: 'tick', now: T0 + 4000, audioMs }, { ...OPTS_BASE, now: T0 + 4000 });
    assert.equal(r.state.session.elapsedMs, 4000, `audioMs ${String(audioMs)} is not a usable clock → +dt`);
  }
});

test('approval-at-zero-single-credit', () => {
  // approval flapping exactly at the zero boundary credits exactly once and
  // auto-closes exactly once.
  const results = [];
  let s = makeState({ now: T0 });
  let r = hydrate(s, T0);
  s = r.state;
  r = status(s, true, false, T0); // the practice runs inside a live turn
  s = r.state;
  r = step(s, { type: 'start', id: 'waist_a' }, T0);
  results.push(r);
  s = r.state;

  r = tickTo(s, T0 + WAIST_A_END_MS - 100); // 100ms short of zero
  results.push(r);
  s = r.state;
  assert.equal(r.state.session.credited, false);
  assert.equal(countEffects(results, (e) => e.to === 'store'), 0);

  r = status(s, true, true, T0 + WAIST_A_END_MS - 100); // approval opens at the boundary
  results.push(r);
  s = r.state;
  r = tickTo(s, T0 + WAIST_A_END_MS + 400); // frozen just short of zero
  results.push(r);
  s = r.state;
  assert.equal(countEffects(results, (e) => e.to === 'store'), 0, 'pending at boundary → no credit yet');

  r = status(s, true, false, T0 + WAIST_A_END_MS + 400); // closed…
  results.push(r);
  s = r.state;
  r = status(s, true, true, T0 + WAIST_A_END_MS + 400); // …reopened…
  results.push(r);
  s = r.state;
  r = status(s, true, false, T0 + WAIST_A_END_MS + 400); // …reclosed before the next tick
  results.push(r);
  s = r.state;

  r = tickTo(s, T0 + WAIST_A_END_MS + 900); // crosses zero on the first live tick
  results.push(r);
  s = r.state;
  assert.equal(countEffects(results, (e) => e.to === 'store' && e.op === 'put'), 1, 'exactly one store put');
  assert.equal(countEffects(results, (e) => e.to === 'ui' && e.op === 'auto-close'), 1, 'exactly one auto-close');
  assert.equal(s.viewMode, 'celebrating');
  assert.equal(s.record.completedDomains.filter((d) => d === 'waist').length, 1);

  for (let t = T0 + WAIST_A_END_MS + 1400; t <= T0 + WAIST_A_END_MS + 3000; t += 500) {
    r = tickTo(s, t);
    results.push(r);
    s = r.state;
  }
  assert.equal(countEffects(results, (e) => e.to === 'store' && e.op === 'put'), 1, 'still exactly one put');
  assert.equal(countEffects(results, (e) => e.to === 'ui' && e.op === 'auto-close'), 1, 'still exactly one auto-close');
});

test('complete-marks-domain-once-and-autocloses', () => {
  const results = [];
  let s = makeState({ now: T0 });
  let r = hydrate(s, T0);
  s = r.state;
  r = status(s, true, false, T0);
  results.push(r);
  s = r.state;
  for (let t = T0 + 500; t <= T0 + 8500; t += 500) {
    r = tickTo(s, t);
    results.push(r);
    s = r.state;
  }
  assert.equal(s.viewMode, 'practice');

  r = tickTo(s, T0 + 8500 + 60000); // one jump past practiceEndSec
  results.push(r);
  s = r.state;

  const putFX = puts(r);
  assert.equal(putFX.length, 1, 'exactly one put at completion');
  assert.ok(putFX[0].record.completedDomains.includes('waist'), 'credit recorded');
  assert.equal(putFX[0].record.completedDomains.filter((d) => d === 'waist').length, 1, 'domain listed once');
  assert.equal(autoCloses(r).length, 1, 'exactly one auto-close at completion');
  assert.equal(s.viewMode, 'celebrating');

  r = tickTo(s, T0 + 8500 + 60000 + 500); // 500ms into the check window
  assert.equal(r.state.viewMode, 'celebrating', 'check window still open at 500ms');
  s = r.state;
  r = tickTo(s, T0 + 8500 + 60000 + 1000); // 1000ms → past the 850ms window
  assert.equal(r.state.viewMode, 'pill', 'back to pill once the window elapses');
  assert.equal(r.state.session, null, 'session released (audio) after the window');

  assert.equal(countEffects(results, (e) => e.to === 'store' && e.op === 'put'), 1, 'credit persists exactly once across the whole flow');
  assert.equal(countEffects(results, (e) => e.to === 'ui' && e.op === 'auto-close'), 1);
});

test('close-mid-practice-no-credit-lock-kept', () => {
  let s = makeState({ now: T0 });
  let r = hydrate(s, T0);
  s = r.state;
  r = status(s, true, false, T0);
  s = r.state;
  for (let t = T0 + 500; t <= T0 + 8500; t += 500) {
    r = tickTo(s, t);
    s = r.state;
  }
  assert.equal(s.viewMode, 'practice');

  r = tickTo(s, T0 + 18500); // 10s into the practice
  s = r.state;
  r = step(s, { type: 'close' }, T0 + 18500);
  assert.equal(r.effects.length, 0, 'user-initiated close emits no effects');
  assert.equal(r.state.viewMode, 'pill');
  assert.equal(r.state.session, null);
  assert.equal(r.state.record.completedDomains.length, 0, 'no credit for an aborted practice');
  assert.equal(r.state.triggeredThisTurn, true, 'lock kept: same turn must not re-pop');
  s = r.state;

  for (let t = T0 + 19000; t <= T0 + 26000; t += 500) {
    r = tickTo(s, t);
    assert.equal(starts(r).length, 0, 'lock still held — no re-pop this turn');
    s = r.state;
  }
});

test('new-turn-force-closes-practice', () => {
  let s = makeState({ now: T0 });
  let r = hydrate(s, T0);
  s = r.state;
  r = status(s, true, false, T0);
  s = r.state;
  for (let t = T0 + 500; t <= T0 + 8500; t += 500) {
    r = tickTo(s, t);
    s = r.state;
  }
  assert.equal(s.viewMode, 'practice');
  r = tickTo(s, T0 + 15500); // practice ticks on
  s = r.state;

  r = status(s, false, false, T0 + 15500); // the turn ends while practicing
  s = r.state;
  assert.equal(r.state.viewMode, 'practice', 'practice plays on past the turn end');
  for (let t = T0 + 16000; t <= T0 + 17100; t += 500) {
    r = tickTo(s, t); // >1s all-idle → hysteresis marks the turn over
    s = r.state;
  }
  assert.equal(s.turnOver, true);

  r = status(s, true, false, T0 + 17100); // a genuinely new turn begins
  assert.equal(autoCloses(r).length, 1, 'new turn immediately auto-closes the practice');
  assert.equal(r.state.viewMode, 'pill');
  assert.equal(r.state.session, null);
  assert.equal(r.state.record.completedDomains.length, 0, 'force-close never credits');
  assert.equal(r.state.triggeredThisTurn, false, 'new turn starts with a fresh lock');
});

// ═══════════════════════════  quota  ═══════════════════════════

const ALL_FIVE = ['waist', 'shoulder', 'finger', 'leg', 'eye'];
const fullRecord = (now = T0) => ({
  version: 1,
  dayKey: dayKeyOf(now),
  completedDomains: [...ALL_FIVE],
  isMuted: true,
});

test('quota-5-of-5-hibernates', () => {
  const record = fullRecord(T0);
  let s = makeState({ record, dayKey: record.dayKey, now: T0 });
  let r = hydrate(s, T0, FIX, record);
  s = r.state;
  r = status(s, true, false, T0);
  s = r.state;
  for (let t = T0 + 500; t <= T0 + 12500; t += 500) {
    r = tickTo(s, t);
    assert.equal(r.effects.length, 0, 'quota full → no effects at all (no start, no put, no close)');
    s = r.state;
  }
  assert.equal(s.viewMode, 'pill', 'pill stays quiet when 5/5 domains are done');
});

test('manual-hub-start-works-when-full', () => {
  const record = fullRecord(T0);
  let s = makeState({ record, dayKey: record.dayKey, now: T0 });
  let r = hydrate(s, T0, FIX, record);
  s = r.state;
  r = step(s, { type: 'toggle-hub' }, T0);
  assert.equal(r.state.viewMode, 'hub', 'hub opens even when the quota is full');
  s = r.state;

  r = step(s, { type: 'start', id: 'shoulder_b' }, T0 + 1000);
  assert.equal(r.state.viewMode, 'practice', 'manual hub start is never quota-gated');
  assert.equal(r.state.session.id, 'shoulder_b');
  assert.equal(r.state.session.elapsedMs, 0);
  const startFX = starts(r);
  assert.deepEqual(plain(startFX), [{ to: 'ui', op: 'start', id: 'shoulder_b', elapsedMs: 0 }]);
  assert.equal(puts(r).length, 0, 'starting a session emits no store put');
  assert.equal(r.state.triggeredThisTurn, true, 'a manual session also consumes the turn lock');
});

// ═══════════════════════════  day rollover / clock drift  ═══════════════════════════

test('midnight-rollover-resets-to-fresh-day-quota', () => {
  const prevNoon = localMidnight(-1) + 12 * 3600 * 1000; // yesterday noon
  const crossing = localMidnight(0) + 300; // 300ms past today's midnight
  const yesterday = dayKeyOf(prevNoon);
  const today = dayKeyOf(crossing);

  const record = { version: 1, dayKey: yesterday, completedDomains: ['waist'], isMuted: true };
  let s = makeState({ record, dayKey: yesterday, now: prevNoon });
  let r = hydrate(s, prevNoon, FIX, record);
  s = r.state;
  assert.deepEqual(plain(s.record.completedDomains), ['waist'], "yesterday's credit is on the record");
  assert.equal(core.pickUnfinished(s, FIX, () => 0), 'shoulder_a', 'waist still blocked yesterday');

  r = status(s, true, false, prevNoon + 1000);
  s = r.state;
  r = step(s, { type: 'input' }, localMidnight(0) - 100); // 100ms before midnight — fresh idle window
  s = r.state;

  // one tick across midnight: re-keys the day, no trigger (idle only 400ms)
  r = tickTo(s, crossing);
  const rollPuts = puts(r);
  assert.equal(rollPuts.length, 1, 'rollover re-keys the persisted record exactly once');
  assert.equal(rollPuts[0].record.dayKey, today, 'the re-keyed record carries the NEW dayKey');
  assert.deepEqual(plain(rollPuts[0].record.completedDomains), [], 'the new day starts with a fresh quota');
  assert.equal(rollPuts[0].record.isMuted, true, 'mute preference survives the re-key');
  assert.equal(r.state.record.dayKey, today);
  assert.ok(core.pickUnfinished(r.state, FIX, () => 0) !== null, 'fresh pool on the new day');
  s = r.state;

  // the new day is fully usable: auto-trigger picks even the domain that was
  // completed yesterday (its credit was recorded under yesterday's key)
  let started = null;
  for (let t = crossing + 500; t <= crossing + 8500; t += 500) {
    r = tickTo(s, t);
    started = started ?? starts(r)[0];
    s = r.state;
  }
  assert.ok(started, 'a new day may auto-trigger again');
  assert.equal(started.id, 'waist_a', "yesterday's domain is pickable again today");
});

test('clock-backwards-across-midnight-keeps-record-and-quota', () => {
  // The system clock rolls back ACROSS midnight (NTP correction, manual
  // date change, timezone fix): the record must NOT be re-keyed backwards,
  // its quota must NOT be cleared, and nothing may be persisted — the same
  // monotonicity principle as the same-day negative-delta guard.
  const tomorrow = dayKeyOf(localMidnight(1));
  const record = { version: 1, dayKey: tomorrow, completedDomains: ['waist'], isMuted: true };

  // creation path
  const s0 = core.createInitialState({ record, dayKey: DAY, now: T0 });
  assert.equal(s0.record.dayKey, tomorrow, 'createInitialState must not re-key backwards');
  assert.deepEqual(plain(s0.record.completedDomains), ['waist'], 'quota kept by the creation path');

  // hydrate path
  let s = makeState({ record, dayKey: tomorrow, now: T0 });
  let r = hydrate(s, T0, FIX, record);
  assert.equal(r.state.record.dayKey, tomorrow, 'hydrate must not re-key backwards');
  assert.deepEqual(plain(r.state.record.completedDomains), ['waist'], 'quota kept by hydrate');
  assert.equal(puts(r).length, 0, 'no store put on rollback hydrate');
  s = r.state;

  // tick path (advance's own day-rollover branch)
  r = status(s, true, false, T0);
  s = r.state;
  r = tickTo(s, T0 + 500);
  assert.equal(r.state.record.dayKey, tomorrow, 'tick must not re-key backwards');
  assert.deepEqual(plain(r.state.record.completedDomains), ['waist'], 'quota kept past ticks');
  assert.equal(puts(r).length, 0, 'no store put on rollback tick');
  assert.equal(
    core.pickUnfinished(r.state, FIX, () => 0),
    'shoulder_a',
    'the credited domain stays blocked — quota is not silently re-opened',
  );
});

test('clock-backwards-no-credit', () => {
  const results = [];
  let s = makeState({ now: T0 });
  let r = hydrate(s, T0);
  s = r.state;
  r = step(s, { type: 'start', id: 'waist_a' }, T0);
  results.push(r);
  s = r.state;

  r = tickTo(s, T0 + 10000);
  results.push(r);
  assert.equal(r.state.session.elapsedMs, 10000);
  s = r.state;

  r = tickTo(s, T0 - 3600000); // system clock jumps back an hour
  results.push(r);
  assert.equal(r.state.session.elapsedMs, 10000, 'elapsed never decreases on rollback');
  s = r.state;

  r = tickTo(s, T0 - 3590000); // +10s after the rollback
  results.push(r);
  assert.equal(r.state.session.elapsedMs, 20000, 'elapsed advances only by real positive delta');
  s = r.state;

  r = tickTo(s, T0 - 3590000 + WAIST_A_END_MS); // crosses the end once
  results.push(r);
  s = r.state;
  assert.equal(countEffects(results, (e) => e.to === 'store' && e.op === 'put'), 1, 'one credit');
  assert.equal(countEffects(results, (e) => e.to === 'ui' && e.op === 'auto-close'), 1, 'one auto-close');
  assert.equal(s.record.completedDomains.filter((d) => d === 'waist').length, 1, 'domain credited exactly once');

  // re-crossing the end (clock wobble, extra ticks) must not re-credit
  r = tickTo(s, T0 - 3590000 + WAIST_A_END_MS + 60000);
  results.push(r);
  r = tickTo(r.state, T0 - 3590000 + WAIST_A_END_MS + 120000);
  results.push(r);
  assert.equal(countEffects(results, (e) => e.to === 'store' && e.op === 'put'), 1, 'no duplicate credit');
  assert.equal(countEffects(results, (e) => e.to === 'ui' && e.op === 'auto-close'), 1, 'no duplicate auto-close');
});

// ═══════════════════════════  onboarding / mute / no-gif  ═══════════════════════════

test('skip-jumps-to-onboarding-and-seeks', () => {
  let s = makeState({ now: T0 });
  let r = hydrate(s, T0);
  s = r.state;
  r = step(s, { type: 'start', id: 'waist_a' }, T0);
  s = r.state;
  assert.equal(seeks(r).length, 0, 'starting does not seek');

  r = tickTo(s, T0 + 3000);
  s = r.state;
  r = step(s, { type: 'skip' }, T0 + 3000);
  assert.equal(r.state.session.elapsedMs, 19 * 1000, 'elapsed jumps to onboardingSec');
  const seekFX = seeks(r);
  assert.deepEqual(plain(seekFX), [{ to: 'ui', op: 'seek', elapsedMs: 19 * 1000 }], 'the audio surface gets told to seek');
  assert.equal(core.currentStepIndex(FIX.exercises.waist_a, 19), 2, 'skip lands on the last onboarding card');
  s = r.state;

  r = step(s, { type: 'skip' }, T0 + 3000); // already at onboardingSec
  assert.equal(seeks(r).length, 0, 'a second skip past onboardingSec does not rewind');
  assert.equal(r.state.session.elapsedMs, 19 * 1000);
});

test('toggle-mute-emits-store-put-once', () => {
  let s = makeState({ now: T0 });
  assert.equal(s.record.isMuted, true, 'defaultMuted=true');
  let r = hydrate(s, T0);
  s = r.state;

  r = step(s, { type: 'toggle-mute' }, T0);
  const putFX = puts(r);
  assert.equal(putFX.length, 1, 'exactly one store put per toggle');
  assert.equal(putFX[0].record.isMuted, false, 'the put carries the flipped preference');
  assert.equal(r.effects.length, 1, 'toggling mute emits nothing else');
  assert.equal(r.state.record.isMuted, false);
});

test('gif-unavailable-countdown-keeps-clocking', () => {
  // shoulder_a has gifId === null: the machine must not care — countdown,
  // stepping and completion all keep working.
  let s = makeState({ now: T0 });
  let r = hydrate(s, T0);
  s = r.state;
  r = step(s, { type: 'start', id: 'shoulder_a' }, T0);
  s = r.state;

  r = tickTo(s, T0 + 30000);
  assert.equal(r.state.session.elapsedMs, 30000, 'ticks advance the practice normally');
  assert.equal(r.state.viewMode, 'practice', 'no premature close');
  assert.equal(core.formatCountdown(FIX.exercises.shoulder_a, 30), '20s', 'countdown clocks toward practiceEndSec');
  assert.equal(core.currentStepIndex(FIX.exercises.shoulder_a, 30), 2);
  s = r.state;

  r = tickTo(s, T0 + 51000); // past practiceEndSec (50s)
  assert.equal(r.state.viewMode, 'celebrating', 'completion works without any gif');
  assert.equal(puts(r).length, 1);
  assert.ok(puts(r)[0].record.completedDomains.includes('shoulder'));
});

// ═══════════════════════════  exported test seam surfaces  ═══════════════════════════

test('create-initial-state-defaults-muted-visible-and-immutable', () => {
  const record = { version: 1, dayKey: DAY, completedDomains: ['waist'], isMuted: undefined };
  const s = core.createInitialState({ record, dayKey: DAY, now: T0 });
  assert.equal(s.record.isMuted, true, 'missing isMuted falls back to defaultMuted=true');
  assert.equal(s.visible, true);
  assert.equal(s.viewMode, 'pill');
  assert.equal(s.triggeredThisTurn, false);
  assert.equal(s.session, null);
  assert.equal(s.lastInputAt, T0);
  assert.notEqual(s.record, record, 'record is copied, not aliased');
  assert.notEqual(s.record.completedDomains, record.completedDomains, 'completedDomains is copied, not aliased');
});

test('current-step-index-boundaries', () => {
  const ex = FIX.exercises.waist_a; // step2At=7, step3At=14
  assert.equal(core.currentStepIndex(ex, 0), 0);
  assert.equal(core.currentStepIndex(ex, 6.99), 0);
  assert.equal(core.currentStepIndex(ex, 7), 1);
  assert.equal(core.currentStepIndex(ex, 13.99), 1);
  assert.equal(core.currentStepIndex(ex, 14), 2);
  assert.equal(core.currentStepIndex(ex, 400), 2);
});

test('format-countdown-floors-at-zero', () => {
  const ex = FIX.exercises.waist_a; // practiceEndSec=48
  assert.equal(core.formatCountdown(ex, 46.1), '2s');
  assert.equal(core.formatCountdown(ex, 47.5), '1s');
  assert.equal(core.formatCountdown(ex, 48), '0s');
  assert.equal(core.formatCountdown(ex, 60), '0s');
});

test('pick-unfinished-random-domain-then-move', () => {
  let s = makeState({ now: T0 });
  s = hydrate(s, T0).state;
  // random#1 → domain index, random#2 → move index
  assert.equal(core.pickUnfinished(s, FIX, () => 0.5), 'shoulder_b', 'second domain, max move index');
  assert.equal(core.pickUnfinished(s, FIX, () => 0.0), 'waist_a', 'first domain, first move');
  assert.equal(core.pickUnfinished(s, FIX, () => 0.999), 'shoulder_b');

  const done = makeState({ record: fullRecord(T0), dayKey: DAY, now: T0 });
  assert.equal(core.pickUnfinished(done, FIX, () => 0.5), null, 'nothing unfinished → null');
});

test('hub-toggle-opens-and-suspends-trigger', () => {
  let s = makeState({ now: T0 });
  let r = hydrate(s, T0);
  s = r.state;
  r = status(s, true, false, T0);
  s = r.state;
  r = step(s, { type: 'toggle-hub' }, T0 + 1000);
  assert.equal(r.state.viewMode, 'hub');
  s = r.state;

  for (let t = T0 + 1500; t <= T0 + 9500; t += 500) {
    r = tickTo(s, t);
    assert.equal(starts(r).length, 0, 'auto-trigger is suspended while the hub is open');
    s = r.state;
  }
  r = step(s, { type: 'close' }, T0 + 9500); // hub close collapses to the pill
  assert.equal(r.state.viewMode, 'pill');
  s = r.state;
  r = step(s, { type: 'toggle-hub' }, T0 + 9600);
  assert.equal(r.state.viewMode, 'hub', 'hub toggles back open');
  assert.equal(r.state.record.isMuted, true);
});