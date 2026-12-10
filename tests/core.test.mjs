// Core client state machine tests (v1 Task 6 → v2 Task 2).
//
// The reducer is pure and deterministic: every time source is injected
// (`opts.now`, tick events carry `now`), randomness is injected
// (`opts.random`), and no React/DOM/timers exist inside the factory core.
// The exercise library is an inline v2-shaped fixture (the Task 1 data
// contract: `exercises[]` + `tiers` + `policy`) with 2 light, 2 medium and
// 1 heavy exercise. The host record is the v2 envelope
// (`completedByTier` + `lastBreakEndAt`); a legacy v1 envelope is only read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
  random: () => 0, // first eligible exercise — deterministic
};

// ── v2-shaped fixture: 2 light, 2 medium, 1 heavy ──
const POLICY = {
  waitGateSeconds: 8,
  inputIdleSeconds: 3.5,
  previewCountdownSeconds: 10,
  minBreakIntervalMinutes: 30,
  defaultMuted: true,
  quotas: {
    light: { dailyMin: 2, dailyMax: 4 },
    medium: { dailyMin: 0, dailyMax: 3 },
    heavy: { dailyMin: 0, dailyMax: 2 },
    dailyTargetTotal: 7,
  },
};

const L1 = 'walk_break';
const L2 = 'gaze_blink';
const M1 = 'chin_tuck';
const M2 = 'scapula_squeeze';
const H1 = 'neck_side_stretch';

function makeEx(id, tier, zhName, practiceStartSec, bellDoneAtSec, visual = { type: 'breath_ring', gif: null, svg: null }) {
  return {
    id,
    code: id.slice(0, 2).toUpperCase(),
    zhName,
    tier,
    skeleton: 'seated',
    posture: 'seated',
    postureLabel: '坐姿',
    audioFile: `assets/audio/${id}.mp3`,
    optionalCountAudioFile: null,
    evidence: { grade: 'moderate', label: '中', summary: '摘要', citations: [] },
    contraindication: '不舒服就停下',
    visual,
    timeline: {
      bellStartAtSec: 0,
      introStartSec: 0.5,
      readyBellAtSec: practiceStartSec - 0.5,
      practiceStartSec,
      bellDoneAtSec,
      completeCueStartSec: bellDoneAtSec + 0.35,
      totalSec: bellDoneAtSec + 4,
    },
    // three intro cards switching at 0s / 7s / 14s
    introCues: [
      { step: 1, startSec: 0.5, endSec: 5, cardSwitchAtSec: 0, text: '第一张卡' },
      { step: 2, startSec: 7.5, endSec: 11, cardSwitchAtSec: 7, text: '第二张卡' },
      { step: 3, startSec: 14.5, endSec: 19, cardSwitchAtSec: 14, text: '第三张卡' },
    ],
    phases: [{ kind: 'hold', startSec: practiceStartSec, endSec: bellDoneAtSec }],
  };
}

const FIX = {
  schemaVersion: '2.0.0',
  policy: POLICY,
  tiers: { light: [L1, L2], medium: [M1, M2], heavy: [H1] },
  exercises: [
    makeEx(L1, 'light', '起身走动', 20, 48),
    makeEx(L2, 'light', '远眺眨眼', 21, 50, { type: 'eye_halo' }),
    makeEx(M1, 'medium', '收下巴', 22, 50),
    makeEx(M2, 'medium', '肩胛后缩', 21, 48),
    makeEx(H1, 'heavy', '颈侧拉伸', 22, 50, { type: 'gif', gif: 'assets/gifs/neck_1.gif', peakFrameHint: 0.5 }),
  ],
};
const ex = (id) => FIX.exercises.find((e) => e.id === id);
const L1_END_MS = 48 * 1000;

// ── v2 host envelope helpers ──
const emptyTiers = () => ({ light: [], medium: [], heavy: [] });
const v2Record = (
  { now = T0, dayKey, light = [], medium = [], heavy = [], lastBreakEndAt = 0, isMuted = true } = {},
) => ({
  version: 2,
  dayKey: dayKey ?? dayKeyOf(now),
  completedByTier: { light: [...light], medium: [...medium], heavy: [...heavy] },
  lastBreakEndAt,
  isMuted,
});
// completedByTier is a completion LOG (R18): an id may repeat — light may be
// done again once every light exercise is done — and the order is the
// completion order. A day is full at Σ dailyMax = 9 entries (4 / 3 / 2).
const FULL_LOG = { light: [L1, L2, L1, L2], medium: [M1, M2, M1], heavy: [H1, H1] };

// ── shared drivers ──
function makeState({ record, dayKey, now, bootAt } = {}) {
  const created = core.createInitialState({
    record: record ?? v2Record({ dayKey: dayKey ?? dayKeyOf(now ?? T0) }),
    dayKey: dayKey ?? dayKeyOf(now ?? T0),
    now: now ?? T0,
  });
  // The trigger-window fixtures model a DSH page that has been open well past
  // the 30-minute boot gate (live bug: the first automatic preview popped
  // within a minute of opening DSH because lastBreakEndAt starts at 0). Only
  // the boot-gate tests below override `bootAt`.
  created.bootAt = bootAt ?? (now ?? T0) - 60 * 60_000;
  return created;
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
const skipAudios = (r) => r.effects.filter((e) => e.to === 'ui' && e.op === 'skip-audio');

const plain = (v) => JSON.parse(JSON.stringify(v));

function countEffects(results, predicate) {
  return results.reduce((n, r) => n + r.effects.filter(predicate).length, 0);
}

// Did this step move the machine INTO `mode`?
const entered = (r, prev, mode) => prev.viewMode !== mode && r.state.viewMode === mode;

// Drive a fresh state through the gate: hydrate → running → 500ms ticks
// (idle since `now`, visible, unlocked) until the preview opens — with the
// default gate that is the 8.0s tick — and stop right on that tick.
function enterPreview({ record, now = T0, data = FIX } = {}) {
  let s = makeState({ record, now });
  s = hydrate(s, now, data).state;
  s = status(s, true, false, now).state;
  let r;
  let enteredAt = null;
  for (let t = now + 500; t <= now + 8500; t += 500) {
    r = tickTo(s, t);
    s = r.state;
    if (s.viewMode === 'preview') {
      enteredAt = t;
      break;
    }
  }
  assert.notEqual(enteredAt, null, 'driver: the gate opened the preview');
  return { state: s, enteredAt };
}

// End the current turn and start a fresh one: an all-idle hold > hysteresis
// releases the one-pop-per-turn lock without touching the trigger anchor.
function releaseTurn(s, at) {
  s = status(s, false, false, at).state;
  s = tickTo(s, at + 1500).state;
  assert.equal(s.triggeredThisTurn, false, 'driver: the idle hold released the turn lock');
  return status(s, true, false, at + 1500).state;
}

// ═══════════════════════════  trigger window → preview  ═══════════════════════════

test('preview-enters-after-gate-not-practice', () => {
  // 7.9s → nothing; 8.5s visible + idle + running → the preview opens. The
  // practice itself never starts on the trigger (v2: 10s interruptible
  // countdown in between).
  let s = makeState({ now: T0 });
  let r = hydrate(s, T0);
  s = r.state;
  r = status(s, true, false, T0);
  s = r.state;

  for (let t = T0 + 500; t <= T0 + 7900; t += 500) {
    r = tickTo(s, t);
    assert.equal(r.effects.length, 0, `no effects at ${t - T0}ms`);
    assert.equal(r.state.viewMode, 'pill', `still the pill at ${t - T0}ms`);
    s = r.state;
  }

  r = tickTo(s, T0 + 8500);
  assert.equal(r.state.viewMode, 'preview');
  assert.deepEqual(plain(r.state.preview), { id: L1, remainingMs: 10 * 1000 }, '10s countdown for the picked exercise');
  assert.equal(r.state.triggeredThisTurn, true, 'the pop consumes the turn lock');
  assert.equal(r.state.session, null, 'no practice session yet');
  assert.equal(starts(r).length, 0, 'no ui:start on the trigger');
  const triggerPut = puts(r);
  assert.equal(triggerPut.length, 1, 'entering the preview persists the cooldown start');
  assert.equal(triggerPut[0].record.lastBreakEndAt, T0 + 8500, 'stamped at the trigger tick');
  assert.equal(r.effects.length, 1, 'the trigger emits only that store put');
});

test('typing-resets-idle-window', () => {
  // input at 7.9s resets the idle window: no preview at 8.5s (600ms idle),
  // none at idle===3.5s exactly (strict >), preview at 3550ms idle.
  let s = makeState({ now: T0 });
  let r = hydrate(s, T0);
  s = r.state;
  r = status(s, true, false, T0);
  s = r.state;

  r = step(s, { type: 'input' }, T0 + 7900);
  assert.equal(r.state.viewMode, 'pill', 'an input while still on the pill only stamps the clock');
  s = r.state;
  r = tickTo(s, T0 + 8500);
  assert.equal(r.effects.length, 0, 'only 600ms since last input → no trigger');
  assert.equal(r.state.viewMode, 'pill');
  s = r.state;

  r = tickTo(s, T0 + 11400); // idle === 3500ms exactly
  assert.equal(r.state.viewMode, 'pill', 'exactly 3.5s idle does not satisfy the strict window');
  s = r.state;

  r = tickTo(s, T0 + 11450); // idle === 3550ms
  assert.equal(r.state.viewMode, 'preview', '…just past 3.5s of page-idle opens the preview');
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
    assert.equal(r.state.viewMode, 'pill');
    s = r.state;
  }
  assert.equal(s.waitMs >= 9000, true, 'wait still accumulated while hidden');

  r = step(s, { type: 'visibility', visible: true }, T0 + 9000);
  s = r.state;
  r = tickTo(s, T0 + 13000);
  assert.equal(r.state.viewMode, 'preview', 'the gate fires once visible again');
});

