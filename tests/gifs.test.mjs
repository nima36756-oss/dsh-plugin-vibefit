import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as gifs from '../lib/gifs.mjs';

const packageDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const data = gifs.readExercises(packageDir);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function mkTmp(t, label) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), `vibefit-gifs-${label}-`));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  return dir;
}

const GIF_BYTES = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x00, 0x01, 0x02, 0x03]);

// Minimal fetchImpl response face: {ok, status, json(), arrayBuffer()} —
// exactly what Node's fetch Response provides and all the fake needs.
const okJson = (payload) => ({
  ok: true,
  status: 200,
  json: async () => payload,
  arrayBuffer: async () => new ArrayBuffer(0),
});

const okGif = (bytes) => {
  const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  return {
    ok: true,
    status: 200,
    json: async () => {
      throw new Error('gif payload has no json');
    },
    arrayBuffer: async () => ab,
  };
};

const notFound = () => ({
  ok: false,
  status: 404,
  json: async () => null,
  arrayBuffer: async () => new ArrayBuffer(0),
});

function fakeFetch(handler) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    return handler(url);
  };
  return { fetchImpl, calls };
}

const listDir = async (dir) => {
  try {
    return (await fsp.readdir(dir)).sort();
  } catch (_e) {
    return [];
  }
};

test('read-exercises-parses-data-file', () => {
  const lib = gifs.readExercises(packageDir);
  assert.equal(lib.schemaVersion, '2.0.0');
  assert.equal(lib.policy.waitGateSeconds, 8);
  assert.equal(lib.policy.inputIdleSeconds, 3.5);
  assert.ok(Array.isArray(lib.exercises));
  assert.equal(lib.exercises.length, 11);
  // v2 data carries no jsdelivrBases/blockedWords: the host keeps v1's
  // whitelist constants (BLOCKED_WORDS / JSDELIVR_BASES) until the data file
  // owns them again; resolveGifSpec prefers the data whenever it provides them.
  assert.equal(lib.jsdelivrBases, undefined);
  assert.equal(lib.blockedWords, undefined);
  assert.ok(Array.isArray(gifs.JSDELIVR_BASES) && gifs.JSDELIVR_BASES.length > 0);
  for (const base of gifs.JSDELIVR_BASES) {
    assert.ok(base.startsWith('https://cdn.jsdelivr.net/'), `cdn base "${base}"`);
  }
  assert.ok(Array.isArray(gifs.BLOCKED_WORDS) && gifs.BLOCKED_WORDS.length > 30);
});

// R15: GIF route keys are the `visual.gif` basenames of the gif-type
// exercises — never their exercise ids.
const GIF_KEYS = ['shoulder_1', 'waist_1', 'shoulder_2', 'finger_1', 'leg_1'];

test('gif-ids-are-the-5-gif-basenames', () => {
  const ids = gifs.listGifIds(data);
  assert.deepEqual(ids, GIF_KEYS);
  assert.equal(new Set(ids).size, 5, 'no duplicates');
  for (const id of GIF_KEYS) {
    const owner = data.exercises.find((ex) => ex.visual?.gif === `assets/gifs/${id}.gif`);
    assert.ok(owner, `${id} is the visual.gif basename of a gif exercise`);
    assert.ok(!ids.includes(owner.id), `${owner.id} (exercise id) is not a route key`);
  }
  assert.ok(!ids.includes('gaze_blink') && !ids.includes('chin_tuck'), 'non-gif exercises excluded');
});

test('blocked-id-null', () => {
  assert.equal(gifs.resolveGifSpec('eye_1', data), null, 'v1 id no longer a key');
  assert.equal(gifs.resolveGifSpec('neck_side_stretch', data), null, 'exercise id is not a key (R15)');
  assert.equal(gifs.resolveGifSpec('gaze_blink', data), null, 'non-gif exercise');
  assert.equal(gifs.resolveGifSpec('chin_tuck', data), null, 'svg exercise');
  assert.equal(gifs.resolveGifSpec('no_such_id', data), null);
});

