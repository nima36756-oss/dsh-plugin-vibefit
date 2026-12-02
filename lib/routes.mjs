// Host route layer for VibeFit: one /vibefit-assets prefix resource that
// serves audio files, the exercise-data JSON, the daily state record
// (GET/HEAD/PUT), and the whitelisted GIF proxy. All request routing happens
// here; the pure logic lives in state.mjs and gifs.mjs.
//
// `now` and `fetchImpl` are injectable: tests pass a fixed clock and a fake
// fetch face, production defaults to the wall clock and the global fetch
// (node >= 18). A resource-level catch turns anything unexpected into a bare
// 500 so stack traces never reach response bodies.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { applyPutState, EMPTY_RECORD, sanitizeAudioName, stateForToday } from './state.mjs';
import {
  fetchGifCached,
  GIF_CACHE_CAP_BYTES,
  readExercises,
  resolveGifSpec,
  trimGifCache,
} from './gifs.mjs';

/** R4: the route layer caps the RAW put-body read here; the 16KiB serialized
 * state limit is enforced inside applyPutState. */
const RAW_BODY_BYTES_MAX = 64 * 1024;

const PREFIX = '/vibefit-assets';
const METHODS = ['GET', 'HEAD', 'PUT'];
const GET_HEAD = ['GET', 'HEAD'];

const text = (status, body) =>
  new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });

// A fresh default record per call: EMPTY_RECORD is frozen and shared, so
// callers must never receive it by reference.
const freshEmptyRecord = () => ({
  ...EMPTY_RECORD,
  completedDomains: [...EMPTY_RECORD.completedDomains],
});

/** Read and parse the state file, returning a fresh default record when it is
 * absent, empty, or unparseable; fs errors unexpected for a state read
 * (EACCES, ENOTDIR, ...) propagate to the route layer's 500 handler. */
