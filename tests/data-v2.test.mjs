import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// Namespace imports: a missing host export must surface as a plain assertion
// failure inside a test, never as a module-link error that hides the whole file.
import * as gifs from '../lib/gifs.mjs';
import * as routes from '../lib/routes.mjs';
import { sanitizeAudioName } from '../lib/state.mjs';

const packageDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const data = JSON.parse(
  fs.readFileSync(path.join(packageDir, 'data', 'exercises.json'), 'utf8'),
);

const TIERS = ['light', 'medium', 'heavy'];
const VISUAL_TYPES = ['gif', 'svg_2frame', 'breath_ring', 'eye_halo', 'palm_halo'];
const EVIDENCE_GRADES = ['moderate', 'weak', 'expert'];
const TIMELINE_FIELDS = [
  'bellStartAtSec',
  'introStartSec',
  'readyBellAtSec',
  'practiceStartSec',
  'bellDoneAtSec',
  'completeCueStartSec',
  'totalSec',
];
// Produces contract: every field a later task may read must be present on
// every exercise. Optional members (gif?, svg?, side?) are checked per type.
const EXERCISE_FIELDS = [
  'id',
  'code',
  'zhName',
  'tier',
  'skeleton',
  'posture',
  'postureLabel',
  'audioFile',
  'optionalCountAudioFile',
  'evidence',
  'contraindication',
  'visual',
  'timeline',
  'introCues',
  'phases',
];
// "无感约束" data-side guard: tier vocabulary must never reach user-facing copy.
const TIER_WORD_RE = /轻度|中度|重度|light|medium|heavy/i;

const basename = (file) => String(file).split(/[\\/]/).pop();
const isNonEmptyString = (v) => typeof v === 'string' && v.trim().length > 0;
const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v);

// The gif route key of an exercise (R15): the `visual.gif` basename sans `.gif`.
const gifKeyOf = (ex) => basename(ex.visual.gif).replace(/\.gif$/, '');
const owningExercise = (key) =>
  data.exercises.find((ex) => ex.visual.type === 'gif' && gifKeyOf(ex) === key);

const sorted = (list) => [...list].sort();

// Every audio basename the data references, derived independently of the host.
function referencedAudioBasenames() {
  const names = new Set();
  for (const track of Object.values(data.commonAudio)) names.add(basename(track.file));
  for (const ex of data.exercises) {
    names.add(basename(ex.audioFile));
    if (ex.optionalCountAudioFile) names.add(basename(ex.optionalCountAudioFile));
  }
  return names;
}

// --- shape: schema, tiers, fields ---

test('schema is v2 with exactly 11 exercises carrying unique ids', () => {
  assert.equal(data.schemaVersion, '2.0.0');
  assert.ok(Array.isArray(data.exercises), 'data.exercises is an array');
  assert.equal(data.exercises.length, 11);
  const ids = data.exercises.map((ex) => ex.id);
  assert.equal(new Set(ids).size, 11, 'exercise ids are unique');
  for (const ex of data.exercises) assert.ok(isNonEmptyString(ex.id), 'every id is a non-empty string');
});

test('tiers are three groups whose union is every id, with no overlap', () => {
  assert.deepEqual(sorted(Object.keys(data.tiers)), sorted(TIERS), 'exactly light/medium/heavy');
  const all = [];
  for (const tier of TIERS) {
    assert.ok(Array.isArray(data.tiers[tier]), `tiers.${tier} is an array`);
    for (const id of data.tiers[tier]) {
      assert.ok(!all.includes(id), `"${id}" is listed in more than one tier`);
      all.push(id);
    }
  }
  assert.deepEqual(
    sorted(all),
    sorted(data.exercises.map((ex) => ex.id)),
    'the tier union is exactly the set of exercise ids',
  );
  // Each exercise is filed under the tier it declares.
  for (const ex of data.exercises) {
    assert.ok(data.tiers[ex.tier].includes(ex.id), `"${ex.id}" is listed under its own tier`);
  }
});

test('every exercise carries the Produces fields with a legal tier', () => {
  for (const ex of data.exercises) {
    for (const field of EXERCISE_FIELDS) {
      assert.ok(field in ex, `"${ex.id}" has field "${field}"`);
    }
    assert.ok(TIERS.includes(ex.tier), `"${ex.id}" tier is one of ${TIERS} (got ${ex.tier})`);
    for (const field of ['code', 'skeleton', 'posture', 'postureLabel']) {
      assert.ok(isNonEmptyString(ex[field]), `"${ex.id}" ${field} is a non-empty string`);
    }
    assert.ok(isNonEmptyString(ex.zhName), `"${ex.id}" zhName is a non-empty string`);
    assert.ok(
      ex.optionalCountAudioFile === null || isNonEmptyString(ex.optionalCountAudioFile),
      `"${ex.id}" optionalCountAudioFile is null or a path`,
    );
  }
});

