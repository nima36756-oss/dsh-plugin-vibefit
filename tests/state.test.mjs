import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import * as state from '../lib/state.mjs';

// Pin a western timezone so the local-timezone contract of normalizeDayKey is
// enforced deterministically: a UTC-based implementation would spill
// 2026-12-30T23:30 local (EST) into 2026-12-31.
process.env.TZ = 'America/New_York';

// Local-time Date helper (year, month 1-12, day, hour).
const d = (y, mo, day, h = 12) => new Date(y, mo - 1, day, h, 0, 0, 0);

const DAY = '2026-12-02';
const NOW = d(2026, 12, 2, 15);
const NOW_MS = NOW.getTime();

const tiers = (light = [], medium = [], heavy = []) => ({
  light: [...light],
  medium: [...medium],
  heavy: [...heavy],
});

// The v2 envelope as the plugin client PUTs it.
const VALID = {
  version: 2,
  dayKey: DAY,
  completedByTier: tiers(),
  lastBreakEndAt: 0,
  isMuted: true,
};

// A v1 envelope left behind by the previous install.
const LEGACY_V1 = {
  version: 1,
  dayKey: DAY,
  completedDomains: ['waist', 'finger'],
  isMuted: false,
};

test('daykey-normalize', () => {
  assert.equal(state.normalizeDayKey(d(2026, 12, 2, 15)), DAY);
  assert.equal(state.normalizeDayKey(d(2026, 1, 5, 8)), '2026-01-05');
  // 23:30 local time still belongs to the local day (2026-12-30), even
  // though the UTC instant is already 2026-12-31T04:30Z in this TZ.
  assert.equal(state.normalizeDayKey(d(2026, 12, 30, 23, 30)), '2026-12-30');
});

test('state-for-today-same-day', () => {
  const record = {
    version: 2,
    dayKey: DAY,
    completedByTier: tiers(['walk_break'], ['chin_tuck'], []),
    lastBreakEndAt: NOW_MS - 5 * 60_000,
    isMuted: false,
  };
  assert.deepEqual(state.stateForToday(record, NOW), {
    dayKey: DAY,
    completedByTier: tiers(['walk_break'], ['chin_tuck'], []),
    lastBreakEndAt: NOW_MS - 5 * 60_000,
    isMuted: false,
  });
  // The view owns its lists: a caller may mutate them freely.
  const view = state.stateForToday(record, NOW);
  view.completedByTier.light.push('gaze_blink');
  assert.deepEqual(record.completedByTier.light, ['walk_break'], 'the stored list is not aliased');
});

test('state-for-today-day-changed-resets-tiers-keeps-break-timestamp', () => {
  const record = {
    version: 2,
    dayKey: '2026-12-01',
    completedByTier: tiers(['walk_break'], ['chin_tuck'], ['neck_side_stretch']),
    lastBreakEndAt: NOW_MS - 10 * 60_000,
    isMuted: false,
  };
  // The tier quota belongs to its day; the break timestamp does not — a
  // break at 23:55 still counts at 00:05 (the 30-minute interval rolls on).
  assert.deepEqual(state.stateForToday(record, d(2026, 12, 2, 0, 5)), {
    dayKey: DAY,
    completedByTier: tiers(),
    lastBreakEndAt: NOW_MS - 10 * 60_000,
    isMuted: false,
  });
});

test('state-for-today-tolerates-legacy-v1-record', () => {
  // A v1 file on disk is read without an error: its domains are ignored and
  // nothing is mapped into the tier lists; the mute preference survives.
  assert.deepEqual(state.stateForToday(LEGACY_V1, NOW), {
    dayKey: DAY,
    completedByTier: tiers(),
    lastBreakEndAt: 0,
    isMuted: false,
  });
  assert.deepEqual(
    state.stateForToday({ ...LEGACY_V1, dayKey: '2026-12-01' }, NOW),
    { dayKey: DAY, completedByTier: tiers(), lastBreakEndAt: 0, isMuted: false },
    'a stale v1 day reads the same',
  );
  // Neither version nor the legacy field leak into the view.
  const view = state.stateForToday(LEGACY_V1, NOW);
  assert.equal('version' in view, false);
  assert.equal('completedDomains' in view, false);
});