test('one-pop-per-turn', () => {
  // lock held until ALL sessions idle >1s; a fresh turn may then pop again —
  // once the 30-minute cooldown that started at the first trigger has passed.
  let s = makeState({ now: T0 });
  let r = hydrate(s, T0);
  s = r.state;
  r = status(s, true, false, T0);
  s = r.state;

  let pops = 0;
  for (let t = T0 + 500; t <= T0 + 8500; t += 500) {
    r = tickTo(s, t);
    if (entered(r, s, 'preview')) pops += 1;
    s = r.state;
  }
  assert.equal(pops, 1, 'one pop for the turn');

  r = step(s, { type: 'preview-cancel' }, T0 + 8500); // the user skips
  assert.equal(r.state.viewMode, 'pill');
  s = r.state;
  for (let t = T0 + 9000; t <= T0 + 20000; t += 500) {
    r = tickTo(s, t);
    assert.equal(r.state.viewMode, 'pill', 'same turn must not pop twice');
    s = r.state;
  }

  r = status(s, false, false, T0 + 20000); // turn ends
  s = r.state;
  for (let t = T0 + 20500; t <= T0 + 22000; t += 500) {
    r = tickTo(s, t);
    s = r.state;
  }
  assert.equal(s.triggeredThisTurn, false, 'all-idle >1s (hysteresis) releases the turn lock');
  assert.equal(s.waitMs, 0, 'idle hold also reset the wait accumulator');

  r = status(s, true, false, T0 + 22000); // next turn
  s = r.state;
  for (let t = T0 + 22500; t <= T0 + 31000; t += 500) {
    r = tickTo(s, t);
    if (entered(r, s, 'preview')) pops += 1;
    s = r.state;
  }
  assert.equal(pops, 1, 'a fresh turn inside the 30-minute cooldown does not pop');

  // The first trigger was at T0+8000 (the 8s wait gate): due at 30:00, open
  // at 30:01.
  r = tickTo(s, T0 + 30 * 60_000 + 9000);
  assert.equal(entered(r, s, 'preview'), true, 'the next turn may pop once the cooldown elapsed');
  assert.equal(r.state.triggeredThisTurn, true);
  pops += 1;
  assert.equal(pops, 2, 'the next turn may pop once more');
});

test('preview-cancel-on-input', () => {
  // Any key / pointer while the preview counts down is a "no, thanks":
  // back to the pill with the skip cue, the turn stays locked, nothing is
  // credited — and the same turn never pops again.
  const { state: s, enteredAt } = enterPreview();
  const r = step(s, { type: 'input' }, enteredAt + 3000);
  assert.deepEqual(plain(r.effects), [{ to: 'ui', op: 'skip-audio' }], 'an input cancels with the skip sound');
  assert.equal(r.state.viewMode, 'pill');
  assert.equal(r.state.preview, null);
  assert.equal(r.state.triggeredThisTurn, true, 'the turn stays locked');
  assert.equal(r.state.session, null, 'no practice');
  assert.deepEqual(plain(r.state.record.completedByTier), emptyTiers(), 'no credit');
  assert.equal(r.state.lastInputAt, enteredAt + 3000, 'the input is stamped like any other');

  let cur = r.state;
  let out;
  for (let t = enteredAt + 3500; t <= enteredAt + 15000; t += 500) {
    out = tickTo(cur, t);
    assert.equal(out.state.viewMode, 'pill', 'same turn must not pop twice');
    assert.equal(out.state.session, null, 'no practice ever starts');
    cur = out.state;
  }
});

test('preview-cancel-event-plays-skip-audio', () => {
  // The card's skip button: the same cancel as an input, minus the stamp.
  const { state: s, enteredAt } = enterPreview();
  let r = step(s, { type: 'preview-cancel' }, enteredAt + 2000);
  assert.deepEqual(plain(r.effects), [{ to: 'ui', op: 'skip-audio' }]);
  assert.equal(r.state.viewMode, 'pill');
  assert.equal(r.state.preview, null);
  assert.equal(r.state.triggeredThisTurn, true);
  assert.equal(r.state.lastInputAt, T0, 'a button is not stamped as input by this event');
  assert.deepEqual(plain(r.state.record.completedByTier), emptyTiers(), 'no credit');

  // Outside the preview the event is inert — no skip sound out of nowhere.
  r = step(r.state, { type: 'preview-cancel' }, enteredAt + 2500);
  assert.deepEqual(plain(r.effects), []);
  assert.equal(r.state.viewMode, 'pill');
});

test('preview-cancels-when-turn-ends', () => {
  // Review Focus 1: the AI answers while the preview counts down → the
  // preview is dropped silently: no onboarding, no credit, no skip sound
  // (nobody skipped — the reason to stand up is gone).
  const { state: s, enteredAt } = enterPreview();
  let r = tickTo(s, enteredAt + 4000);
  assert.equal(r.state.preview.remainingMs, 6000);
  let cur = r.state;

  r = status(cur, false, false, enteredAt + 4000); // running → idle
  assert.equal(r.state.viewMode, 'pill');
  assert.equal(r.state.preview, null);
  assert.deepEqual(plain(r.effects), [], 'silent: the turn ended');
  assert.equal(r.state.session, null, 'no onboarding');
  cur = r.state;

  // Ticks past the would-be countdown never start a practice.
  for (let t = enteredAt + 4500; t <= enteredAt + 12000; t += 500) {
    r = tickTo(cur, t);
    assert.equal(r.state.viewMode, 'pill');
    assert.equal(r.state.session, null);
    assert.equal(starts(r).length, 0);
    assert.equal(skipAudios(r).length, 0);
    cur = r.state;
  }
  assert.deepEqual(plain(cur.record.completedByTier), emptyTiers(), 'no credit');

  // Neither an approval request nor a running→running update is a turn end.
  const again = enterPreview();
  cur = again.state;
  r = status(cur, true, true, again.enteredAt + 1000);
  assert.equal(r.state.viewMode, 'preview', 'an approval request alone keeps the preview');
  cur = r.state;
  r = status(cur, true, false, again.enteredAt + 1500);
  assert.equal(r.state.viewMode, 'preview', 'running → running keeps the preview');
  assert.equal(r.state.preview.remainingMs, 10 * 1000, 'status events carry no time: the countdown is untouched');
});

test('preview-cancels-when-page-hidden', () => {
  // R19: a page hidden during the preview is a silent cancel, mirroring the
  // turn-end cancel — the countdown must never start a practice (and its
  // audio) in a background tab. v1's "hidden never triggers" now guards the
  // whole preview, not only its entrance.
  const { state: s, enteredAt } = enterPreview();
  // A redundant "still visible" is not a cancel.
  let r = step(s, { type: 'visibility', visible: true }, enteredAt + 1000);
  assert.equal(r.state.viewMode, 'preview');
  assert.deepEqual(plain(r.effects), []);

  r = step(r.state, { type: 'visibility', visible: false }, enteredAt + 2000);
  assert.deepEqual(plain(r.effects), [], 'silent: nobody skipped');
  assert.equal(r.state.viewMode, 'pill');
  assert.equal(r.state.preview, null);
  assert.equal(r.state.session, null);
  assert.equal(r.state.triggeredThisTurn, true, 'the turn stays locked');
  assert.equal(r.state.visible, false);
  assert.deepEqual(plain(r.state.record.completedByTier), emptyTiers(), 'no credit');

  // Ticks past the would-be countdown never start a practice while hidden…
  let cur = r.state;
  let out;
  for (let t = enteredAt + 2500; t <= enteredAt + 12000; t += 500) {
    out = tickTo(cur, t);
    assert.equal(out.state.viewMode, 'pill');
    assert.equal(out.state.session, null);
    assert.equal(starts(out).length, 0);
    assert.equal(out.effects.length, 0);
    cur = out.state;
  }
  // …and coming back does not resurrect it: the lock holds for the turn.
  cur = step(cur, { type: 'visibility', visible: true }, enteredAt + 12000).state;
  for (let t = enteredAt + 12500; t <= enteredAt + 16000; t += 500) {
    out = tickTo(cur, t);
    assert.equal(out.state.viewMode, 'pill', 'same turn must not pop twice');
    cur = out.state;
  }
});

test('preview-advances-to-practice-after-10s', () => {
  // 10s without any input → the practice starts (and only then).
  const { state: s, enteredAt } = enterPreview();
  let cur = s;
  let r;
  for (let t = enteredAt + 500; t < enteredAt + 10_000; t += 500) {
    r = tickTo(cur, t);
    assert.equal(r.state.viewMode, 'preview', `still the preview at ${t - enteredAt}ms`);
    assert.equal(r.state.preview.remainingMs, enteredAt + 10_000 - t, 'the countdown is the wall-clock delta');
    assert.equal(r.state.session, null);
    assert.equal(r.effects.length, 0, 'the countdown itself emits nothing');
    cur = r.state;
  }

  r = tickTo(cur, enteredAt + 10_000); // exactly 10s
  assert.equal(r.state.viewMode, 'practice');
  assert.equal(r.state.preview, null, 'the preview is released');
  assert.equal(r.state.session.id, L1, '…with the exercise the preview announced');
  assert.equal(r.state.session.elapsedMs, 0);
  assert.equal(r.state.session.credited, false);
  assert.deepEqual(plain(starts(r)), [{ to: 'ui', op: 'start', id: L1, elapsedMs: 0 }], 'exactly one ui:start');
  assert.equal(r.effects.length, 1);
  assert.equal(r.state.triggeredThisTurn, true);

  // From here on it is an ordinary practice.
  cur = r.state;
  r = tickTo(cur, enteredAt + 11_000);
  assert.equal(r.state.viewMode, 'practice');
  assert.equal(r.state.session.elapsedMs, 1000);
});

test('preview-countdown-follows-wall-clock', () => {
  // The countdown runs on the injected clock's positive deltas only: an
  // <audio> position riding on the tick (the preview cue plays on the same
  // element) never drives it, and a clock rollback advances nothing.
  const { state: s, enteredAt } = enterPreview();
  let r = tickAudio(s, enteredAt + 2000, 7000);
  assert.equal(r.state.preview.remainingMs, 8000, 'audioMs is ignored during the preview');
  assert.equal(r.state.session, null);

  r = tickTo(r.state, enteredAt - 5000); // system clock jumps back
  assert.equal(r.state.preview.remainingMs, 8000, 'a rollback advances nothing');

  r = tickTo(r.state, enteredAt - 4000); // +1s of real time after the rollback
  assert.equal(r.state.preview.remainingMs, 7000, 'only real positive deltas count');
  assert.equal(r.state.viewMode, 'preview');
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

  let pop = null;
  for (let t = T0 + 1500; t <= T0 + 8500; t += 500) {
    r = tickTo(s, t);
    pop = pop ?? (r.state.viewMode === 'preview' ? r.state.preview : null);
    s = r.state;
  }
  assert.ok(pop, 'any-running still opens the preview past 8s even while pending');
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
  assert.equal(s.viewMode, 'preview');
  r = step(s, { type: 'preview-cancel' }, T0 + 8500);
  assert.equal(r.state.viewMode, 'pill');
  s = r.state;

  r = status(s, false, false, T0 + 8600); // brief blip…
  assert.equal(r.state.viewMode, 'pill', 'the blip finds no preview to cancel');
  s = r.state;
  r = tickTo(s, T0 + 8900); // 300ms idle
  s = r.state;
  r = status(s, true, false, T0 + 8900); // …running again inside 1s
  s = r.state;
  assert.equal(s.triggeredThisTurn, true, 'sub-second blip keeps the lock');
  assert.equal(s.turnOver, false, 'sub-second blip is not a turn boundary');

  for (let t = T0 + 9400; t <= T0 + 12000; t += 500) {
    r = tickTo(s, t);
    assert.equal(r.state.viewMode, 'pill', 'locked turn must not re-pop after jitter');
    s = r.state;
  }
});

// ═══════════════════════════  min-break interval / quotas  ═══════════════════════════

