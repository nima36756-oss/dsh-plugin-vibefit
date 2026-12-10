// Pure audio command sequencer tests (Task 8).
//
// `planAudioCommands` reconciles the real <audio> element's state (`prev`)
// toward the desired surface (`next`) without touching the DOM. The
// continuous-mute invariants are absolute here: a mute change emits ONLY
// `setMuted` (never `pause`), while muted the element keeps playing and no
// positional command is produced, unmuting across a drift threshold seeks +
// plays, and the same src is never re-loaded.
//
// Steady state NEVER seeks (live bug "sounds like a tape getting stuck"): the
// reducer's wall clock and the real element clock diverge constantly, so a
// per-tick drift re-seek stuttered the track. The only positional command is
// the one-shot unmute correction; otherwise the VISUAL clock is slaved to a
// healthy element through `readAudioClockMs` → reducer tick `audioMs`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadClient } from './helpers/load-client.mjs';

const { planAudioCommands, applyCommands, audioTarget, readAudioClockMs } = loadClient();

const SRC = 'vibefit-assets/audio/waist_1.mp3';

// Commands are plain objects minted inside the vm sandbox, so deep-compare
// through JSON to normalise the foreign Object.prototype.
const plain = (value) => JSON.parse(JSON.stringify(value));

// Reduce each command to its op kind so assertions read as a command face.
// (`[...cmds]` re-roots the vm array into this realm, so deepEqual is clean.)
function ops(cmds) {
  return [...cmds].map((cmd) => {
    if (typeof cmd === 'string') return cmd;
    if ('seek' in cmd) return 'seek';
    if ('setMuted' in cmd) return 'setMuted';
    if ('setLoop' in cmd) return 'setLoop';
    return 'unknown';
  });
}

test('mute-toggle-never-pause-never-rewind', () => {
  // Muting a live practice: exactly one setMuted, nothing else.
  const muting = planAudioCommands(
    { src: SRC, muted: false, paused: false, currentTime: 5 },
    { src: SRC, elapsedMs: 5000, isMuted: true, playing: true },
  );
  assert.deepEqual(plain(muting), [{ setMuted: true }]);

  // Unmuting with no drift (currentTime ≈ elapsed): just setMuted back.
  const unmuting = planAudioCommands(
    { src: SRC, muted: true, paused: false, currentTime: 5 },
    { src: SRC, elapsedMs: 5000, isMuted: false, playing: true },
  );
  assert.deepEqual(plain(unmuting), [{ setMuted: false }]);

  // Muting while the surface is also "not playing": still no pause (the
  // muted element keeps playing inaudibly), never a rewind.
  const mutingWhileStopped = planAudioCommands(
    { src: SRC, muted: false, paused: false, currentTime: 5 },
    { src: SRC, elapsedMs: 5000, isMuted: true, playing: false },
  );
  assert.deepEqual(plain(mutingWhileStopped), [{ setMuted: true }]);
  assert.deepEqual(ops(mutingWhileStopped), ['setMuted']);
});

test('unmute-seeks-on-drift', () => {
  const cmds = planAudioCommands(
    { src: SRC, muted: true, paused: false, currentTime: 0.5 },
    { src: SRC, elapsedMs: 4200, isMuted: false, playing: true },
  );
  // mute off → correct the drift → resume playing, in that order.
  assert.deepEqual(plain(cmds), [{ setMuted: false }, { seek: 4200 }, 'play']);
});

test('steady-state-never-seeks', () => {
  // Root cause of the live report: every 250ms tick compared the reducer's
  // wall clock with the element clock and re-seeked on drift > 0.22s — i.e.
  // nearly every tick. An unmuted, already running element is left alone no
  // matter how far the two clocks are apart (either direction).
  for (const driftSec of [0.5, 2, 10]) {
    const elementBehind = planAudioCommands(
      { src: SRC, muted: false, paused: false, currentTime: 5 },
      { src: SRC, elapsedMs: (5 + driftSec) * 1000, isMuted: false, playing: true },
    );
    assert.deepEqual(plain(elementBehind), [], `element ${driftSec}s behind: no seek, no play`);

    const elementAhead = planAudioCommands(
      { src: SRC, muted: false, paused: false, currentTime: 5 + driftSec },
      { src: SRC, elapsedMs: 5000, isMuted: false, playing: true },
    );
    assert.deepEqual(plain(elementAhead), [], `element ${driftSec}s ahead: no seek-back`);
  }
});

