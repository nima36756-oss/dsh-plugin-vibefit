// Pure host state logic for VibeFit: day-key semantics, a versioned state
// envelope, PUT validation with a byte cap, and audio filename sanitization.
// No file I/O lives here — the route layer (Task 5) reads and writes disk.
//
// Envelope v2 (the plugin client is the only writer):
//   { version: 2, dayKey, completedByTier: { light: [id], medium: [id],
//     heavy: [id] }, lastBreakEndAt: <epoch ms | 0>, isMuted }
// `lastBreakEndAt` is stamped when a break is TRIGGERED (automatic preview
// shown or manual Hub start), not when it is finished, and it starts that
// break's 30-minute cooldown.
// The tier lists are a completion LOG (R18): an id may repeat (light may be
// done again) and the order is the completion order. Which tier an id
// belongs to is the library's business — the client files every completion
// under the exercise's own tier — so the host checks shape, not membership.
// A legacy v1 envelope ({ version: 1, completedDomains: [...] }) is
// tolerated on READ: its domains are ignored and nothing is mapped. Every
// write produces a v2 envelope.

import os from 'node:os';
import path from 'node:path';

export const STATE_BYTES_MAX = 16384;
export const STATE_VERSION = 2;
export const TIER_IDS = Object.freeze(['light', 'medium', 'heavy']);
const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const AUDIO_NAME_RE = /^[a-z_0-9]+\.mp3$/;
// Exercise ids as the library names them (walk_break, chin_tuck, …). The
// library itself is not duplicated here and membership is not re-checked:
// the client only records ids it drew from `tiers`, under that tier.
const STATE_ID_RE = /^[a-z][a-z0-9_]{0,63}$/;

const emptyTiers = () => ({ light: [], medium: [], heavy: [] });

/** The shared default: frozen through the tier lists, so hand it out only
 * via emptyRecord(). */
export const EMPTY_RECORD = Object.freeze({
  version: STATE_VERSION,
  dayKey: '',
  completedByTier: Object.freeze({
    light: Object.freeze([]),
    medium: Object.freeze([]),
    heavy: Object.freeze([]),
  }),
  lastBreakEndAt: 0,
  isMuted: true,
});

/** A fresh, unfrozen v2 record sharing nothing with EMPTY_RECORD. */
export function emptyRecord() {
  return {
    version: STATE_VERSION,
    dayKey: '',
    completedByTier: emptyTiers(),
    lastBreakEndAt: 0,
    isMuted: true,
  };
}

const pad2 = (n) => String(n).padStart(2, '0');

const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isStamp = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;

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

/** `completedByTier` problems — one message per fault: keys other than the
 * three tiers (nothing unknown is ever persisted), or a tier list that is
 * not an array of well-formed ids. Repeats are fine: the lists are a log. */
function completedByTierErrors(value, label) {
  if (!isPlainObject(value)) {
    return [`${label} must be an object with light/medium/heavy arrays of exercise ids`];
  }
  const errors = [];
  const unknown = Object.keys(value)
    .filter((key) => !TIER_IDS.includes(key))
    .sort();
  if (unknown.length > 0) {
    errors.push(`${label} has unknown tier keys (${unknown.join(', ')}); only light, medium and heavy exist`);
  }
  for (const tier of TIER_IDS) {
    const list = value[tier];
    const wellFormed = Array.isArray(list) && list.every((id) => typeof id === 'string' && STATE_ID_RE.test(id));
    if (!wellFormed) errors.push(`${label}.${tier} must be an array of well-formed exercise ids`);
  }
  return errors;
}

/** Validate a v2 state envelope; returns [] when valid, one message per
 * problem otherwise. */
export function validateStateRecord(value) {
  if (!isPlainObject(value)) {
    return ['state must be an object'];
  }
  const errors = [];
  if (value.version !== STATE_VERSION) errors.push(`state.version must be ${STATE_VERSION}`);
  if (typeof value.dayKey !== 'string' || (value.dayKey !== '' && !DAY_KEY_RE.test(value.dayKey))) {
    errors.push("state.dayKey must be 'YYYY-MM-DD' or empty");
  }
  errors.push(...completedByTierErrors(value.completedByTier, 'state.completedByTier'));
  if (!isStamp(value.lastBreakEndAt)) errors.push('state.lastBreakEndAt must be a non-negative epoch ms (0 = no break yet)');
  if (typeof value.isMuted !== 'boolean') errors.push('state.isMuted must be a boolean');
  return errors;
}

/** Effective daily view of `record`: the tier lists belong to `record.dayKey`
 * and reset on any other day; the break timestamp and the mute preference
 * do not. A legacy v1 or damaged record reads as a fresh day. */
export function stateForToday(record, now) {
  const dayKey = normalizeDayKey(now);
  const rec = isPlainObject(record) ? record : {};
  const sameDay = rec.dayKey === dayKey;
  const tiers = sameDay && isPlainObject(rec.completedByTier) ? rec.completedByTier : {};
  const completedByTier = emptyTiers();
  for (const tier of TIER_IDS) {
    const list = tiers[tier];
    completedByTier[tier] = Array.isArray(list) ? list.filter((id) => typeof id === 'string') : [];
  }
  return {
    dayKey,
    completedByTier,
    lastBreakEndAt: isStamp(rec.lastBreakEndAt) ? rec.lastBreakEndAt : 0,
    isMuted: rec.isMuted === false ? false : true,
  };
}

/**
 * Apply a PUT body onto `record`. Only the whitelisted fields take effect;
 * when the body carries no dayKey, today (from injected `now`) is stamped so
 * a fresh record is always stored under a current day. The candidate is
 * always a v2 envelope: fields the body leaves out come from storage, with
 * a legacy v1 record (no tier lists, no timestamp) reading as empty — its
 * `completedDomains` is ignored, as is that key in a legacy body. The
 * serialized candidate must stay within STATE_BYTES_MAX.
 */
export function applyPutState(record, body, now) {
  if (!isPlainObject(body)) {
    return { ok: false, code: 'invalid', errors: ['body must be an object'] };
  }
  const stored = isPlainObject(record) ? record : {};
  const candidate = {
    version: STATE_VERSION,
    dayKey: 'dayKey' in body ? body.dayKey : normalizeDayKey(now),
    completedByTier:
      'completedByTier' in body
        ? body.completedByTier
        : isPlainObject(stored.completedByTier)
          ? stored.completedByTier
          : emptyTiers(),
    lastBreakEndAt: 'lastBreakEndAt' in body ? body.lastBreakEndAt : isStamp(stored.lastBreakEndAt) ? stored.lastBreakEndAt : 0,
    isMuted: 'isMuted' in body ? body.isMuted : stored.isMuted,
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