test('evidence grades are moderate|weak|expert with label, summary and citations', () => {
  for (const ex of data.exercises) {
    const { evidence } = ex;
    assert.ok(EVIDENCE_GRADES.includes(evidence.grade), `"${ex.id}" evidence.grade (got ${evidence.grade})`);
    for (const field of ['label', 'summary']) {
      assert.ok(isNonEmptyString(evidence[field]), `"${ex.id}" evidence.${field} is a non-empty string`);
    }
    assert.ok(Array.isArray(evidence.citations) && evidence.citations.length >= 1, `"${ex.id}" cites a source`);
    for (const citation of evidence.citations) {
      assert.ok(isNonEmptyString(citation), `"${ex.id}" citations are non-empty strings`);
    }
  }
});

test('every exercise states a non-empty contraindication', () => {
  for (const ex of data.exercises) {
    assert.ok(
      isNonEmptyString(ex.contraindication),
      `"${ex.id}" contraindication is a non-empty string`,
    );
  }
});

// --- timing: timeline / introCues / phases ---

test('timeline is strictly increasing through bellDoneAtSec, then non-decreasing to totalSec', () => {
  for (const ex of data.exercises) {
    const t = ex.timeline;
    for (const field of TIMELINE_FIELDS) {
      assert.ok(isFiniteNumber(t[field]), `"${ex.id}" timeline.${field} is a finite number`);
    }
    assert.ok(
      t.bellStartAtSec < t.introStartSec &&
        t.introStartSec < t.readyBellAtSec &&
        t.readyBellAtSec < t.practiceStartSec &&
        t.practiceStartSec < t.bellDoneAtSec,
      `"${ex.id}" bellStart < introStart < readyBell < practiceStart < bellDone`,
    );
    assert.ok(
      t.bellDoneAtSec <= t.completeCueStartSec && t.completeCueStartSec <= t.totalSec,
      `"${ex.id}" bellDone ≤ completeCueStart ≤ total`,
    );
  }
});

test('introCues sit inside the intro window and switch cards no later than they start', () => {
  for (const ex of data.exercises) {
    const { introStartSec, readyBellAtSec } = ex.timeline;
    assert.ok(Array.isArray(ex.introCues) && ex.introCues.length >= 1, `"${ex.id}" has ≥1 intro cue`);
    ex.introCues.forEach((cue, i) => {
      const where = `"${ex.id}" introCues[${i}]`;
      assert.equal(cue.step, i + 1, `${where} step numbers the cues 1..n`);
      assert.ok(isNonEmptyString(cue.text), `${where} text is a non-empty string`);
      for (const field of ['startSec', 'endSec', 'cardSwitchAtSec']) {
        assert.ok(isFiniteNumber(cue[field]), `${where} ${field} is a finite number`);
      }
      assert.ok(
        introStartSec <= cue.startSec && cue.startSec < cue.endSec && cue.endSec <= readyBellAtSec,
        `${where} introStart ≤ start < end ≤ readyBell`,
      );
      assert.ok(cue.cardSwitchAtSec <= cue.startSec, `${where} cardSwitchAtSec ≤ startSec`);
      if (i > 0) {
        assert.ok(ex.introCues[i - 1].endSec <= cue.startSec, `${where} does not overlap the previous cue`);
      }
    });
  }
});

test('phases are seamless: first starts at practiceStartSec, last ends at bellDoneAtSec', () => {
  for (const ex of data.exercises) {
    const { practiceStartSec, bellDoneAtSec } = ex.timeline;
    assert.ok(Array.isArray(ex.phases) && ex.phases.length >= 1, `"${ex.id}" has ≥1 phase`);
    ex.phases.forEach((phase, i) => {
      const where = `"${ex.id}" phases[${i}]`;
      assert.ok(isNonEmptyString(phase.kind), `${where} kind is a non-empty string`);
      assert.ok(isFiniteNumber(phase.startSec) && isFiniteNumber(phase.endSec), `${where} bounds are numbers`);
      assert.ok(phase.startSec < phase.endSec, `${where} spans a positive interval`);
      if (phase.side !== undefined) {
        assert.ok(['left', 'right'].includes(phase.side), `${where} side is left|right`);
      }
      if (i > 0) {
        assert.equal(ex.phases[i - 1].endSec, phase.startSec, `${where} starts exactly where the previous ends`);
      }
    });
    assert.equal(ex.phases[0].startSec, practiceStartSec, `"${ex.id}" first phase starts at practiceStartSec`);
    assert.equal(ex.phases[ex.phases.length - 1].endSec, bellDoneAtSec, `"${ex.id}" last phase ends at bellDoneAtSec`);
  }
});