test('unmute-drift-seeks-once', () => {
  const next = { src: SRC, elapsedMs: 4200, isMuted: false, playing: true };

  // Muted → unmuted with the element 0.5s behind: exactly one correction.
  const first = planAudioCommands({ src: SRC, muted: true, paused: false, currentTime: 3.7 }, next);
  assert.deepEqual(plain(first), [{ setMuted: false }, { seek: 4200 }, 'play']);
  assert.equal(ops(first).filter((op) => op === 'seek').length, 1, 'exactly one seek');

  // Next plan with the element still unmuted and still 0.5s behind (e.g. the
  // seek has not landed yet): NO second seek — steady state never re-seeks,
  // the visual clock follows the element instead.
  const again = planAudioCommands({ src: SRC, muted: false, paused: false, currentTime: 3.7 }, next);
  assert.deepEqual(plain(again), []);
});

test('unmuted-source-swap-loads-and-starts-without-seek', () => {
  // A running element whose source changes: load() leaves it paused, so the
  // new src is loaded AND started in the same batch — and no positional
  // command rides along (the start position of a fresh load is 0 anyway).
  const cmds = planAudioCommands(
    { src: 'vibefit-assets/audio/waist_1.mp3', muted: false, paused: false, currentTime: 20 },
    { src: 'vibefit-assets/audio/leg_1.mp3', elapsedMs: 0, isMuted: false, playing: true },
  );
  assert.deepEqual(plain(cmds), ['load', { setLoop: false }, 'play']);
});

test('skip-never-restarts-or-re-seeks-the-source', () => {
  // Skip is a ONE-SHOT jump: the reducer emits `{to:'ui', op:'seek'}` and the
  // host positions the element once (wiring:
  // skip-seeks-the-audio-once-through-the-ui-seek-effect). By the time the
  // planner runs the element already sits at onboardingSec, so the plan is
  // empty — never a source reload, never a second seek.
  const cmds = planAudioCommands(
    { src: SRC, muted: false, paused: false, currentTime: 19.65 },
    { src: SRC, elapsedMs: 19650, isMuted: false, playing: true },
  );
  assert.ok(!cmds.includes('load'), 'skip must not reload the source');
  assert.deepEqual(plain(cmds), []);
});

test('audio-clock-is-read-only-while-healthy-and-in-window', () => {
  // The element clock drives the practice visuals only while the element is
  // actually producing sound for the user; anything else hands the clock
  // back to the reducer's wall clock (+dt).
  assert.equal(typeof readAudioClockMs, 'function', 'readAudioClockMs is exposed on __test');
  const healthy = { muted: false, paused: false, ended: false, readyState: 4, currentTime: 4.2 };

  assert.equal(readAudioClockMs(healthy, 4200), 4200, 'a healthy unmuted element is the master clock');
  assert.equal(readAudioClockMs(null, 4200), undefined, 'no element (overlay not mounted)');
  assert.equal(readAudioClockMs({ ...healthy, muted: true }, 4200), undefined, 'muted: inaudible → wall clock');
  assert.equal(readAudioClockMs({ ...healthy, paused: true }, 4200), undefined, 'paused (approval) → wall clock');
  assert.equal(readAudioClockMs({ ...healthy, ended: true }, 4200), undefined, 'ended → wall clock');
  assert.equal(readAudioClockMs({ ...healthy, readyState: 0 }, 4200), undefined, 'no metadata yet → wall clock');
  assert.equal(readAudioClockMs({ ...healthy, readyState: 1 }, 4200), undefined, 'buffering → wall clock');
  assert.equal(readAudioClockMs({ ...healthy, readyState: 2 }, 4200), 4200, 'HAVE_CURRENT_DATA is enough');
  assert.equal(readAudioClockMs({ ...healthy, currentTime: NaN }, 4200), undefined, 'NaN position → wall clock');
  assert.equal(readAudioClockMs({ ...healthy, currentTime: -1 }, 4200), undefined, 'negative position → wall clock');
  assert.equal(readAudioClockMs(healthy, undefined), undefined, 'no session clock to compare against');

  // Sanity window (prototype advanceTimelineBy: < 1.2s): an element further
  // than 1.2s from the session clock would yank the visuals, so it is not
  // trusted and the wall clock keeps running.
  assert.equal(readAudioClockMs({ ...healthy, currentTime: 3 }, 4200), 3000, 'exactly 1.2s behind: still trusted');
  assert.equal(readAudioClockMs({ ...healthy, currentTime: 2.9 }, 4200), undefined, '1.3s behind: rejected');
  assert.equal(readAudioClockMs({ ...healthy, currentTime: 5 }, 4200), 5000, '0.8s ahead: trusted');
  assert.equal(readAudioClockMs({ ...healthy, currentTime: 5.7 }, 4200), undefined, '1.5s ahead: rejected');
});

