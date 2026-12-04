import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as gifs from '../lib/gifs.mjs';
import { createRouteResource, createStateFetchHandler } from '../lib/routes.mjs';

const packageDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = (pathname, options) => new Request(`http://127.0.0.1${pathname}`, options);
const STATE_URL = '/api/vibefit/state';
const DAY = '2026-12-03';
const NOW = new Date(2026, 11, 3, 10, 0, 0);

const GIF_BYTES = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x00, 0x01, 0x02, 0x03]);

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

const fakeFetch = (handler) => {
  const calls = [];
  return {
    fetchImpl: async (u) => {
      calls.push(u);
      return handler(u);
    },
    calls,
  };
};

const listDir = async (dir) => {
  try {
    return (await fsp.readdir(dir)).sort();
  } catch {
    return [];
  }
};

async function tmpDir(t, label) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), `vibefit-routes-${label}-`));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function makeResource(t, label, options = {}) {
  const dir = await tmpDir(t, `res-${label}`);
  const gifCacheDir = path.join(dir, 'gif-cache');
  const resource = createRouteResource({
    packageDir,
    gifCacheDir,
    now: options.now ?? NOW,
    fetchImpl:
      options.fetchImpl ??
      (async () => {
        throw new Error('fetchImpl must not be called');
      }),
  });
  return { resource, dir, gifCacheDir };
}

async function makeStateHandler(t, label, options = {}) {
  const dir = await tmpDir(t, `state-${label}`);
  const statePath = options.statePath ?? path.join(dir, 'state.json');
  const handler = createStateFetchHandler({ statePath, now: options.now ?? NOW });
  return { handler, dir, statePath };
}

// A throwaway package directory with a hand-rolled data file and asset set,
// for tests that need the whitelist and the disk to disagree.
async function makePackage(t, label, { data, audio = {}, visuals = {} }) {
  const dir = await tmpDir(t, `pkg-${label}`);
  await fsp.mkdir(path.join(dir, 'data'), { recursive: true });
  await fsp.mkdir(path.join(dir, 'assets', 'audio'), { recursive: true });
  await fsp.mkdir(path.join(dir, 'assets', 'visuals'), { recursive: true });
  await fsp.writeFile(path.join(dir, 'data', 'exercises.json'), JSON.stringify(data));
  for (const [name, body] of Object.entries(audio)) {
    await fsp.writeFile(path.join(dir, 'assets', 'audio', name), body);
  }
  for (const [name, body] of Object.entries(visuals)) {
    await fsp.writeFile(path.join(dir, 'assets', 'visuals', name), body);
  }
  const gifCacheDir = path.join(dir, 'gif-cache');
  const resource = createRouteResource({
    packageDir: dir,
    gifCacheDir,
    now: NOW,
    fetchImpl: async () => {
      throw new Error('fetchImpl must not be called');
    },
  });
  return { resource, dir, gifCacheDir };
}

const readShippedData = async () =>
  JSON.parse(await fsp.readFile(path.join(packageDir, 'data', 'exercises.json'), 'utf8'));

// --- /vibefit-assets resource: audio / data / visual / gif ---

test('audio-track-200', async (t) => {
  const { resource } = await makeResource(t, 'a200');
  const fixture = await fsp.readFile(path.join(packageDir, 'assets', 'audio', 'neck_side_stretch.mp3'));
  const res = await resource(req('/vibefit-assets/audio/neck_side_stretch.mp3'));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'audio/mpeg');
  assert.equal(res.headers.get('content-length'), String(fixture.byteLength));
  assert.ok(Buffer.from(await res.arrayBuffer()).equals(fixture));
});

test('audio-every-whitelisted-track-200', async (t) => {
  // The 15 shipped tracks (11 lessons + 2 count tracks + 2 shared tracks) are
  // all reachable through the route, byte-exact. The expected names are
  // derived from the data here, independently of the host's own derivation.
  const { resource } = await makeResource(t, 'aall');
  const data = await readShippedData();
  const names = new Set();
  for (const track of Object.values(data.commonAudio)) names.add(path.basename(track.file));
  for (const ex of data.exercises) {
    names.add(path.basename(ex.audioFile));
    if (ex.optionalCountAudioFile) names.add(path.basename(ex.optionalCountAudioFile));
  }
  assert.equal(names.size, 15);
  for (const name of ['common_preview.mp3', 'common_skip.mp3', 'chin_tuck_count.mp3', 'calf_raise_count.mp3']) {
    assert.ok(names.has(name), `${name} is whitelisted`);
  }
  for (const name of names) {
    const fixture = await fsp.readFile(path.join(packageDir, 'assets', 'audio', name));
    const res = await resource(req(`/vibefit-assets/audio/${name}`));
    assert.equal(res.status, 200, `${name} → 200`);
    assert.equal(res.headers.get('content-type'), 'audio/mpeg', `${name} content-type`);
    assert.equal(res.headers.get('content-length'), String(fixture.byteLength), `${name} content-length`);
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(fixture), `${name} bytes`);
  }
});