test('resolve-gif-spec-carries-whitelist', () => {
  for (const id of gifs.listGifIds(data)) {
    const owner = data.exercises.find((ex) => ex.visual?.gif === `assets/gifs/${id}.gif`);
    const spec = gifs.resolveGifSpec(id, data);
    assert.ok(spec, `${id} resolves to a spec`);
    assert.deepEqual(spec.endpoints, [owner.visual.jsdelivrEndpoint]);
    assert.deepEqual(spec.exactNames, [owner.visual.exactMatch]);
    assert.deepEqual(spec.blockedWords, gifs.BLOCKED_WORDS);
    assert.deepEqual(spec.bases, gifs.JSDELIVR_BASES);
    assert.ok(spec.endpoints.length >= 1);
  }
});

test('resolve-gif-spec-prefers-data-owned-whitelists', () => {
  // When the data file carries jsdelivrBases/blockedWords, they win over the
  // host constants; the returned arrays are defensive copies.
  const data2 = {
    jsdelivrBases: ['https://cdn.example.org/db@x'],
    blockedWords: ['bench'],
    exercises: [
      { id: 'a', visual: { type: 'gif', gif: 'assets/gifs/a_1.gif', jsdelivrEndpoint: '/api/en/a.json', exactMatch: 'a stretch' } },
    ],
  };
  const spec = gifs.resolveGifSpec('a_1', data2);
  assert.deepEqual(spec, {
    endpoints: ['/api/en/a.json'],
    exactNames: ['a stretch'],
    blockedWords: ['bench'],
    bases: ['https://cdn.example.org/db@x'],
  });
  spec.blockedWords.push('mutated');
  spec.bases.push('mutated');
  assert.deepEqual(gifs.resolveGifSpec('a_1', data2).blockedWords, ['bench']);
  assert.deepEqual(gifs.resolveGifSpec('a_1', data2).bases, ['https://cdn.example.org/db@x']);
  // A gif visual without its CDN coordinates is not resolvable.
  assert.equal(
    gifs.resolveGifSpec('b_1', { exercises: [{ id: 'b', visual: { type: 'gif', gif: 'assets/gifs/b_1.gif' } }] }),
    null,
  );
  assert.deepEqual(
    gifs.listGifIds({ exercises: [{ id: 'b', visual: { type: 'gif', gif: 'assets/gifs/not-a-gif.png' } }] }),
    [],
    'a visual.gif that is not a .gif is not a route key',
  );
  // Keys are case-sensitive: on a case-insensitive filesystem Shoulder_1 and
  // shoulder_1 would share one cache file, so a case-variant basename is no key.
  assert.deepEqual(
    gifs.listGifIds({
      exercises: [
        { id: 'c', visual: { type: 'gif', gif: 'assets/gifs/Shoulder_1.gif', jsdelivrEndpoint: '/x', exactMatch: 'y' } },
      ],
    }),
    [],
    'a case-variant basename is not a route key',
  );
  assert.deepEqual(gifs.listGifIds(undefined), []);
  assert.equal(gifs.resolveGifSpec('shoulder_1', undefined), null);
});

test('is-desk-safe-accepts-bodyweight-only', () => {
  const blocked = gifs.BLOCKED_WORDS;
  assert.equal(gifs.isDeskSafe({ name: 'standing calf raise', equipment: 'body weight' }, blocked), true);
  assert.equal(gifs.isDeskSafe({ name: 'standing calf raise', equipment: 'Bodyweight' }, blocked), true);
  assert.equal(gifs.isDeskSafe({ name: 'standing calf raise', equipment: '' }, blocked), true);
  assert.equal(gifs.isDeskSafe({ name: 'standing calf raise' }, blocked), true);
  // equipment not on the bodyweight whitelist -> rejected
  assert.equal(gifs.isDeskSafe({ name: 'lat pushdown', equipment: 'Cable' }, blocked), false);
  assert.equal(gifs.isDeskSafe({ name: 'dumbbell fly', equipment: 'dumbbell' }, blocked), false);
  // bodyweight equipment but blocked word in the name -> rejected
  assert.equal(gifs.isDeskSafe({ name: 'incline bench press', equipment: 'body weight' }, blocked), false);
  assert.equal(gifs.isDeskSafe({ name: 'bench dips', equipment: 'bodyweight' }, blocked), false);
  assert.equal(gifs.isDeskSafe(null, blocked), false);
});

