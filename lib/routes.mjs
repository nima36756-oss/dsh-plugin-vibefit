// Host route layer for VibeFit. Two carriers, one file:
//
// - createRouteResource: the /vibefit-assets prefix resource (webServer,
//   which only forwards GET/HEAD to resources) serving audio files, the
//   exercise-data JSON, the whitelisted SVG visuals, and the whitelisted GIF
//   proxy. The audio and SVG whitelists are derived from data/exercises.json
//   (listAudioNames / listVisualSvgs), never hardcoded.
// - createStateFetchHandler: the /api/vibefit/state handler registered on
//   ctx.connection.fetch (the authenticated /api bridge that carries request
//   bodies), serving the daily state record over GET/PUT.
//
// `now` and `fetchImpl` are injectable: tests pass a fixed clock and a fake
// fetch face, production defaults to the wall clock and the global fetch
// (node >= 18). Catch-all guards turn anything unexpected into a bare 500 so
// stack traces never reach response bodies.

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

/** R4: the raw PUT body read is capped here; the 16KiB serialized-state limit
 * is enforced inside applyPutState. */
const RAW_BODY_BYTES_MAX = 64 * 1024;

const PREFIX = '/vibefit-assets';
const RESOURCE_METHODS = ['GET', 'HEAD'];
// A visual route key is a plain `.svg` basename; anything else (dots, slashes,
// other extensions) is not a whitelist candidate in the first place.
const VISUAL_SVG_RE = /^[a-z0-9][a-z0-9_-]*\.svg$/;

const text = (status, body) =>
  new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });

/** Basename of an asset path in the data, whatever directory prefix it
 * carries (`assets/audio/x.mp3`, `audio/master/x.mp3`, ...). */
const basename = (file) => String(file).split(/[\\/]/).pop();

/**
 * The audio whitelist, derived from data/exercises.json: the basename of
 * every `commonAudio.*.file`, `exercises[].audioFile` and non-null
 * `exercises[].optionalCountAudioFile`, filtered through sanitizeAudioName
 * so a name the route could never address is dropped here rather than
 * whitelisted. Sorted, unique, and a fresh array per call.
 */
export function listAudioNames(data) {
  const names = new Set();
  const add = (file) => {
    if (typeof file !== 'string' || file === '') return;
    const name = sanitizeAudioName(basename(file));
    if (name) names.add(name);
  };
  for (const track of Object.values(data?.commonAudio ?? {})) add(track?.file);
  for (const ex of Object.values(data?.exercises ?? {})) {
    add(ex?.audioFile);
    add(ex?.optionalCountAudioFile);
  }
  return [...names].sort();
}

/**
 * The `visual/<name>.svg` whitelist, derived the same way from the
 * `visual.svg` basenames of the `svg_2frame` exercises — the shipped pair
 * chin_tuck.svg and scapula_squeeze.svg. Sorted, unique, fresh array.
 */
export function listVisualSvgs(data) {
  const names = new Set();
  for (const ex of Object.values(data?.exercises ?? {})) {
    if (ex?.visual?.type !== 'svg_2frame') continue;
    const name = basename(ex.visual.svg);
    if (VISUAL_SVG_RE.test(name)) names.add(name);
  }
  return [...names].sort();
}

// A fresh default record per call: EMPTY_RECORD is frozen and shared, so
// callers must never receive it by reference.
const freshEmptyRecord = () => ({
  ...EMPTY_RECORD,
  completedDomains: [...EMPTY_RECORD.completedDomains],
});

// `now` is an injectable clock: a zero-arg function or a fixed Date/epoch
// value; resolves to a Date per call so a default clock stays fresh.
const resolveClock = (now) => () => {
  const value = typeof now === 'function' ? now() : now;
  if (value == null) return new Date();
  return value instanceof Date ? value : new Date(value);
};

/** Read and parse the state file, returning a fresh default record when it is
 * absent, empty, or unparseable; fs errors unexpected for a state read
 * (EACCES, ENOTDIR, ...) propagate to the caller's 500 handler. */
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

/** Read a whitelisted SVG visual (a few KiB, so buffered rather than
 * streamed), or null when nothing regular exists at that path. `name` must
 * already have passed the visual whitelist; the same ENOENT → null policy as
 * readAudio applies, and other fs errors propagate to the 500 handler. */