test('audio-whitelist-derived-from-data', async (t) => {
  const data = await readShippedData();
  // Two referenced tracks on disk, plus an orphan the data never mentions.
  const kept = { 'walk_break.mp3': 'ID3walk', 'common_skip.mp3': 'ID3skip' };
  const audio = { ...kept, 'orphan_track.mp3': 'ID3orphan' };
  const { resource } = await makePackage(t, 'awl', { data, audio });
  for (const [name, body] of Object.entries(kept)) {
    const res = await resource(req(`/vibefit-assets/audio/${name}`));
    assert.equal(res.status, 200, `${name} is referenced and shipped`);
    assert.equal(await res.text(), body);
  }
  // On disk but unreferenced: the data-derived whitelist, not the filesystem,
  // decides what is served.
  const orphan = await resource(req('/vibefit-assets/audio/orphan_track.mp3'));
  assert.equal(orphan.status, 404, 'an unreferenced file on disk is not served');
  // Referenced but missing on disk keeps the ENOENT → 404 policy.
  assert.equal((await resource(req('/vibefit-assets/audio/chin_tuck.mp3'))).status, 404);
  // v1 names left the data, so they left the whitelist.
  assert.equal((await resource(req('/vibefit-assets/audio/waist_1.mp3'))).status, 404);

  // Extending the data extends the whitelist with no code change: a new
  // lesson track and a new shared track (nested under audio/master/, like
  // the shipped common tracks) both become reachable.
  data.exercises.push({
    id: 'new_move',
    audioFile: 'assets/audio/new_track.mp3',
    optionalCountAudioFile: 'audio/master/new_track_count.mp3',
    visual: { type: 'breath_ring', gif: null, svg: null },
  });
  data.commonAudio.common_bell = { file: 'audio/master/common_bell.mp3', durationSec: 1, text: '叮' };
  const { resource: extended } = await makePackage(t, 'awl2', {
    data,
    audio: {
      ...audio,
      'new_track.mp3': 'ID3new',
      'new_track_count.mp3': 'ID3count',
      'common_bell.mp3': 'ID3bell',
    },
  });
  for (const name of ['new_track.mp3', 'new_track_count.mp3', 'common_bell.mp3']) {
    assert.equal((await extended(req(`/vibefit-assets/audio/${name}`))).status, 200, `${name} → 200`);
  }
});

test('audio-traversal-400', async (t) => {
  // The plan labels this case "-400" but pins the expectation at 404 (its own
  // description: `..%2F..%2Fetc` → 404); the controller ruling pins sanitizer-
  // null audio names to 404, which is what this asserts.
  const { resource } = await makeResource(t, 'a400');
  const res = await resource(req('/vibefit-assets/audio/..%2F..%2Fetc'));
  assert.equal(res.status, 404);
});

test('audio-unknown-404', async (t) => {
  const { resource } = await makeResource(t, 'a404');
  const res = await resource(req('/vibefit-assets/audio/shoulder_9.mp3'));
  assert.equal(res.status, 404);
});

test('data-200-json', async (t) => {
  const { resource } = await makeResource(t, 'd200');
  const res = await resource(req('/vibefit-assets/data/exercises.json'));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/json');
  const shipped = JSON.parse(
    await fsp.readFile(path.join(packageDir, 'data', 'exercises.json'), 'utf8'),
  );
  assert.deepEqual(await res.json(), shipped);
});

test('data-unknown-404', async (t) => {
  const { resource } = await makeResource(t, 'd404');
  const res = await resource(req('/vibefit-assets/data/other.json'));
  assert.equal(res.status, 404);
});

test('unknown-path-404', async (t) => {
  const { resource } = await makeResource(t, 'u404');
  const res = await resource(req('/vibefit-assets/nope'));
  assert.equal(res.status, 404);
});

test('method-head-200', async (t) => {
  const { resource } = await makeResource(t, 'mhead');
  const fixture = await fsp.readFile(path.join(packageDir, 'assets', 'audio', 'neck_side_stretch.mp3'));
  const res = await resource(req('/vibefit-assets/audio/neck_side_stretch.mp3', { method: 'HEAD' }));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'audio/mpeg');
  assert.equal(res.headers.get('content-length'), String(fixture.byteLength));
  assert.equal((await res.arrayBuffer()).byteLength, 0, 'HEAD carries headers, no body');
});

test('resource-method-post-405', async (t) => {
  const { resource } = await makeResource(t, 'r405');
  const res = await resource(
    req('/vibefit-assets/audio/neck_side_stretch.mp3', { method: 'POST', body: 'x' }),
  );
  assert.equal(res.status, 405);
});

