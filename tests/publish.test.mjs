import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadClient } from './helpers/load-client.mjs';

const packageDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const read = (file) => fs.readFileSync(path.join(packageDir, file), 'utf8');
const exists = (file) => fs.existsSync(path.join(packageDir, file));

// The overlay's string table (the render defaults the locale files mirror).
const { DEFAULT_STRINGS } = loadClient();

// A recursive, sorted structural key signature: the same signature for two
// locales means every object carries the same keys at every depth (key-set
// identity), without comparing the (necessarily different) leaf strings.
function keySignature(value) {
  if (Array.isArray(value)) return '[]';
  if (value && typeof value === 'object') {
    return Object.keys(value)
      .sort()
      .map((k) => `${k}{${keySignature(value[k])}}`)
      .join(',');
  }
  return '';
}

test('locale/en.json and locale/zh.json parse and carry real meta copy', () => {
  for (const lang of ['en', 'zh']) {
    assert.ok(exists(`locale/${lang}.json`), `locale/${lang}.json exists`);
    const locale = JSON.parse(read(`locale/${lang}.json`));
    const meta = locale.meta;
    assert.ok(meta && typeof meta === 'object', `${lang}: meta object exists`);
    for (const field of ['title', 'description', 'detail']) {
      assert.equal(typeof meta[field], 'string', `${lang}: meta.${field} is a string`);
      assert.ok(meta[field].trim().length > 0, `${lang}: meta.${field} is non-empty`);
    }
    // Not template copy: reject placeholders and the decoration starter text.
    for (const field of ['title', 'description']) {
      assert.doesNotMatch(
        meta[field],
        /(TODO|PLACEHOLDER|TBD|lorem ipsum|My decoration|Composer decoration|\{)/i,
        `${lang}: meta.${field} is not template copy`,
      );
    }
    assert.equal(meta.detail, 'docs/DETAIL.md', `${lang}: meta.detail points at the detail doc`);
    assert.ok(exists(meta.detail), `${lang}: ${meta.detail} exists`);
  }
});

test('both locales have sentence-case titles and distinct, localized descriptions', () => {
  const en = JSON.parse(read('locale/en.json'));
  const zh = JSON.parse(read('locale/zh.json'));
  assert.match(en.meta.title, /^[A-Z][a-z]/u, 'en title starts with a capital then lowercase');
  assert.notEqual(en.meta.title, zh.meta.title, 'titles are localized');
  assert.notEqual(en.meta.description, zh.meta.description, 'descriptions are localized');
});

test('en and zh locale files share an identical key set at every depth', () => {
  const en = JSON.parse(read('locale/en.json'));
  const zh = JSON.parse(read('locale/zh.json'));
  assert.equal(keySignature(en), keySignature(zh), 'identical structural key set');
  // The UI dictionaries track Task 8's client DEFAULT_STRINGS keys, grouped
  // into the pill / hub / practice views that render them.
  const enUi = JSON.parse(JSON.stringify(en));
  delete enUi.meta;
  const zhUi = JSON.parse(JSON.stringify(zh));
  delete zhUi.meta;
  assert.deepEqual(Object.keys(enUi).sort(), ['hub', 'pill', 'practice', 'preview'], 'en UI buckets');
  assert.deepEqual(Object.keys(zhUi).sort(), ['hub', 'pill', 'practice', 'preview'], 'zh UI buckets');
});

test('locale UI leaves mirror the client DEFAULT_STRINGS key for key', () => {
  // The dictionaries are kept in sync with the strings client.js renders
  // with: every default has exactly one locale leaf, and no stale key outlives
  // its string (the v1 pill/hub/domain keys are gone).
  const keys = Object.keys(DEFAULT_STRINGS);
  assert.ok(keys.length >= 25, `the client carries its string table (${keys.length} keys)`);
  for (const lang of ['en', 'zh']) {
    const locale = JSON.parse(read(`locale/${lang}.json`));
    const ui = JSON.parse(JSON.stringify(locale));
    delete ui.meta;
    const leaves = new Map();
    for (const [bucket, dict] of Object.entries(ui)) {
      for (const [key, value] of Object.entries(dict)) {
        assert.equal(typeof value, 'string', `${lang}.${bucket}.${key} is a string`);
        assert.equal(leaves.has(key), false, `${lang}: "${key}" lives in one bucket only`);
        leaves.set(key, bucket);
      }
    }
    assert.deepEqual([...leaves.keys()].sort(), [...keys].sort(), `${lang}: the locale leaves ARE the client's default keys`);
    // … and the copy the library owns keeps its contract in both languages
    assert.ok(locale.hub.hubTitleTemplate.includes('{done}'), `${lang}: the hub title template keeps its {done} slot`);
    if (lang === 'zh') {
      assert.equal(locale.hub.hubTitleTemplate, DEFAULT_STRINGS.hubTitleTemplate, 'zh: the hub title template matches the client default');
      assert.equal(locale.pill.pillLabel, DEFAULT_STRINGS.pillLabel, 'zh: the pill label matches the client default');
    }
  }
  for (const stale of ['pillIdle', 'pillDone', 'hubTitle', 'domainDone', 'domainTodo', 'stepLabels']) {
    assert.ok(!keys.includes(stale), `"${stale}" is no longer a client string`);
  }
});

test('icon.svg is small, self-contained, and declares a viewBox', () => {
  const icon = read('icon.svg');
  const bytes = Buffer.byteLength(icon, 'utf8');
  assert.ok(bytes <= 256 * 1024, `icon.svg is at most 256 KiB (was ${bytes} bytes)`);
  assert.ok(icon.includes('<svg'), 'icon.svg contains an <svg root');
  assert.ok(icon.includes('viewBox'), 'icon.svg declares a viewBox');
  assert.ok(!icon.includes('<image'), 'icon.svg embeds no <image>');
  // No external references: discount the mandatory XML namespace URI, then
  // assert no other http(s) URL survives (no href/fill/link to the network).
  const sansNamespace = icon.replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, '');
  assert.ok(!sansNamespace.includes('http'), 'icon.svg carries no external http reference');
});