async function readVisualSvg(packageDir, name) {
  const file = path.join(packageDir, 'assets', 'visuals', name);
  let st;
  try {
    st = await fsp.stat(file);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  if (!st.isFile()) return null;
  return fsp.readFile(file);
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
 * GET/HEAD only — the webServer carrier never forwards other methods to
 * resources, and the defunct PUT state branch moved to the /api bridge
 * (createStateFetchHandler, ruling R5).
 *
 * Route contract (prefix stripped, segments split on `/`):
 * - GET/HEAD audio/<name>.mp3 — a sanitized basename that is also in the
 *   data-derived whitelist (listAudioNames), streamed with audio/mpeg +
 *   Content-Length; sanitizer-null, unlisted, or missing file → 404
 * - GET/HEAD data/exercises.json — the shipped data file → application/json
 * - GET/HEAD visual/<name>.svg — a whitelisted SVG visual (listVisualSvgs:
 *   chin_tuck, scapula_squeeze) → image/svg+xml + Content-Length; unlisted
 *   or missing file → 404
 * - GET/HEAD gif/<name>.gif — the key is a visual.gif basename (R15):
 *   resolveGifSpec + fetchGifCached → image/gif; unknown key or failed
 *   fetch → 404; after a network fetch the cache is trimmed once, best-effort
 * - any other method → 405; any other path → 404; anything unexpected → 500
 *
 * `inflight` is created once per resource (held for one host session) and
 * only ever receives keys that resolveGifSpec accepted (one per gif
 * exercise), with maxBytes left at fetchGifCached's default.
 */
export function createRouteResource(options = {}) {
  const {
    packageDir,
    gifCacheDir,
    now,
    fetchImpl = fetch,
  } = options;

  const data = readExercises(packageDir);
  // Both whitelists are fixed for the lifetime of the resource: the data
  // file is read once, above, and served unchanged by the data route.
  const audioNames = new Set(listAudioNames(data));
  const visualNames = new Set(listVisualSvgs(data));
  const inflight = new Map();
  const nowDate = resolveClock(now);

  return async function resource(request) {
    try {
      const method = request.method.toUpperCase();
      if (!RESOURCE_METHODS.includes(method)) return text(405, 'Method Not Allowed');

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
            : first === 'visual' && segments.length === 2
              ? 'visual'
              : first === 'gif' && segments.length === 2
                ? 'gif'
                : null;

      if (routeKind === null) return text(404, 'Not Found');

      if (routeKind === 'audio') {
        const name = sanitizeAudioName(second);
        if (!name || !audioNames.has(name)) return text(404, 'Not Found');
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

      if (routeKind === 'visual') {
        if (!visualNames.has(second)) return text(404, 'Not Found');
        const buf = await readVisualSvg(packageDir, second);
        if (!buf) return text(404, 'Not Found');
        return new Response(head ? null : buf, {
          status: 200,
          headers: {
            'content-type': 'image/svg+xml',
            'content-length': String(buf.byteLength),
          },
        });
      }

      // routeKind === 'gif'
      const fileName = second;
      if (!fileName.endsWith('.gif')) return text(404, 'Not Found');
      const key = fileName.slice(0, -'.gif'.length);
      const spec = resolveGifSpec(key, data);
      if (!spec) return text(404, 'Not Found');
      const result = await fetchGifCached({
        id: key,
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

/**
 * Build the /api/vibefit/state handler for ctx.connection.fetch
 * (ruling R5): `(request) => Promise<Response>`. The /api bridge buffers the
 * body (`requestBody: 'buffered'`, carrier cap 300 MiB) and dispatches only
 * the registered GET/PUT methods; the bridge's exact-path match targets
 * `/api/vibefit/state`. Semantics mirror the defunct resource state branch:
 *
 * - GET — stateForToday(record, now) → 200 JSON
 * - PUT — raw body read capped at 64KiB → 413; JSON.parse failure → 400;
 *   applyPutState (`invalid` → 400, `too-large` → 413) → atomic
 *   writeStateFile → 204
 * - any other method → 405 (defensive: the bridge routes only owned methods)
 * - anything unexpected → 500 with a bare body
 *
 * `fetchImpl` is accepted for signature parity with createRouteResource; the
 * state carrier performs no network I/O and never uses it.
 */
export function createStateFetchHandler(options = {}) {
  const { statePath, now } = options;
  void options.fetchImpl;
  const nowDate = resolveClock(now);

  return async function stateHandler(request) {
    try {
      const method = request.method.toUpperCase();

      if (method === 'GET') {
        const record = await readStateFile(statePath);
        return new Response(JSON.stringify(stateForToday(record, nowDate())), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (method === 'PUT') {
        const record = await readStateFile(statePath);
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

      return text(405, 'Method Not Allowed');
    } catch {
      return text(500, 'Internal Server Error');
    }
  };
}
