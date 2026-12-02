// Host-side GIF whitelist proxy logic. The upstream exercise-GIF repo is
// unlicensed, so GIF bytes may never ship inside this npm package: they are
// resolved at runtime through a public CDN whitelist (bases + endpoints from
// data/exercises.json), filtered by the desk-safety whitelist, downloaded
// through an injected `fetchImpl`, capped per file, cached atomically on the
// host disk, and trimmed oldest-first by mtime. No real network happens in
// this module — every request goes through `fetchImpl`, which only needs the
// minimal Response face `{ok, status, json(), arrayBuffer()}`.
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

const toMs = (now) => {
  if (now instanceof Date) return now.getTime();
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  return Date.now();
};

/** Read and parse the exercise library shipped at data/exercises.json. */
export function readExercises(packageDir) {
  return JSON.parse(fs.readFileSync(path.join(packageDir, 'data', 'exercises.json'), 'utf8'));
}

/** Exactly the ids of exercises that carry a GIF (gifId === id, i.e. the 8 non-eye moves). */
export function listGifIds(data) {
  return Object.values(data?.exercises ?? {})
    .filter((ex) => ex.gifId === ex.id)
    .map((ex) => ex.id);
}

/**
 * Resolve the fetch whitelist for one GIF exercise. Exercises without a GIF
 * (gifId === null, the two eye moves) and unknown ids resolve to null. The
 * returned arrays are defensive copies: callers must not mutate them.
 */
export function resolveGifSpec(id, data) {
  const ex = data?.exercises?.[id];
  if (!ex || ex.gifId === null) return null;
  return {
    endpoints: [...ex.endpoints],
    exactNames: [...ex.exactNames],
    blockedWords: [...data.blockedWords],
    bases: [...data.jsdelivrBases],
  };
}

/**
 * Desk-safety filter ported from the scaffold's isStrictlyStandingDeskSafe:
 * equipment must be missing/empty or bodyweight (equivalently written), and
 * the name must not contain any blocked word. `blockedWords` is injected
 * (data/exercises.json owns the authoritative list).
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
 * instead of fetching twice — at most 8 ids ever occupy the map), while a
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