test('state-for-today-tolerates-unusable-records', () => {
  // Whatever a damaged state.json parses to, the GET still answers a v2 view.
  const expected = { dayKey: DAY, completedByTier: tiers(), lastBreakEndAt: 0, isMuted: true };
  for (const junk of [null, undefined, 3, 'x', [], true]) {
    assert.deepEqual(state.stateForToday(junk, NOW), expected, `record ${JSON.stringify(junk) ?? String(junk)}`);
  }
  // Malformed members are dropped member by member, not fatal.
  assert.deepEqual(
    state.stateForToday(
      {
        dayKey: DAY,
        completedByTier: { light: ['walk_break', 7, null], medium: 'nope', heavy: ['neck_side_stretch'] },
        lastBreakEndAt: Number.NaN,
        isMuted: 'no',
      },
      NOW,
    ),
    { dayKey: DAY, completedByTier: tiers(['walk_break'], [], ['neck_side_stretch']), lastBreakEndAt: 0, isMuted: true },
  );
});

test('validate-accepts-empty-and-populated-v2', () => {
  assert.deepEqual(state.validateStateRecord(VALID), []);
  assert.deepEqual(state.validateStateRecord(state.EMPTY_RECORD), []);
  assert.deepEqual(
    state.validateStateRecord({
      version: 2,
      dayKey: DAY,
      completedByTier: tiers(['walk_break', 'gaze_blink'], ['chin_tuck'], ['neck_side_stretch']),
      lastBreakEndAt: 1764666000000,
      isMuted: false,
    }),
    [],
  );
});

test('validate-accepts-completion-log-with-repeated-ids', () => {
  // R18: completedByTier[tier] is a completion LOG — the same exercise may
  // be done again (light re-dos), so an id may repeat and the order is the
  // completion order. Which tier an id belongs to is the library's business
  // (the reducer files every completion under the exercise's own tier); the
  // host never reads the library and does not second-guess it.
  assert.deepEqual(
    state.validateStateRecord({
      ...VALID,
      completedByTier: tiers(['walk_break', 'gaze_blink', 'walk_break'], ['chin_tuck', 'chin_tuck'], ['neck_side_stretch', 'neck_side_stretch']),
    }),
    [],
    'repeats are a valid day',
  );
  assert.deepEqual(
    state.validateStateRecord({ ...VALID, completedByTier: tiers(['walk_break'], ['walk_break']) }),
    [],
    'tier membership is not re-checked here',
  );
});

test('validate-rejects-legacy-v1-envelope', () => {
  // Reading a v1 file is tolerated, writing one back is not: the PUT gate
  // wants a v2 envelope.
  const errors = state.validateStateRecord(LEGACY_V1);
  assert.ok(errors.length >= 2, `version and completedByTier are both flagged (${errors.join('; ')})`);
  assert.match(errors.join(' '), /version must be 2/);
  assert.match(errors.join(' '), /completedByTier/);
  assert.doesNotMatch(errors.join(' '), /completedDomains/, 'the legacy field is ignored, not reported');
});

test('validate-rejects-malformed-completed-by-tier', () => {
  const withTiers = (completedByTier) => state.validateStateRecord({ ...VALID, completedByTier });
  const cases = {
    'not an object': undefined,
    'an array': [],
    'a string': 'light',
    'missing tier': { light: [], medium: [] },
    'tier not an array': { light: [], medium: 'chin_tuck', heavy: [] },
    'non-string id': tiers(['walk_break', 7]),
    'empty id': tiers(['']),
    'unknown charset': tiers(['Neck Side Stretch']),
    'path-like id': tiers(['../x']),
    'unknown tier key': { light: [], medium: [], heavy: [], foo: ['x'] },
    'misspelled tier key': { light: [], medium: [], heavy: [], heavi: [] },
    'stray v1 field inside': { light: [], medium: [], heavy: [], completedDomains: [] },
  };
  for (const [label, completedByTier] of Object.entries(cases)) {
    const errors = withTiers(completedByTier);
    assert.equal(errors.length, 1, `${label} → exactly one error (${errors.join('; ')})`);
    assert.match(errors[0], /completedByTier/, label);
  }
  // The unknown key is named, so a PUT body can be fixed rather than guessed at.
  assert.match(withTiers({ light: [], medium: [], heavy: [], foo: ['x'] })[0], /foo/);
});

test('validate-rejects-bad-last-break-end-at', () => {
  for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, '1764666000000', null, undefined]) {
    const errors = state.validateStateRecord({ ...VALID, lastBreakEndAt: bad });
    assert.equal(errors.length, 1, `${String(bad)} → exactly one error (${errors.join('; ')})`);
    assert.match(errors[0], /lastBreakEndAt/);
  }
  assert.deepEqual(state.validateStateRecord({ ...VALID, lastBreakEndAt: 0 }), [], '0 = no break yet');
});