test('min-interval-boundary', () => {
  // Review Focus 2: the interval runs from the last trigger (the preview that
  // opened) — 29:59 at the gate tick blocks, 30:00 (inclusive) and 30:01 let
  // it pop.
  const INTERVAL = 30 * 60_000;
  const GATE = T0 + 8000; // the first tick where waitMs ≥ 8s: every other gate condition holds
  const runTo = (lastBreakEndAt, until = GATE) => {
    let s = makeState({ record: v2Record({ light: [L1], lastBreakEndAt }), now: T0 });
    s = hydrate(s, T0).state;
    s = status(s, true, false, T0).state;
    let r;
    for (let t = T0 + 500; t <= until; t += 500) {
      r = tickTo(s, t);
      if (r.state.viewMode !== 'preview') assert.equal(r.effects.length, 0, 'a gated tick emits nothing');
      else assert.equal(puts(r).length, 1, 'the pop persists the cooldown start');
      s = r.state;
    }
    return s;
  };

  assert.equal(runTo(0).viewMode, 'preview', 'no break on record (0) → the gate pops');
  assert.equal(runTo(GATE - (INTERVAL - 1000)).viewMode, 'pill', '29:59 since the last break → blocked at the gate tick');
  assert.equal(runTo(GATE - INTERVAL).viewMode, 'preview', '30:00 exactly → pops (inclusive)');
  assert.equal(runTo(GATE - (INTERVAL + 1000)).viewMode, 'preview', '30:01 → pops');
  assert.equal(
    runTo(GATE - (INTERVAL - 1000), GATE + 500).viewMode,
    'pill',
    '…still closed half a second later (29:59.5)',
  );
  assert.equal(
    runTo(GATE - (INTERVAL - 1000), GATE + 1000).viewMode,
    'preview',
    '…and pops on the first tick past 30:00',
  );
});

test('first-prompt-needs-30-min-since-boot', () => {
  // Live bug: `lastBreakEndAt` starts at 0, so `now - 0 >= 30min` was true on
  // the very first gate tick and 远眺 popped within a minute of opening DSH.
  // A fresh page must be USED for 30 minutes before its first automatic
  // preview; bootAt is the per-launch floor for that gate.
  const INTERVAL = 30 * 60_000;
  let s = makeState({ now: T0, bootAt: T0 });
  s = hydrate(s, T0).state;
  s = status(s, true, false, T0).state;
  let r;
  for (let t = T0 + 30_000; t <= T0 + INTERVAL - 1000; t += 30_000) {
    r = tickTo(s, t);
    s = r.state;
    assert.equal(s.viewMode, 'pill', `${(t - T0) / 60_000} min since boot → still no preview`);
  }
  r = tickTo(s, T0 + INTERVAL + 1000);
  assert.equal(r.state.viewMode, 'preview', '30:01 since boot → the preview opens');
  assert.equal(r.state.preview.id, L1);
});

test('trigger-stamps-the-cooldown-and-persists-it', () => {
  // The 30-minute clock starts when the preview is shown, not when the break
  // is finished: the trigger tick stamps lastBreakEndAt and persists it so a
  // restart cannot forget the cooldown.
  let s = makeState({ now: T0 });
  s = hydrate(s, T0).state;
  s = status(s, true, false, T0).state;
  let r;
  for (let t = T0 + 500; t <= T0 + 8000; t += 500) {
    r = tickTo(s, t);
    s = r.state;
  }
  const TRIGGER = T0 + 8000; // the 8s wait gate opens the preview
  assert.equal(s.viewMode, 'preview', 'the gate opened the preview');
  const putFX = puts(r);
  assert.equal(putFX.length, 1, 'entering the preview emits exactly one store put');
  assert.equal(putFX[0].record.lastBreakEndAt, TRIGGER, 'the trigger tick is the anchor');
  assert.equal(s.record.lastBreakEndAt, TRIGGER, 'the in-memory record carries the same anchor');
  assert.deepEqual(plain(putFX[0].record), plain(s.record), 'the put carries the trigger-stamped record');
  assert.equal(r.effects.length, 1, 'the trigger emits nothing but the store put');
});

test('dismissed-preview-still-blocks-for-30-minutes', () => {
  // The user says "no, thanks" to the preview: the break never happens, but
  // the clock started at the trigger, so the next prompt waits 30 minutes.
  const INTERVAL = 30 * 60_000;
  const TRIGGER = T0 + 8000; // the 8s wait gate opens the preview
  let s = makeState({ now: T0 });
  s = hydrate(s, T0).state;
  s = status(s, true, false, T0).state;
  let r;
  for (let t = T0 + 500; t <= TRIGGER; t += 500) {
    r = tickTo(s, t);
    s = r.state;
  }
  assert.equal(s.viewMode, 'preview');

  r = step(s, { type: 'input' }, TRIGGER + 1000);
  s = r.state;
  assert.equal(s.viewMode, 'pill', 'the input dismissed the preview');
  assert.equal(s.record.lastBreakEndAt, TRIGGER, 'dismissing does not move the anchor');

  s = releaseTurn(s, TRIGGER + 1000);
  r = tickTo(s, TRIGGER + INTERVAL - 1000); // 29:59 after the trigger
  assert.equal(r.state.viewMode, 'pill', '29:59 after the trigger → still blocked');
  assert.equal(puts(r).length, 0, 'no cooldown put while blocked');
  r = tickTo(r.state, TRIGGER + INTERVAL + 1000); // 30:01 after the trigger
  assert.equal(r.state.viewMode, 'preview', '30:01 after the trigger → open');
});

test('abandoned-practice-still-blocks-for-30-minutes', () => {
  // Starting and then abandoning the practice (no credit) still waits the
  // full 30 minutes from the preview trigger.
  const INTERVAL = 30 * 60_000;
  const TRIGGER = T0 + 8000; // the 8s wait gate opens the preview
  let s = makeState({ now: T0 });
  s = hydrate(s, T0).state;
  s = status(s, true, false, T0).state;
  let r;
  for (let t = T0 + 500; t <= TRIGGER; t += 500) {
    r = tickTo(s, t);
    s = r.state;
  }
  assert.equal(s.viewMode, 'preview');

  r = step(s, { type: 'start', id: L1 }, TRIGGER);
  s = r.state;
  assert.equal(s.viewMode, 'practice');
  r = tickTo(s, TRIGGER + 5000);
  s = r.state;
  assert.equal(s.session.elapsedMs, 5000, 'the practice advanced a few seconds');
  r = step(s, { type: 'close' }, TRIGGER + 5000);
  s = r.state;
  assert.equal(s.viewMode, 'pill', 'the abandoned practice closed to the pill');
  assert.equal(s.session, null);
  assert.deepEqual(plain(s.record.completedByTier), emptyTiers(), 'no credit');
  assert.equal(s.record.lastBreakEndAt, TRIGGER, 'abandoning does not move the trigger anchor');

  s = releaseTurn(s, TRIGGER + 5000);
  r = tickTo(s, TRIGGER + INTERVAL - 1000); // 29:59 after the trigger
  assert.equal(r.state.viewMode, 'pill', '29:59 after the trigger → still blocked');
  assert.equal(puts(r).length, 0, 'no cooldown put while blocked');
  r = tickTo(r.state, TRIGGER + INTERVAL + 1000); // 30:01 after the trigger
  assert.equal(r.state.viewMode, 'preview', '30:01 after the trigger → open');
});

test('finishing-a-break-does-not-extend-the-cooldown', () => {
  // Trigger at T, finish at T+80s: the next prompt is due at T+30:00, not at
  // T+31:20 — finishing must not move the anchor forward.
  const INTERVAL = 30 * 60_000;
  const TRIGGER = T0 + 8000; // the 8s wait gate opens the preview
  let s = makeState({ now: T0 });
  s = hydrate(s, T0).state;
  s = status(s, true, false, T0).state;
  let r;
  for (let t = T0 + 500; t <= TRIGGER; t += 500) {
    r = tickTo(s, t);
    s = r.state;
  }
  assert.equal(s.viewMode, 'preview');

  r = step(s, { type: 'start', id: L1 }, TRIGGER);
  s = r.state;
  const COMPLETE_AT = TRIGGER + 80_000;
  r = tickTo(s, COMPLETE_AT); // 80s of practice: past L1's 48s bell
  assert.equal(r.state.viewMode, 'celebrating');
  s = r.state;
  r = tickTo(s, COMPLETE_AT + 900); // past the 850ms celebration window
  assert.equal(r.state.viewMode, 'pill');
  assert.deepEqual(plain(r.state.record.completedByTier.light), [L1], 'the break is credited');
  assert.equal(r.state.record.lastBreakEndAt, TRIGGER, 'finishing did not move the trigger anchor');
  assert.equal(puts(r)[0].record.lastBreakEndAt, TRIGGER, 'the completion put keeps the trigger anchor');

  s = releaseTurn(r.state, COMPLETE_AT + 900);
  r = tickTo(s, TRIGGER + INTERVAL - 1000); // 29:59 after the trigger
  assert.equal(r.state.viewMode, 'pill', '29:59 after the trigger → still blocked');
  r = tickTo(r.state, TRIGGER + INTERVAL + 1000); // 30:01 after the trigger
  assert.equal(r.state.viewMode, 'preview', '30:01 after the trigger → open (not after the finish)');
});

test('manual-start-stamps-the-cooldown', () => {
  // A manual Hub start is a trigger too: it starts the same 30-minute
  // cooldown as the automatic preview, so finishing or abandoning it does not
  // allow the next automatic prompt to pop immediately.
  const INTERVAL = 30 * 60_000;
  let s = makeState({ now: T0 });
  s = hydrate(s, T0).state;
  s = step(s, { type: 'toggle-hub' }, T0).state;
  let r = step(s, { type: 'start', id: L1 }, T0);
  s = r.state;
  assert.equal(s.viewMode, 'practice', 'the manual start begins the practice');
  const putFX = puts(r);
  assert.equal(putFX.length, 1, 'the manual start persists exactly one record');
  assert.equal(putFX[0].record.lastBreakEndAt, T0, 'at the manual start');
  assert.equal(s.record.lastBreakEndAt, T0, 'the in-memory anchor is the manual start');

  r = tickTo(s, T0 + 5000); // a few seconds of practice
  s = r.state;
  assert.equal(s.session.elapsedMs, 5000);
  r = step(s, { type: 'close' }, T0 + 5000); // abandoned, no credit
  s = r.state;
  assert.equal(s.viewMode, 'pill');
  assert.equal(s.record.lastBreakEndAt, T0, 'closing does not move the anchor');
  s = releaseTurn(s, T0 + 5000);

  r = tickTo(s, T0 + INTERVAL - 1000); // 29:59 after the manual start
  assert.equal(r.state.viewMode, 'pill', '29:59 after the manual start → blocked');
  assert.equal(puts(r).length, 0, 'no cooldown put while blocked');
  r = tickTo(r.state, T0 + INTERVAL + 1000); // 30:01 after the manual start
  assert.equal(r.state.viewMode, 'preview', '30:01 after the manual start → open');
});

