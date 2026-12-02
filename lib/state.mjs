// Pure host state logic for VibeFit: day-key semantics, a versioned state
// envelope, PUT validation with a byte cap, and audio filename sanitization.
// No file I/O lives here — the route layer (Task 5) reads and writes disk.

import os from 'node:os';
import path from 'node:path';

export const STATE_BYTES_MAX = 16384;
export const DOMAIN_IDS = Object.freeze(['waist', 'shoulder', 'finger', 'leg', 'eye']);
const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const AUDIO_NAME_RE = /^[a-z_0-9]+\.mp3$/;

export const EMPTY_RECORD = Object.freeze({
  version: 1,
  dayKey: '',
  completedDomains: Object.freeze([]),
  isMuted: true,
});

const pad2 = (n) => String(n).padStart(2, '0');

/** Paths for the plugin's persistent directory under `env.DSH_HOME` (or `~/.dsh`). */
export function resolveVibefitDir(env) {
  const base = env?.DSH_HOME || path.join(os.homedir(), '.dsh');
  const dir = path.join(base, 'vibefit');
  return {
    dir,
    statePath: path.join(dir, 'state.json'),
    gifCacheDir: path.join(dir, 'gif-cache'),
  };
}

/** Local calendar day of `date` as 'YYYY-MM-DD' (local timezone, "natural day"). */
export function normalizeDayKey(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** Validate a state envelope; returns [] when valid, one message per problem otherwise. */
export function validateStateRecord(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return ['state must be an object'];
  }
  const errors = [];
  if (value.version !== 1) errors.push('state.version must be 1');
  if (typeof value.dayKey !== 'string' || (value.dayKey !== '' && !DAY_KEY_RE.test(value.dayKey))) {
    errors.push("state.dayKey must be 'YYYY-MM-DD' or empty");
  }
  if (
    !Array.isArray(value.completedDomains) ||
    !value.completedDomains.every((id) => typeof id === 'string' && DOMAIN_IDS.includes(id))
  ) {
    errors.push('state.completedDomains must be an array of valid domain ids');
  }
  if (typeof value.isMuted !== 'boolean') errors.push('state.isMuted must be a boolean');
  return errors;
}

/** Effective daily view of `record`: resets progress when its dayKey is not today. */
export function stateForToday(record, now) {
  const dayKey = normalizeDayKey(now);
  const sameDay = record.dayKey === dayKey;
  return {
    dayKey,
    completedDomains:
      sameDay && Array.isArray(record.completedDomains) ? [...record.completedDomains] : [],
    isMuted: record.isMuted === false ? false : true,
  };
}

/**
 * Apply a PUT body onto `record`. Only the whitelisted fields take effect;
 * when the body carries no dayKey, today (from injected `now`) is stamped so
 * a fresh record is always stored under a current day. The serialized
 * candidate must stay within STATE_BYTES_MAX.
 */
export function applyPutState(record, body, now) {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { ok: false, code: 'invalid', errors: ['body must be an object'] };
  }
  const candidate = {
    version: record.version,
    dayKey: 'dayKey' in body ? body.dayKey : normalizeDayKey(now),
    completedDomains: 'completedDomains' in body ? body.completedDomains : record.completedDomains,
    isMuted: 'isMuted' in body ? body.isMuted : record.isMuted,
  };
  if (JSON.stringify(candidate).length > STATE_BYTES_MAX) {
    return { ok: false, code: 'too-large' };
  }
  const errors = validateStateRecord(candidate);
  if (errors.length > 0) {
    return { ok: false, code: 'invalid', errors };
  }
  return { ok: true, record: candidate };
}

/**
 * Accept only plain mp3 basenames from the asset whitelist charset, which
 * excludes '.', '/' and '\' — so traversal or extension tricks yield null.
 */
export function sanitizeAudioName(segment) {
  if (typeof segment !== 'string') return null;
  return AUDIO_NAME_RE.test(segment) ? segment : null;
}