test('same-src-no-reload', () => {
  const cases = [
    [{ src: SRC, muted: false, paused: false, currentTime: 1 }, { src: SRC, elapsedMs: 1100, isMuted: false, playing: true }],
    [{ src: SRC, muted: true, paused: false, currentTime: 3 }, { src: SRC, elapsedMs: 3000, isMuted: true, playing: false }],
    [{ src: SRC, muted: false, paused: false, currentTime: 0 }, { src: SRC, elapsedMs: 5000, isMuted: false, playing: false }],
  ];
  for (const [prev, next] of cases) {
    assert.ok(!planAudioCommands(prev, next).includes('load'), 'unchanged src must not reload');
  }
});

test('loop-never-true', () => {
  // A new source loads and pins loop off, never on.
  const cmds = planAudioCommands(
    { src: '', muted: true, paused: true, currentTime: 0 },
    { src: 'vibefit-assets/audio/finger_1.mp3', elapsedMs: 0, isMuted: true, playing: true },
  );
  assert.ok(cmds.includes('load'), 'new source loads');
  assert.ok(
    cmds.some((c) => c && typeof c === 'object' && 'setLoop' in c && c.setLoop === false),
    'load pins loop off',
  );
  assert.ok(
    !cmds.some((c) => c && typeof c === 'object' && 'setLoop' in c && c.setLoop === true),
    'loop is never set true',
  );
});
test('audio-plays-while-muted-on-load', () => {
  // Muted initial load: the element must START running inaudibly. Muted
  // playback is exempt from the autoplay policy, which is the premise of
  // the continuous-mute design (review M33): without it the element sits
  // paused for the whole muted session and the first unmute has to
  // cold-start it (seek + play under the autoplay policy).
  const loaded = planAudioCommands(
    { src: '', muted: true, paused: true, currentTime: 0 },
    { src: SRC, elapsedMs: 0, isMuted: true, playing: true },
  );
  assert.deepEqual(plain(loaded), ['load', { setLoop: false }, 'play']);

  // A muted element that stalled is restarted on the next plan.
  const stalled = planAudioCommands(
    { src: SRC, muted: true, paused: true, currentTime: 3 },
    { src: SRC, elapsedMs: 3200, isMuted: true, playing: true },
  );
  assert.deepEqual(plain(stalled), ['play']);

  // A muted element that is already running is left alone: no reload, no
  // seek, no pause — it keeps running so unmute is instantaneous.
  const running = planAudioCommands(
    { src: SRC, muted: true, paused: false, currentTime: 3 },
    { src: SRC, elapsedMs: 3200, isMuted: true, playing: true },
  );
  assert.deepEqual(plain(running), []);

  // Source change while muted: load() resets the element to paused, so the
  // new src is loaded AND started in the same batch.
  const swapped = planAudioCommands(
    { src: 'vibefit-assets/audio/waist_1.mp3', muted: true, paused: false, currentTime: 20 },
    { src: 'vibefit-assets/audio/leg_1.mp3', elapsedMs: 0, isMuted: true, playing: true },
  );
  assert.deepEqual(plain(swapped), ['load', { setLoop: false }, 'play']);

  // Mute preference sync still precedes everything, and nothing ever pauses
  // while muted (the absolute invariant).
  const firstMute = planAudioCommands(
    { src: '', muted: false, paused: true, currentTime: 0 },
    { src: SRC, elapsedMs: 0, isMuted: true, playing: true },
  );
  assert.deepEqual(plain(firstMute), [{ setMuted: true }, 'load', { setLoop: false }, 'play']);
});

