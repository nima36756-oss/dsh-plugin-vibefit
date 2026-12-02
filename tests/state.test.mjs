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
const VALID = {
  version: 1,
  dayKey: DAY,
  completedDomains: [],
  isMuted: true,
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
    version: 1,
    dayKey: DAY,
    completedDomains: ['waist', 'finger'],
    isMuted: false,
  };
  assert.deepEqual(state.stateForToday(record, NOW), {
    dayKey: DAY,
    completedDomains: ['waist', 'finger'],
    isMuted: false,
  });
});

test('state-for-today-day-changed-resets', () => {
  const record = {
    version: 1,
    dayKey: '2026-12-01',
    completedDomains: ['waist'],
    isMuted: false,
  };
  assert.deepEqual(state.stateForToday(record, d(2026, 12, 2, 9)), {
    dayKey: '2026-12-02',
    completedDomains: [],
    isMuted: false,
  });
});

test('validate-accepts-empty-domain-list', () => {
  assert.deepEqual(state.validateStateRecord(VALID), []);
  assert.deepEqual(state.validateStateRecord(state.EMPTY_RECORD), []);
});

test('validate-rejects-unknown-domain', () => {
  const errors = state.validateStateRecord({
    ...VALID,
    completedDomains: ['waist', 'knees'],
  });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /completedDomains/);
});

test('validate-rejects-non-bool-muted', () => {
  const errors = state.validateStateRecord({ ...VALID, isMuted: 'no' });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /isMuted/);
});

test('put-ok-whitelist-only', () => {
  const result = state.applyPutState(
    { ...VALID },
    {
      completedDomains: ['waist'],
      isMuted: false,
      dayKey: DAY,
      version: 999,
      note: 'not a whitelisted field',
    },
    NOW,
  );
  assert.deepEqual(result, {
    ok: true,
    record: { version: 1, dayKey: DAY, completedDomains: ['waist'], isMuted: false },
  });
});

test('put-rejects-oversize', () => {
  const body = { completedDomains: new Array(3000).fill('shoulder') };
  assert.ok(
    JSON.stringify({ ...VALID, ...body }).length > state.STATE_BYTES_MAX,
    'fixture really exceeds the byte cap',
  );
  const result = state.applyPutState({ ...VALID }, body, NOW);
  assert.deepEqual(result, { ok: false, code: 'too-large' });
});

test('put-rejects-invalid', () => {
  const result = state.applyPutState(
    { ...VALID },
    { completedDomains: ['waist', 'waist', 7] },
    NOW,
  );
  assert.equal(result.ok, false);
  assert.equal(result.code, 'invalid');
  assert.ok(Array.isArray(result.errors) && result.errors.length > 0, 'errors is non-empty array');
  assert.match(result.errors.join(' '), /completedDomains/);
});

test('put-stamps-today-when-daykey-absent', () => {
  const result = state.applyPutState(
    { ...VALID, dayKey: '2026-12-01', completedDomains: ['leg'] },
    { isMuted: false },
    NOW,
  );
  assert.deepEqual(result, {
    ok: true,
    record: { version: 1, dayKey: DAY, completedDomains: ['leg'], isMuted: false },
  });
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
  assert.deepEqual(state.DOMAIN_IDS, ['waist', 'shoulder', 'finger', 'leg', 'eye']);
  assert.deepEqual(state.EMPTY_RECORD, {
    version: 1,
    dayKey: '',
    completedDomains: [],
    isMuted: true,
  });
});