test('visual-svg-200', async (t) => {
  const { resource } = await makeResource(t, 'v200');
  for (const name of ['chin_tuck.svg', 'scapula_squeeze.svg']) {
    const fixture = await fsp.readFile(path.join(packageDir, 'assets', 'visuals', name));
    const res = await resource(req(`/vibefit-assets/visual/${name}`));
    assert.equal(res.status, 200, `${name} → 200`);
    assert.equal(res.headers.get('content-type'), 'image/svg+xml', `${name} content-type`);
    assert.equal(res.headers.get('content-length'), String(fixture.byteLength), `${name} content-length`);
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(fixture), `${name} bytes`);
  }
});

test('visual-svg-head-200', async (t) => {
  const { resource } = await makeResource(t, 'vhead');
  const fixture = await fsp.readFile(path.join(packageDir, 'assets', 'visuals', 'chin_tuck.svg'));
  const res = await resource(req('/vibefit-assets/visual/chin_tuck.svg', { method: 'HEAD' }));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/svg+xml');
  assert.equal(res.headers.get('content-length'), String(fixture.byteLength));
  assert.equal((await res.arrayBuffer()).byteLength, 0, 'HEAD carries headers, no body');
});

test('visual-svg-unknown-404', async (t) => {
  const { resource } = await makeResource(t, 'v404');
  // Only chin_tuck|scapula_squeeze are whitelisted: other names, other
  // extensions, extra segments and traversal (encoded or plain) all miss.
  for (const rel of [
    'visual/other.svg',
    'visual/icon.svg',
    'visual/chin_tuck.png',
    'visual/chin_tuck',
    'visual/CHIN_TUCK.svg',
    'visual/chin_tuck.svg/extra',
    'visual/..%2F..%2Ficon.svg',
    'visual/../icon.svg',
    'visuals/chin_tuck.svg',
  ]) {
    const res = await resource(req(`/vibefit-assets/${rel}`));
    assert.equal(res.status, 404, `${rel} → 404`);
  }
});

test('visual-svg-post-405', async (t) => {
  const { resource } = await makeResource(t, 'v405');
  const res = await resource(
    req('/vibefit-assets/visual/chin_tuck.svg', { method: 'POST', body: 'x' }),
  );
  assert.equal(res.status, 405);
});

test('visual-svg-missing-on-disk-404', async (t) => {
  // Whitelisted by the data but absent from the package: the ENOENT → 404
  // policy of the audio route applies to visuals too.
  const { resource } = await makePackage(t, 'vmiss', { data: await readShippedData() });
  const res = await resource(req('/vibefit-assets/visual/chin_tuck.svg'));
  assert.equal(res.status, 404);
});

test('gif-200', async (t) => {
  // R15: `waist_1` is the visual.gif basename of `side_stretch` — the route
  // key, the cache file name and the inflight key all use that basename.
  const data = gifs.readExercises(packageDir);
  const spec = gifs.resolveGifSpec('waist_1', data);
  const gifUrl = `${spec.bases[0]}/gifs/waist_1.gif`;
  const { fetchImpl } = fakeFetch(async (u) => {
    if (u === gifUrl) return okGif(GIF_BYTES);
    if (spec.bases.some((b) => u.startsWith(`${b}/`))) {
      return okJson([{ name: spec.exactNames[0], equipment: 'body weight', gifUrl }]);
    }
    return notFound();
  });
  const { resource, gifCacheDir } = await makeResource(t, 'g200', { fetchImpl });
  const res = await resource(req('/vibefit-assets/gif/waist_1.gif'));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/gif');
  assert.ok(Buffer.from(await res.arrayBuffer()).equals(Buffer.from(GIF_BYTES)));
  const cached = await fsp.readFile(path.join(gifCacheDir, 'waist_1.gif'));
  assert.ok(cached.equals(Buffer.from(GIF_BYTES)), 'the proxy persists the fetched GIF');
  assert.deepEqual(await listDir(gifCacheDir), ['waist_1.gif'], 'no temp residue after the write');
});

test('gif-unknown-404', async (t) => {
  const { fetchImpl, calls } = fakeFetch(async () => {
    throw new Error('fetchImpl must not be called for an unknown id');
  });
  const { resource } = await makeResource(t, 'g404', { fetchImpl });
  const res = await resource(req('/vibefit-assets/gif/no_such_id.gif'));
  assert.equal(res.status, 404);
  // R15: an exercise id is not a GIF route key, even for a gif exercise.
  assert.equal((await resource(req('/vibefit-assets/gif/side_stretch.gif'))).status, 404);
  assert.equal((await resource(req('/vibefit-assets/gif/chin_tuck.gif'))).status, 404);
  assert.equal(calls.length, 0);
});

// --- /api/vibefit/state connection.fetch handler ---

