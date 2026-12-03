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

const { planAudioCommands } = loadClient();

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
