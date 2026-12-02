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

// --- /vibefit-assets resource: audio / data / gif ---

test('audio-waist-1-200', async (t) => {
  const { resource } = await makeResource(t, 'a200');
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
  const fixture = await fsp.readFile(path.join(packageDir, 'assets', 'audio', 'waist_1.mp3'));
  const res = await resource(req('/vibefit-assets/audio/waist_1.mp3', { method: 'HEAD' }));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'audio/mpeg');
  assert.equal(res.headers.get('content-length'), String(fixture.byteLength));
  assert.equal((await res.arrayBuffer()).byteLength, 0, 'HEAD carries headers, no body');
});

test('resource-method-post-405', async (t) => {
  const { resource } = await makeResource(t, 'r405');
  const res = await resource(
    req('/vibefit-assets/audio/waist_1.mp3', { method: 'POST', body: 'x' }),
  );
  assert.equal(res.status, 405);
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
  assert.equal(calls.length, 0);
});

// --- /api/vibefit/state connection.fetch handler ---

test('state-get-default', async (t) => {
  const { handler } = await makeStateHandler(t, 'sget');
  const res = await handler(req(STATE_URL));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/json');
  assert.deepEqual(await res.json(), { dayKey: DAY, completedDomains: [], isMuted: true });
});

test('state-put-then-get-roundtrip', async (t) => {
  const { handler, dir, statePath } = await makeStateHandler(t, 'srt');
  const putRes = await handler(
    req(STATE_URL, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ isMuted: false, completedDomains: ['waist'] }),
    }),
  );
  assert.equal(putRes.status, 204);

  const getRes = await handler(req(STATE_URL));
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
  const { handler, dir } = await makeStateHandler(t, 'sover');
  const body = JSON.stringify({ completedDomains: new Array(3000).fill('shoulder') });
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
      body: JSON.stringify({ completedDomains: ['waist', 'waist', 7] }),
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