// --- visuals ---

test('visual.type is legal; gif visuals carry a basename and peakFrameHint, svg_2frame carries a path', () => {
  const gifKeys = [];
  for (const ex of data.exercises) {
    const { visual } = ex;
    assert.ok(VISUAL_TYPES.includes(visual.type), `"${ex.id}" visual.type (got ${visual.type})`);
    if (visual.type === 'gif') {
      assert.ok(isNonEmptyString(visual.gif), `"${ex.id}" visual.gif is set`);
      assert.ok(visual.gif.endsWith('.gif'), `"${ex.id}" visual.gif is a .gif path`);
      assert.ok(
        isFiniteNumber(visual.peakFrameHint) && visual.peakFrameHint >= 0 && visual.peakFrameHint < 1,
        `"${ex.id}" peakFrameHint ∈ [0,1) (got ${visual.peakFrameHint})`,
      );
      assert.ok(visual.jsdelivrEndpoint.startsWith('/'), `"${ex.id}" jsdelivrEndpoint is a CDN-relative path`);
      assert.ok(isNonEmptyString(visual.exactMatch), `"${ex.id}" exactMatch names the upstream move`);
      gifKeys.push(gifKeyOf(ex));
    } else {
      assert.equal(visual.gif, null, `"${ex.id}" non-gif visual has gif === null`);
    }
    if (visual.type === 'svg_2frame') {
      assert.ok(isNonEmptyString(visual.svg), `"${ex.id}" visual.svg is set`);
      assert.ok(visual.svg.endsWith('.svg'), `"${ex.id}" visual.svg is an .svg path`);
    } else {
      assert.ok(visual.svg == null, `"${ex.id}" non-svg visual carries no svg path`);
    }
  }
  assert.equal(new Set(gifKeys).size, gifKeys.length, 'gif basenames are unique across exercises');
});

// --- policy + shared audio ---

test('policy matches the global constraints', () => {
  const { policy } = data;
  assert.equal(policy.waitGateSeconds, 8);
  assert.equal(policy.inputIdleSeconds, 3.5);
  assert.equal(policy.previewCountdownSeconds, 10);
  assert.equal(policy.minBreakIntervalMinutes, 30);
  assert.equal(policy.defaultMuted, true);
  // Quotas: light 2–4 / medium 0–3 / heavy 0–2 / daily target 7.
  assert.deepEqual(policy.quotas, {
    light: { dailyMin: 2, dailyMax: 4 },
    medium: { dailyMin: 0, dailyMax: 3 },
    heavy: { dailyMin: 0, dailyMax: 2 },
    dailyTargetTotal: 7,
  });
  assert.ok(isNonEmptyString(policy.uiCopy.pillLabel), 'uiCopy.pillLabel');
  assert.ok(isNonEmptyString(policy.uiCopy.hubTitleTemplate), 'uiCopy.hubTitleTemplate');
  assert.ok(policy.uiCopy.hubTitleTemplate.includes('{done}'), 'hubTitleTemplate has the {done} slot');
});

test('commonAudio holds exactly the preview and skip tracks, each with file/durationSec/text', () => {
  assert.deepEqual(sorted(Object.keys(data.commonAudio)), ['common_preview', 'common_skip']);
  for (const [name, track] of Object.entries(data.commonAudio)) {
    assert.ok(isNonEmptyString(track.file), `${name} file`);
    assert.ok(isFiniteNumber(track.durationSec) && track.durationSec > 0, `${name} durationSec`);
    assert.ok(isNonEmptyString(track.text), `${name} text`);
  }
});

// --- shipped assets ---

test('all 15 referenced audio tracks ship under assets/audio, and nothing unreferenced does', () => {
  const referenced = referencedAudioBasenames();
  assert.equal(referenced.size, 15, 'exactly 15 tracks are referenced');
  for (const name of ['common_preview.mp3', 'common_skip.mp3', 'chin_tuck_count.mp3', 'calf_raise_count.mp3']) {
    assert.ok(referenced.has(name), `${name} is referenced by the data`);
  }
  for (const name of referenced) {
    const file = path.join(packageDir, 'assets', 'audio', name);
    assert.ok(fs.existsSync(file), `assets/audio/${name} exists`);
    const head = fs.readFileSync(file).subarray(0, 3).toString('latin1');
    assert.equal(head, 'ID3', `assets/audio/${name} starts with an ID3 tag (is an mp3)`);
  }
  const shipped = fs.readdirSync(path.join(packageDir, 'assets', 'audio')).filter((f) => f.endsWith('.mp3'));
  assert.deepEqual(sorted(shipped), sorted(referenced), 'the shipped mp3s are exactly the referenced ones');
});