export async function readStateFile(statePath) {
  let raw;
  try {
    raw = await fsp.readFile(statePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return freshEmptyRecord();
    throw error;
  }
  if (raw.trim() === '') return freshEmptyRecord();
  try {
    return JSON.parse(raw);
  } catch {
    return freshEmptyRecord();
  }
}

/** Atomically persist `record`: temp file in the same directory + rename, so
 * a crash mid-write can never leave a truncated state.json behind. */
export async function writeStateFile(statePath, record) {
  const dir = path.dirname(statePath);
  await fsp.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(statePath)}.${randomUUID()}.tmp`);
  await fsp.writeFile(tmp, JSON.stringify(record), 'utf8');
  await fsp.rename(tmp, statePath);
}

/** Open an audio asset as a web stream plus its size, or null when the file
 * does not exist. `name` must already have passed sanitizeAudioName. */
export async function readAudio(packageDir, name) {
  const file = path.join(packageDir, 'assets', 'audio', name);
  let st;
  try {
    st = await fsp.stat(file);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  if (!st.isFile()) return null;
  return { stream: Readable.toWeb(fs.createReadStream(file)), size: st.size };
}

/** Read a request body up to `cap` bytes; returns {over:true} past the cap
 * (the stream is cancelled) or {over:false, text}. */
async function readBodyCapped(body, cap = RAW_BODY_BYTES_MAX) {
  if (body == null) return { over: false, text: '' };
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  let over = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > cap) {
        over = true;
        break;
      }
      chunks.push(value);
    }
  } finally {
    if (over) {
      try {
        await reader.cancel();
      } catch {
        // best-effort: the cap has already been hit
      }
    }
  }
  if (over) return { over: true };
  return { over: false, text: Buffer.concat(chunks).toString('utf8') };
}

/**
 * Build the /vibefit-assets resource: `(request) => Promise<Response>`.
 *
 * Route contract (prefix stripped, segments split on `/`):
 * - GET/HEAD audio/<name>.mp3 — sanitized basename, streamed with
 *   audio/mpeg + Content-Length; sanitizer-null or missing file → 404
 * - GET/HEAD data/exercises.json — the shipped data file → application/json
 * - GET/HEAD state — stateForToday(record, now) → 200 JSON
 * - PUT state — raw body capped at 64KiB (413), JSON parse (400),
 *   applyPutState (`too-large` → 413, `invalid` → 400), atomic write → 204
 * - GET/HEAD gif/<id>.gif — resolveGifSpec + fetchGifCached → image/gif;
 *   unknown id or failed fetch → 404; after a network fetch the cache is
 *   trimmed once, best-effort
 * - any other method → 405; any other path → 404; anything unexpected → 500
 *
 * `inflight` is created once per resource (held for one host session) and
 * only ever receives ids that resolveGifSpec accepted (the 8 whitelisted
 * GIF ids), with maxBytes left at fetchGifCached's default.
 */
export function createRouteResource(options = {}) {
  const {
    packageDir,
    statePath,
    gifCacheDir,
    now,
    fetchImpl = fetch,
  } = options;

  const data = readExercises(packageDir);
  const inflight = new Map();

  // `now` is an injectable clock: a zero-arg function or a fixed Date/epoch
  // value; resolves to a Date per request so a default clock stays fresh.
  const nowDate = () => {
    const value = typeof now === 'function' ? now() : now;
    if (value == null) return new Date();
    return value instanceof Date ? value : new Date(value);
  };

  return async function resource(request) {
    try {
      const method = request.method.toUpperCase();
      if (!METHODS.includes(method)) return text(405, 'Method Not Allowed');

      const pathname = new URL(request.url).pathname;
      if (pathname !== PREFIX && !pathname.startsWith(`${PREFIX}/`)) {
        return text(404, 'Not Found');
      }
      const rel = pathname.slice(PREFIX.length).replace(/^\//, '');
      const segments = rel === '' ? [] : rel.split('/');
      const [first, second] = segments;
      const head = method === 'HEAD';

      const routeKind =
        first === 'audio' && segments.length === 2
          ? 'audio'
          : first === 'data' && segments.length === 2
            ? 'data'
            : first === 'state' && segments.length === 1
              ? 'state'
              : first === 'gif' && segments.length === 2
                ? 'gif'
                : null;

      if (routeKind === null) return text(404, 'Not Found');
      if (!(routeKind === 'state' ? METHODS : GET_HEAD).includes(method)) {
        return text(405, 'Method Not Allowed');
      }

      if (routeKind === 'audio') {
        const name = sanitizeAudioName(second);
        if (!name) return text(404, 'Not Found');
        const audio = await readAudio(packageDir, name);
        if (!audio) return text(404, 'Not Found');
        return new Response(head ? null : audio.stream, {
          status: 200,
          headers: {
            'content-type': 'audio/mpeg',
            'content-length': String(audio.size),
          },
        });
      }

      if (routeKind === 'data') {
        if (second !== 'exercises.json') return text(404, 'Not Found');
        let buf;
        try {
          buf = await fsp.readFile(path.join(packageDir, 'data', 'exercises.json'));
        } catch (error) {
          if (error?.code === 'ENOENT') return text(404, 'Not Found');
          throw error;
        }
        return new Response(head ? null : buf, {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'content-length': String(buf.byteLength),
          },
        });
      }

      if (routeKind === 'state') {
        const record = await readStateFile(statePath);
        if (head || method === 'GET') {
          const view = stateForToday(record, nowDate());
          return new Response(head ? null : JSON.stringify(view), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        const read = await readBodyCapped(request.body);
        if (read.over) return text(413, 'Payload Too Large');
        let body;
        try {
          body = JSON.parse(read.text);
        } catch {
          return text(400, 'Bad Request');
        }
        const applied = applyPutState(record, body, nowDate());
        if (!applied.ok) {
          return applied.code === 'too-large' ? text(413, 'Payload Too Large') : text(400, 'Bad Request');
        }
        await writeStateFile(statePath, applied.record);
        return new Response(null, { status: 204 });
      }

      // routeKind === 'gif'
      const fileName = second;
      if (!fileName.endsWith('.gif')) return text(404, 'Not Found');
      const id = fileName.slice(0, -'.gif'.length);
      const spec = resolveGifSpec(id, data);
      if (!spec) return text(404, 'Not Found');
      const result = await fetchGifCached({
        id,
        spec,
        cacheDir: gifCacheDir,
        fetchImpl,
        inflight,
        now: nowDate(),
      });
      if (!result.ok) return text(404, 'Not Found');
      if (result.source === 'network') {
        try {
          await trimGifCache(gifCacheDir, GIF_CACHE_CAP_BYTES, nowDate());
        } catch {
          // cache hygiene is best-effort: never fail the response over it
        }
      }
      // result.bytes is shared (inflight + cache read); copy before serving.
      const bytes = result.bytes.slice();
      return new Response(head ? null : bytes, {
        status: 200,
        headers: {
          'content-type': 'image/gif',
          'content-length': String(bytes.byteLength),
        },
      });
    } catch {
      return text(500, 'Internal Server Error');
    }
  };
}