test('audio-target-reads-the-v2-exercise-array', () => {
  // The v2 library is an `exercises[]` array (Task 1); the audio target must
  // find the session's exercise there — otherwise `active` is false and the
  // track never starts on the shipped data. M53: the id-keyed map v1 shipped
  // is tolerated nowhere — such a library simply has no exercises.
  const ex = { id: 'walk_break', audioFile: 'assets/audio/walk_break.mp3' };
  const arrayState = {
    viewMode: 'practice',
    record: { isMuted: false },
    data: { exercises: [ex] },
    session: { id: 'walk_break', elapsedMs: 12_000 },
  };
  const target = audioTarget(arrayState);
  assert.equal(target.src, 'vibefit-assets/audio/walk_break.mp3', 'the track of the array-shaped exercise');
  assert.equal(target.elapsedMs, 12_000);
  assert.equal(target.playing, true);
  assert.equal(target.freeRunning, false);
  const mapState = { ...arrayState, data: { exercises: { walk_break: ex } } };
  assert.equal(audioTarget(mapState).src, '', 'the id-keyed map is no library any more (M53): nothing to play');
  // an unknown session id releases the element
  const unknown = audioTarget({ ...arrayState, session: { id: 'nope', elapsedMs: 1000 } });
  assert.equal(unknown.src, '');
  assert.equal(unknown.playing, false);
  // the shipped library: every exercise resolves to its own audioFile basename
  const library = JSON.parse(readFileSync(new URL('../data/exercises.json', import.meta.url), 'utf8'));
  for (const item of library.exercises) {
    const t = audioTarget({ ...arrayState, data: library, session: { id: item.id, elapsedMs: 1000 } });
    assert.equal(t.src, `vibefit-assets/audio/${item.audioFile.split('/').pop()}`, item.id);
  }
});

test('audio-continues-through-celebrating-then-releases-on-pill', () => {
  // The mp3 carries ~4s of outro chime after practiceEndSec: the track must
  // keep running through the 850ms completion overlay (prototype
  // markCurrentDomainCompleted lets the outro finish) and is released only
  // when the card closes back to the pill/hub (session → null, src → '').
  assert.equal(typeof audioTarget, 'function', 'audioTarget is exposed on __test');
  const ex = { id: 'waist_1', timeline: { onboardingSec: 19, practiceEndSec: 50, totalSec: 54 } };
  const state = (viewMode, { isMuted = false, session = { id: 'waist_1', elapsedMs: 50_200 } } = {}) => ({
    viewMode,
    record: { isMuted },
    data: { exercises: [ex] },
    session,
  });
  const playing = { src: SRC, muted: false, paused: false, currentTime: 50.2 };

  const during = planAudioCommands(playing, audioTarget(state('celebrating')));
  assert.deepEqual(ops(during), [], 'no pause / load / seek while the outro chime plays');

  // elapsedMs is frozen at the crossing tick while the element runs on:
  // still no re-positioning (a seek-back here would loop the last 250ms).
  const later = planAudioCommands({ ...playing, currentTime: 51.4 }, audioTarget(state('celebrating')));
  assert.deepEqual(ops(later), [], 'no seek-back against the frozen elapsedMs');
  // a stalled element is restarted, never reloaded
  const stalled = planAudioCommands({ ...playing, paused: true, currentTime: 50.9 }, audioTarget(state('celebrating')));
  assert.deepEqual(plain(stalled), ['play']);
  // muted tail: the element keeps running inaudibly, nothing emitted
  const mutedTail = planAudioCommands({ ...playing, muted: true }, audioTarget(state('celebrating', { isMuted: true })));
  assert.deepEqual(ops(mutedTail), []);

  // back to the pill (auto-close) or hub (user closed): session released → pause
  const toPill = planAudioCommands({ ...playing, currentTime: 52 }, audioTarget(state('pill', { session: null })));
  assert.deepEqual(plain(toPill), ['pause']);
  const toHub = planAudioCommands({ ...playing, currentTime: 52 }, audioTarget(state('hub', { session: null })));
  assert.deepEqual(plain(toHub), ['pause']);
  // and from a muted tail: a genuine release pauses even while muted
  const mutedRelease = planAudioCommands({ ...playing, muted: true }, audioTarget(state('pill', { isMuted: true, session: null })));
  assert.deepEqual(plain(mutedRelease), ['pause']);
});