test('README.md carries the four mandated publish sections', () => {
  const readme = read('README.md');
  for (const heading of ['安装', '隐私', '授权', '已知限制']) {
    assert.ok(
      readme.includes(`## ${heading}`),
      `README.md has a "## ${heading}" section`,
    );
  }
});

test('README.md describes v2: interruptible preview, min break interval, contraindications', () => {
  const readme = read('README.md');
  for (const phrase of ['10 秒', '30 分钟', '禁忌']) {
    assert.ok(readme.includes(phrase), `README.md mentions 「${phrase}」`);
  }
  // the v2 contract in the reader's words: evidence, assets, privacy path
  for (const phrase of ['vibefit', '循证', '经验性', '次', 'GIF', 'DSH_HOME']) {
    assert.ok(readme.includes(phrase), `README.md mentions 「${phrase}」`);
  }
  assert.ok(!readme.includes('工位放松') && !readme.includes('五大久坐痛点'), 'README.md carries no v1 copy');
});

test('docs/DETAIL.md describes v2 like the README', () => {
  const detail = read('docs/DETAIL.md');
  for (const phrase of ['vibefit', '10 秒', '30 分钟', '禁忌']) {
    assert.ok(detail.includes(phrase), `docs/DETAIL.md mentions 「${phrase}」`);
  }
  assert.ok(!detail.includes('工位放松') && !detail.includes('五大久坐痛点'), 'docs/DETAIL.md carries no v1 copy');
});

test('package.json files whitelist covers every new publish artifact', () => {
  const pkg = JSON.parse(read('package.json'));
  const files = Array.isArray(pkg.files) ? pkg.files : [];
  // Directory entries cover their contents: locale → locale/*.json, docs → docs/DETAIL.md,
  // assets/visuals → the SVGs served by GET /vibefit-assets/visual/<name>.svg.
  for (const entry of ['locale', 'icon.svg', 'docs', 'README.md', 'assets/audio', 'assets/visuals']) {
    assert.ok(files.includes(entry), `files includes "${entry}"`);
  }
  for (const artifact of [
    'locale/en.json',
    'locale/zh.json',
    'icon.svg',
    'docs/DETAIL.md',
    'README.md',
    'assets/visuals/chin_tuck.svg',
    'assets/visuals/scapula_squeeze.svg',
  ]) {
    assert.ok(exists(artifact), `publish artifact exists: ${artifact}`);
  }
});