test('break-then-30-min-from-trigger', () => {
  // After a break the interval restarts from its trigger (the preview that
  // opened), exactly as before — the boot floor is older and must not shorten
  // or extend it.
  const INTERVAL = 30 * 60_000;
  const breakEnd = T0 - 1000; // the trigger stamp of the last break
  let s = makeState({ now: T0, bootAt: T0 - 60 * 60_000, record: v2Record({ light: [L1], lastBreakEndAt: breakEnd }) });
  s = hydrate(s, T0).state;
  s = status(s, true, false, T0).state;
  let r = tickTo(s, breakEnd + INTERVAL - 500);
  assert.equal(r.state.viewMode, 'pill', '29:59.5 after the trigger → closed');
  r = tickTo(r.state, breakEnd + INTERVAL);
  assert.equal(r.state.viewMode, 'preview', '30:00 after the trigger → open');
});

test('boot-at-does-not-override-a-later-break', () => {
  // A break triggered AFTER this page booted is the later anchor: the gate
  // runs from the trigger, not from boot.
  const INTERVAL = 30 * 60_000;
  const bootAt = T0 - 60 * 60_000;
  const breakEnd = T0 - 10 * 60_000;
  let s = makeState({ now: T0, bootAt, record: v2Record({ light: [L1], lastBreakEndAt: breakEnd }) });
  s = hydrate(s, T0).state;
  s = status(s, true, false, T0).state;
  let r = tickTo(s, breakEnd + INTERVAL - 500);
  assert.equal(r.state.viewMode, 'pill', '29:59.5 since the later break → closed');
  r = tickTo(r.state, breakEnd + INTERVAL);
  assert.equal(r.state.viewMode, 'preview', '30:00 since the later break → open');
});

test('gate-lengths-come-from-the-library-policy', () => {
  // The wiring calls advance with `{ now }` only: every gate length comes
  // from the library's `policy` (the single source of truth), from the module
  // constants only when a library ships without one, and an explicit opts
  // override beats both.
  const tuned = {
    ...FIX,
    policy: {
      ...POLICY,
      waitGateSeconds: 3,
      inputIdleSeconds: 1,
      previewCountdownSeconds: 4,
      minBreakIntervalMinutes: 45,
    },
  };
  // No OPTS_BASE here — exactly what the wiring passes.
  const bare = (s, event, now, opts = {}) => core.advance(s, event, { now, random: () => 0, ...opts });
  const boot = (data, record = v2Record()) => {
    let s = core.createInitialState({ record, now: T0 });
    s.bootAt = T0 - 60 * 60_000; // the page was opened an hour ago (trigger-window fixture)
    s = bare(s, { type: 'hydrate', data }, T0).state;
    return bare(s, { type: 'session-status', running: true }, T0).state;
  };

  let s = boot(tuned);
  let r = bare(s, { type: 'tick', now: T0 + 2500 }, T0 + 2500);
  assert.equal(r.state.viewMode, 'pill');
  s = r.state;
  r = bare(s, { type: 'tick', now: T0 + 3000 }, T0 + 3000);
  assert.equal(r.state.viewMode, 'preview', 'the 3s wait gate from the policy, not the constant 8s');
  assert.equal(r.state.preview.remainingMs, 4000, 'the 4s preview countdown from the policy');
  s = r.state;
  r = bare(s, { type: 'tick', now: T0 + 6500 }, T0 + 6500);
  assert.equal(r.state.viewMode, 'preview', 'not before 3s + 4s');
  s = r.state;
  r = bare(s, { type: 'tick', now: T0 + 7000 }, T0 + 7000);
  assert.equal(r.state.viewMode, 'practice', 'practice at 3s + 4s');

  const viewAtGate = (data, record, opts) => bare(boot(data, record), { type: 'tick', now: T0 + 3000 }, T0 + 3000, opts).state.viewMode;
  assert.equal(viewAtGate(tuned, v2Record({ lastBreakEndAt: T0 - 44 * 60_000 })), 'pill', '44 min < the 45 min interval from the policy');
  assert.equal(viewAtGate(tuned, v2Record({ lastBreakEndAt: T0 - 45 * 60_000 })), 'preview', '45 min → open');
  assert.equal(viewAtGate(tuned, v2Record(), { graceSec: 5 }), 'pill', 'an explicit opts override beats the policy');
  assert.equal(viewAtGate({ ...FIX, policy: undefined }, v2Record()), 'pill', 'no policy at all → the constant 8s gate, not 3s');
  assert.equal(viewAtGate(FIX, v2Record()), 'pill', 'the shipped policy is 8s too');
});

test('hub-manual-start-bypasses-interval-and-quota', () => {
  // AC-v2-2: inside the 30-minute window and with the day's log full (9/9)
  // the hub still starts any exercise — only the automatic preview is gated.
  const record = v2Record({ ...FULL_LOG, lastBreakEndAt: T0 - 60_000 });
  let s = makeState({ record, now: T0 });
  s = hydrate(s, T0).state;
  s = status(s, true, false, T0).state;
  let r;
  for (let t = T0 + 500; t <= T0 + 12_500; t += 500) {
    r = tickTo(s, t);
    assert.equal(r.state.viewMode, 'pill', 'no preview: inside the interval and the day is full');
    assert.equal(r.effects.length, 0);
    s = r.state;
  }

  r = step(s, { type: 'toggle-hub' }, T0 + 12_500);
  assert.equal(r.state.viewMode, 'hub', 'the hub opens regardless');
  s = r.state;
  r = step(s, { type: 'start', id: H1 }, T0 + 13_000);
  assert.equal(r.state.viewMode, 'practice', 'manual hub start is gated by neither the interval nor the quota');
  assert.equal(r.state.session.id, H1);
  assert.equal(r.state.session.elapsedMs, 0);
  assert.deepEqual(plain(starts(r)), [{ to: 'ui', op: 'start', id: H1, elapsedMs: 0 }]);
  const startPut = puts(r);
  assert.equal(startPut.length, 1, 'the manual start persists the refreshed cooldown');
  assert.equal(startPut[0].record.lastBreakEndAt, T0 + 13_000, 'the manual start is the new anchor');
  assert.equal(r.state.triggeredThisTurn, true, 'a manual session also consumes the turn lock');
  s = r.state;

  // Completing it is still a break, over quota or not (R18): the tier log is
  // committed exactly once — a third heavy entry the picker then never
  // extends. The manual start already refreshed the 30-minute anchor, and
  // finishing does not move it again.
  r = tickTo(s, T0 + 73_000); // one jump past bellDoneAtSec
  assert.equal(r.state.viewMode, 'celebrating');
  assert.equal(puts(r).length, 0);
  s = r.state;
  r = tickTo(s, T0 + 74_000);
  assert.equal(r.state.viewMode, 'pill');
  const putFX = puts(r);
  assert.equal(putFX.length, 1, 'exactly one put at the pill return');
  assert.deepEqual(plain(putFX[0].record.completedByTier.heavy), [H1, H1, H1], 'the manual over-quota break is logged');
  assert.equal(putFX[0].record.lastBreakEndAt, T0 + 13_000, 'finishing does not move the manual-start anchor');
  assert.equal(core.pickUnfinished(r.state, FIX, () => 0), null, '…and the picker has nothing left to give');
});

// ═══════════════════════════  practice / approval  ═══════════════════════════

test('approval-pauses-resumes', () => {
  let s = makeState({ now: T0 });
  let r = hydrate(s, T0);
  s = r.state;
  r = status(s, true, false, T0); // the practice runs inside a live turn
  s = r.state;
  r = step(s, { type: 'start', id: L1 }, T0);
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
  r = step(s, { type: 'start', id: L1 }, T0);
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

  // Clamped to bellDoneAtSec, and completion fires exactly as before.
  r = tickAudio(s, T0 + 3750, L1_END_MS + 5000);
  assert.equal(r.state.session.elapsedMs, L1_END_MS, 'audio position is clamped to bellDoneAtSec');
  assert.equal(r.state.session.credited, true);
  assert.equal(r.state.viewMode, 'celebrating', 'completion fires on the clamped value');
  assert.equal(autoCloses(r).length, 1, 'exactly one auto-close');
  assert.equal(puts(r).length, 0, 'nothing persisted yet — the credit commits when the celebration ends');
  s = r.state;

  // celebrating keeps the frozen crossing clock: audioMs is ignored.
  r = tickAudio(s, T0 + 4000, 1000);
  assert.equal(r.state.session.elapsedMs, L1_END_MS, 'celebrating ignores audioMs');
  assert.equal(r.state.viewMode, 'celebrating');
  assert.deepEqual(plain(r.effects), []);
  s = r.state;

  // …and the pill return commits exactly one put.
  r = tickAudio(s, T0 + 4900, 1000);
  assert.equal(r.state.viewMode, 'pill');
  assert.equal(puts(r).length, 1, 'exactly one put, at the pill return');
  assert.deepEqual(plain(puts(r)[0].record.completedByTier.light), [L1]);
  assert.equal(puts(r)[0].record.lastBreakEndAt, T0, 'the manual start was the trigger; finishing does not move it');
});