// ── live bug: unmuting restarted the track instead of continuing in sync ──
//
// The pure planner already seeks only on the unmute edge; the DOM layer was
// the failure: a seek assigned while `readyState < 1` (metadata never loaded,
// e.g. a muted element whose play() was deferred/rejected) is silently
// dropped by Chrome, so playback started at 0. The seek is now deferred until
// `loadedmetadata`. A seek to 0 while the practice is underway is never
// legitimate (v2 has no skip-to-start).

test('unmute-never-seeks-to-zero', () => {
  // Practice at 3.0s, the unmute edge; whatever the real element holds, the
  // plan must never ask for position 0.
  const next = { src: SRC, elapsedMs: 3000, isMuted: false, playing: true };
  for (const currentTime of [0, 1, 10]) {
    const cmds = planAudioCommands({ src: SRC, muted: true, paused: false, currentTime }, next);
    const seeksToZero = [...cmds].some((cmd) => cmd && typeof cmd === 'object' && 'seek' in cmd && cmd.seek === 0);
    assert.equal(seeksToZero, false, `element at ${currentTime}s: no seek to zero`);
  }

  // The element fell behind (silently running for part of the practice): the
  // one unmute correction seeks to the practice clock, then plays.
  const behind = planAudioCommands({ src: SRC, muted: true, paused: false, currentTime: 1 }, next);
  assert.deepEqual(plain(behind), [{ setMuted: false }, { seek: 3000 }, 'play']);

  // elapsedMs 0/absent is never a seek target in v2 — not even while the
  // element has advanced (the old planner then emitted {seek:0}).
  for (const elapsedMs of [0, undefined]) {
    const cmds = planAudioCommands(
      { src: SRC, muted: true, paused: false, currentTime: 10 },
      { ...next, elapsedMs },
    );
    const seeks = [...cmds].filter((cmd) => cmd && typeof cmd === 'object' && 'seek' in cmd);
    assert.deepEqual(plain(seeks), [], `elapsedMs ${String(elapsedMs)}: no positional command at all`);
  }
});

test('muted-load-plays-when-not-ready', () => {
  // The muted element must stay genuinely loaded and running (autoplay-exempt),
  // so the first unmute is a correction, not a cold start. readyState < 2
  // (nothing to play yet) is a reason to START it, like a paused element.
  const notReady = planAudioCommands(
    { src: SRC, muted: true, paused: false, currentTime: 3, readyState: 0 },
    { src: SRC, elapsedMs: 3200, isMuted: true, playing: true },
  );
  assert.ok([...notReady].includes('play'), 'a muted element without data is (re)started');

  // readyState is optional: absent defaults to 2, so the long-standing
  // "already running" shape still emits nothing.
  const absent = planAudioCommands(
    { src: SRC, muted: true, paused: false, currentTime: 3 },
    { src: SRC, elapsedMs: 3200, isMuted: true, playing: true },
  );
  assert.deepEqual(plain(absent), [], 'no readyState → assumed healthy, left alone');
});

// A minimal <audio> double whose `currentTime` writes are counted and whose
// media events can be fired by hand.
function makeSeekableAudio(readyState = 0) {
  let time = 0;
  let writes = 0;
  const listeners = new Map();
  return {
    src: '',
    readyState,
    get currentTime() {
      return time;
    },
    set currentTime(value) {
      writes += 1;
      time = Number(value) || 0;
    },
    get writes() {
      return writes;
    },
    addEventListener(type, fn) {
      listeners.set(type, [...(listeners.get(type) ?? []), fn]);
    },
    removeEventListener(type, fn) {
      listeners.set(type, (listeners.get(type) ?? []).filter((entry) => entry !== fn));
    },
    load() {
      this.readyState = 0;
    },
    emit(type) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn();
    },
    listenerCount(type) {
      return (listeners.get(type) ?? []).length;
    },
  };
}

