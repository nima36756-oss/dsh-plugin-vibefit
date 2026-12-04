// Host-side GIF whitelist proxy logic. The upstream exercise-GIF repo is
// unlicensed, so GIF bytes may never ship inside this npm package: they are
// resolved at runtime through a public CDN whitelist, filtered by the
// desk-safety whitelist, downloaded through an injected `fetchImpl`, capped
// per file, cached atomically on the host disk, and trimmed oldest-first by
// mtime. No real network happens in this module — every request goes through
// `fetchImpl`, which only needs the minimal Response face
// `{ok, status, json(), arrayBuffer()}`.
//
// GIF route keys (ruling R15): the `visual.gif` basename of each exercise
// whose `visual.type === 'gif'` (shoulder_1, waist_1, ...), never the
// exercise id. The endpoints/exactMatch come from that exercise's `visual`;
// the CDN bases and the desk-safety blocklist come from the data file when it
// carries them and from the host fallbacks below when it does not (the v2
// data file carries neither).
//
// Like the rest of the host logic (Task 3/5), `now` is an injectable clock:
// a Date or epoch milliseconds. fetchGifCached stamps the cache file's mtime
// with it so LRU aging follows the injected clock instead of wall time.
// trimGifCache accepts `now` for the same signature parity; the LRU order
// itself comes from filesystem mtimes, per the task spec.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const GIF_MAX_BYTES = 8 * 1024 * 1024;
export const GIF_CACHE_CAP_BYTES = 20 * 1024 * 1024;

// Host fallbacks for the two whitelist arrays the v1 data file used to carry
// (the v2 file does not): the CDN bases of the upstream GIF index, and the
// desk-safety blocklist. resolveGifSpec prefers `data.jsdelivrBases` /
// `data.blockedWords` whenever the data file provides them again.
export const JSDELIVR_BASES = Object.freeze([
  'https://cdn.jsdelivr.net/gh/JahelCuadrado/ExerciseGymGifsDB@v1.1.0',
  'https://cdn.jsdelivr.net/gh/JahelCuadrado/ExerciseGymGifsDB@main',
]);

export const BLOCKED_WORDS = Object.freeze([
  'dumbbell',
  'barbell',
  'cable',
  'machine',
  'kettlebell',
  'band',
  'smith',
  'ez-bar',
  'ez barbell',
  'lever',
  'leverage',
  'ball',
  'bosu',
  'weighted',
  'assisted',
  'roller',
  'rope',
  'trx',
  'suspension',
  'towel',
  'partner',
  'plate',
  'lying',
  'lie on',
  'floor',
  'ground',
  'mat',
  'kneel',
  'all fours',
  'plank',
  'push-up',
  'push up',
  'bench',
  'incline',
  'decline',
  'hang',
  'jump',
  'hop',
  'burpee',
  'lunge',
  'squat',
  'sit-up',
  'crunch',
  'deadlift',
  'row',
  'pole',
  'rack',
]);

const toMs = (now) => {
  if (now instanceof Date) return now.getTime();
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  return Date.now();
};

/** Read and parse the exercise library shipped at data/exercises.json. */
export function readExercises(packageDir) {
  return JSON.parse(fs.readFileSync(path.join(packageDir, 'data', 'exercises.json'), 'utf8'));
}

// The exercises as a list. v2 ships `exercises` as an array; an id-keyed map
// (the v1 layout) iterates the same way, so neither shape surprises the host.
const exerciseList = (data) => Object.values(data?.exercises ?? {});

// A GIF route key doubles as a cache-file stem (`${key}.gif`), so only a
// plain lowercase basename qualifies: keys are case-sensitive, and a
// case-variant of a shipped key would share its cache file on a
// case-insensitive filesystem.
const GIF_KEY_RE = /^[a-z0-9][a-z0-9_-]*$/;

/** The GIF route key of a `visual.gif` path — its basename without `.gif` —
 * or null unless the path is a `.gif` with a plain basename. */
function gifKeyOf(gifPath) {
  if (typeof gifPath !== 'string') return null;
  const base = gifPath.split(/[\\/]/).pop();
  if (!base.endsWith('.gif')) return null;
  const key = base.slice(0, -'.gif'.length);
  return GIF_KEY_RE.test(key) ? key : null;
}

