import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const data = JSON.parse(
  fs.readFileSync(path.join(packageDir, 'data/exercises.json'), 'utf8'),
);

const EXERCISE_IDS = [
  'eye_1',
  'eye_2',
  'finger_1',
  'finger_2',
  'leg_1',
  'leg_2',
  'shoulder_1',
  'shoulder_2',
  'waist_1',
  'waist_2',
];
const CJK = /\p{Script=Han}/u;
const STANDING_TAGS = ['推椅站立', '扶桌站立'];

test('top-level fields are complete and match global constraints', () => {
  assert.deepEqual(Object.keys(data).sort(), [
    'autoCloseDelayMs',
    'blockedWords',
    'exercises',
    'graceSeconds',
    'idleSeconds',
    'jsdelivrBases',
    'painDomains',
    'version',
  ]);
  assert.equal(data.version, 1);
  assert.equal(data.graceSeconds, 8);
  assert.equal(data.idleSeconds, 3.5);
  assert.equal(data.autoCloseDelayMs, 850);
  assert.ok(
    Array.isArray(data.jsdelivrBases) && data.jsdelivrBases.length > 0,
    'jsdelivrBases is a non-empty array',
  );
  for (const base of data.jsdelivrBases) {
    assert.ok(base.startsWith('https://cdn.jsdelivr.net/'), `cdn base "${base}"`);
  }
  assert.ok(
    data.blockedWords.length > 30,
    `blockedWords has >30 entries (got ${data.blockedWords.length})`,
  );
});

test('library has exactly 10 exercises across 5 domains with 2 moves each', () => {
  assert.deepEqual(Object.keys(data.exercises).sort(), [...EXERCISE_IDS].sort());
  assert.deepEqual(
    data.painDomains.map((d) => d.id).sort(),
    ['eye', 'finger', 'leg', 'shoulder', 'waist'],
    'exactly 5 pain domains',
  );
  for (const domain of data.painDomains) {
    assert.ok(
      typeof domain.name === 'string' && CJK.test(domain.name),
      `domain "${domain.id}" name non-empty Chinese`,
    );
    assert.ok(
      typeof domain.sub === 'string' && CJK.test(domain.sub),
      `domain "${domain.id}" sub non-empty Chinese`,
    );
    assert.equal(domain.moves.length, 2, `domain "${domain.id}" has 2 moves`);
    for (const moveId of domain.moves) {
      const ex = data.exercises[moveId];
      assert.ok(ex, `move "${moveId}" exists in exercises`);
      assert.equal(ex.domainId, domain.id, `"${moveId}" domainId back-reference`);
      assert.equal(ex.domainName, domain.name, `"${moveId}" domainName matches domain`);
    }
  }
});

test('every timeline is strictly increasing and practiceEndSec > 44', () => {
  for (const [id, ex] of Object.entries(data.exercises)) {
    assert.deepEqual(
      Object.keys(ex.timeline).sort(),
      ['onboardingSec', 'practiceEndSec', 'step2At', 'step3At', 'totalSec'],
      `"${id}" timeline fields`,
    );
    const t = ex.timeline;
    assert.ok(t.step2At > 0, `"${id}" step2At positive`);
    assert.ok(t.step2At < t.step3At, `"${id}" step2At < step3At`);
    assert.ok(t.step3At < t.onboardingSec, `"${id}" step3At < onboardingSec`);
    assert.ok(t.onboardingSec < t.practiceEndSec, `"${id}" onboardingSec < practiceEndSec`);
    assert.ok(t.practiceEndSec < t.totalSec, `"${id}" practiceEndSec < totalSec`);
    assert.ok(t.practiceEndSec > 44, `"${id}" practiceEndSec > 44`);
  }
});

test('exactly the two eye exercises are gif-free; the other 8 are GIF exercises', () => {
  const eyeIds = [];
  const gifIds = [];
  for (const [id, ex] of Object.entries(data.exercises)) {
    (ex.practice.mode === 'eye' ? eyeIds : gifIds).push(id);
  }
  assert.deepEqual(eyeIds.sort(), ['eye_1', 'eye_2'], 'exactly 2 eye exercises');
  for (const id of eyeIds) {
    const ex = data.exercises[id];
    assert.equal(ex.gifId, null, `"${id}" gifId === null`);
    assert.ok(
      typeof ex.eyePrompt === 'string' && ex.eyePrompt.trim().length > 0,
      `"${id}" eyePrompt is a non-empty string`,
    );
    assert.equal(ex.practice.mode, 'eye', `"${id}" practice.mode === eye`);
  }
  for (const id of gifIds) {
    const ex = data.exercises[id];
    assert.equal(ex.gifId, id, `"${id}" gifId === id`);
    assert.ok(ex.endpoints.length >= 1, `"${id}" endpoints non-empty`);
    assert.ok(ex.exactNames.length >= 1, `"${id}" exactNames non-empty`);
    assert.ok(
      STANDING_TAGS.includes(ex.postureTag),
      `"${id}" postureTag is standing (got ${ex.postureTag})`,
    );
    assert.equal(ex.eyePrompt, undefined, `"${id}" has no eyePrompt`);
  }
});

test('every exercise carries full Chinese copy: zhName, domainName, 3 steps', () => {
  for (const [id, ex] of Object.entries(data.exercises)) {
    assert.ok(
      typeof ex.zhName === 'string' && CJK.test(ex.zhName),
      `"${id}" zhName non-empty Chinese`,
    );
    assert.ok(
      typeof ex.domainName === 'string' && CJK.test(ex.domainName),
      `"${id}" domainName non-empty Chinese`,
    );
    assert.equal(ex.steps.length, 3, `"${id}" has 3 steps`);
    ex.steps.forEach((step, i) => {
      assert.deepEqual(
        Object.keys(step).sort(),
        ['detail', 'tag', 'title'],
        `"${id}" step ${i} fields`,
      );
      for (const field of ['tag', 'title', 'detail']) {
        assert.ok(
          typeof step[field] === 'string' &&
            step[field].trim().length > 0 &&
            CJK.test(step[field]),
          `"${id}" step ${i} ${field} non-empty Chinese`,
        );
      }
    });
  }
});

test('exercise objects carry exactly the Produces fields (no extras)', () => {
  const common = [
    'id',
    'domainId',
    'domainName',
    'zhName',
    'postureTag',
    'gifId',
    'endpoints',
    'exactNames',
    'timeline',
    'practice',
    'steps',
  ];
  for (const [id, ex] of Object.entries(data.exercises)) {
    const allowed = ex.practice.mode === 'eye' ? [...common, 'eyePrompt'] : common;
    for (const key of Object.keys(ex)) {
      assert.ok(allowed.includes(key), `"${id}" has unexpected field "${key}"`);
    }
    for (const key of allowed) {
      assert.ok(key in ex, `"${id}" missing field "${key}"`);
    }
    assert.deepEqual(
      Object.keys(ex.practice).sort(),
      ['holdSec', 'mode', 'moveSec', 'relaxSec', 'reps', 'unilateral'],
      `"${id}" practice fields`,
    );
  }
});