test('every svg_2frame visual ships under assets/', () => {
  for (const ex of data.exercises.filter((e) => e.visual.type === 'svg_2frame')) {
    const file = path.join(packageDir, 'assets', ex.visual.svg);
    assert.ok(fs.existsSync(file), `${ex.visual.svg} exists`);
    assert.ok(fs.readFileSync(file, 'utf8').includes('<svg'), `${ex.visual.svg} is an SVG document`);
  }
});

// --- 无感约束: no tier vocabulary in user-facing copy ---

test('no tier words leak into uiCopy, zhName, contraindication or introCues text', () => {
  // Non-vacuous guard: the scan must recognise every banned token first.
  for (const token of ['轻度', '中度', '重度', 'light', 'medium', 'heavy', 'HEAVY', 'Light']) {
    assert.match(token, TIER_WORD_RE);
  }
  const offenders = [];
  for (const [key, value] of Object.entries(data.policy.uiCopy)) {
    if (TIER_WORD_RE.test(value)) offenders.push(`uiCopy.${key}`);
  }
  for (const ex of data.exercises) {
    if (TIER_WORD_RE.test(ex.zhName)) offenders.push(`${ex.id}.zhName`);
    if (TIER_WORD_RE.test(ex.contraindication)) offenders.push(`${ex.id}.contraindication`);
    ex.introCues.forEach((cue, i) => {
      if (TIER_WORD_RE.test(cue.text)) offenders.push(`${ex.id}.introCues[${i}].text`);
    });
  }
  assert.deepEqual(offenders, [], 'tier vocabulary found in user-facing copy');
});

// --- host contract: the gif route keys are visual.gif basenames (R15) ---

test('listGifIds returns the 5 visual.gif basenames, never the exercise ids', () => {
  assert.equal(typeof gifs.listGifIds, 'function', 'lib/gifs.mjs exports listGifIds');
  const expected = data.exercises.filter((ex) => ex.visual.type === 'gif').map(gifKeyOf);
  assert.deepEqual(expected, ['shoulder_1', 'waist_1', 'shoulder_2', 'finger_1', 'leg_1']);
  assert.deepEqual(gifs.listGifIds(data), expected);
  const exerciseIds = data.exercises.map((ex) => ex.id);
  for (const key of gifs.listGifIds(data)) {
    assert.ok(!exerciseIds.includes(key), `"${key}" is a gif basename, not an exercise id`);
  }
});

test('resolveGifSpec maps a gif basename to its owning exercise and rejects exercise ids', () => {
  // Iterate the data-derived keys, not listGifIds, so an empty listGifIds can
  // never let this pass vacuously.
  const keys = data.exercises.filter((ex) => ex.visual.type === 'gif').map(gifKeyOf);
  assert.equal(keys.length, 5);
  for (const key of keys) {
    const owner = owningExercise(key);
    assert.ok(owner, `"${key}" is owned by a gif exercise`);
    const spec = gifs.resolveGifSpec(key, data);
    assert.ok(spec, `"${key}" resolves to a spec`);
    assert.deepEqual(spec.endpoints, [owner.visual.jsdelivrEndpoint]);
    assert.deepEqual(spec.exactNames, [owner.visual.exactMatch]);
    assert.ok(Array.isArray(spec.blockedWords) && spec.blockedWords.length > 0, `"${key}" carries blockedWords`);
    assert.ok(Array.isArray(spec.bases) && spec.bases.length > 0, `"${key}" carries bases`);
  }
  // R15: an exercise id is not a route key, whatever its visual type.
  for (const ex of data.exercises) {
    assert.equal(gifs.resolveGifSpec(ex.id, data), null, `"${ex.id}" (exercise id) does not resolve`);
  }
  assert.equal(gifs.resolveGifSpec('no_such_gif', data), null);
});

// --- host contract: the audio whitelist is derived from the data ---

test('the route audio whitelist is exactly the referenced basenames, all servable', () => {
  assert.equal(typeof routes.listAudioNames, 'function', 'lib/routes.mjs exports listAudioNames');
  const names = routes.listAudioNames(data);
  assert.deepEqual(sorted(names), sorted(referencedAudioBasenames()));
  assert.equal(names.length, 15);
  // Every name passes the sanitizer the route applies, so each is reachable
  // through GET /vibefit-assets/audio/<name>.
  for (const name of names) {
    assert.equal(sanitizeAudioName(name), name, `${name} survives sanitizeAudioName`);
  }
});

test('the route svg whitelist is exactly chin_tuck.svg and scapula_squeeze.svg', () => {
  assert.equal(typeof routes.listVisualSvgs, 'function', 'lib/routes.mjs exports listVisualSvgs');
  assert.deepEqual(routes.listVisualSvgs(data), ['chin_tuck.svg', 'scapula_squeeze.svg']);
});
