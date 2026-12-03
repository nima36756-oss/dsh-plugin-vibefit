// Pure audio command sequencer tests (Task 8).
//
// `planAudioCommands` reconciles the real <audio> element's state (`prev`)
// toward the desired surface (`next`) without touching the DOM. The
// continuous-mute invariants are absolute here: a mute change emits ONLY
// `setMuted` (never `pause`), while muted the element keeps playing and no
// positional command is produced, unmuting across a drift threshold seeks +
// plays, and the same src is never re-loaded.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadClient } from './helpers/load-client.mjs';

const { planAudioCommands, audioTarget } = loadClient();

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

test('skip-seeks-not-restarts', () => {
  // Skip jumps elapsed forward (19.65s): a seek, never a source reload.
  const cmds = planAudioCommands(
    { src: SRC, muted: false, paused: false, currentTime: 2.3 },
    { src: SRC, elapsedMs: 19650, isMuted: false, playing: true },
  );
  assert.ok(!cmds.includes('load'), 'skip must not reload the source');
  assert.deepEqual(plain(cmds), [{ seek: 19650 }, 'play']);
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
    data: { exercises: { waist_1: ex } },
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