test('validate-rejects-bad-day-key-and-version', () => {
  assert.match(state.validateStateRecord({ ...VALID, dayKey: '2026-12-2' }).join(' '), /dayKey/);
  assert.match(state.validateStateRecord({ ...VALID, version: 3 }).join(' '), /version must be 2/);
  assert.deepEqual(state.validateStateRecord('nope'), ['state must be an object']);
});

test('validate-rejects-non-bool-muted', () => {
  const errors = state.validateStateRecord({ ...VALID, isMuted: 'no' });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /isMuted/);
});

test('put-ok-whitelist-only', () => {
  const body = {
    completedByTier: tiers(['walk_break']),
    lastBreakEndAt: NOW_MS - 1000,
    isMuted: false,
    dayKey: DAY,
    version: 999,
    completedDomains: ['waist'],
    note: 'not a whitelisted field',
  };
  const result = state.applyPutState({ ...VALID }, body, NOW);
  assert.deepEqual(result, {
    ok: true,
    record: {
      version: 2,
      dayKey: DAY,
      completedByTier: tiers(['walk_break']),
      lastBreakEndAt: NOW_MS - 1000,
      isMuted: false,
    },
  });
});

test('put-rejects-oversize', () => {
  const body = { completedByTier: tiers(new Array(3000).fill('neck_side_stretch')) };
  assert.ok(
    JSON.stringify({ ...VALID, ...body }).length > state.STATE_BYTES_MAX,
    'fixture really exceeds the byte cap',
  );
  const result = state.applyPutState({ ...VALID }, body, NOW);
  assert.deepEqual(result, { ok: false, code: 'too-large' });
});

test('put-rejects-invalid', () => {
  const result = state.applyPutState({ ...VALID }, { completedByTier: tiers(['walk_break', 7]) }, NOW);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'invalid');
  assert.ok(Array.isArray(result.errors) && result.errors.length > 0, 'errors is non-empty array');
  assert.match(result.errors.join(' '), /completedByTier/);
  // A bad body never becomes the returned record.
  assert.equal('record' in result, false);
});

test('put-rejects-unknown-tier-key', () => {
  // Nothing outside light/medium/heavy is ever persisted — the key is named
  // in the error.
  const result = state.applyPutState(
    { ...VALID },
    { completedByTier: { light: [], medium: [], heavy: [], foo: ['walk_break'] } },
    NOW,
  );
  assert.equal(result.ok, false);
  assert.equal(result.code, 'invalid');
  assert.match(result.errors.join(' '), /completedByTier.*foo/);
});

test('put-keeps-a-completion-log-verbatim', () => {
  // Repeated ids and their order survive a PUT untouched (the log is the
  // record of what happened, not a set).
  const log = tiers(['walk_break', 'gaze_blink', 'walk_break'], ['chin_tuck', 'chin_tuck'], []);
  const result = state.applyPutState({ ...VALID }, { completedByTier: log }, NOW);
  assert.equal(result.ok, true);
  assert.deepEqual(result.record.completedByTier, log);
});

test('put-rejects-non-object-body', () => {
  for (const body of [null, [], 'x', 7]) {
    assert.deepEqual(state.applyPutState({ ...VALID }, body, NOW), {
      ok: false,
      code: 'invalid',
      errors: ['body must be an object'],
    });
  }
});

test('put-stamps-today-when-daykey-absent', () => {
  const stored = {
    ...VALID,
    dayKey: '2026-12-01',
    completedByTier: tiers(['calf_raise']),
    lastBreakEndAt: NOW_MS - 60_000,
  };
  const result = state.applyPutState(stored, { isMuted: false }, NOW);
  assert.deepEqual(result, {
    ok: true,
    record: {
      version: 2,
      dayKey: DAY,
      completedByTier: tiers(['calf_raise']),
      lastBreakEndAt: NOW_MS - 60_000,
      isMuted: false,
    },
  });
});

test('put-upgrades-legacy-v1-stored-record', () => {
  // First write after the upgrade: the v1 file on disk has no tier lists and
  // no timestamp — the candidate is a fresh v2 envelope (domains ignored),
  // and the stored version (1) never leaks into it.
  const result = state.applyPutState(LEGACY_V1, { isMuted: false }, NOW);
  assert.deepEqual(result, {
    ok: true,
    record: { version: 2, dayKey: DAY, completedByTier: tiers(), lastBreakEndAt: 0, isMuted: false },
  });
  const full = state.applyPutState(
    { ...LEGACY_V1, version: 999 },
    { completedByTier: tiers(['walk_break']), lastBreakEndAt: NOW_MS },
    NOW,
  );
  assert.equal(full.ok, true);
  assert.equal(full.record.version, 2, 'the PUT always writes v2, whatever was stored');
  assert.deepEqual(full.record.completedByTier, tiers(['walk_break']));
});