test('fetch-hit-cache', async (t) => {
  // `waist_1` is the visual.gif basename of `side_stretch` (R15): the cache
  // file, the route key and the inflight key all use the basename.
  const cacheDir = await mkTmp(t, 'hit');
  await fsp.writeFile(path.join(cacheDir, 'waist_1.gif'), GIF_BYTES);
  const { fetchImpl, calls } = fakeFetch(async () => {
    throw new Error('fetchImpl must not be called on a cache hit');
  });
  const spec = gifs.resolveGifSpec('waist_1', data);
  const result = await gifs.fetchGifCached({
    id: 'waist_1',
    spec,
    cacheDir,
    fetchImpl,
    inflight: new Map(),
    now: new Date(1700000000000),
  });
  assert.equal(result.ok, true);
  assert.equal(result.source, 'cache');
  assert.ok(result.bytes instanceof Uint8Array);
  assert.ok(Buffer.from(result.bytes).equals(Buffer.from(GIF_BYTES)));
  assert.equal(calls.length, 0, 'no network on a cache hit');
});

test('fetch-network-writes-cache-and-rereads', async (t) => {
  const cacheDir = await mkTmp(t, 'net');
  const spec = gifs.resolveGifSpec('waist_1', data);
  const gifUrl = `${spec.bases[0]}/gifs/waist_1.gif`;
  const { fetchImpl, calls } = fakeFetch(async (url) => {
    if (url === gifUrl) return okGif(GIF_BYTES);
    if (spec.bases.some((b) => url.startsWith(`${b}${spec.endpoints[0]}`))) {
      return okJson([{ name: spec.exactNames[0], equipment: 'body weight', gifUrl }]);
    }
    return notFound();
  });
  const now = new Date(1700000000123);
  const first = await gifs.fetchGifCached({
    id: 'waist_1',
    spec,
    cacheDir,
    fetchImpl,
    inflight: new Map(),
    now,
  });
  assert.equal(first.ok, true);
  assert.equal(first.source, 'network');
  assert.ok(Buffer.from(first.bytes).equals(Buffer.from(GIF_BYTES)));

  // Atomic write: exactly the cache file on disk, no temp residue.
  assert.deepEqual(await listDir(cacheDir), ['waist_1.gif']);
  const saved = await fsp.readFile(path.join(cacheDir, 'waist_1.gif'));
  assert.ok(saved.equals(Buffer.from(GIF_BYTES)), 'cache file matches fetched bytes');
  const st = await fsp.stat(path.join(cacheDir, 'waist_1.gif'));
  assert.ok(Math.abs(st.mtimeMs - now.getTime()) < 2, 'cache file mtime stamped with injected now');

  // Second call is a pure cache hit: no extra network requests at all.
  const second = await gifs.fetchGifCached({
    id: 'waist_1',
    spec,
    cacheDir,
    fetchImpl,
    inflight: new Map(),
    now,
  });
  assert.equal(second.ok, true);
  assert.equal(second.source, 'cache');
  assert.ok(Buffer.from(second.bytes).equals(Buffer.from(GIF_BYTES)));
  assert.equal(calls.length, 2, 'one index request + one gif request in total');
});

test('fetch-falls-back-across-bases', async (t) => {
  const cacheDir = await mkTmp(t, 'fb');
  const spec = {
    bases: ['https://cdn1.example.org/db', 'https://cdn2.example.org/db'],
    endpoints: ['/api/en/a.json', '/api/en/b.json'],
    exactNames: ['standing side stretch'],
    blockedWords: gifs.BLOCKED_WORDS,
  };
  const hitUrl = `${spec.bases[1]}/gifs/side.gif`;
  const { fetchImpl, calls } = fakeFetch(async (url) => {
    if (url === hitUrl) return okGif(GIF_BYTES);
    if (url.startsWith(`${spec.bases[0]}/`)) return notFound(); // base1 entirely down (404)
    if (url === `${spec.bases[1]}${spec.endpoints[0]}`) {
      // {exercises: [...]} envelope + substring name match against exactNames
      return okJson({
        exercises: [{ name: 'standing side stretch (wall supported)', equipment: 'Bodyweight', gifUrl: hitUrl }],
      });
    }
    return notFound();
  });
  const result = await gifs.fetchGifCached({
    id: 'side',
    spec,
    cacheDir,
    fetchImpl,
    inflight: new Map(),
    now: new Date(1700000000000),
  });
  assert.equal(result.ok, true);
  assert.equal(result.source, 'network');
  assert.deepEqual(
    calls,
    [
      `${spec.bases[0]}${spec.endpoints[0]}`,
      `${spec.bases[0]}${spec.endpoints[1]}`,
      `${spec.bases[1]}${spec.endpoints[0]}`,
      hitUrl,
    ],
    'bases-major order: every endpoint of base1 before base2, then the gif download',
  );
});