/** Exactly the GIF route keys (R15): the `visual.gif` basenames of the
 * exercises whose `visual.type === 'gif'`, in library order. */
export function listGifIds(data) {
  const keys = [];
  for (const ex of exerciseList(data)) {
    if (ex?.visual?.type !== 'gif') continue;
    const key = gifKeyOf(ex.visual.gif);
    if (key !== null) keys.push(key);
  }
  return keys;
}

/**
 * Resolve the fetch whitelist for one GIF route key: the owning gif
 * exercise's `visual.jsdelivrEndpoint` / `visual.exactMatch`, plus the
 * blocklist and CDN bases. A key that matches no gif exercise — every
 * exercise id included — and a gif visual without its CDN coordinates
 * resolve to null. The returned arrays are defensive copies: callers must
 * not mutate them.
 */
export function resolveGifSpec(id, data) {
  if (typeof id !== 'string' || id === '') return null;
  const owner = exerciseList(data).find(
    (ex) => ex?.visual?.type === 'gif' && gifKeyOf(ex.visual.gif) === id,
  );
  const { jsdelivrEndpoint, exactMatch } = owner?.visual ?? {};
  if (typeof jsdelivrEndpoint !== 'string' || jsdelivrEndpoint === '') return null;
  if (typeof exactMatch !== 'string' || exactMatch === '') return null;
  // The data file's list when it carries one, else the host fallback.
  const dataOrFallback = (list, fallback) => (Array.isArray(list) ? list : fallback);
  return {
    endpoints: [jsdelivrEndpoint],
    exactNames: [exactMatch],
    blockedWords: [...dataOrFallback(data?.blockedWords, BLOCKED_WORDS)],
    bases: [...dataOrFallback(data?.jsdelivrBases, JSDELIVR_BASES)],
  };
}

/**
 * Desk-safety filter ported from the scaffold's isStrictlyStandingDeskSafe:
 * equipment must be missing/empty or bodyweight (equivalently written), and
 * the name must not contain any blocked word. `blockedWords` is injected
 * (the data file's list when it carries one, else BLOCKED_WORDS).
 */
export function isDeskSafe(item, blockedWords = []) {
  if (!item) return false;
  const eq = String(item.equipment || '').toLowerCase().trim();
  if (eq && eq !== 'body weight' && eq !== 'bodyweight') return false;
  const nm = String(item.name || '').toLowerCase();
  return !blockedWords.some((w) => nm.includes(w));
}

async function fetchOverNetwork({ id, spec, cacheDir, fetchImpl, maxBytes, nowMs }) {
  const { bases, endpoints, exactNames, blockedWords } = spec;
  const nameOf = (it) => String(it?.name ?? '').toLowerCase();

  // bases × endpoints, base-major: every index endpoint of one base is tried
  // before moving to the next base. The brief's spec order is followed here
  // (the scaffold prototype iterated endpoints-outer).
  let sawNetworkError = false;
  let hit = null;
  outer: for (const base of bases) {
    for (const ep of endpoints) {
      const url = `${base}${ep}`;
      let res = null;
      try {
        res = await fetchImpl(url);
      } catch {
        sawNetworkError = true;
        res = null;
      }
      if (!res || !res.ok) continue;
      let list = [];
      try {
        const doc = await res.json();
        list = Array.isArray(doc) ? doc : doc?.exercises ?? doc?.data ?? [];
      } catch {
        // unparseable payload counts as a miss, not a network error
      }
      const safe = list.filter((it) => isDeskSafe(it, blockedWords));
      const matched =
        safe.find((it) => exactNames.includes(nameOf(it))) ||
        safe.find((it) => exactNames.some((nm) => nameOf(it).includes(nm)));
      if (matched) {
        hit = { base, matched };
        break outer;
      }
    }
  }
  if (!hit) return { ok: false, reason: sawNetworkError ? 'network' : 'not-found' };

  const gifUrl =
    hit.matched.gifUrl || `${hit.base}/${String(hit.matched.file || '').replace(/^\//, '')}`;
  let res = null;
  try {
    res = await fetchImpl(gifUrl);
  } catch {
    return { ok: false, reason: 'network' };
  }
  if (!res || !res.ok) return { ok: false, reason: 'network' };

  let buf;
  try {
    buf = await res.arrayBuffer();
  } catch {
    return { ok: false, reason: 'network' };
  }
  if (buf.byteLength > maxBytes) return { ok: false, reason: 'too-large' };

  // Atomic cache write: temp file in the same directory, then rename, so a
  // crash mid-write can never leave a truncated `<id>.gif` behind. The .tmp
  // suffix also keeps temp files invisible to trimGifCache's *.gif glob.
  const bytes = new Uint8Array(buf);
  await fsp.mkdir(cacheDir, { recursive: true });
  const target = path.join(cacheDir, `${id}.gif`);
  const tmp = path.join(cacheDir, `.${id}.gif.${randomUUID()}.tmp`);
  await fsp.writeFile(tmp, bytes);
  await fsp.rename(tmp, target);
  await fsp.utimes(target, nowMs / 1000, nowMs / 1000);
  return { ok: true, source: 'network', bytes };
}