test('put-tolerates-legacy-v1-body', () => {
  // An old client (still loaded in a tab) PUTs a v1 body: completedDomains
  // is ignored and the v2 fields it does not know are kept from storage.
  const stored = {
    ...VALID,
    completedByTier: tiers(['walk_break'], ['chin_tuck']),
    lastBreakEndAt: NOW_MS - 60_000,
  };
  const result = state.applyPutState(stored, { ...LEGACY_V1, completedDomains: ['waist', 'leg'] }, NOW);
  assert.deepEqual(result, {
    ok: true,
    record: {
      version: 2,
      dayKey: DAY,
      completedByTier: tiers(['walk_break'], ['chin_tuck']),
      lastBreakEndAt: NOW_MS - 60_000,
      isMuted: false,
    },
  });
});

test('put-rejects-stamp-from-body-when-invalid', () => {
  const result = state.applyPutState({ ...VALID }, { lastBreakEndAt: -1 }, NOW);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'invalid');
  assert.match(result.errors.join(' '), /lastBreakEndAt/);
});

test('sanitize-accepts-finger_2.mp3', () => {
  assert.equal(state.sanitizeAudioName('finger_2.mp3'), 'finger_2.mp3');
  assert.equal(state.sanitizeAudioName('eye_1.mp3'), 'eye_1.mp3');
});

test('sanitize-rejects-traversal', () => {
  assert.equal(state.sanitizeAudioName('../x.mp3'), null);
  assert.equal(state.sanitizeAudioName('/etc/passwd'), null);
});

test('sanitize-rejects-nonconforming-names', () => {
  assert.equal(state.sanitizeAudioName('waist_1.gif'), null);
  assert.equal(state.sanitizeAudioName('WAIST_1.mp3'), null);
  assert.equal(state.sanitizeAudioName('waist 1.mp3'), null);
  assert.equal(state.sanitizeAudioName('waist..mp3'), null);
  assert.equal(state.sanitizeAudioName('waist_1.mp3.mp3'), null);
  assert.equal(state.sanitizeAudioName(''), null);
  assert.equal(state.sanitizeAudioName(7), null);
});

test('resolve-vibefit-dir-uses-dsh-home', () => {
  assert.deepEqual(state.resolveVibefitDir({ DSH_HOME: '/tmp/fake-dsh' }), {
    dir: '/tmp/fake-dsh/vibefit',
    statePath: '/tmp/fake-dsh/vibefit/state.json',
    gifCacheDir: '/tmp/fake-dsh/vibefit/gif-cache',
  });
});

test('resolve-vibefit-dir-falls-back-to-home-dsh', () => {
  const home = path.join(os.homedir(), '.dsh');
  assert.deepEqual(state.resolveVibefitDir({}), {
    dir: path.join(home, 'vibefit'),
    statePath: path.join(home, 'vibefit', 'state.json'),
    gifCacheDir: path.join(home, 'vibefit', 'gif-cache'),
  });
});

test('constants-verbatim', () => {
  assert.equal(state.STATE_BYTES_MAX, 16384);
  assert.equal(state.STATE_VERSION, 2);
  assert.deepEqual(state.TIER_IDS, ['light', 'medium', 'heavy']);
  assert.deepEqual(state.EMPTY_RECORD, {
    version: 2,
    dayKey: '',
    completedByTier: { light: [], medium: [], heavy: [] },
    lastBreakEndAt: 0,
    isMuted: true,
  });
  assert.equal(Object.isFrozen(state.EMPTY_RECORD), true, 'the shared default is frozen');
  assert.equal(Object.isFrozen(state.EMPTY_RECORD.completedByTier), true, '…deeply');
  assert.equal(Object.isFrozen(state.EMPTY_RECORD.completedByTier.light), true, '…to the lists');
});

test('empty-record-is-fresh-and-deep', () => {
  const a = state.emptyRecord();
  const b = state.emptyRecord();
  assert.deepEqual(a, state.EMPTY_RECORD, 'same shape as the shared default');
  assert.equal(Object.isFrozen(a), false, 'a caller may fill it in');
  assert.notEqual(a, b);
  assert.notEqual(a.completedByTier, b.completedByTier);
  a.completedByTier.light.push('walk_break');
  a.isMuted = false;
  assert.deepEqual(b.completedByTier.light, [], 'instances share nothing');
  assert.deepEqual(state.EMPTY_RECORD.completedByTier.light, [], 'nor with the shared default');
  assert.deepEqual(state.validateStateRecord(a), [], 'and it validates as-is');
});