test('pending-seek-applies-on-loadedmetadata', () => {
  assert.equal(typeof applyCommands, 'function', 'applyCommands is exposed on __test');

  // No metadata: the immediate write a browser would drop is deferred.
  const el = makeSeekableAudio(0);
  applyCommands(el, [{ seek: 3000 }], { src: SRC });
  assert.equal(el.writes, 0, 'no currentTime write before metadata');
  assert.equal(el.listenerCount('loadedmetadata'), 1, 'one deferred seek is armed');

  el.readyState = 1;
  el.emit('loadedmetadata');
  assert.equal(el.currentTime, 3, 'the pending seek lands when metadata arrives');
  assert.equal(el.writes, 1);
  assert.equal(el.listenerCount('loadedmetadata'), 0, 'the listener is one-shot');

  // A stray/duplicate media event must not re-apply the stale position.
  el.emit('loadedmetadata');
  assert.equal(el.writes, 1, 'firing the event twice applies exactly once');

  // A second seek before metadata REPLACES the target; listeners never pile up.
  el.readyState = 0;
  applyCommands(el, [{ seek: 1000 }], { src: SRC });
  applyCommands(el, [{ seek: 5000 }], { src: SRC });
  assert.equal(el.listenerCount('loadedmetadata'), 1, 'repeated seeks keep one listener');
  el.readyState = 1;
  el.emit('loadedmetadata');
  assert.equal(el.currentTime, 5, 'the latest target wins');
  assert.equal(el.writes, 2);

  // A new source (load) supersedes the pending seek: it must never land on
  // the new track.
  el.readyState = 0;
  applyCommands(el, [{ seek: 2000 }], { src: 'vibefit-assets/audio/leg_1.mp3' });
  applyCommands(el, ['load'], { src: 'vibefit-assets/audio/leg_1.mp3' });
  assert.equal(el.listenerCount('loadedmetadata'), 0, 'load clears the pending seek');
  el.readyState = 1;
  el.emit('loadedmetadata');
  assert.equal(el.writes, 2, 'the superseded seek never lands');

  // Metadata already loaded: the seek is applied immediately (no listener).
  const ready = makeSeekableAudio(4);
  applyCommands(ready, [{ seek: 4200 }], { src: SRC });
  assert.equal(ready.currentTime, 4.2);
  assert.equal(ready.writes, 1);
  assert.equal(ready.listenerCount('loadedmetadata'), 0);
});

test('skip-seek-pending-clears-on-source-change', () => {
  // The reducer's one-shot skip seek uses the same deferred path as unmute.
  // Two skips before metadata keep ONE pending value; a source change (load)
  // must clear it so a stale skip can never land on the next track.
  const el = makeSeekableAudio(0);
  applyCommands(el, [{ seek: 19650 }], {}); // skip #1
  assert.equal(el.writes, 0, 'deferred, not written');
  assert.equal(el.listenerCount('loadedmetadata'), 1);

  applyCommands(el, [{ seek: 22000 }], {}); // skip #2 before metadata
  assert.equal(el.listenerCount('loadedmetadata'), 1, 'the newer skip replaces the pending one');
  el.readyState = 1;
  el.emit('loadedmetadata');
  assert.equal(el.currentTime, 22, 'the latest skip wins');
  assert.equal(el.writes, 1);

  // Pending skip, then a new source: load() supersedes the seek.
  el.readyState = 0;
  applyCommands(el, [{ seek: 19650 }], {});
  assert.equal(el.listenerCount('loadedmetadata'), 1);
  applyCommands(el, ['load'], { src: 'vibefit-assets/audio/leg_1.mp3' });
  assert.equal(el.listenerCount('loadedmetadata'), 0, 'the pending skip is cleared on source change');
  el.readyState = 1;
  el.emit('loadedmetadata');
  assert.equal(el.writes, 1, 'the stale skip never lands on the new track');

  // The new track's own skip still defers and applies at its target.
  el.readyState = 0;
  applyCommands(el, [{ seek: 19650 }], {});
  el.readyState = 1;
  el.emit('loadedmetadata');
  assert.equal(el.currentTime, 19.65);
  assert.equal(el.writes, 2);
});