test('tick-with-invalid-audio-ms-falls-back-to-wall-clock', () => {
  const readings = [NaN, -5, '4200', null, Infinity];
  for (const audioMs of readings) {
    let s = makeState({ now: T0 });
    let r = hydrate(s, T0);
    s = r.state;
    r = step(s, { type: 'start', id: L1 }, T0);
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
  r = step(s, { type: 'start', id: L1 }, T0);
  results.push(r);
  s = r.state;

  r = tickTo(s, T0 + L1_END_MS - 100); // 100ms short of zero
  results.push(r);
  s = r.state;
  assert.equal(r.state.session.credited, false);
  assert.equal(countEffects(results, (e) => e.to === 'store'), 1, 'the manual start persisted the cooldown');

  r = status(s, true, true, T0 + L1_END_MS - 100); // approval opens at the boundary
  results.push(r);
  s = r.state;
  r = tickTo(s, T0 + L1_END_MS + 400); // frozen just short of zero
  results.push(r);
  s = r.state;
  assert.equal(countEffects(results, (e) => e.to === 'store'), 1, 'pending at boundary → no completion put yet');

  r = status(s, true, false, T0 + L1_END_MS + 400); // closed…
  results.push(r);
  s = r.state;
  r = status(s, true, true, T0 + L1_END_MS + 400); // …reopened…
  results.push(r);
  s = r.state;
  r = status(s, true, false, T0 + L1_END_MS + 400); // …reclosed before the next tick
  results.push(r);
  s = r.state;

  r = tickTo(s, T0 + L1_END_MS + 900); // crosses zero on the first live tick
  results.push(r);
  s = r.state;
  assert.equal(countEffects(results, (e) => e.to === 'store' && e.op === 'put'), 1, 'recognized, not yet committed (only the start put exists)');
  assert.equal(countEffects(results, (e) => e.to === 'ui' && e.op === 'auto-close'), 1, 'exactly one auto-close');
  assert.equal(s.viewMode, 'celebrating');
  assert.equal(r.state.session.credited, true);

  for (let t = T0 + L1_END_MS + 1400; t <= T0 + L1_END_MS + 3000; t += 500) {
    r = tickTo(s, t);
    results.push(r);
    s = r.state;
  }
  assert.equal(countEffects(results, (e) => e.to === 'store' && e.op === 'put'), 2, 'exactly two puts: the start and the one completion');
  assert.equal(countEffects(results, (e) => e.to === 'ui' && e.op === 'auto-close'), 1, 'still exactly one auto-close');
  assert.equal(s.viewMode, 'pill');
  assert.equal(s.record.completedByTier.light.filter((id) => id === L1).length, 1, 'the exercise is listed once');
});

test('complete-records-id-once-and-autocloses', () => {
  const results = [];
  let s = makeState({ now: T0 });
  let r = hydrate(s, T0);
  results.push(r);
  s = r.state;
  r = status(s, true, false, T0);
  results.push(r);
  s = r.state;
  const PRACTICE_AT = T0 + 18_000; // preview opens at 8.0s, practice at 18.0s
  const TRIGGER_AT = T0 + 8000;
  for (let t = T0 + 500; t <= PRACTICE_AT; t += 500) {
    r = tickTo(s, t);
    results.push(r);
    s = r.state;
  }
  assert.equal(s.viewMode, 'practice');
  assert.equal(s.session.id, L1);
  assert.equal(countEffects(results, (e) => e.to === 'store'), 1, 'the trigger persisted the cooldown when the preview opened');

  r = tickTo(s, PRACTICE_AT + L1_END_MS + 1000); // one jump past bellDoneAtSec
  results.push(r);
  s = r.state;
  assert.equal(s.viewMode, 'celebrating');
  assert.equal(autoCloses(r).length, 1, 'exactly one auto-close at completion');
  assert.equal(puts(r).length, 0, 'the hold end persists nothing');

  r = tickTo(s, PRACTICE_AT + L1_END_MS + 1500); // 500ms into the check window
  results.push(r);
  assert.equal(r.state.viewMode, 'celebrating', 'check window still open at 500ms');
  assert.equal(puts(r).length, 0);
  s = r.state;

  r = tickTo(s, PRACTICE_AT + L1_END_MS + 2000); // 1000ms → past the 850ms window
  results.push(r);
  assert.equal(r.state.viewMode, 'pill', 'back to pill once the window elapses');
  assert.equal(r.state.session, null, 'session released (audio) after the window');
  const putFX = puts(r);
  assert.equal(putFX.length, 1, 'exactly one put, when the card returns to the pill');
  assert.deepEqual(plain(putFX[0].record.completedByTier.light), [L1], 'credit recorded, the id listed once');
  assert.equal(putFX[0].record.lastBreakEndAt, TRIGGER_AT, 'the cooldown anchor is the preview trigger');

  r = tickTo(r.state, PRACTICE_AT + L1_END_MS + 3000);
  results.push(r);
  assert.equal(countEffects(results, (e) => e.to === 'store' && e.op === 'put'), 2, 'exactly two puts: the trigger and the completion');
  assert.equal(countEffects(results, (e) => e.to === 'ui' && e.op === 'auto-close'), 1);
});

test('completion-records-tier-and-manual-start-stamps', () => {
  // The credit lands under the exercise's own tier. A manual hub start is a
  // trigger too: it stamps the cooldown at the start, and finishing the break
  // does not move that anchor.
  let s = makeState({ now: T0 });
  s = hydrate(s, T0).state;
  s = step(s, { type: 'toggle-hub' }, T0).state;
  let r = step(s, { type: 'start', id: H1 }, T0);
  s = r.state;
  const startPut = puts(r);
  assert.equal(startPut.length, 1, 'the manual start persists the cooldown');
  assert.equal(startPut[0].record.lastBreakEndAt, T0, 'the anchor is the manual start');
  assert.equal(r.state.record.lastBreakEndAt, T0);

  const crossing = T0 + 60_000; // past bellDoneAtSec (50s)
  r = tickTo(s, crossing);
  assert.equal(r.state.viewMode, 'celebrating');
  assert.equal(puts(r).length, 0, 'nothing persisted at the hold end');
  assert.equal(r.state.record.lastBreakEndAt, T0);
  s = r.state;
  r = tickTo(s, crossing + 500);
  assert.equal(r.state.viewMode, 'celebrating');
  assert.equal(puts(r).length, 0);
  s = r.state;

  const firstReturn = crossing + 1000; // past the 850ms window
  r = tickTo(s, firstReturn);
  assert.equal(r.state.viewMode, 'pill');
  const putFX = puts(r);
  assert.equal(putFX.length, 1, 'exactly one put, when the celebration ends');
  assert.deepEqual(
    plain(putFX[0].record),
    {
      version: 2,
      dayKey: DAY,
      completedByTier: { light: [], medium: [], heavy: [H1] },
      lastBreakEndAt: T0,
      isMuted: true,
    },
  );
  assert.deepEqual(plain(r.state.record), plain(putFX[0].record), 'the put carries the state record');
  s = r.state;

  // Doing the same exercise again (the hub ignores the interval): the log
  // keeps the completion order — a second entry for the same id (R18).
  s = step(s, { type: 'start', id: H1 }, firstReturn).state;
  s = tickTo(s, firstReturn + 60_000).state; // past bellDoneAtSec
  assert.equal(s.viewMode, 'celebrating');
  const returned = firstReturn + 61_000;
  r = tickTo(s, returned);
  assert.equal(r.state.viewMode, 'pill');
  assert.equal(puts(r).length, 1, 'exactly one put for the second break');
  assert.deepEqual(plain(puts(r)[0].record.completedByTier.heavy), [H1, H1], 'a re-do is logged, not deduped');
  assert.equal(puts(r)[0].record.lastBreakEndAt, firstReturn, '…and the second manual start is the newer anchor');
});

test('start-during-celebrating-commits-the-finished-break', () => {
  // A hub start arriving while the completion card is still up must not drop
  // the break that just finished: it is committed first, then the new
  // session begins (the log entry is never lost to a quick next start).
  let s = makeState({ now: T0 });
  s = hydrate(s, T0).state;
  s = step(s, { type: 'start', id: L1 }, T0).state;
  s = tickTo(s, T0 + L1_END_MS + 500).state;
  assert.equal(s.viewMode, 'celebrating');

  const r = step(s, { type: 'start', id: M1 }, T0 + L1_END_MS + 600);
  assert.equal(r.state.viewMode, 'practice');
  assert.equal(r.state.session.id, M1);
  assert.equal(r.state.session.credited, false, 'a fresh session, not the finished one');
  assert.deepEqual(plain(starts(r)), [{ to: 'ui', op: 'start', id: M1, elapsedMs: 0 }]);
  const putFX = puts(r);
  assert.equal(putFX.length, 1, 'the finished break is committed exactly once');
  assert.deepEqual(plain(putFX[0].record.completedByTier.light), [L1]);
  assert.equal(putFX[0].record.lastBreakEndAt, T0 + L1_END_MS + 600, 'the new manual start refreshes the anchor in the same put');

  // …and it is not committed a second time as the new practice runs.
  const after = tickTo(r.state, T0 + L1_END_MS + 2000);
  assert.equal(after.state.viewMode, 'practice');
  assert.equal(puts(after).length, 0);
});

test('close-during-celebrating-keeps-credit', () => {
  // The hold is over; Esc inside the 850ms completion window must not throw
  // away a finished break. The close still emits nothing to the UI.
  let s = makeState({ now: T0 });
  s = hydrate(s, T0).state;
  s = step(s, { type: 'start', id: L1 }, T0).state;
  s = tickTo(s, T0 + L1_END_MS + 500).state;
  assert.equal(s.viewMode, 'celebrating');

  const r = step(s, { type: 'close' }, T0 + L1_END_MS + 700);
  assert.equal(r.state.viewMode, 'pill');
  assert.equal(r.state.session, null);
  assert.equal(autoCloses(r).length, 0, 'the UI already knows about the close');
  const putFX = puts(r);
  assert.equal(putFX.length, 1, 'the finished break is committed once');
  assert.deepEqual(plain(putFX[0].record.completedByTier.light), [L1]);
  assert.equal(putFX[0].record.lastBreakEndAt, T0, 'the manual start anchored the cooldown; closing does not move it');

  // Nothing is committed a second time afterwards.
  const after = tickTo(r.state, T0 + L1_END_MS + 2000);
  assert.equal(after.state.viewMode, 'pill');
  assert.equal(puts(after).length, 0);
  assert.deepEqual(plain(after.state.record.completedByTier.light), [L1]);
});

test('close-mid-practice-no-credit-lock-kept', () => {
  let s = makeState({ now: T0 });
  let r = hydrate(s, T0);
  s = r.state;
  r = status(s, true, false, T0);
  s = r.state;
  for (let t = T0 + 500; t <= T0 + 18_000; t += 500) {
    r = tickTo(s, t); // preview at 8.0s → practice at 18.0s
    s = r.state;
  }
  assert.equal(s.viewMode, 'practice');

  r = tickTo(s, T0 + 28000); // 10s into the practice
  assert.equal(r.state.session.elapsedMs, 10_000);
  s = r.state;
  r = step(s, { type: 'close' }, T0 + 28000);
  assert.equal(r.effects.length, 0, 'user-initiated close emits no effects');
  assert.equal(r.state.viewMode, 'pill');
  assert.equal(r.state.session, null);
  assert.deepEqual(plain(r.state.record.completedByTier), emptyTiers(), 'no credit for an aborted practice');
  assert.equal(r.state.record.lastBreakEndAt, T0 + 8000, 'the trigger already started the cooldown; aborting does not undo it');
  assert.equal(r.state.triggeredThisTurn, true, 'lock kept: same turn must not re-pop');
  s = r.state;

  for (let t = T0 + 28500; t <= T0 + 36000; t += 500) {
    r = tickTo(s, t);
    assert.equal(r.state.viewMode, 'pill', 'lock still held — no re-pop this turn');
    assert.equal(starts(r).length, 0);
    s = r.state;
  }
});

test('close-during-preview-is-a-silent-cancel', () => {
  // × / Esc on the preview card: dropped like a skipped preview, but the
  // UI initiated it, so nothing is emitted (same as every other close).
  const { state: s, enteredAt } = enterPreview();
  const r = step(s, { type: 'close' }, enteredAt + 1000);
  assert.deepEqual(plain(r.effects), []);
  assert.equal(r.state.viewMode, 'pill');
  assert.equal(r.state.preview, null);
  assert.equal(r.state.session, null);
  assert.equal(r.state.triggeredThisTurn, true, 'the turn stays locked');
  assert.deepEqual(plain(r.state.record.completedByTier), emptyTiers(), 'no credit');
});

test('new-turn-force-closes-practice', () => {
  let s = makeState({ now: T0 });
  let r = hydrate(s, T0);
  s = r.state;
  r = status(s, true, false, T0);
  s = r.state;
  for (let t = T0 + 500; t <= T0 + 18_000; t += 500) {
    r = tickTo(s, t); // preview at 8.0s → practice at 18.0s
    s = r.state;
  }
  assert.equal(s.viewMode, 'practice');
  r = tickTo(s, T0 + 25000); // practice ticks on
  assert.equal(r.state.session.elapsedMs, 7000);
  s = r.state;

  r = status(s, false, false, T0 + 25000); // the turn ends while practicing
  s = r.state;
  assert.equal(r.state.viewMode, 'practice', 'practice plays on past the turn end');
  for (let t = T0 + 25500; t <= T0 + 26600; t += 500) {
    r = tickTo(s, t); // >1s all-idle → hysteresis marks the turn over
    s = r.state;
  }
  assert.equal(s.turnOver, true);

  r = status(s, true, false, T0 + 26600); // a genuinely new turn begins
  assert.equal(autoCloses(r).length, 1, 'new turn immediately auto-closes the practice');
  assert.equal(r.state.viewMode, 'pill');
  assert.equal(r.state.session, null);
  assert.deepEqual(plain(r.state.record.completedByTier), emptyTiers(), 'force-close never credits');
  assert.equal(puts(r).length, 0);
  assert.equal(r.state.triggeredThisTurn, false, 'new turn starts with a fresh lock');
});

// ═══════════════════════════  quota  ═══════════════════════════

test('pick-prefers-light-until-dailyMin', () => {
  // Fewer than dailyMin (2) light breaks done → every draw lands on a light
  // exercise, whatever the random source would have picked elsewhere — and
  // an exercise not yet done today always beats doing one again.
  const pick = (tiers, random) => core.pickUnfinished(makeState({ record: v2Record(tiers), now: T0 }), FIX, random);
  for (const random of [() => 0, () => 0.5, () => 0.999]) {
    assert.ok([L1, L2].includes(pick({}, random)), `light pool first (random → ${random()})`);
    assert.equal(pick({ light: [L1] }, random), L2, 'the remaining light exercise');
    assert.equal(pick({ light: [L2] }, random), L1);
  }
  // A library with a single light exercise still guarantees light its
  // dailyMin: the only light id is simply done again.
  const tiny = { ...FIX, tiers: { ...FIX.tiers, light: [L1] } };
  assert.equal(core.pickUnfinished(makeState({ record: v2Record({ light: [L1] }), now: T0 }), tiny, () => 0), L1, 'light re-do below dailyMin');

  // dailyMin reached → the draw moves on: medium first, heavy once medium is done.
  assert.equal(pick({ light: [L1, L2] }, () => 0), M1, 'medium in order');
  assert.equal(pick({ light: [L1, L2] }, () => 0.5), M2);
  assert.equal(pick({ light: [L1, L2], medium: [M1, M2] }, () => 0), H1, 'heavy last');

  // The same through the real flow: two completed light breaks move the pick on.
  let s = makeState({ now: T0 });
  s = hydrate(s, T0).state;
  let now = T0;
  for (const id of [L1, L2]) {
    s = step(s, { type: 'start', id }, now).state;
    s = tickTo(s, now + 60_000).state; // past bellDoneAtSec
    s = tickTo(s, now + 61_000).state; // the pill return commits the credit
    assert.equal(s.viewMode, 'pill');
    now += 61_000;
  }
  assert.deepEqual(plain(s.record.completedByTier), { light: [L1, L2], medium: [], heavy: [] });
  assert.equal(core.pickUnfinished(s, FIX, () => 0), M1, 'light reached dailyMin → medium comes next');

  // The quotas themselves come from the policy; a library without one uses
  // the product defaults (light 2–4 / medium 0–3 / heavy 0–2).
  const loose = { ...FIX, policy: { ...POLICY, quotas: { ...POLICY.quotas, light: { dailyMin: 0, dailyMax: 4 } } } };
  assert.equal(core.pickUnfinished(makeState({ now: T0 }), loose, () => 0), M1, 'dailyMin 0 in the policy → medium first');
  const { policy: _omitted, ...bare } = FIX;
  assert.equal(core.pickUnfinished(makeState({ now: T0 }), bare, () => 0), L1, 'no policy → default quotas, light first');
  assert.equal(core.pickUnfinished(makeState({ record: v2Record({ light: [L1, L2] }) }), bare, () => 0), M1);
});

test('light-redos-fill-the-rest-of-the-day', () => {
  // R18: once every light exercise is done, light may be done AGAIN (a
  // random re-do) up to its own dailyMax — but only after medium and heavy
  // have nothing left to offer, and never while a light exercise is undone.
  const pickWith = (data) => (tiers, random = () => 0) =>
    core.pickUnfinished(makeState({ record: v2Record(tiers), now: T0 }), data, random);
  const pick = pickWith(FIX);
  const bothMediumDone = { light: [L1, L2], medium: [M1, M2] };

  assert.equal(pick(bothMediumDone), H1, 'heavy still has an undone exercise → no re-do yet');
  assert.equal(pick({ ...bothMediumDone, heavy: [H1] }), L1, 'heavy done too → a light re-do');
  assert.equal(pick({ ...bothMediumDone, heavy: [H1] }, () => 0.5), L2, '…which one is the random draw');
  assert.equal(pick({ ...bothMediumDone, heavy: [H1], light: [L1, L2, L1] }), L1, 'a re-do may repeat an already redone id');
  assert.equal(pick({ ...bothMediumDone, heavy: [H1], light: [L1, L2, L1, L2] }), null, 'light at dailyMax (4) → nothing left');

  // A library with a third light exercise: an undone light beats any re-do.
  const wide = {
    ...FIX,
    tiers: { ...FIX.tiers, light: [L1, L2, 'palm_warm'] },
    exercises: [...FIX.exercises, makeEx('palm_warm', 'light', '搓手', 19, 50)],
  };
  assert.equal(pickWith(wide)({ ...bothMediumDone, heavy: [H1] }), 'palm_warm', 'undone light first');
  assert.equal(pickWith(wide)({ ...bothMediumDone, heavy: [H1], light: [L1, L2, 'palm_warm'] }), L1, '…then random re-dos');

  // Through the real flow: completing a light re-do appends to the log.
  let s = makeState({ record: v2Record({ ...bothMediumDone, heavy: [H1] }) });
  s = hydrate(s, T0).state;
  s = step(s, { type: 'start', id: L1 }, T0).state;
  s = tickTo(s, T0 + 60_000).state;
  s = tickTo(s, T0 + 61_000).state;
  assert.deepEqual(plain(s.record.completedByTier.light), [L1, L2, L1], 'the re-do is logged after the earlier completions');
});

test('quota-boundaries-per-tier', () => {
  // Review Focus 3. The log is read as-is; counts beyond what the fixture's
  // five exercises can produce stand in for a larger library / manual runs.
  const pick = (tiers, random = () => 0) =>
    core.pickUnfinished(makeState({ record: v2Record(tiers), now: T0 }), FIX, random);

  assert.equal(pick({}), L1, 'nothing done → light');
  assert.equal(pick({ light: [L1] }), L2, '1 light (< dailyMin 2) → still light');
  assert.equal(pick({ light: [L1, L2] }), M1, 'light = dailyMin (2) → medium');
  assert.equal(pick({ light: [L1, L2], medium: [M1] }), M2);
  assert.equal(pick({ light: [L1, L2], medium: [M1, M2, M1] }), H1, 'medium = dailyMax (3) → heavy');
  assert.equal(pick({ light: [L1, L2], medium: [M1, M2] }), H1, 'medium pool simply empty → heavy too');
  assert.equal(pick({ heavy: [H1, H1] }), L1, 'a full heavy quota never blocks light');
  assert.equal(pick({ light: [L1, L2, L1, L2] }), M1, 'light at dailyMax (4) with medium undone → medium, never a heavy re-do');

  // The literal Review Focus 3 day — light 2 / medium 3 / heavy 2 (7/7) — is
  // NOT a hard stop under R18: light may be redone up to its own dailyMax.
  const sevenOfSeven = { light: [L1, L2], medium: [M1, M2, M1], heavy: [H1, H1] };
  assert.equal(pick(sevenOfSeven), L1, 'light 2 / medium 3 / heavy 2 → a light re-do');
  assert.equal(pick(sevenOfSeven, () => 0.999), L2);
  assert.ok([L1, L2].includes(pick({ ...sevenOfSeven, light: [L1, L2, L1] })), '8/9 → still a light re-do');
  assert.equal(pick({ ...sevenOfSeven, light: [L1, L2, L1, L2] }), null, 'light 4 / medium 3 / heavy 2 → null (9/9)');

  // Σ dailyMax = 9 is a hard stop regardless of the mix: manual runs may
  // push one tier past its own maximum, and that spends the day's budget.
  assert.equal(
    pick({ light: [L1, L2, L1, L2, L1, L2], medium: [M1], heavy: [H1, H1] }),
    null,
    '9 entries overall → null although medium is below its dailyMax with an undone id',
  );
  assert.equal(
    pick({ light: [L1, L2, L1, L2, L1, L2], medium: [M1], heavy: [H1] }),
    M2,
    '8 entries overall → still an undone medium',
  );

  // 9/9 on the record: the pill hibernates — no preview, no effects at all.
  const record = v2Record(FULL_LOG);
  let s = makeState({ record, now: T0 });
  let r = hydrate(s, T0, FIX, record);
  s = r.state;
  r = status(s, true, false, T0);
  s = r.state;
  for (let t = T0 + 500; t <= T0 + 12_500; t += 500) {
    r = tickTo(s, t);
    assert.equal(r.effects.length, 0, 'day full → no effects at all (no preview, no put, no close)');
    assert.equal(r.state.viewMode, 'pill');
    assert.equal(r.state.triggeredThisTurn, false, 'an ineligible turn is not locked: a new day reopens it');
    s = r.state;
  }
  assert.equal(core.pickUnfinished(s, FIX, () => 0), null);
});

test('quota-full-hibernates', () => {
  const record = v2Record(FULL_LOG); // 9/9: every tier at dailyMax
  let s = makeState({ record, now: T0 });
  let r = hydrate(s, T0, FIX, record);
  s = r.state;
  r = status(s, true, false, T0);
  s = r.state;
  for (let t = T0 + 500; t <= T0 + 12_500; t += 500) {
    r = tickTo(s, t);
    assert.equal(r.effects.length, 0, 'every exercise done → no effects at all');
    assert.equal(r.state.viewMode, 'pill');
    s = r.state;
  }
  assert.equal(s.viewMode, 'pill', 'pill stays quiet when every exercise is done');
});

test('manual-hub-start-works-when-full', () => {
  const record = v2Record(FULL_LOG);
  let s = makeState({ record, now: T0 });
  let r = hydrate(s, T0, FIX, record);
  s = r.state;
  r = step(s, { type: 'toggle-hub' }, T0);
  assert.equal(r.state.viewMode, 'hub', 'hub opens even when the day is full');
  s = r.state;

  r = step(s, { type: 'start', id: M2 }, T0 + 1000);
  assert.equal(r.state.viewMode, 'practice', 'manual hub start is never quota-gated');
  assert.equal(r.state.session.id, M2);
  assert.equal(r.state.session.elapsedMs, 0);
  const startFX = starts(r);
  assert.deepEqual(plain(startFX), [{ to: 'ui', op: 'start', id: M2, elapsedMs: 0 }]);
  const startPut = puts(r);
  assert.equal(startPut.length, 1, 'the manual start persists the refreshed cooldown');
  assert.equal(startPut[0].record.lastBreakEndAt, T0 + 1000, 'stamped at the manual start');
  assert.equal(r.state.triggeredThisTurn, true, 'a manual session also consumes the turn lock');
});

// ═══════════════════════════  day rollover / clock drift  ═══════════════════════════

test('midnight-rollover-resets-to-fresh-day-quota', () => {
  const prevNoon = localMidnight(-1) + 12 * 3600 * 1000; // yesterday noon
  const crossing = localMidnight(0) + 300; // 300ms past today's midnight
  const yesterday = dayKeyOf(prevNoon);
  const today = dayKeyOf(crossing);
  // Yesterday's last break ended 20 minutes before midnight.
  const lastBreak = localMidnight(0) - 20 * 60_000;

  const record = v2Record({ dayKey: yesterday, light: [L1], lastBreakEndAt: lastBreak });
  let s = makeState({ record, dayKey: yesterday, now: prevNoon });
  let r = hydrate(s, prevNoon, FIX, record);
  s = r.state;
  assert.deepEqual(plain(s.record.completedByTier.light), [L1], "yesterday's credit is on the record");
  assert.equal(core.pickUnfinished(s, FIX, () => 0), L2, 'light 1 < dailyMin 2 → the other light');

  r = status(s, true, false, prevNoon + 1000);
  s = r.state;
  r = step(s, { type: 'input' }, localMidnight(0) - 100); // 100ms before midnight — fresh idle window
  s = r.state;

  // one tick across midnight: re-keys the day, no preview (idle only 400ms)
  r = tickTo(s, crossing);
  const rollPuts = puts(r);
  assert.equal(rollPuts.length, 1, 'rollover re-keys the persisted record exactly once');
  assert.equal(rollPuts[0].record.dayKey, today, 'the re-keyed record carries the NEW dayKey');
  assert.deepEqual(plain(rollPuts[0].record.completedByTier), emptyTiers(), 'the new day starts with a fresh quota');
  assert.equal(rollPuts[0].record.lastBreakEndAt, lastBreak, 'the break timestamp is no daily quota: it survives the re-key');
  assert.equal(rollPuts[0].record.isMuted, true, 'mute preference survives the re-key');
  assert.equal(r.state.record.dayKey, today);
  assert.equal(core.pickUnfinished(r.state, FIX, () => 0), L1, "yesterday's exercise is pickable again today");
  assert.equal(r.state.viewMode, 'pill');
  s = r.state;

  // A fresh quota is not a fresh interval: 20 minutes + a few seconds since
  // the last break → the gate stays closed.
  for (let t = crossing + 500; t <= crossing + 8500; t += 500) {
    r = tickTo(s, t);
    assert.equal(r.state.viewMode, 'pill', 'inside the 30-minute window');
    assert.equal(r.effects.length, 0);
    s = r.state;
  }
  // 30 minutes after the last break ended the new day may pop again.
  r = tickTo(s, lastBreak + 30 * 60_000 - 500);
  assert.equal(r.state.viewMode, 'pill', '29:59.5 → closed');
  r = tickTo(r.state, lastBreak + 30 * 60_000);
  assert.equal(r.state.viewMode, 'preview', '30:00 → open');
  assert.equal(r.state.preview.id, L1);
});

test('clock-backwards-across-midnight-keeps-record-and-quota', () => {
  // The system clock rolls back ACROSS midnight (NTP correction, manual
  // date change, timezone fix): the record must NOT be re-keyed backwards,
  // its quota must NOT be cleared, and nothing may be persisted — the same
  // monotonicity principle as the same-day negative-delta guard.
  const tomorrow = dayKeyOf(localMidnight(1));
  const record = v2Record({ dayKey: tomorrow, light: [L1], lastBreakEndAt: T0 - 5 * 60_000 });

  // creation path
  const s0 = core.createInitialState({ record, dayKey: DAY, now: T0 });
  assert.equal(s0.record.dayKey, tomorrow, 'createInitialState must not re-key backwards');
  assert.deepEqual(plain(s0.record.completedByTier.light), [L1], 'quota kept by the creation path');
  assert.equal(s0.record.lastBreakEndAt, T0 - 5 * 60_000, 'break timestamp kept by the creation path');

  // hydrate path
  let s = makeState({ record, dayKey: tomorrow, now: T0 });
  let r = hydrate(s, T0, FIX, record);
  assert.equal(r.state.record.dayKey, tomorrow, 'hydrate must not re-key backwards');
  assert.deepEqual(plain(r.state.record.completedByTier.light), [L1], 'quota kept by hydrate');
  assert.equal(r.state.record.lastBreakEndAt, T0 - 5 * 60_000, 'break timestamp kept by hydrate');
  assert.equal(puts(r).length, 0, 'no store put on rollback hydrate');
  s = r.state;

  // tick path (advance's own day-rollover branch)
  r = status(s, true, false, T0);
  s = r.state;
  r = tickTo(s, T0 + 500);
  assert.equal(r.state.record.dayKey, tomorrow, 'tick must not re-key backwards');
  assert.deepEqual(plain(r.state.record.completedByTier.light), [L1], 'quota kept past ticks');
  assert.equal(r.state.record.lastBreakEndAt, T0 - 5 * 60_000, 'break timestamp kept past ticks');
  assert.equal(puts(r).length, 0, 'no store put on rollback tick');
  assert.equal(
    core.pickUnfinished(r.state, FIX, () => 0),
    L2,
    'the credited exercise stays blocked — quota is not silently re-opened',
  );
});

test('clock-backwards-no-credit', () => {
  const results = [];
  let s = makeState({ now: T0 });
  let r = hydrate(s, T0);
  s = r.state;
  r = step(s, { type: 'start', id: L1 }, T0);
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

  r = tickTo(s, T0 - 3590000 + L1_END_MS); // crosses the end once
  results.push(r);
  s = r.state;
  assert.equal(countEffects(results, (e) => e.to === 'ui' && e.op === 'auto-close'), 1, 'one auto-close');
  assert.equal(s.viewMode, 'celebrating');

  // re-crossing the end (clock wobble, extra ticks) must not re-credit
  r = tickTo(s, T0 - 3590000 + L1_END_MS + 60000);
  results.push(r);
  assert.equal(r.state.viewMode, 'pill', 'the celebration ended on this tick');
  r = tickTo(r.state, T0 - 3590000 + L1_END_MS + 120000);
  results.push(r);
  assert.equal(countEffects(results, (e) => e.to === 'store' && e.op === 'put'), 2, 'the manual start plus one credit, no duplicate');
  assert.equal(countEffects(results, (e) => e.to === 'ui' && e.op === 'auto-close'), 1, 'no duplicate auto-close');
  assert.equal(r.state.record.completedByTier.light.filter((id) => id === L1).length, 1, 'exercise credited exactly once');
});

// ═══════════════════════════  host record (v2 envelope, legacy v1)  ═══════════════════════════

test('legacy-v1-record-is-tolerated-on-read', () => {
  // A v1 envelope (completedDomains, no lastBreakEndAt) is read without a
  // fuss: its domains are ignored and nothing is mapped — the day's tier
  // quota starts fresh; the mute preference survives.
  const legacy = {
    version: 1,
    dayKey: DAY,
    completedDomains: ['waist', 'shoulder', 'finger', 'leg', 'eye'],
    isMuted: false,
  };
  const expected = { version: 2, dayKey: DAY, completedByTier: emptyTiers(), lastBreakEndAt: 0, isMuted: false };

  const s0 = core.createInitialState({ record: legacy, dayKey: DAY, now: T0 });
  assert.deepEqual(plain(s0.record), expected, 'creation path normalizes to v2');
  assert.equal('completedDomains' in s0.record, false, 'the legacy field is not carried along');

  let s = makeState({ now: T0 });
  let r = hydrate(s, T0, FIX, legacy);
  assert.deepEqual(plain(r.state.record), expected, 'hydrate path normalizes to v2');
  assert.equal(puts(r).length, 0, 'tolerated quietly: a legacy read persists nothing');
  assert.equal(core.pickUnfinished(r.state, FIX, () => 0), L1, 'a legacy "all five done" day does not block the v2 quota');
  s = r.state;

  // A missing record (the state GET failed): nothing is adopted — the
  // store's own placeholder (today, defaults, muted) stays as it is.
  const bare = core.createInitialState({ now: T0 });
  r = step(bare, { type: 'hydrate', data: FIX, record: undefined }, T0);
  assert.deepEqual(
    plain(r.state.record),
    { version: 2, dayKey: DAY, completedByTier: emptyTiers(), lastBreakEndAt: 0, isMuted: true },
    'no record → the default envelope',
  );
});

test('record-shape-is-normalized-defensively', () => {
  // Whatever the host hands over, the reducer's record is a well-formed v2
  // envelope: string ids only, a finite positive stamp or 0 ("never").
  const record = {
    version: 2,
    dayKey: DAY,
    completedByTier: { light: [L1, 7, '', null, undefined], medium: 'nope', heavy: undefined },
    lastBreakEndAt: 'yesterday',
    isMuted: false,
  };
  const s = core.createInitialState({ record, dayKey: DAY, now: T0 });
  assert.deepEqual(plain(s.record), {
    version: 2,
    dayKey: DAY,
    completedByTier: { light: [L1], medium: [], heavy: [] },
    lastBreakEndAt: 0,
    isMuted: false,
  });
  for (const bad of [-5, NaN, Infinity, null, 0]) {
    assert.equal(core.createInitialState({ record: { lastBreakEndAt: bad }, now: T0 }).record.lastBreakEndAt, 0, `${String(bad)} → never`);
  }
  assert.equal(
    core.createInitialState({ record: { lastBreakEndAt: T0 - 1000 }, now: T0 }).record.lastBreakEndAt,
    T0 - 1000,
    'a valid stamp is kept verbatim',
  );
  assert.equal(core.createInitialState({ record: null, now: T0 }).record.dayKey, DAY, 'a null record → today, defaults');
});

// ═══════════════════════════  onboarding / mute / no-gif  ═══════════════════════════

test('skip-jumps-to-practice-start-and-seeks', () => {
  let s = makeState({ now: T0 });
  let r = hydrate(s, T0);
  s = r.state;
  r = step(s, { type: 'start', id: L1 }, T0);
  s = r.state;
  assert.equal(seeks(r).length, 0, 'starting does not seek');

  r = tickTo(s, T0 + 3000);
  s = r.state;
  r = step(s, { type: 'skip' }, T0 + 3000);
  assert.equal(r.state.session.elapsedMs, 20 * 1000, 'elapsed jumps to practiceStartSec');
  const seekFX = seeks(r);
  assert.deepEqual(plain(seekFX), [{ to: 'ui', op: 'seek', elapsedMs: 20 * 1000 }], 'the audio surface gets told to seek');
  assert.ok(ex(L1).introCues.every((cue) => cue.endSec <= 20), 'skip lands past every intro card');
  s = r.state;

  r = step(s, { type: 'skip' }, T0 + 3000); // already at practiceStartSec
  assert.equal(seeks(r).length, 0, 'a second skip past practiceStartSec does not rewind');
  assert.equal(r.state.session.elapsedMs, 20 * 1000);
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
  assert.equal(putFX[0].record.version, 2, 'the persisted envelope is v2');
  assert.equal(r.effects.length, 1, 'toggling mute emits nothing else');
  assert.equal(r.state.record.isMuted, false);
});

test('no-gif-exercise-countdown-keeps-clocking', () => {
  // gaze_blink has an eye_halo visual (no gif): the machine must not care —
  // countdown, stepping and completion all keep working.
  let s = makeState({ now: T0 });
  let r = hydrate(s, T0);
  s = r.state;
  r = step(s, { type: 'start', id: L2 }, T0);
  s = r.state;

  r = tickTo(s, T0 + 30000);
  assert.equal(r.state.session.elapsedMs, 30000, 'ticks advance the practice normally');
  assert.equal(r.state.viewMode, 'practice', 'no premature close');
  assert.equal(core.formatCountdown(ex(L2), 30), '20s', 'countdown clocks toward bellDoneAtSec');
  s = r.state;

  r = tickTo(s, T0 + 51000); // past bellDoneAtSec (50s)
  assert.equal(r.state.viewMode, 'celebrating', 'completion works without any gif');
  assert.equal(puts(r).length, 0);
  s = r.state;
  r = tickTo(s, T0 + 52000);
  assert.equal(puts(r).length, 1);
  assert.deepEqual(plain(puts(r)[0].record.completedByTier.light), [L2]);
});

// ═══════════════════════════  the shipped library  ═══════════════════════════

test('reducer-consumes-the-shipped-library', () => {
  // End to end on the real data/exercises.json (the `exercises[]` form, the
  // shipped policy and quotas): the gate opens the preview, the countdown
  // starts the practice, the hold runs to bellDoneAtSec and the record ends
  // up v2 with the exercise under its own tier. Exactly what the wiring
  // passes: `{ now }` only.
  const data = JSON.parse(readFileSync(new URL('../data/exercises.json', import.meta.url), 'utf8'));
  const run = (s, event, now) => core.advance(s, event, { now, random: () => 0 });
  let s = core.createInitialState({ now: T0 });
  s.bootAt = T0 - 60 * 60_000; // an already-open page: only the gate lengths matter here
  s = run(s, { type: 'hydrate', data }, T0).state;
  s = run(s, { type: 'session-status', running: true }, T0).state;
  let r;
  let triggerAt = null;
  for (let t = T0 + 500; t <= T0 + 18_000; t += 500) {
    r = run(s, { type: 'tick', now: t }, t);
    s = r.state;
    if (s.viewMode === 'preview') triggerAt = triggerAt ?? t;
  }
  assert.notEqual(triggerAt, null, 'the gate opened the preview');
  assert.equal(s.viewMode, 'practice', 'preview at 8s, practice at 18s on the shipped policy');
  assert.equal(s.session.id, 'walk_break', 'first light exercise (light below dailyMin)');
  const ex = data.exercises.find((e) => e.id === s.session.id);
  assert.equal(ex.tier, 'light');
  assert.equal(core.formatCountdown(ex, ex.timeline.practiceStartSec), `${Math.ceil(ex.timeline.bellDoneAtSec - ex.timeline.practiceStartSec)}s`);

  const endMs = ex.timeline.bellDoneAtSec * 1000;
  r = run(s, { type: 'tick', now: T0 + 18_000 + endMs + 500 }, T0 + 18_000 + endMs + 500);
  assert.equal(r.state.viewMode, 'celebrating', 'the hold runs to bellDoneAtSec');
  s = r.state;
  r = run(s, { type: 'tick', now: T0 + 18_000 + endMs + 2000 }, T0 + 18_000 + endMs + 2000);
  assert.equal(r.state.viewMode, 'pill');
  assert.deepEqual(plain(r.state.record.completedByTier), { light: ['walk_break'], medium: [], heavy: [] });
  assert.equal(r.state.record.lastBreakEndAt, triggerAt, 'the cooldown anchor is the preview trigger, not the finish');
  assert.equal(puts(r).length, 1);
});

// ═══════════════════════════  exported test seam surfaces  ═══════════════════════════

test('create-initial-state-defaults-muted-visible-and-immutable', () => {
  const record = { ...v2Record({ light: [L1] }), isMuted: undefined };
  const s = core.createInitialState({ record, dayKey: DAY, now: T0 });
  assert.equal(s.record.isMuted, true, 'missing isMuted falls back to defaultMuted=true');
  assert.equal(s.visible, true);
  assert.equal(s.viewMode, 'pill');
  assert.equal(s.preview, null, 'no preview outside the preview view');
  assert.equal(s.triggeredThisTurn, false);
  assert.equal(s.session, null);
  assert.equal(s.lastInputAt, T0);
  assert.notEqual(s.record, record, 'record is copied, not aliased');
  assert.notEqual(s.record.completedByTier, record.completedByTier, 'completedByTier is copied, not aliased');
  assert.notEqual(s.record.completedByTier.light, record.completedByTier.light, 'each tier list is copied, not aliased');
});

test('intro-cue-index-boundaries', () => {
  // v2 card rule: the onboarding card on screen is the latest introCue whose
  // cardSwitchAtSec ≤ t (exactly at the switch point the new card is up).
  // The v1 step2At/step3At timeline is no longer read at all (Task 3).
  const e = {
    timeline: { step2At: 7, step3At: 14 },
    introCues: [
      { step: 1, cardSwitchAtSec: 0, text: '一' },
      { step: 2, cardSwitchAtSec: 7, text: '二' },
      { step: 3, cardSwitchAtSec: 14, text: '三' },
    ],
  };
  assert.equal(core.introCueIndex(e, 0), 0);
  assert.equal(core.introCueIndex(e, 6.99), 0);
  assert.equal(core.introCueIndex(e, 7), 1, 'exactly at cardSwitchAtSec the new card is up');
  assert.equal(core.introCueIndex(e, 13.99), 1);
  assert.equal(core.introCueIndex(e, 14), 2);
  assert.equal(core.introCueIndex(e, 400), 2);
  assert.equal(core.introCueIndex(e, -1), 0, 'before the first switch the first card is up');
  assert.equal(core.introCueIndex(e, NaN), 0);
  // a late first switch: the first card is shown from t=0, never "no card"
  const late = { introCues: [
    { step: 1, cardSwitchAtSec: 2, text: '一' },
    { step: 2, cardSwitchAtSec: 9, text: '二' },
  ] };
  assert.equal(core.introCueIndex(late, 1.99), 0);
  assert.equal(core.introCueIndex(late, 2), 0);
  assert.equal(core.introCueIndex(late, 9), 1);
  // the v1 step fields alone drive nothing
  assert.equal(core.introCueIndex({ timeline: { step2At: 7, step3At: 14 } }, 100), 0);
  assert.equal(core.introCueIndex({ introCues: [] }, 100), 0, 'no cues → 0 (the renderer shows no card)');
  assert.equal(core.introCueIndex(null, 100), 0);
  // the shipped library: every card is reachable exactly at its switch point
  // and the switch points never fall inside the practice window
  const library = JSON.parse(readFileSync(new URL('../data/exercises.json', import.meta.url), 'utf8'));
  for (const item of library.exercises) {
    item.introCues.forEach((cue, i) => {
      assert.equal(core.introCueIndex(item, cue.cardSwitchAtSec), i, `${item.id} cue ${i} at cardSwitchAtSec`);
      if (i > 0) assert.equal(core.introCueIndex(item, cue.cardSwitchAtSec - 1e-3), i - 1, `${item.id} cue ${i} −ε`);
      assert.ok(cue.cardSwitchAtSec < item.timeline.practiceStartSec, `${item.id} cue ${i} switches before the practice`);
    });
  }
});

test('format-countdown-floors-at-zero', () => {
  const e = ex(L1); // bellDoneAtSec=48
  assert.equal(core.formatCountdown(e, 46.1), '2s');
  assert.equal(core.formatCountdown(e, 47.5), '1s');
  assert.equal(core.formatCountdown(e, 48), '0s');
  assert.equal(core.formatCountdown(e, 60), '0s');
});

test('pick-unfinished-is-one-random-draw', () => {
  let s = makeState({ now: T0 });
  s = hydrate(s, T0).state;
  let calls = 0;
  const counting = () => {
    calls += 1;
    return 0.5;
  };
  assert.equal(core.pickUnfinished(s, FIX, counting), L2, 'one draw picks the exercise (second light)');
  assert.equal(calls, 1, 'exactly one random draw per pick');
  assert.equal(core.pickUnfinished(s, FIX, () => 0), L1);
  assert.equal(core.pickUnfinished(s, FIX, () => 0.999), L2);
  assert.equal(core.pickUnfinished(s, FIX, () => NaN), L1, 'a non-numeric draw falls back to the first of the pool');
  assert.equal(core.pickUnfinished(s, FIX, () => -3), L1, 'so does a negative one');

  const done = makeState({ record: v2Record(FULL_LOG), dayKey: DAY, now: T0 });
  assert.equal(core.pickUnfinished(done, FIX, () => 0.5), null, 'nothing eligible → null');
  let draws = 0;
  assert.equal(core.pickUnfinished(done, FIX, () => { draws += 1; return 0; }), null);
  assert.equal(draws, 0, 'and no random draw is consumed');
  assert.equal(core.pickUnfinished(s, null, () => 0), null, 'no library → null');
  assert.equal(core.pickUnfinished(s, { exercises: [] }, () => 0), null, 'no tiers/policy → null');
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
    assert.equal(r.state.viewMode, 'hub', 'auto-trigger is suspended while the hub is open');
    assert.equal(r.state.preview, null);
    s = r.state;
  }
  r = step(s, { type: 'close' }, T0 + 9500); // hub close collapses to the pill
  assert.equal(r.state.viewMode, 'pill');
  s = r.state;
  r = step(s, { type: 'toggle-hub' }, T0 + 9600);
  assert.equal(r.state.viewMode, 'hub', 'hub toggles back open');
  assert.equal(r.state.record.isMuted, true);
});