// The daily view as GET answers it (v2 envelope: tier lists + break stamp).
const TIERS = (light = [], medium = [], heavy = []) => ({ light: [...light], medium: [...medium], heavy: [...heavy] });
const STATE_VIEW = (extra = {}) => ({
  dayKey: DAY,
  completedByTier: TIERS(),
  lastBreakEndAt: 0,
  isMuted: true,
  ...extra,
});

test('state-get-default', async (t) => {
  const { handler } = await makeStateHandler(t, 'sget');
  const res = await handler(req(STATE_URL));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/json');
  assert.deepEqual(await res.json(), STATE_VIEW());
});

test('state-get-tolerates-legacy-v1-state-file', async (t) => {
  // A v1 state.json left by the previous install still answers a v2 view:
  // its domains are ignored (nothing is mapped), the mute preference survives.
  const { handler, statePath } = await makeStateHandler(t, 'slegacy');
  await fsp.writeFile(
    statePath,
    JSON.stringify({ version: 1, dayKey: DAY, completedDomains: ['waist', 'leg'], isMuted: false }),
  );
  const res = await handler(req(STATE_URL));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), STATE_VIEW({ isMuted: false }));
});

test('state-put-then-get-roundtrip', async (t) => {
  const { handler, dir, statePath } = await makeStateHandler(t, 'srt');
  const stamp = NOW.getTime() - 12 * 60_000;
  // The tier lists are a completion log: walk_break twice today (R18 light
  // re-do) must survive the roundtrip verbatim.
  const log = TIERS(['walk_break', 'gaze_blink', 'walk_break'], ['chin_tuck'], []);
  const putRes = await handler(
    req(STATE_URL, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ isMuted: false, completedByTier: log, lastBreakEndAt: stamp }),
    }),
  );
  assert.equal(putRes.status, 204);

  const getRes = await handler(req(STATE_URL));
  assert.equal(getRes.status, 200);
  assert.deepEqual(await getRes.json(), { dayKey: DAY, completedByTier: log, lastBreakEndAt: stamp, isMuted: false });

  // The envelope was persisted atomically: exactly state.json, no temp residue.
  const saved = JSON.parse(await fsp.readFile(statePath, 'utf8'));
  assert.deepEqual(saved, { version: 2, dayKey: DAY, completedByTier: log, lastBreakEndAt: stamp, isMuted: false });
  assert.deepEqual(await listDir(dir), ['state.json']);
});

test('state-put-oversize-413', async (t) => {
  const { handler, dir } = await makeStateHandler(t, 'sover');
  const body = JSON.stringify({ completedByTier: TIERS(new Array(3000).fill('neck_side_stretch')) });
  const res = await handler(
    req(STATE_URL, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body,
    }),
  );
  assert.equal(res.status, 413);
  assert.deepEqual(await listDir(dir), [], 'an oversize PUT never touches the disk');
});

test('state-put-invalid-400', async (t) => {
  const { handler } = await makeStateHandler(t, 'sinv');
  const res = await handler(
    req(STATE_URL, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ completedByTier: TIERS(['walk_break', 7]) }),
    }),
  );
  assert.equal(res.status, 400);
});

test('state-put-bad-json-400', async (t) => {
  const { handler } = await makeStateHandler(t, 'sbad');
  const res = await handler(
    req(STATE_URL, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    }),
  );
  assert.equal(res.status, 400);
});

test('state-put-body-cap-413', async (t) => {
  // R4: the raw body read is capped at 64KiB independent of the 16KiB
  // serialized-state cap enforced inside applyPutState.
  const { handler } = await makeStateHandler(t, 'sraw');
  const body = JSON.stringify({ isMuted: false, pad: 'x'.repeat(65_536) });
  assert.ok(Buffer.byteLength(body) > 64 * 1024, 'fixture really exceeds the raw cap');
  const res = await handler(
    req(STATE_URL, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body,
    }),
  );
  assert.equal(res.status, 413);
});

test('method-post-405', async (t) => {
  // Registration limits the bridge to GET/PUT; the handler still answers 405
  // itself for any other method (defensive fallback).
  const { handler } = await makeStateHandler(t, 'm405');
  const res = await handler(req(STATE_URL, { method: 'POST', body: '{}' }));
  assert.equal(res.status, 405);
});

test('unexpected-error-500', async (t) => {
  // A state path whose parent is a regular file makes readStateFile throw at
  // the fs layer: the handler answers a bare 500 without leaking the error.
  const dir = await tmpDir(t, 'e500');
  const blocker = path.join(dir, 'blocker');
  await fsp.writeFile(blocker, 'x');
  const handler = createStateFetchHandler({
    statePath: path.join(blocker, 'state.json'),
    now: NOW,
  });
  const res = await handler(req(STATE_URL));
  assert.equal(res.status, 500);
  assert.equal(await res.text(), 'Internal Server Error');
});
