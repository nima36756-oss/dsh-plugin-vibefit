import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as gifs from '../lib/gifs.mjs';
import { createRouteResource } from '../lib/routes.mjs';

const packageDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORIGIN = 'http://127.0.0.1';
const req = (pathname, options) => new Request(`${ORIGIN}${pathname}`, options);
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

async function makeRoute(t, label, options = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), `vibefit-routes-${label}-`));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const statePath = path.join(dir, 'state.json');
  const gifCacheDir = path.join(dir, 'gif-cache');
  const resource = createRouteResource({
    packageDir,
    statePath,
    gifCacheDir,
    now: options.now ?? NOW,
    fetchImpl:
      options.fetchImpl ??
      (async () => {
        throw new Error('fetchImpl must not be called');
      }),
  });
  return { resource, dir, statePath, gifCacheDir };
}

test('audio-waist-1-200', async (t) => {
  const { resource } = await makeRoute(t, 'a200');
  const fixture = await fsp.readFile(path.join(packageDir, 'assets', 'audio', 'waist_1.mp3'));
  const res = await resource(req('/vibefit-assets/audio/waist_1.mp3'));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'audio/mpeg');
  assert.equal(res.headers.get('content-length'), String(fixture.byteLength));
  assert.ok(Buffer.from(await res.arrayBuffer()).equals(fixture));
});

test('audio-traversal-400', async (t) => {
  // The plan labels this case "-400" but pins the expectation at 404 (its own
  // description: `..%2F..%2Fetc` → 404); the controller ruling pins sanitizer-
  // null audio names to 404, which is what this asserts.
  const { resource } = await makeRoute(t, 'a400');
  const res = await resource(req('/vibefit-assets/audio/..%2F..%2Fetc'));
  assert.equal(res.status, 404);
});

test('audio-unknown-404', async (t) => {
  const { resource } = await makeRoute(t, 'a404');
  const res = await resource(req('/vibefit-assets/audio/shoulder_9.mp3'));
  assert.equal(res.status, 404);
});

test('data-200-json', async (t) => {
  const { resource } = await makeRoute(t, 'd200');
  const res = await resource(req('/vibefit-assets/data/exercises.json'));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/json');
  const shipped = JSON.parse(
    await fsp.readFile(path.join(packageDir, 'data', 'exercises.json'), 'utf8'),
  );
  assert.deepEqual(await res.json(), shipped);
});

test('data-unknown-404', async (t) => {
  const { resource } = await makeRoute(t, 'd404');
  const res = await resource(req('/vibefit-assets/data/other.json'));
  assert.equal(res.status, 404);
});

test('state-get-default', async (t) => {
  const { resource } = await makeRoute(t, 'sget');
  const res = await resource(req('/vibefit-assets/state'));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/json');
  assert.deepEqual(await res.json(), { dayKey: DAY, completedDomains: [], isMuted: true });
});

test('state-put-then-get-roundtrip', async (t) => {
  const { resource, statePath, dir } = await makeRoute(t, 'srt');
  const putRes = await resource(
    req('/vibefit-assets/state', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ isMuted: false, completedDomains: ['waist'] }),
    }),
  );
  assert.equal(putRes.status, 204);

  const getRes = await resource(req('/vibefit-assets/state'));
  assert.equal(getRes.status, 200);
  assert.deepEqual(await getRes.json(), {
    dayKey: DAY,
    completedDomains: ['waist'],
    isMuted: false,
  });

  // The envelope was persisted atomically: exactly state.json, no temp residue.
  const saved = JSON.parse(await fsp.readFile(statePath, 'utf8'));
  assert.deepEqual(saved, {
    version: 1,
    dayKey: DAY,
    completedDomains: ['waist'],
    isMuted: false,
  });
  assert.deepEqual(await listDir(dir), ['state.json']);
});

test('state-put-oversize-413', async (t) => {
  const { resource, dir } = await makeRoute(t, 'sover');
  const body = JSON.stringify({ completedDomains: new Array(3000).fill('shoulder') });
  const res = await resource(
    req('/vibefit-assets/state', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body,
    }),
  );
  assert.equal(res.status, 413);
  assert.deepEqual(await listDir(dir), [], 'an oversize PUT never touches the disk');
});

test('state-put-invalid-400', async (t) => {
  const { resource } = await makeRoute(t, 'sinv');
  const res = await resource(
    req('/vibefit-assets/state', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ completedDomains: ['waist', 'waist', 7] }),
    }),
  );
  assert.equal(res.status, 400);
});

test('state-put-bad-json-400', async (t) => {
  const { resource } = await makeRoute(t, 'sbad');
  const res = await resource(
    req('/vibefit-assets/state', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    }),
  );
  assert.equal(res.status, 400);
});

test('state-put-raw-body-over-64kb-413', async (t) => {
  // R4: the route layer caps the RAW body read at 64KiB independent of the
  // 16KiB serialized-state cap enforced inside applyPutState.
  const { resource } = await makeRoute(t, 'sraw');
  const body = JSON.stringify({ isMuted: false, pad: 'x'.repeat(65_536) });
  assert.ok(Buffer.byteLength(body) > 64 * 1024, 'fixture really exceeds the raw cap');
  const res = await resource(
    req('/vibefit-assets/state', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body,
    }),
  );
  assert.equal(res.status, 413);
});

test('gif-200', async (t) => {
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
  const { resource, gifCacheDir } = await makeRoute(t, 'g200', { fetchImpl });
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
  const { resource } = await makeRoute(t, 'g404', { fetchImpl });
  const res = await resource(req('/vibefit-assets/gif/no_such_id.gif'));
  assert.equal(res.status, 404);
  assert.equal(calls.length, 0);
});

test('method-post-405', async (t) => {
  const { resource } = await makeRoute(t, 'm405');
  const res = await resource(
    req('/vibefit-assets/state', { method: 'POST', body: '{}' }),
  );
  assert.equal(res.status, 405);
});

test('method-head-200', async (t) => {
  const { resource } = await makeRoute(t, 'mhead');
  const fixture = await fsp.readFile(path.join(packageDir, 'assets', 'audio', 'waist_1.mp3'));
  const res = await resource(req('/vibefit-assets/audio/waist_1.mp3', { method: 'HEAD' }));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'audio/mpeg');
  assert.equal(res.headers.get('content-length'), String(fixture.byteLength));
  assert.equal((await res.arrayBuffer()).byteLength, 0, 'HEAD carries headers, no body');
});

test('unknown-path-404', async (t) => {
  const { resource } = await makeRoute(t, 'u404');
  const res = await resource(req('/vibefit-assets/nope'));
  assert.equal(res.status, 404);
});

test('unexpected-error-500', async (t) => {
  // A state path whose parent is a regular file makes readStateFile throw at
  // the fs layer: the route answers a bare 500 without leaking the error.
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vibefit-routes-e500-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const blocker = path.join(dir, 'blocker');
  await fsp.writeFile(blocker, 'x');
  const resource = createRouteResource({
    packageDir,
    statePath: path.join(blocker, 'state.json'),
    gifCacheDir: path.join(dir, 'gif-cache'),
    now: NOW,
  });
  const res = await resource(req('/vibefit-assets/state'));
  assert.equal(res.status, 500);
  assert.equal(await res.text(), 'Internal Server Error');
});