/**
 * Return this id's GIF either from the disk cache or from the network.
 *
 * A cache hit returns immediately without touching fetchImpl. On a miss the
 * index lists are fetched in bases × endpoints order until a desk-safe item
 * matching an exactName is found; its GIF is downloaded, checked against
 * maxBytes, and written atomically to `${cacheDir}/${id}.gif`.
 *
 * `inflight` is a Map shared by the caller for one cache directory. While a
 * fetch runs it holds the promise; a successful result replaces the promise
 * (so callers that raced past the cache check settle on the same download
 * instead of fetching twice — at most one entry per gif exercise ever
 * occupies the map), while a
 * failed — or rejected — fetch is dropped so a later call retries instead of
 * inheriting a stale rejection.
 */
export async function fetchGifCached({
  id,
  spec,
  cacheDir,
  fetchImpl,
  inflight,
  now,
  maxBytes = GIF_MAX_BYTES,
}) {
  const gifPath = path.join(cacheDir, `${id}.gif`);
  try {
    const cached = await fsp.readFile(gifPath);
    return {
      ok: true,
      source: 'cache',
      bytes: new Uint8Array(cached.buffer, cached.byteOffset, cached.byteLength),
    };
  } catch (_e) {
    // cache miss — fall through to the network path
  }

  const pending = inflight ?? new Map();
  const prior = pending.get(id);
  if (prior !== undefined) return prior;

  const p = fetchOverNetwork({ id, spec, cacheDir, fetchImpl, maxBytes, nowMs: toMs(now) }).then(
    (result) => {
      if (result.ok) pending.set(id, result);
      else pending.delete(id);
      return result;
    },
    (err) => {
      // fs-layer failures (ENOSPC/EACCES/ENOTDIR ...) reject the chain; drop
      // the entry so a later call retries instead of inheriting this rejection.
      pending.delete(id);
      throw err;
    },
  );
  pending.set(id, p);
  return p;
}

/**
 * Trim the GIF cache down to capBytes, deleting oldest-first by filesystem
 * mtime (ties break by name) until the total size of the remaining *.gif
 * files is at or under the cap. Non-gif files and directories are never
 * touched. `now` is accepted for parity with the injected-clock host API;
 * the LRU order comes from mtimes per the task spec. Returns the total
 * bytes remaining after trimming (0 when the cache directory is absent).
 */
export async function trimGifCache(cacheDir, capBytes = GIF_CACHE_CAP_BYTES, _now) {
  let names;
  try {
    names = await fsp.readdir(cacheDir);
  } catch (e) {
    if (e?.code === 'ENOENT') return 0;
    throw e;
  }
  const entries = [];
  for (const name of names) {
    if (!name.endsWith('.gif')) continue;
    const full = path.join(cacheDir, name);
    let st;
    try {
      st = await fsp.stat(full);
    } catch {
      continue; // unreadable entries are skipped, never deleted
    }
    if (!st.isFile()) continue;
    entries.push({ name, size: st.size, mtimeMs: st.mtimeMs });
  }
  entries.sort(
    (a, b) => a.mtimeMs - b.mtimeMs || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  );
  let total = entries.reduce((sum, e) => sum + e.size, 0);
  for (const entry of entries) {
    if (total <= capBytes) break;
    await fsp.unlink(path.join(cacheDir, entry.name));
    total -= entry.size;
  }
  return total;
}