test('all-bases-fail', async (t) => {
  const spec = {
    bases: ['https://cdn1.example.org/db', 'https://cdn2.example.org/db'],
    endpoints: ['/api/en/x.json'],
    exactNames: ['any name'],
    blockedWords: gifs.BLOCKED_WORDS,
  };
  // Every probe is a clean 404 -> not-found.
  const dir404 = await mkTmp(t, 'nf404');
  const all404 = fakeFetch(async () => notFound());
  let result = await gifs.fetchGifCached({
    id: 'x',
    spec,
    cacheDir: dir404,
    fetchImpl: all404.fetchImpl,
    inflight: new Map(),
  });
  assert.deepEqual(result, { ok: false, reason: 'not-found' });
  assert.deepEqual(await listDir(dir404), [], 'nothing landed on disk');

  // Every fetch throws -> network.
  const dirNet = await mkTmp(t, 'nfnet');
  const crashing = fakeFetch(async () => {
    throw new Error('ECONNREFUSED');
  });
  result = await gifs.fetchGifCached({
    id: 'x',
    spec,
    cacheDir: dirNet,
    fetchImpl: crashing.fetchImpl,
    inflight: new Map(),
  });
  assert.deepEqual(result, { ok: false, reason: 'network' });

  // Mixed: base1 throws, base2 404s. A network error may have hidden a hit,
  // so it wins over not-found.
  const dirMixed = await mkTmp(t, 'nfmixed');
  const mixed = fakeFetch(async (url) => {
    if (url.startsWith(`${spec.bases[0]}/`)) throw new Error('timeout');
    return notFound();
  });
  result = await gifs.fetchGifCached({
    id: 'x',
    spec,
    cacheDir: dirMixed,
    fetchImpl: mixed.fetchImpl,
    inflight: new Map(),
  });
  assert.deepEqual(result, { ok: false, reason: 'network' });
  assert.deepEqual(await listDir(dirMixed), [], 'nothing landed on disk');
});

test('oversize-rejected', async (t) => {
  const cacheDir = await mkTmp(t, 'over');
  const spec = gifs.resolveGifSpec('leg_1', data);
  const huge = new Uint8Array(gifs.GIF_MAX_BYTES + 1);
  const gifUrl = `${spec.bases[0]}/gifs/leg_1.gif`;
  const { fetchImpl, calls } = fakeFetch(async (url) => {
    if (url === gifUrl) return okGif(huge);
    return okJson([{ name: spec.exactNames[0], equipment: 'body weight', gifUrl }]);
  });
  const result = await gifs.fetchGifCached({
    id: 'leg_1',
    spec,
    cacheDir,
    fetchImpl,
    inflight: new Map(),
  });
  assert.deepEqual(result, { ok: false, reason: 'too-large' });
  assert.equal(calls.filter((c) => c === gifUrl).length, 1, 'gif was downloaded before being rejected');
  assert.deepEqual(await listDir(cacheDir), [], 'oversize bytes never touch the disk');
});

test('inflight-dedup', async (t) => {
  const cacheDir = await mkTmp(t, 'dedup');
  const spec = gifs.resolveGifSpec('shoulder_1', data);
  const gifUrl = `${spec.bases[0]}/gifs/shoulder_1.gif`;
  const { fetchImpl, calls } = fakeFetch(async (url) => {
    await sleep(20); // widen the race window so both callers are in-flight together
    if (url === gifUrl) return okGif(GIF_BYTES);
    if (spec.bases.some((b) => url.startsWith(`${b}/`))) {
      return okJson([{ name: spec.exactNames[0], equipment: 'body weight', gifUrl }]);
    }
    return notFound();
  });
  const inflight = new Map();
  const [a, b] = await Promise.all([
    gifs.fetchGifCached({ id: 'shoulder_1', spec, cacheDir, fetchImpl, inflight }),
    gifs.fetchGifCached({ id: 'shoulder_1', spec, cacheDir, fetchImpl, inflight }),
  ]);
  assert.equal(a.ok, true);
  assert.equal(a.source, 'network');
  assert.equal(b.ok, true);
  assert.equal(b.source, 'network');
  assert.ok(Buffer.from(a.bytes).equals(Buffer.from(GIF_BYTES)));
  assert.ok(Buffer.from(b.bytes).equals(Buffer.from(GIF_BYTES)));
  assert.equal(calls.filter((c) => c === gifUrl).length, 1, 'exactly one gif download');
  assert.equal(calls.filter((c) => c !== gifUrl).length, 1, 'exactly one index download');
  assert.deepEqual(await listDir(cacheDir), ['shoulder_1.gif']);
});

test('inflight-rejection-cleans-up-and-next-call-retries', async (t) => {
  const baseDir = await mkTmp(t, 'retry');
  const blockerFile = path.join(baseDir, 'blocker');
  await fsp.writeFile(blockerFile, 'x');
  const badCacheDir = path.join(blockerFile, 'cache'); // parent is a regular file -> mkdir rejects (ENOTDIR)
  const goodCacheDir = path.join(baseDir, 'cache');

  const spec = gifs.resolveGifSpec('waist_1', data);
  const gifUrl = `${spec.bases[0]}/gifs/waist_1.gif`;
  const { fetchImpl, calls } = fakeFetch(async (url) => {
    if (url === gifUrl) return okGif(GIF_BYTES);
    if (spec.bases.some((b) => url.startsWith(`${b}/`))) {
      return okJson([{ name: spec.exactNames[0], equipment: 'body weight', gifUrl }]);
    }
    return notFound();
  });
  const inflight = new Map();
  const opts = { id: 'waist_1', spec, fetchImpl, inflight, now: new Date(1700000000000) };

  // First attempt: the network round-trip succeeds but the cache write fails
  // at the fs layer, so the promise rejects.
  await assert.rejects(
    Promise.resolve(gifs.fetchGifCached({ ...opts, cacheDir: badCacheDir })),
    { code: 'ENOTDIR' },
  );
  const indexBefore = calls.filter((c) => c !== gifUrl).length;
  const gifBefore = calls.filter((c) => c === gifUrl).length;
  assert.equal(indexBefore, 1);
  assert.equal(gifBefore, 1);

  // Second attempt with a writable cacheDir and the SAME inflight Map must
  // retry for real: fetchImpl is invoked again and the fetch succeeds.
  const second = await gifs.fetchGifCached({ ...opts, cacheDir: goodCacheDir });
  assert.equal(second.ok, true);
  assert.equal(second.source, 'network');
  assert.ok(Buffer.from(second.bytes).equals(Buffer.from(GIF_BYTES)));
  assert.equal(calls.filter((c) => c !== gifUrl).length, indexBefore + 1, 'index refetched after rejection');
  assert.equal(calls.filter((c) => c === gifUrl).length, gifBefore + 1, 'gif refetched after rejection');
  assert.deepEqual(await listDir(goodCacheDir), ['waist_1.gif']);
});

test('trim-removes-oldest-until-under-cap', async (t) => {
  const dir = await mkTmp(t, 'trim');
  const write = async (name, size, ageMs) => {
    const p = path.join(dir, name);
    await fsp.writeFile(p, Buffer.alloc(size, 0x61));
    await fsp.utimes(p, ageMs / 1000, ageMs / 1000);
    return p;
  };
  const cap = 10;
  await write('old.gif', 6, 1000);
  await write('mid.gif', 5, 2000);
  await write('new.gif', 4, 3000);
  await write('readme.txt', 999, 3000); // not a cache file — must be ignored and never deleted
  // 6+5+4 = 15 > cap: the oldest file (old.gif, 6 bytes) goes, leaving 9 <= cap.
  const remaining = await gifs.trimGifCache(dir, cap, new Date(9000));
  assert.equal(remaining, 9);
  assert.deepEqual(await listDir(dir), ['mid.gif', 'new.gif', 'readme.txt']);
  assert.equal(await gifs.trimGifCache(dir, cap, new Date(9000)), 9, 'trim is idempotent');
});
