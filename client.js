window.__ModuleLoader__.load({
  id: 'dsh-plugin-vibefit',
  factory(require) {
    'use strict';

    // ═════════════════════════════════════════════════════════════════════
    // Core client state machine (Task 6, v2: Task 2)
    //
    // A pure, deterministic reducer: every time source is injected
    // (`opts.now`, every `tick` event carries `now`), randomness is
    // injected (`opts.random`, default for pickUnfinished is Math.random),
    // and nothing here touches React/DOM/timers/browser storage. The wiring
    // (Task 7) and renderer (Task 8) consume the state + effects this
    // module produces; `__test` is a test seam nobody calls at runtime.
    //
    // v2 flow: pill ──(AI waiting ≥ 8s ∧ idle ∧ visible ∧ ≥ 30 min since the
    // last break ∧ something eligible)──▶ preview (10s countdown; any input,
    // the AI answering or the page going hidden cancels) ──▶ practice ──▶
    // celebrating ──▶ pill, where the finished break is appended to the
    // day's completion log and the 30-minute interval restarts. The reducer
    // emits no UI copy of its own.
    // ═════════════════════════════════════════════════════════════════════

    // ── product constants (Global Constraints, values verbatim) ──
    // The library's `policy` is the source of truth for the first four; the
    // explicit `opts.*` overrides win over both (tests inject every clock).
    const GRACE_SECONDS = 8;
    const IDLE_SECONDS = 3.5;
    const PREVIEW_COUNTDOWN_SECONDS = 10;
    const MIN_BREAK_INTERVAL_MINUTES = 30;
    const AUTO_CLOSE_DELAY_MS = 850;
    const HYSTERESIS_MS = 1000;

    // Tier order of the quota policy (light 2–4 / medium 0–3 / heavy 0–2).
    // `policy.quotas` in the library overrides these; the tier vocabulary
    // never reaches a UI string — it lives in the record and the picker only.
    const TIER_ORDER = ['light', 'medium', 'heavy'];
    const DEFAULT_QUOTAS = {
      light: { dailyMin: 2, dailyMax: 4 },
      medium: { dailyMin: 0, dailyMax: 3 },
      heavy: { dailyMin: 0, dailyMax: 2 },
    };

    // ── pure helpers ──
    // Local calendar day, same semantics as the host's normalizeDayKey:
    // dates are only ever *formatted* from the injected `now`.
    const pad2 = (n) => String(n).padStart(2, '0');
    function dayKeyOfNow(now) {
      const d = new Date(now);
      return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
    }

    const emptyTiers = () => ({ light: [], medium: [], heavy: [] });

    function cloneTiers(tiers) {
      const out = emptyTiers();
      for (const tier of TIER_ORDER) out[tier] = Array.isArray(tiers?.[tier]) ? [...tiers[tier]] : [];
      return out;
    }

    function cloneRecord(record) {
      return { ...record, completedByTier: cloneTiers(record.completedByTier) };
    }

    // Strings only: a malformed persisted list never reaches the quota math.
    function normalizeTiers(value) {
      const out = emptyTiers();
      if (!value || typeof value !== 'object') return out;
      for (const tier of TIER_ORDER) {
        const list = value[tier];
        if (Array.isArray(list)) out[tier] = list.filter((id) => typeof id === 'string' && id !== '');
      }
      return out;
    }

    // Host-envelope-shaped v2 record with `defaultMuted=true` when absent.
    // A legacy v1 envelope (`completedDomains`, no `lastBreakEndAt`) is
    // tolerated: its domains are ignored and nothing is mapped — the day's
    // tier quota simply starts fresh; the mute preference survives.
    function normalizeRecord(record, fallbackDayKey) {
      const base = record && typeof record === 'object' ? record : {};
      const stamp = base.lastBreakEndAt;
      return {
        version: 2,
        dayKey:
          typeof base.dayKey === 'string' && base.dayKey !== '' ? base.dayKey : (fallbackDayKey || ''),
        completedByTier: normalizeTiers(base.completedByTier),
        lastBreakEndAt: Number.isFinite(stamp) && stamp > 0 ? stamp : 0, // 0 = no break yet
        isMuted: base.isMuted !== false,
      };
    }

    // A record is only re-keyed when the injected clock moved the day
    // FORWARD — ISO 'YYYY-MM-DD' dayKeys compare lexicographically, so
    // `todayKey > record.dayKey` means a genuinely newer day. A backward
    // clock (NTP correction, manual date change, timezone fix) keeps the
    // record and its quota exactly as they are and persists nothing: the
    // same monotonicity principle as the negative-delta guard in `tick`.
    // The tier quota belongs to its day; the break timestamp does not (a
    // break at 23:55 still counts at 00:05).
    function rekeyForward(record, todayKey) {
      if (record.dayKey === '' || !(todayKey > record.dayKey)) return null;
      const rekeyed = cloneRecord(record);
      rekeyed.dayKey = todayKey;
      rekeyed.completedByTier = emptyTiers();
      return rekeyed;
    }

    // The exercise library as a list. v2 ships `exercises[]` and nothing
    // else counts (M53): the id-keyed map v1 tolerated is no library — its
    // exercises are simply not there, so nothing can start from it.
    function exerciseList(data) {
      if (!data || typeof data !== 'object') return [];
      const list = data.exercises;
      return Array.isArray(list) ? list : [];
    }

    function findExercise(data, id) {
      return exerciseList(data).find((ex) => ex && typeof ex === 'object' && ex.id === id) ?? null;
    }

    // ── v2 timeline anchors (ms, or null when the library entry lacks them):
    // the practice begins at practiceStartSec and is over at bellDoneAtSec
    // (the done bell; the audio's completion cue follows to totalSec). ──
    const secFieldMs = (ex, field) => {
      const sec = Number(ex?.timeline?.[field]);
      return Number.isFinite(sec) && sec >= 0 ? sec * 1000 : null;
    };
    const practiceStartMs = (ex) => secFieldMs(ex, 'practiceStartSec');
    const practiceEndMs = (ex) => secFieldMs(ex, 'bellDoneAtSec');

    // ── exported test surface ──

    /**
     * createInitialState({record, dayKey, now}) → S
     * A forward-stale dayKey on the incoming record is re-keyed quietly (no
     * effects channel here): the quota belongs to its day and a new day
     * starts fresh. A dayKey from the future (clock rollback) is kept as-is.
     */
    function createInitialState({ record, dayKey, now } = {}) {
      if (!Number.isFinite(now)) {
        throw new TypeError('createInitialState: now (ms epoch) is required');
      }
      const fallback = typeof dayKey === 'string' && dayKey !== '' ? dayKey : dayKeyOfNow(now);
      const todayKey = dayKeyOfNow(now);
      const normalized = normalizeRecord(record, fallback);
      const stored = rekeyForward(normalized, todayKey) ?? normalized;
      return {
        viewMode: 'pill', // 'pill' | 'hub' | 'preview' | 'practice' | 'celebrating'
        record: stored, // persisted host envelope {version, dayKey, completedByTier (completion log), lastBreakEndAt (trigger of the current 30-min cooldown), isMuted}
        data: null, // exercises library, set by hydrate
        visible: true,
        running: false, // any session running (wiring consolidates the map)
        pending: false, // any session pendingInteraction (approval)
        lastInputAt: now,
        lastTickAt: now, // last tick's now — ticks are the only clock for accumulation
        bootAt: now, // per-launch floor for the FIRST automatic prompt (never persisted)
        waitMs: 0, // accumulated while anyRunning
        idleMs: 0, // accumulated while all-idle (hysteresis hold)
        turnOver: false, // an all-idle hold > hysteresisMs happened since last running
        triggeredThisTurn: false, // one-pop-per-turn lock
        preview: null, // null | { id, remainingMs } — only in the 'preview' view
        session: null, // null | { id, elapsedMs, credited }
        celebrateRemainingMs: 0, // check window after bellDoneAtSec
      };
    }

    /**
     * pickUnfinished(S, data, random = Math.random) → id|null
     * Tier-quota-aware pick for the automatic preview. `completedByTier` is
     * the day's completion LOG (R18): every entry counts, repeats included.
     *   1. light below `dailyMin` → a light exercise (light is guaranteed its
     *      two breaks a day; one not yet done today is preferred, otherwise
     *      light is simply done again);
     *   2. otherwise medium, then heavy — strictly exercises not done today,
     *      while that tier's log is below `dailyMax`;
     *   3. otherwise light again (not done first, else a re-do) while the
     *      light log is below `dailyMax`;
     *   4. nothing eligible → null. Hard stop before all of it: the day's
     *      budget Σ dailyMax (4 + 3 + 2) is spent.
     * (`dailyTargetTotal` is Hub copy only.) Determinism is injected through
     * `random`: exactly one draw per pick, consumed only when a pool has
     * something to draw from.
     */
    function pickUnfinished(S, data, random = Math.random) {
      if (!data || typeof data !== 'object') return null;
      const tiers = data.tiers;
      if (!tiers || typeof tiers !== 'object') return null;
      const quotas = data.policy && typeof data.policy === 'object' ? data.policy.quotas : null;
      const quota = (tier, key) => {
        const value = quotas?.[tier]?.[key];
        return Number.isFinite(value) && value >= 0 ? value : DEFAULT_QUOTAS[tier][key];
      };
      const log = S.record.completedByTier;
      const logged = (tier) => (Array.isArray(log?.[tier]) ? log[tier] : []);
      const idsOf = (tier) => (Array.isArray(tiers[tier]) ? tiers[tier] : []);
      const draw = (pool) => {
        const roll = Number(random());
        const index = Number.isFinite(roll) ? Math.floor(roll * pool.length) % pool.length : 0;
        return pool[(index + pool.length) % pool.length];
      };
      // Exercises of a tier not done today, while the tier's log is below dailyMax.
      const takeUndone = (tier) => {
        if (logged(tier).length >= quota(tier, 'dailyMax')) return null;
        const pool = idsOf(tier).filter((id) => !logged(tier).includes(id));
        return pool.length === 0 ? null : draw(pool);
      };
      // Light additionally: once every light exercise is done, do one again.
      const takeLight = () => {
        if (logged('light').length >= quota('light', 'dailyMax')) return null;
        const ids = idsOf('light');
        if (ids.length === 0) return null;
        const undone = ids.filter((id) => !logged('light').includes(id));
        return draw(undone.length > 0 ? undone : ids);
      };

      const total = (fn) => TIER_ORDER.reduce((sum, tier) => sum + fn(tier), 0);
      if (total((tier) => logged(tier).length) >= total((tier) => quota(tier, 'dailyMax'))) return null;

      if (logged('light').length < quota('light', 'dailyMin')) {
        const id = takeLight();
        if (id) return id;
      }
      for (const tier of ['medium', 'heavy']) {
        const id = takeUndone(tier);
        if (id) return id;
      }
      return takeLight();
    }

    /**
     * introCueIndex(ex, tSec) → index into `ex.introCues` — the onboarding
     * card on screen at absolute timeline second `tSec`: the latest cue
     * whose `cardSwitchAtSec` ≤ tSec (exactly at `cardSwitchAtSec` the new
     * card is already up). Before the first switch point the first card is
     * shown; without cues → 0 (the caller renders no card).
     */
    function introCueIndex(ex, tSec) {
      const cues = Array.isArray(ex?.introCues) ? ex.introCues : [];
      if (cues.length === 0) return 0;
      const t = Number(tSec) || 0;
      let index = 0;
      for (let i = 0; i < cues.length; i++) {
        if (Number(cues[i]?.cardSwitchAtSec) <= t) index = i;
      }
      return index;
    }

    /** formatCountdown(ex, tSec) → 'NNs' — ceil(bellDoneAtSec − tSec), floored at 0. */
    function formatCountdown(ex, tSec) {
      const endMs = practiceEndMs(ex);
      return `${Math.max(0, Math.ceil((endMs === null ? 0 : endMs) / 1000 - tSec))}s`;
    }

    // ── the reducer ──

    // Drop the preview: back to the pill, the turn stays locked, nothing is
    // credited. `withSound` → the skip cue (the user said no, thanks); a turn
    // that simply ended cancels silently — nobody skipped.
    function cancelPreview(s, effects, withSound) {
      s.viewMode = 'pill';
      s.preview = null;
      s.triggeredThisTurn = true;
      if (withSound) effects.push({ to: 'ui', op: 'skip-audio' });
    }

    // Begin the practice that the preview announced (or the hub picked).
    function startPractice(s, effects, id) {
      s.preview = null;
      s.viewMode = 'practice';
      s.celebrateRemainingMs = 0;
      s.session = { id, elapsedMs: 0, credited: false };
      effects.push({ to: 'ui', op: 'start', id, elapsedMs: 0 });
    }

    // The break is over (the celebration ended, or the finished card was
    // closed): append the exercise to its tier's completion log — every
    // finished break is one entry, a re-do included (R18) — and release the
    // session. The 30-minute interval is NOT touched here: its clock starts
    // when the break is triggered (the automatic preview shown, or a manual
    // Hub start), whether or not the break is ever finished. One-shot by
    // construction: with the session gone a second call no-ops.
    function finishBreak(s, effects, now) {
      const session = s.session;
      if (!session || !session.credited) return false;
      const ex = findExercise(s.data, session.id);
      if (TIER_ORDER.includes(ex?.tier)) s.record.completedByTier[ex.tier].push(session.id);
      s.session = null;
      effects.push({ to: 'store', op: 'put', record: cloneRecord(s.record) });
      return true;
    }

    /**
     * advance(S, event, opts) → {state: S2, effects: E[]}
     * opts: { now, graceSec, idleSec, previewCountdownSec, minBreakIntervalMinutes,
     *         autoCloseDelayMs, hysteresisMs, random }
     * — all injected so the machine is fully deterministic. The effective
     * now is `event.now ?? opts.now`; every tick event MUST carry `now` (R3).
     * Gate and interval lengths default to the library's `policy` (single
     * source of truth), then to the module constants.
     * Effects: {to:'store',op:'put'} on record changes; {to:'ui',op:'start'}
     * when a practice begins, 'seek' on skip, 'auto-close' when the hold
     * ends, 'skip-audio' when the user cancels the preview (an input or the
     * skip button; a turn that ends or a page that goes hidden cancels
     * silently).
     */
    function advance(prev, event, opts = {}) {
      if (!prev || typeof prev !== 'object') {
        throw new TypeError('advance: reducer state is required');
      }
      if (!event || typeof event !== 'object') {
        throw new TypeError('advance: event is required');
      }
      let now = Number.isFinite(event.now) ? event.now : null;
      if (event.type === 'tick' && now === null) {
        throw new TypeError("advance: every 'tick' event must carry now");
      }
      if (now === null) {
        if (!Number.isFinite(opts.now)) {
          throw new TypeError('advance: opts.now (ms epoch) is required');
        }
        now = opts.now;
      }

      const policy = prev.data && typeof prev.data === 'object' ? prev.data.policy : null;
      const fromPolicy = (key, fallback) => {
        const value = policy ? policy[key] : undefined;
        return Number.isFinite(value) && value >= 0 ? value : fallback;
      };
      const graceSec = opts.graceSec === undefined ? fromPolicy('waitGateSeconds', GRACE_SECONDS) : opts.graceSec;
      const idleSec = opts.idleSec === undefined ? fromPolicy('inputIdleSeconds', IDLE_SECONDS) : opts.idleSec;
      const previewSec =
        opts.previewCountdownSec === undefined
          ? fromPolicy('previewCountdownSeconds', PREVIEW_COUNTDOWN_SECONDS)
          : opts.previewCountdownSec;
      const intervalMs =
        (opts.minBreakIntervalMinutes === undefined
          ? fromPolicy('minBreakIntervalMinutes', MIN_BREAK_INTERVAL_MINUTES)
          : opts.minBreakIntervalMinutes) * 60_000;
      const autoCloseMs =
        opts.autoCloseDelayMs === undefined ? AUTO_CLOSE_DELAY_MS : opts.autoCloseDelayMs;
      const hysteresisMs = opts.hysteresisMs === undefined ? HYSTERESIS_MS : opts.hysteresisMs;
      const random = typeof opts.random === 'function' ? opts.random : Math.random;

      const s = {
        ...prev,
        record: cloneRecord(prev.record),
        session: prev.session ? { ...prev.session } : null,
        preview: prev.preview ? { ...prev.preview } : null,
      };
      const effects = [];

      // 1) day rollover — the record follows the injected clock. Quota belongs
      // to record.dayKey, so a *forward* midnight crossing re-keys with a
      // fresh quota and persists the re-keyed envelope (a genuine record
      // change → one put). Backward clock changes stay untouched below.
      const todayKey = dayKeyOfNow(now);
      const rekeyed = rekeyForward(s.record, todayKey);
      if (rekeyed) {
        s.record = rekeyed;
        effects.push({ to: 'store', op: 'put', record: cloneRecord(s.record) });
      }

      switch (event.type) {
        case 'hydrate': {
          if (event.data && typeof event.data === 'object') s.data = event.data;
          // Task 7's boot dispatches {type:'hydrate', data, record}; adopt the
          // envelope (idempotent), re-keying only a forward-stale dayKey the
          // way the host's stateForToday read would — never on rollback.
          if (event.record && typeof event.record === 'object') {
            const incoming = normalizeRecord(event.record, todayKey);
            s.record = rekeyForward(incoming, todayKey) ?? incoming;
          }
          break;
        }

        case 'session-status': {
          const running = !!event.running;
          if (running && !s.running) {
            // Rising edge. Only a *genuine* turn boundary (an all-idle hold
            // > 1s completed since the last running, i.e. turnOver) may force
            // a running practice shut — sub-second jitter must not.
            if (s.turnOver && s.viewMode === 'practice' && s.session) {
              s.session = null;
              s.viewMode = 'pill';
              s.celebrateRemainingMs = 0;
              effects.push({ to: 'ui', op: 'auto-close' }); // no credit (AC-6 + §5)
            }
            s.turnOver = false;
            s.idleMs = 0;
          } else if (!running && s.running && s.viewMode === 'preview') {
            // Falling edge while the preview counts down: the AI answered,
            // the waiting window is over (Review Focus 1). Silent cancel —
            // no onboarding, no credit, no skip sound.
            s.viewMode = 'pill';
            s.preview = null;
          }
          s.running = running;
          s.pending = !!event.pending;
          break;
        }

        case 'input': {
          s.lastInputAt = now;
          // Any key / pointer during the preview is a "no, thanks".
          if (s.viewMode === 'preview') cancelPreview(s, effects, true);
          break;
        }

        case 'preview-cancel': {
          // The preview card's skip button.
          if (s.viewMode === 'preview') cancelPreview(s, effects, true);
          break;
        }

        case 'visibility': {
          s.visible = !!event.visible;
          // R19: a hidden page cannot answer a preview — drop it the way a
          // turn that ended does (silent, the turn stays locked) instead of
          // starting a practice, and its audio, in a background tab.
          if (!s.visible && s.viewMode === 'preview') {
            s.viewMode = 'pill';
            s.preview = null;
          }
          break;
        }

        case 'toggle-hub': {
          // Pill ↔ hub; the auto-trigger only ever fires from the pill.
          if (s.viewMode === 'pill') s.viewMode = 'hub';
          else if (s.viewMode === 'hub') s.viewMode = 'pill';
          break;
        }

        case 'toggle-mute': {
          s.record.isMuted = !s.record.isMuted;
          effects.push({ to: 'store', op: 'put', record: cloneRecord(s.record) });
          break;
        }

        case 'close': {
          // User-initiated (×/Esc). A practice in progress collapses to the
          // pill without credit (AC-6); a finished one (celebrating) is a
          // break that happened — it is committed here instead of lost. The
          // turn lock is kept in every case. Emits nothing to the UI — the
          // UI already knows.
          if (s.viewMode === 'celebrating') finishBreak(s, effects, now);
          if (
            s.viewMode === 'practice' ||
            s.viewMode === 'celebrating' ||
            s.viewMode === 'hub' ||
            s.viewMode === 'preview'
          ) {
            s.viewMode = 'pill';
            s.session = null; // release audio (Task 8 derives stop from this)
            s.celebrateRemainingMs = 0;
            s.preview = null; // a closed preview is dropped silently
          }
          break;
        }

        case 'start': {
          // Manual hub start: gated by neither quota nor the break interval
          // (AC-7, AC-v2-2). It IS a trigger though: it opens the practice
          // card, so it starts/refreshes the same 30-minute cooldown as the
          // automatic preview. The completion card may still be up — the
          // finished break is committed first, and this start's timestamp is
          // folded into that same put instead of emitting a second one.
          const ex = findExercise(s.data, event.id);
          if (!ex) break;
          let finishedPut = null;
          if (s.viewMode === 'celebrating') {
            const before = effects.length;
            if (finishBreak(s, effects, now)) finishedPut = effects[before] ?? null;
          }
          const cooldownMoved = s.record.lastBreakEndAt !== now;
          s.record.lastBreakEndAt = now;
          if (finishedPut) finishedPut.record = cloneRecord(s.record);
          else if (cooldownMoved) effects.push({ to: 'store', op: 'put', record: cloneRecord(s.record) });
          s.triggeredThisTurn = true;
          startPractice(s, effects, event.id);
          break;
        }

        case 'skip': {
          // Elapsed jumps to practiceStartSec (only forward); the audio
          // surface gets the seek so the track continues seamlessly (AC-2/AC-3).
          if (s.viewMode !== 'practice' || !s.session) break;
          const ex = findExercise(s.data, s.session.id);
          const startMs = practiceStartMs(ex);
          if (startMs === null) break;
          if (s.session.elapsedMs < startMs) {
            s.session.elapsedMs = startMs;
            effects.push({ to: 'ui', op: 'seek', elapsedMs: startMs });
          }
          break;
        }

        case 'tick': {
          // Ticks are the only clock for every accumulation; a negative delta
          // (system clock rollback) advances nothing and credits nothing.
          const dt = now - s.lastTickAt;
          s.lastTickAt = now;
          const dd = dt > 0 ? dt : 0;

          // Turn bookkeeping runs in every view mode — a practice must be
          // able to outlive its turn (§5: end of turn keeps it playing).
          if (s.running) {
            s.waitMs += dd;
            s.idleMs = 0;
          } else {
            s.idleMs += dd;
            if (s.idleMs > hysteresisMs && !s.turnOver) {
              s.turnOver = true; // all-idle > 1s: the turn is over (hysteresis)
              s.triggeredThisTurn = false;
              s.waitMs = 0;
            }
          }

          if (s.viewMode === 'practice' && s.session) {
            const ex = findExercise(s.data, s.session.id);
            const endMs = practiceEndMs(ex);
            // Clock master: while the audio element is healthy the wiring
            // reports its playback position (`audioMs`) and the session clock
            // IS that position — one clock for picture and sound, so the
            // audio is never re-seeked to chase a drifting wall clock (the
            // live "tape getting stuck"). Anything else runs on +dt.
            if (Number.isFinite(event.audioMs) && event.audioMs >= 0) {
              s.session.elapsedMs = endMs !== null ? Math.min(event.audioMs, endMs) : event.audioMs;
            } else if (!s.pending && dd > 0) {
              s.session.elapsedMs += dd; // approval pauses the countdown
            }
            if (!s.session.credited && endMs !== null && s.session.elapsedMs >= endMs) {
              s.session.credited = true; // idempotent: a second crossing changes nothing
              s.viewMode = 'celebrating';
              s.celebrateRemainingMs = autoCloseMs;
              effects.push({ to: 'ui', op: 'auto-close' });
              // The record is written when the celebration ends (below).
            }
          } else if (s.viewMode === 'celebrating') {
            if (dd > 0) {
              s.celebrateRemainingMs -= dd;
              if (s.celebrateRemainingMs <= 0) {
                s.celebrateRemainingMs = 0;
                s.viewMode = 'pill'; // back to the pill
                finishBreak(s, effects, now); // credit + break timestamp + release audio
              }
            }
          } else if (s.viewMode === 'preview' && s.preview) {
            // Wall-clock countdown (never the <audio> position riding on the
            // tick: the preview cue is not the practice). 10s with no input
            // — input and the turn ending cancel above — and the practice
            // the preview announced begins.
            if (dd > 0) {
              s.preview = { ...s.preview, remainingMs: s.preview.remainingMs - dd };
              if (s.preview.remainingMs <= 0) startPractice(s, effects, s.preview.id);
            }
          } else if (
            s.viewMode === 'pill' &&
            s.running &&
            s.waitMs >= graceSec * 1000 &&
            now - s.lastInputAt > idleSec * 1000 &&
            s.visible &&
            !s.triggeredThisTurn &&
            s.data !== null &&
            // The FIRST automatic prompt needs 30 minutes of this DSH page's
            // life: `lastBreakEndAt` starts at 0, so gating on it alone let
            // the very first tick pop 远眺 a minute after launch. After a
            // trigger, the stamp made when the break was triggered (preview or
            // manual Hub start) is the anchor — finished or not (bootAt is
            // per-launch and is never persisted).
            now - Math.max(s.record.lastBreakEndAt, Number.isFinite(s.bootAt) ? s.bootAt : now) >= intervalMs
          ) {
            const id = pickUnfinished(s, s.data, random);
            if (id) {
              // Not the practice yet: a 10s preview the user may dismiss.
              s.triggeredThisTurn = true;
              s.viewMode = 'preview';
              s.preview = { id, remainingMs: previewSec * 1000 };
              // The 30-minute cooldown starts here, at the trigger: it runs
              // whether the preview is dismissed, the practice is abandoned,
              // or the break is finished. Persisting the stamp now means a
              // restart cannot forget it.
              s.record.lastBreakEndAt = now;
              effects.push({ to: 'store', op: 'put', record: cloneRecord(s.record) });
            }
          }
          break;
        }

        default:
          break;
      }

      return { state: s, effects };
    }

    // ═════════════════════════════════════════════════════════════════════
    // Client wiring (Task 7)
    //
    // Bridges the pure reducer to the host: a micro store around `advance`,
    // the uiSession.sessionStatus subscription reduced to any-running/
    // any-pending, the page input/visibility events, the 250ms tick clock,
    // and the boot hydration over the two fetch routes. Every listener,
    // timer, and store subscription is created inside `ctx.effect` and
    // released by one cleanup. apply() registers the shell.overlay
    // placeholder Task 8 replaces and never throws a missing service out of
    // the overlay.
    // ═════════════════════════════════════════════════════════════════════

    // Browser-relative routes (ruling R5): the state envelope lives on the
    // authenticated /api bridge; the data download stays an anonymous GET.
    const DATA_URL = 'vibefit-assets/data/exercises.json';
    const STATE_URL = 'api/vibefit/state';

    const TICK_INTERVAL_MS = 250;
    // A healthy element further than this from the session clock is not
    // trusted as the master clock (prototype advanceTimelineBy: < 1.2s).
    const AUDIO_CLOCK_WINDOW_MS = 1200;
    const GET_RETRIES = 3; // initial try + up to 3 retries
    const RETRY_DELAY_MS = 1000;
    const PUT_RETRIES = 1; // initial try + exactly 1 silent retry

    const sleep = (ms) =>
      new Promise((resolve) => {
        setTimeout(resolve, ms);
      });

    /** GET json, retrying up to `retries` times after a `delayMs` pause;
     * non-ok HTTP and network rejections both count as failures. */
    async function fetchJsonRetrying(input, retries, delayMs) {
      let lastError;
      for (let attempt = 0; attempt <= retries; attempt++) {
        try {
          const response = await fetch(input);
          if (!response.ok) {
            throw new Error(`vibefit: GET ${input} → HTTP ${response.status}`);
          }
          return await response.json();
        } catch (error) {
          lastError = error;
          if (attempt < retries) await sleep(delayMs);
        }
      }
      throw lastError;
    }

    /** PUT the record envelope, retrying once and staying silent: a failed
     * persistence must never surface into the UI or consoles. */
    async function putStateRetrying(record) {
      const body = JSON.stringify(record);
      for (let attempt = 0; attempt <= PUT_RETRIES; attempt++) {
        try {
          const response = await fetch(STATE_URL, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body,
          });
          if (!response.ok) {
            throw new Error(`vibefit: PUT ${STATE_URL} → HTTP ${response.status}`);
          }
          return;
        } catch {
          if (attempt >= PUT_RETRIES) return; // silent retry policy, by design
        }
      }
    }

    /**
     * createDispatcher({createState, advance}) → micro store
     * `{subscribe, getSnapshot, dispatch, onEffect}`, the Task 8
     * useSyncExternalStore surface. `subscribe` invokes the listener once
     * immediately and returns the unsubscribe fn; `dispatch` runs the
     * reducer with the injected clock (event.now wins, the wall clock
     * otherwise) and emits every produced effect through `onEffect` before
     * notifying listeners.
     */
    function createDispatcher({ createState, advance }) {
      let state = createState();
      const listeners = new Set();
      const effectListeners = new Set();
      return {
        getSnapshot() {
          return state;
        },
        subscribe(listener) {
          listeners.add(listener);
          listener();
          return () => {
            listeners.delete(listener);
          };
        },
        dispatch(event, opts = {}) {
          const now = Number.isFinite(event?.now) ? event.now : Date.now();
          const result = advance(state, event, { ...opts, now });
          state = result.state;
          for (const effect of result.effects) {
            for (const listener of [...effectListeners]) listener(effect);
          }
          for (const listener of [...listeners]) listener();
          return result;
        },
        onEffect(listener) {
          effectListeners.add(listener);
          return () => {
            effectListeners.delete(listener);
          };
        },
      };
    }

    /**
     * readAudioClockMs(audioEl, elapsedMs) → number | undefined
     *   The <audio> element's playback position in ms — the practice's master
     *   clock — but ONLY while the element is audibly running for the user:
     *   unmuted, playing, not ended, with current data. Anything else returns
     *   undefined and the reducer keeps its own wall clock. A position further
     *   than AUDIO_CLOCK_WINDOW_MS from the session clock is rejected too: it
     *   would yank the visuals (and it is what keeps a jump like `skip` from
     *   being undone before its one-shot seek lands on the element).
     *   DOM-free apart from reading the element: it never writes to it.
     */
    function readAudioClockMs(audioEl, elapsedMs) {
      if (!audioEl || audioEl.muted || audioEl.paused || audioEl.ended) return undefined;
      if (!(audioEl.readyState >= 2)) return undefined;
      const sec = Number(audioEl.currentTime);
      if (!Number.isFinite(sec) || sec < 0) return undefined;
      const ms = sec * 1000;
      if (!Number.isFinite(elapsedMs) || Math.abs(ms - elapsedMs) > AUDIO_CLOCK_WINDOW_MS) return undefined;
      return ms;
    }

    /**
     * wireSession(ctx, store, opts) — host session / input / tick subscriptions.
     * opts.readAudioClock (optional) → number | undefined is sampled on every
     * tick; a number rides on the tick as `audioMs` (see readAudioClockMs).
     * - uiSession.sessionStatus → any-running/any-pending → 'session-status'
     * - document keydown + pointerdown (passive) → 'input'
     * - document visibilitychange → 'visibility'
     * - 250ms interval → 'tick' with a fresh now per tick, plus `audioMs`
     *   when opts.readAudioClock() returns a number
     * Everything is created inside ctx.effect and released by one cleanup.
     * With no session-status observable the whole wiring is skipped (the
     * overlay still mounts): a missing service never breaks the UI.
     */
    function wireSession(ctx, store, opts = {}) {
      const sessionStatus = ctx.uiSession && ctx.uiSession.sessionStatus;
      if (!sessionStatus || typeof sessionStatus.subscribe !== 'function') {
        return () => {};
      }
      const readAudioClock = typeof opts.readAudioClock === 'function' ? opts.readAudioClock : null;
      return ctx.effect(() => {
        const onStatus = () => {
          const snapshot = sessionStatus.getSnapshot();
          let running = false;
          let pending = false;
          for (const status of snapshot.values()) {
            if (status.running === true) running = true;
            if (status.pendingInteraction !== undefined) pending = true;
          }
          store.dispatch({ type: 'session-status', running, pending });
        };
        const onInput = () => {
          store.dispatch({ type: 'input' });
        };
        const onVisibility = () => {
          store.dispatch({ type: 'visibility', visible: document.visibilityState === 'visible' });
        };
        const onTick = () => {
          // Sampled here, not in the reducer: `advance` stays DOM-free and a
          // tick without a usable audio clock is byte-identical to before.
          const audioMs = readAudioClock ? readAudioClock() : undefined;
          store.dispatch({
            type: 'tick',
            now: Date.now(),
            ...(audioMs !== undefined ? { audioMs } : {}),
          });
        };

        const unsubscribeStatus = sessionStatus.subscribe(onStatus);
        document.addEventListener('keydown', onInput, { passive: true });
        document.addEventListener('pointerdown', onInput, { passive: true });
        document.addEventListener('visibilitychange', onVisibility);
        const intervalId = setInterval(onTick, TICK_INTERVAL_MS);
        return () => {
          unsubscribeStatus();
          document.removeEventListener('keydown', onInput);
          document.removeEventListener('pointerdown', onInput);
          document.removeEventListener('visibilitychange', onVisibility);
          clearInterval(intervalId);
        };
      });
    }

    /**
     * boot(ctx, store) — fetch hydration + persistence.
     * GET both routes in parallel (each retried at most 3 times, 1s apart);
     * once both settle, one 'hydrate' carries whichever succeeded. The same
     * effect subscribes to the store-put effects and ships each record over
     * the PUT route (one silent retry) until disposed.
     */
    function boot(ctx, store) {
      return ctx.effect(() => {
        let disposed = false;
        // Gate: no PUT may reach the wire before hydration settles — the
        // placeholder envelope built at store creation must never be
        // persisted (reviewer Important fix). The flag flips right BEFORE
        // the hydrate dispatch so reducer-emitted put effects on the hydrate
        // event itself (e.g. day rollover) keep passing.
        let hydrated = false;
        const storePutOff = store.onEffect((effect) => {
          if (!hydrated) return;
          if (effect.to === 'store' && effect.op === 'put' && effect.record) {
            putStateRetrying(effect.record);
          }
        });
        (async () => {
          const [dataResult, stateResult] = await Promise.allSettled([
            fetchJsonRetrying(DATA_URL, GET_RETRIES, RETRY_DELAY_MS),
            fetchJsonRetrying(STATE_URL, GET_RETRIES, RETRY_DELAY_MS),
          ]);
          if (disposed) return;
          hydrated = true;
          store.dispatch({
            type: 'hydrate',
            data: dataResult.status === 'fulfilled' ? dataResult.value : undefined,
            record: stateResult.status === 'fulfilled' ? stateResult.value : undefined,
          });
        })();
        return () => {
          disposed = true;
          storePutOff();
        };
      });
    }

    // ═════════════════════════════════════════════════════════════════════
    // Audio command sequencer (Task 8)
    //
    // `planAudioCommands` is a pure, total reconciler from the real <audio>
    // element's state to the desired surface. The continuous-mute invariants
    // are absolute: a mute change emits ONLY `setMuted` (never `pause`);
    // while muted the element keeps playing and no positional command is
    // produced; unmuting across a drift threshold seeks then plays; a source
    // only `load`s when it changed (and pins loop off). It never touches the
    // DOM — the host `apply` loop (below) is the only place commands run.
    //
    // STEADY STATE NEVER SEEKS (live bug "sounds like a tape getting stuck"):
    // the reducer clock and the element clock always drift apart a little, so
    // a per-tick drift check re-seeked the element several times a second.
    // While the element is healthy the reducer clock follows IT (tick
    // `audioMs`); the only positional command is the one-shot unmute
    // correction, and a user jump (`skip`) is applied by `apply` from the
    // reducer's `{to:'ui', op:'seek'}` effect.
    // ═════════════════════════════════════════════════════════════════════

    /**
     * planAudioCommands(prev, next, opts) → cmd[]
     *   prev: {src, muted, paused, currentTime, ended?}  — the element now
     *   next: {src, elapsedMs, isMuted, playing, freeRunning, once?} — the
     *     surface we want (freeRunning: let the element run to its end, never
     *     seek; once: a short cue that must not restart once it has ended)
     *   opts: {driftSec} (default 0.22; only the unmute edge is corrected)
     *   cmd ∈ 'load' | 'play' | 'pause' | {seek:mSec} | {setMuted:bool} | {setLoop:false}
     */
    function planAudioCommands(prev, next, opts = {}) {
      const driftSec = opts.driftSec === undefined ? 0.22 : opts.driftSec;
      const cmds = [];
      const pMuted = !!prev.muted;
      const nMuted = !!next.isMuted;
      const currentTime = Number(prev.currentTime) || 0;
      // `readyState` is optional: absent means "assume healthy" (2), so the
      // long-standing fake shapes keep their behavior.
      const readyState = Number.isFinite(prev.readyState) ? prev.readyState : 2;
      const elapsedMs = Number(next.elapsedMs) || 0;
      const elapsedSec = elapsedMs / 1000;

      // (a) mute preference sync — a pure preference, never plays/pauses.
      if (nMuted !== pMuted) cmds.push({ setMuted: nMuted });

      // (b) source: load only a real, changed source and pin its loop off.
      // `load()` resets the element to paused, so a loaded source also needs
      // a start below.
      const srcChanged = next.src !== prev.src;
      const loaded = srcChanged && !!next.src;
      if (loaded) {
        cmds.push('load');
        cmds.push({ setLoop: false });
      }

      // (c) no source to play → stop the element. This is the reducer's
      // "release audio" (session → null / celebrating): a genuine stop, not a
      // mute — so it pauses even while muted.
      if (!next.src) {
        if (!prev.paused) cmds.push('pause');
        return cmds;
      }

      // A one-shot cue (the preview announcement) that ran to its end stays
      // ended: it is shorter than the countdown it announces, and the tail of
      // that countdown is silent by design.
      const spent = !!next.once && !!prev.ended && !loaded;

      // (d) muted keep-playing: never pause/seek while muted — the element
      // runs inaudibly so it stays in sync. But a muted element that is not
      // running (freshly loaded, or stalled) must be STARTED: muted playback
      // is exempt from the autoplay policy, which is the premise of the
      // continuous-mute design (review M33). Without this the element sat
      // paused for the whole muted session and the first unmute had to
      // cold-start it.
      if (nMuted) {
        // A muted element that lost its data (readyState < HAVE_CURRENT_DATA)
        // is not really running: start it so it stays loaded and in sync.
        if (!spent && (loaded || prev.paused || readyState < 2)) cmds.push('play');
        return cmds;
      }

      // (e) unmuted: ONE positional correction, on the unmute edge only (the
      // element ran inaudibly and may have fallen behind). A free-running
      // tail (the completion chime, elapsedMs frozen) is never re-positioned
      // — it plays to its natural end. Past this edge the element is never
      // seeked: while it is unmuted it IS the clock (tick `audioMs`), so
      // "drift" can only mean the element is not healthy — and seeking a
      // buffering element is exactly the stutter users heard.
      const drift = Math.abs(currentTime - elapsedSec);
      const becameUnmuted = pMuted && !nMuted;
      const positioned = !next.freeRunning;
      // A v2 practice has no skip-to-start: elapsedMs 0/absent is never a
      // legitimate seek target (the old planner emitted {seek:0} when the
      // element had advanced but the surface clock was still 0).
      if (becameUnmuted && positioned && elapsedMs > 0 && drift > driftSec) {
        cmds.push({ seek: elapsedMs });
        cmds.push('play');
        return cmds;
      }
      if (next.playing) {
        if (spent) return cmds; // a spent one-shot cue is never restarted
        // `load()` leaves the element paused, so a loaded source also starts.
        if (loaded || prev.paused) cmds.push('play');
      } else {
        cmds.push('pause');
      }
      return cmds;
    }

    // ═════════════════════════════════════════════════════════════════════
    // GIF frame planner (Task 8)
    //
    // Pure arithmetic mapping the decoded GIF frames onto the practice
    // clock. computeDiffSeries reduces consecutive frames to a 32×32
    // nearest-neighbour absolute-difference series; analyze classifies that
    // series as bilateral (two motion peaks split by a mid valley) or
    // unilateral (a single peak); currentFrameIndex eases the displayed
    // frame through each rep (hold locks the peak, move eases out cubic,
    // relax eases in/out sine, rhythmic cycles by reps). Unknown/empty
    // inputs return safe sentinels — never throw.
    // ═════════════════════════════════════════════════════════════════════

    const THUMB = 32;

    // One frame's 32×32 nearest-neighbour downscale. Grayscale byte arrays
    // (length w·h) and RGBA byte arrays (length w·h·4, first channel) are
    // both accepted; a plain number[] reads exactly like a Uint8Array.
    function thumbnailLuma(frame, w, h) {
      const out = new Float64Array(THUMB * THUMB);
      if (!frame || w < 1 || h < 1) return out;
      const stride = frame.length === w * h * 4 ? 4 : 1;
      for (let gy = 0; gy < THUMB; gy++) {
        const sy = Math.min(h - 1, Math.floor((gy * h) / THUMB));
        for (let gx = 0; gx < THUMB; gx++) {
          const sx = Math.min(w - 1, Math.floor((gx * w) / THUMB));
          out[gy * THUMB + gx] = frame[(sy * w + sx) * stride];
        }
      }
      return out;
    }

    /** computeDiffSeries(frames, w, h) → Float64Array (length max(0, N−1)) */
    function computeDiffSeries(frames, w, h) {
      const list = Array.isArray(frames) ? frames : [];
      const n = list.length;
      const out = new Float64Array(Math.max(0, n - 1));
      for (let i = 0; i < n - 1; i++) {
        const a = thumbnailLuma(list[i], w, h);
        const b = thumbnailLuma(list[i + 1], w, h);
        let sum = 0;
        for (let k = 0; k < THUMB * THUMB; k++) sum += Math.abs(a[k] - b[k]);
        out[i] = sum;
      }
      return out;
    }

    const diffSeqLen = (diffs) => (diffs && typeof diffs.length === 'number' ? diffs.length : 0);
    function maxOver(diffs, from, to) {
      let m = -Infinity;
      for (let i = from; i < to; i++) if (diffs[i] > m) m = diffs[i];
      return m;
    }

    /**
     * analyze(diffs, N) → {kind:'bilateral', split} | {kind:'unilateral', peakIdx}
     * N is the frame count (diffs has length N−1). A bilateral series has a
     * mid-section valley (< 0.42·max) flanked by two peaks (> 0.65·max) —
     * the split lands on that valley; otherwise the global peak index is the
     * unilateral peakIdx.
     */
    function analyze(diffs, N) {
      const L = diffSeqLen(diffs);
      if (!diffs || N < 3 || L < 2) return { kind: 'unilateral', peakIdx: 0 };

      let maxDiff = -Infinity;
      for (let i = 0; i < L; i++) maxDiff = Math.max(maxDiff, diffs[i]);
      if (!(maxDiff > 0)) return { kind: 'unilateral', peakIdx: 0 };

      let peakIdx = 0;
      for (let i = 1; i < L; i++) if (diffs[i] > diffs[peakIdx]) peakIdx = i;

      const lo = Math.min(Math.max(Math.floor(0.38 * N), 0), L - 1);
      const hi = Math.min(Math.max(Math.ceil(0.62 * N), lo), L - 1);

      let valleyIdx = lo;
      let valley = diffs[lo];
      for (let i = lo + 1; i <= hi; i++) {
        if (diffs[i] < valley) {
          valley = diffs[i];
          valleyIdx = i;
        }
      }

      const peakBefore = maxOver(diffs, 0, lo);
      const peakAfter = maxOver(diffs, hi + 1, L);
      if (valley < 0.42 * maxDiff && peakBefore > 0.65 * maxDiff && peakAfter > 0.65 * maxDiff) {
        return { kind: 'bilateral', split: valleyIdx };
      }
      return { kind: 'unilateral', peakIdx };
    }

    const easeOutCubic = (t) => 1 - Math.pow(1 - t, 3);
    const easeInOutSine = (t) => (1 - Math.cos(Math.PI * t)) / 2;

    // Shared rep timing: move → hold → relax, clamped to the last rep.
    function repTiming(ex, tSec) {
      const t = Math.max(0, Number(tSec) || 0);
      const moveSec = Number(ex?.practice?.moveSec) || 0;
      const holdSec = Number(ex?.practice?.holdSec) || 0;
      const relaxSec = Number(ex?.practice?.relaxSec) || 0;
      const reps = Math.max(1, Math.floor(Number(ex?.practice?.reps) || 1));
      const repTotal = moveSec + holdSec + relaxSec;
      if (repTotal <= 0) return { moveSec, holdSec, relaxSec, reps, repTotal, repIndex: 0, tInRep: 0 };
      const repIndex = Math.min(Math.floor(t / repTotal), reps - 1);
      return { moveSec, holdSec, relaxSec, reps, repTotal, repIndex, tInRep: t - repIndex * repTotal };
    }

    // The frame the ease in a rep should approach. Unilateral plans carry
    // peakIdx directly; bilateral plans key the first/second half off `split`.
    // (analyze returns only `split`, so the two halves are approximated
    // symmetrically; the live WebCodecs path in Task 10 may refine.)
    function peakFor(plan, repIndex) {
      if (!plan || plan.kind !== 'bilateral') return Number(plan?.peakIdx) || 0;
      const split = Math.max(1, Math.floor(Number(plan.split) || 1));
      const half = Math.max(1, Math.round(split / 2));
      return repIndex % 2 === 0 ? half : split + half;
    }

    /** currentFrameIndex(plan, ex, tSec) → idx (displayed frame)
     *  v2 (the library ships `phases[]`): `tSec` is an ABSOLUTE timeline
     *  second and the frame follows the phase on screen — see
     *  phaseFrameIndex. v1 (`ex.practice`): `tSec` is practice-relative and
     *  the frame follows the fixed move/hold/relax rep arithmetic. */
    function currentFrameIndex(plan, ex, tSec) {
      if (Array.isArray(ex?.phases) && ex.phases.length > 0) return phaseFrameIndex(plan, ex, tSec);
      const mode = ex?.practice?.mode || 'hold';
      if (mode === 'eye') return peakFor(plan, 0);
      const { moveSec, holdSec, relaxSec, repTotal, repIndex, tInRep } = repTiming(ex, tSec);
      if (repTotal <= 0) return 0;
      const peak = peakFor(plan, repIndex);
      if (tInRep < moveSec) {
        const p = moveSec > 0 ? tInRep / moveSec : 1;
        return Math.round(easeOutCubic(p) * peak);
      }
      if (tInRep < moveSec + holdSec) return peak; // hold locks the peak
      const p = relaxSec > 0 ? (tInRep - moveSec - holdSec) / relaxSec : 1;
      return Math.round(peak * (1 - easeInOutSine(p)));
    }

    // ── v2 timeline lookups: `phases[]` is the single time source for the
    // picture, the phase label and the set badge. Every `tSec` below is an
    // absolute timeline second — `session.elapsedMs / 1000`, the audio
    // clock — never practice-relative. ──

    /** phaseAt(ex, tSec) → the `phases[]` element whose [startSec, endSec)
     *  contains tSec — at an exact startSec the NEW phase wins — or null
     *  outside the practice window (onboarding, done bell, bad input). */
    function phaseAt(ex, tSec) {
      const phases = Array.isArray(ex?.phases) ? ex.phases : null;
      const t = Number(tSec);
      if (!phases || !Number.isFinite(t)) return null;
      for (let i = 0; i < phases.length; i++) {
        const phase = phases[i];
        const start = Number(phase?.startSec);
        const end = Number(phase?.endSec);
        if (Number.isFinite(start) && Number.isFinite(end) && t >= start && t < end) return phase;
      }
      return null;
    }

    // The phase vocabulary (design §3/§5). Fixed table, not locale strings;
    // never an English word — an unknown kind labels nothing.
    const PHASE_LABELS = {
      move: '慢慢到位',
      hold: '定格保持',
      relax: '慢慢回正',
      rest: '休息',
      contract: '收',
      inhale: '吸',
      exhale: '呼',
      raise: '抬',
      lower: '落',
      walk: '走动',
      gaze_blink: '远眺眨眼',
      rub_hands: '搓手',
      cup_warm: '温敷',
    };
    // `relax` is overloaded: an isometric skeleton releases the contraction
    // (放) where a stretch returns to neutral (慢慢回正). The skeleton tells
    // them apart.
    const ISOMETRIC_RELAX_LABEL = '放';
    const isometricSkeleton = (ex) => /^isometric/.test(String(ex?.skeleton || ''));

    /** phaseLabel(ex, phase) → the Chinese label of `phase.kind`
     *  ('' without a phase or for a kind outside the vocabulary). */
    function phaseLabel(ex, phase) {
      const kind = phase?.kind;
      if (kind === 'relax' && isometricSkeleton(ex)) return ISOMETRIC_RELAX_LABEL;
      return typeof kind === 'string' && Object.prototype.hasOwnProperty.call(PHASE_LABELS, kind) ? PHASE_LABELS[kind] : '';
    }

    const SIDE_LABELS = { right: '右', left: '左' };
    const sideLabel = (side) =>
      typeof side === 'string' && Object.prototype.hasOwnProperty.call(SIDE_LABELS, side) ? SIDE_LABELS[side] : '';

    /** setCount(ex) → how many distinct `set` values phases[] carries (0 when none). */
    function setCount(ex) {
      const sets = new Set();
      for (const phase of Array.isArray(ex?.phases) ? ex.phases : []) {
        const set = Number(phase?.set);
        if (Number.isFinite(set) && set > 0) sets.add(set);
      }
      return sets.size;
    }

    /** setLabel(phase, ex) → '右 · 1/2' when both `set` and `side` are on the
     *  phase (the exercise supplies the set count), the side alone when only
     *  `side` is, '' otherwise. */
    function setLabel(phase, ex) {
      if (!phase || typeof phase !== 'object') return '';
      const side = sideLabel(phase.side);
      const set = Number(phase.set);
      const total = ex ? setCount(ex) : 0;
      if (side && Number.isFinite(set) && set > 0 && total > 1) return `${side} · ${set}/${total}`;
      return side;
    }

    /** maxPhaseField(ex, field) → the largest finite `phases[][field]` (0 when absent). */
    function maxPhaseField(ex, field) {
      let max = 0;
      for (const phase of Array.isArray(ex?.phases) ? ex.phases : []) {
        const value = Number(phase?.[field]);
        if (Number.isFinite(value) && value > max) max = value;
      }
      return max;
    }

    /** progressLabel(ex, phase) → the HUD's set/rep badge: the set label,
     *  else '第 n / N 组' (sets without sides), else '第 n / N 次' (reps),
     *  else '第 n / N 轮' (breath cycles), else ''. */
    function progressLabel(ex, phase) {
      const sets = setLabel(phase, ex);
      if (sets) return sets;
      const set = Number(phase?.set);
      const setTotal = setCount(ex);
      if (set > 0 && setTotal > 1) return `第 ${set} / ${setTotal} 组`;
      const rep = Number(phase?.rep);
      if (rep > 0) return `第 ${rep} / ${Math.max(1, maxPhaseField(ex, 'rep'))} 次`;
      const cycle = Number(phase?.cycle);
      if (cycle > 0) return `第 ${cycle} / ${Math.max(1, maxPhaseField(ex, 'cycle'))} 轮`;
      return '';
    }

    // ── the lock plan: which decoded frame is the peak POSE ──

    const MOTION_FLOOR_RATIO = 0.15; // a frame-to-frame change ≤ 15% of the largest one = holding still

    /**
     * planLock(diffs, N, peakHint) → {kind, peakIdx, split, source}
     *   diffs = computeDiffSeries(frames) (length N−1); peakHint =
     *   `visual.peakFrameHint` (0..1 fraction of the loop, default 0.5).
     *   The frame `hold` freezes on — the peak pose — is read off the
     *   evidence first and the prior second (the design leaves the
     *   precedence to the builder; this is it):
     *   1. fewer than two frames → frame 0 ('single');
     *   2. no motion at all → round(hint·(N−1)) ('prior');
     *   3. static runs — consecutive diffs at or under the motion floor —
     *      are poses; the run whose centre lies nearest the hint is the
     *      hold, its first frame the peak ('static');
     *   4. motion that never stops (an out-and-back loop) turns where it is
     *      slowest: the local minimum nearest the hint ('turn'); when that
     *      turn disagrees with the authored hint by more than one frame, the
     *      hint frame wins ('hint') — the diff analysis only locates a pose
     *      it can trust, it never overrides a clear prior.
     *   `kind`/`split` keep analyze()'s bilateral/unilateral reading for
     *   diagnostics. The lock itself is ONE pose: both sets of a bilateral
     *   exercise share the GIF and the single hint the library carries.
     *   Total: never throws, the frame index is always within [0, N−1].
     */
    function planLock(diffs, N, peakHint) {
      const count = Number(N);
      const frames = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
      const base = analyze(diffs, frames);
      const plan = { kind: base.kind, peakIdx: 0, split: base.split ?? null, source: 'single' };
      if (frames < 2) return plan;
      const rawHint = Number(peakHint);
      const hint = Number.isFinite(rawHint) ? Math.min(1, Math.max(0, rawHint)) : 0.5;
      const hintIdx = hint * (frames - 1);
      const series = diffs && typeof diffs.length === 'number' ? diffs : [];
      const length = series.length;
      let max = 0;
      for (let i = 0; i < length; i++) if (series[i] > max) max = series[i];
      if (!(max > 0)) {
        plan.peakIdx = Math.round(hintIdx);
        plan.source = 'prior';
        return plan;
      }
      const floor = MOTION_FLOOR_RATIO * max;
      const runs = [];
      let run = null;
      for (let i = 0; i < length; i++) {
        if (series[i] <= floor) {
          if (!run) run = { start: i, end: i };
          else run.end = i;
        } else if (run) {
          runs.push(run);
          run = null;
        }
      }
      if (run) runs.push(run);
      if (runs.length > 0) {
        let best = runs[0];
        let bestDistance = Infinity;
        for (const candidate of runs) {
          const distance = Math.abs((candidate.start + candidate.end) / 2 - hintIdx);
          if (distance < bestDistance) {
            bestDistance = distance;
            best = candidate;
          }
        }
        plan.peakIdx = Math.min(frames - 1, best.start);
        plan.source = 'static';
        return plan;
      }
      let turn = -1;
      let turnDistance = Infinity;
      for (let i = 0; i < length; i++) {
        const left = i > 0 ? series[i - 1] : Infinity;
        const right = i < length - 1 ? series[i + 1] : Infinity;
        if (series[i] > left || series[i] > right) continue;
        const distance = Math.abs(i - hintIdx);
        if (distance < turnDistance) {
          turnDistance = distance;
          turn = i;
        }
      }
      // Continuous motion with no static pose to snap to. The authored
      // `visual.peakFrameHint` is the primary evidence here: on the shipped
      // 12-frame loops the motion-trail frames (a ghosted head) make the diff
      // "turn" land on frame 4, two frames before the asset's own 1s clean
      // hold at round(0.5 · 11) = 6. When the hint and the turn agree (within
      // one frame) the diff evidence wins; otherwise the hint does, and the
      // turn is only the fallback when no usable hint was supplied.
      const hinted = Math.round(hintIdx);
      const turned = turn >= 0 ? Math.min(frames - 1, turn + 1) : null;
      if (turned === null) {
        plan.peakIdx = hinted;
        plan.source = 'prior';
        return plan;
      }
      const hintLeads = Number.isFinite(rawHint) && Math.abs(hinted - turned) > 1;
      plan.peakIdx = hintLeads ? hinted : turned;
      plan.source = hintLeads ? 'hint' : 'turn';
      return plan;
    }

    // How a phase kind moves the frame between the opening pose (0) and the
    // peak pose. Kinds without an entry (and unknown ones) hold the peak.
    const PHASE_FRAME_MOTION = {
      // 慢慢到位 is spoken across the WHOLE move phase: ease-in-out sine is
      // still visibly travelling at 35% (a cubic ease is already ~73% done
      // there, so the figure arrived while the voice was still talking).
      move: 'in-sine',
      hold: 'peak',
      relax: 'out-sine',
      rest: 'zero',
      contract: 'peak',
      raise: 'in-sine',
      lower: 'out-sine',
      inhale: 'in-sine',
      exhale: 'out-sine',
    };

    /** phaseProgress(phase, tSec) → 0..1 inside the phase (clamped). */
    function phaseProgress(phase, tSec) {
      const start = Number(phase?.startSec);
      const end = Number(phase?.endSec);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return 1;
      return Math.min(1, Math.max(0, (tSec - start) / (end - start)));
    }

    /** phaseFrameIndex(plan, ex, tSec) → the frame for the phase at tSec:
     *  move eases out to the peak, hold locks it, relax eases back to the
     *  opening frame, rest keeps it, raise/lower run the rhythm. Outside
     *  every phase the figure waits at the opening frame. */
    function phaseFrameIndex(plan, ex, tSec) {
      const peak = Math.max(0, Math.floor(Number(plan?.peakIdx) || 0));
      const phase = phaseAt(ex, tSec);
      if (!phase) return 0;
      const p = phaseProgress(phase, tSec);
      const motion = Object.prototype.hasOwnProperty.call(PHASE_FRAME_MOTION, phase.kind) ? PHASE_FRAME_MOTION[phase.kind] : 'peak';
      switch (motion) {
        case 'zero':
          return 0;
        case 'in-cubic':
          return Math.round(easeOutCubic(p) * peak);
        case 'in-sine':
          return Math.round(easeInOutSine(p) * peak);
        case 'out-sine':
          return Math.round(peak * (1 - easeInOutSine(p)));
        default:
          return peak;
      }
    }

    const GifFramePlanner = { computeDiffSeries, analyze, currentFrameIndex, planLock };

    // ═════════════════════════════════════════════════════════════════════
    // Overlay stylesheet (Task 8 fix)
    //
    // The overlay ships its CSS inside the bundle: `STYLE_TEXT` is the whole
    // stylesheet and `injectStyles(doc)` mounts it as a single <style> in the
    // document head, returning the cleanup apply() wires through ctx.effect.
    // Isolation is by prefix, not Shadow DOM (design ruling): every selector
    // lives under the `.vibefit-overlay` root so host styles never leak in
    // and nothing here reaches host globals. The host `shell.overlay` layer
    // is `position:absolute; inset:0; pointer-events:none` and restores
    // pointer events on direct children only — the root pins itself to the
    // viewport's bottom-right and re-asserts pointer-events on every control.
    // ═════════════════════════════════════════════════════════════════════

    const STYLE_ID = 'vibefit-styles';

    const STYLE_TEXT = `
/* pointer events first: the shell.overlay layer disables them and only
   restores direct children — the root and every control opt back in. */
.vibefit-overlay, .vibefit-overlay * { pointer-events: auto; }

/* ── root: pinned to the viewport's bottom-right (prototype L178) ── */
.vibefit-overlay {
  position: fixed;
  right: 24px;
  bottom: 80px;
  z-index: 1;
  max-width: calc(100vw - 48px);
  color: #0F172A;
  font-family: Inter, -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif;
  font-size: 12px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
  user-select: none;
  -webkit-user-select: none;
}
.vibefit-overlay *,
.vibefit-overlay *::before,
.vibefit-overlay *::after { box-sizing: border-box; }
/* Element resets at zero added specificity (:where) so the class rules
   below always win regardless of order. */
.vibefit-overlay :where(h3, p) { margin: 0; }
.vibefit-overlay :where(button) {
  font: inherit;
  color: inherit;
  margin: 0;
  padding: 0;
  border: 0;
  background: none;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}
.vibefit-overlay :where(button:disabled) { cursor: default; }
.vibefit-icon { display: block; width: 16px; height: 16px; flex: none; } /* lucide w-4 h-4 */

/* ── pill (studio-pill + L181–189) ── */
.vibefit-pill {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 14px 8px 10px;
  border-radius: 9999px;
  background: rgba(255, 255, 255, 0.96);
  backdrop-filter: blur(16px);
  -webkit-backdrop-filter: blur(16px);
  box-shadow: 0 12px 30px -6px rgba(15, 23, 42, 0.12), 0 0 0 1px rgba(15, 23, 42, 0.08);
  color: #1E293B;
  transition: transform 0.15s ease, box-shadow 0.15s ease;
}
.vibefit-pill:hover { transform: translateY(-1px); }
.vibefit-pill-dot { flex: none; width: 8px; height: 8px; border-radius: 9999px; background: #0D9488; }
.vibefit-pill-title { font-size: 12px; font-weight: 500; white-space: nowrap; }
.vibefit-pill-badge {
  padding: 2px 6px;
  border-radius: 9999px;
  background: #F1F5F9;
  color: #475569;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', 'Courier New', monospace;
  font-size: 11px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}
/* ── the pill rail (v2, design §5): collapsed against the right screen edge
   by default — a 6px rounded handle is all that shows — and slid out on
   hover, while the overlay says it is open (data-pill-open) or while it
   holds keyboard focus. It sits flush with the edge (right: 0) on purpose:
   the handle is what stays visible AND the expanded pill keeps the hovering
   pointer inside it (a 24px margin would make hover flicker). The hub,
   preview and practice cards are untouched: they keep the 24px margin. ── */
.vibefit-overlay[data-view="pill"] {
  right: 0;
  transform: translateX(calc(100% - 6px));
  transition: transform 0.25s ease;
}
.vibefit-overlay[data-view="pill"]:hover,
.vibefit-overlay[data-view="pill"][data-pill-open="true"],
.vibefit-overlay[data-view="pill"]:focus-within { transform: none; }
/* The handle is white on whatever the host paints behind it: a crisper ring
   and a soft glow to its left keep the 6px findable on a light page. */
.vibefit-overlay[data-view="pill"] .vibefit-pill {
  box-shadow:
    0 12px 30px -6px rgba(15, 23, 42, 0.12),
    0 0 0 1px rgba(15, 23, 42, 0.14),
    -6px 0 16px -6px rgba(15, 23, 42, 0.3);
}

/* ── card shell: studio-card rounded-[24px] (L193 / L229) ── */
.vibefit-overlay[data-view="hub"],
.vibefit-overlay[data-view="practice"],
.vibefit-overlay[data-view="celebrating"] {
  width: 400px;
  background: #FFFFFF;
  border-radius: 24px;
  overflow: hidden;
  box-shadow:
    0 28px 70px -14px rgba(15, 23, 42, 0.16),
    0 10px 24px -8px rgba(15, 23, 42, 0.07),
    0 0 0 1px rgba(15, 23, 42, 0.07);
  transition: width 0.3s ease;
}
.vibefit-overlay[data-view="practice"],
.vibefit-overlay[data-view="celebrating"] { width: 416px; }

/* ── preview card (v2, design §5): a 260px card with the announcement, the
   countdown in big type and 「跳过」 ── */
.vibefit-overlay[data-view="preview"] {
  width: 260px;
  background: #FFFFFF;
  border-radius: 24px;
  overflow: hidden;
  box-shadow:
    0 28px 70px -14px rgba(15, 23, 42, 0.16),
    0 10px 24px -8px rgba(15, 23, 42, 0.07),
    0 0 0 1px rgba(15, 23, 42, 0.07);
}
.vibefit-preview { padding: 18px 18px 16px; background: #FFFFFF; }
.vibefit-preview-text { font-size: 14px; font-weight: 600; color: #0F172A; line-height: 1.5; }
.vibefit-preview-move { margin-top: 4px; font-size: 11px; color: #64748B; line-height: 1.333; }
.vibefit-preview-countdown {
  margin-top: 10px;
  font-size: 44px;
  line-height: 1;
  font-weight: 600;
  letter-spacing: -0.025em;
  color: #0F172A;
  font-variant-numeric: tabular-nums;
}
.vibefit-preview .vibefit-countdown-unit { margin-left: 4px; font-size: 14px; }
.vibefit-preview-skip {
  margin-top: 12px;
  padding: 6px 14px;
  border-radius: 12px;
  background: #0F172A;
  color: #FFFFFF;
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  transition: background-color 0.15s ease;
}
.vibefit-preview-skip:hover { background: #1E293B; }
.vibefit-preview .vibefit-progress { margin-top: 14px; border-radius: 9999px; }

/* ── speaker / close (w-8 h-8 rounded-full; L203–208, L249–258, L1141–1156) ── */
.vibefit-mute,
.vibefit-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border-radius: 9999px;
  background: transparent;
  color: #94A3B8;
  transition: color 0.15s ease, background-color 0.15s ease;
}
.vibefit-mute:hover,
.vibefit-close:hover { color: #334155; background: #F1F5F9; }
.vibefit-mute[data-muted="false"] { background: #F0FDFA; color: #0F766E; }
.vibefit-mute[data-muted="false"]:hover { background: #CCFBF1; }
.vibefit-hub-actions,
.vibefit-card-actions { display: flex; align-items: center; gap: 4px; flex: none; }

/* ── hub head (L194–210) ── */
.vibefit-hub-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 16px 20px 12px;
  border-bottom: 1px solid #F1F5F9;
}
.vibefit-hub-head-text { min-width: 0; }
.vibefit-hub-title { font-size: 15px; font-weight: 600; color: #0F172A; line-height: 1.333; white-space: nowrap; }
.vibefit-hub-subtitle { margin-top: 2px; font-size: 11px; color: #94A3B8; line-height: 1.333; }

/* ── hub move list (v2): one flat grid in data.tiers order (light first), no
   tier word or icon anywhere. A tile is a start button (zhName + posture +
   ✓ once done) with a small ? beside it; an open ? shows a detail line
   under the tile (contraindication + evidence summary). ── */
.vibefit-hub-list { padding: 14px; max-height: 420px; overflow-y: auto; }
.vibefit-hub-list::-webkit-scrollbar { width: 5px; height: 5px; }
.vibefit-hub-list::-webkit-scrollbar-thumb { background: rgba(148, 163, 184, 0.3); border-radius: 9999px; }
.vibefit-move-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
.vibefit-move {
  position: relative;
  min-width: 0;
  border-radius: 12px;
  background: #F8FAFC;
  border: 1px solid rgba(226, 232, 240, 0.6);
  text-align: left;
  transition: background-color 0.15s ease;
}
.vibefit-move:hover { background: #F1F5F9; }
.vibefit-move[data-done="true"] { border-color: rgba(153, 246, 228, 0.8); background: rgba(240, 253, 250, 0.3); }
.vibefit-move-start {
  display: block;
  width: 100%;
  min-width: 0;
  padding: 7px 30px 7px 10px;
  border-radius: 12px;
  text-align: left;
}
.vibefit-move-name {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  font-weight: 500;
  color: #1E293B;
}
.vibefit-move-posture { display: block; margin-top: 2px; font-size: 10px; color: #94A3B8; }
.vibefit-move-done {
  position: absolute;
  top: 6px;
  right: 26px;
  font-size: 11px;
  font-weight: 600;
  color: #0D9488;
}
.vibefit-move-help {
  position: absolute;
  top: 3px;
  right: 3px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border-radius: 9999px;
  color: #94A3B8;
  font-size: 11px;
  font-weight: 600;
  transition: background-color 0.15s ease, color 0.15s ease;
}
.vibefit-move-help:hover,
.vibefit-move-help[data-open="true"] { background: #E2E8F0; color: #0F172A; }
/* the open ?: a full-width line right under its tile */
.vibefit-move-detail {
  grid-column: 1 / -1;
  padding: 10px 12px;
  border-radius: 12px;
  background: #FFFFFF;
  border: 1px solid #E2E8F0;
  box-shadow: 0 4px 12px -4px rgba(15, 23, 42, 0.08);
  font-size: 11px;
  line-height: 1.5;
}
.vibefit-detail-line { display: flex; align-items: flex-start; gap: 6px; color: #334155; }
.vibefit-detail-line + .vibefit-detail-line,
.vibefit-detail-cite { margin-top: 6px; }
.vibefit-detail-contra { color: #B45309; }
.vibefit-detail-tag { flex: none; padding: 0 6px; border-radius: 9999px; font-size: 10px; font-weight: 600; line-height: 16px; }
.vibefit-detail-contra-tag { background: #FEF3C7; color: #B45309; }
.vibefit-detail-evidence-tag { background: #F0FDFA; color: #0F766E; }
.vibefit-detail-cite { font-size: 10px; color: #94A3B8; }

/* ── hub foot (L216–225) ── */
.vibefit-hub-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 12px 16px;
  background: rgba(248, 250, 252, 0.8);
  border-top: 1px solid #F1F5F9;
}
.vibefit-hub-note { font-size: 11px; color: #64748B; }
.vibefit-random {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 14px;
  border-radius: 12px;
  background: #0F172A;
  color: #FFFFFF;
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  transition: background-color 0.15s ease;
}
.vibefit-random:hover { background: #1E293B; }
.vibefit-random:disabled { opacity: 0.5; }
.vibefit-random .vibefit-icon { width: 14px; height: 14px; } /* w-3.5 h-3.5 */

/* ── practice card head (L232–262) ── */
.vibefit-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 16px 20px 10px;
  background: #FFFFFF;
}
.vibefit-card-head-text { display: flex; align-items: center; gap: 8px; min-width: 0; }
.vibefit-exercise-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 14px;
  font-weight: 600;
  color: #0F172A;
}
.vibefit-posture-badge {
  flex: none;
  padding: 2px 6px;
  border-radius: 4px;
  background: #F0FDFA;
  color: #0F766E;
  font-size: 10px;
  font-weight: 500;
  white-space: nowrap;
}

/* ── media stage: ONE practice-size window from the first frame ──
   The card used to open at 160px and grow at practiceStartSec; the user
   asked for one card and one layout, so the stage is 256px in every phase
   and the height never transitions. */
.vibefit-media {
  position: relative;
  width: 100%;
  height: 256px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: #FFFFFF;
  overflow: hidden;
}
.vibefit-audio { display: none; }
.vibefit-media-loading {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 0 24px;
  text-align: center;
  font-size: 12px;
  color: #94A3B8;
}
.vibefit-spinner {
  width: 20px;
  height: 20px;
  border-radius: 9999px;
  border: 2px solid #E2E8F0;
  border-top-color: #0D9488;
  animation: vibefit-spin 1s linear infinite; /* animate-spin */
}
@keyframes vibefit-spin { to { transform: rotate(360deg); } }
.vibefit-media-hint { font-size: 11px; color: #94A3B8; }
.vibefit-gif {
  height: 100%;
  width: auto;
  max-width: 100%;
  object-fit: contain;
  user-select: none;
  -webkit-user-drag: none;
}
.vibefit-gif[data-pending="true"] { display: none; } /* mounted (so it loads) but unseen until onLoad */
/* ── M60: the picture shows the side the badge names ──
   A third-party loop stretches one side of its figure only; while the badge
   names the other side the canvas/img is mirrored. The wrapper keeps its own
   orientation: its loading spinner and hint text would read backwards. */
.vibefit-media-mirrored .vibefit-canvas,
.vibefit-media-mirrored .vibefit-gif { transform: scaleX(-1); }

/* ── v2 visual shell: one wrapper per media area, the mode says what is
   inside (canvas | img | svg | ring) and the state where it is ── */
.vibefit-visual {
  position: relative;
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
}
.vibefit-canvas {
  display: block;
  height: 100%;
  width: auto;
  max-width: 100%;
  object-fit: contain;
}
.vibefit-canvas[data-pending="true"] { position: absolute; visibility: hidden; } /* mounted (refs, the frame loop) but unseen until the frames are in */
/* The <svg> lives in a shadow root on the stage (its own <style> must never
   reach the host document), so it is sized by its own width/height
   attributes; the stage only centers it. */
.vibefit-svg-stage {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
}

/* ── ring stage (v2): breathing ring / eye halo / palm halo / placeholder ── */
.vibefit-ring-stage {
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 0 24px;
  text-align: center;
  background: linear-gradient(to bottom, #FFFFFF, rgba(240, 253, 250, 0.4));
}
.vibefit-halo-wrap { position: relative; width: 112px; height: 112px; display: flex; align-items: center; justify-content: center; }
.vibefit-halo { position: absolute; border-radius: 9999px; transform-origin: center; animation: vibefit-breathe 6s ease-in-out infinite; }
.vibefit-halo-a { inset: 0; background: rgba(45, 212, 191, 0.15); }
.vibefit-halo-b { inset: 12px; background: rgba(20, 184, 166, 0.15); animation-delay: -1.5s; }
/* a clock-driven ring: the frame loop owns the transform, so the decorative
   animation must not fight it (animations win over inline transforms) */
.vibefit-halo-wrap[data-drive="timeline"] .vibefit-halo { animation: none; }
.vibefit-halo-wrap[data-drive="timeline"] .vibefit-halo-a,
.vibefit-halo-wrap[data-drive="timeline"] .vibefit-halo-b { transform: scale(0.55); } /* = rest (amount 0) until the loop speaks */
.vibefit-ring-core {
  position: relative;
  width: 64px;
  height: 64px;
  border-radius: 9999px;
  background: radial-gradient(circle at 50% 35%, #99F6E4 0%, #2DD4BF 45%, #0D9488 100%);
  box-shadow: 0 6px 18px -6px rgba(13, 148, 136, 0.45);
  transform: scale(0.6);
}
.vibefit-halo-wrap[data-drive="idle"] .vibefit-ring-core { animation: vibefit-breathe 6s ease-in-out infinite; }
.vibefit-eye-icon {
  position: relative;
  width: 56px;
  height: 56px;
  border-radius: 9999px;
  background: rgba(13, 148, 136, 0.1);
  border: 1px solid rgba(13, 148, 136, 0.3);
  color: #0F766E;
  display: flex;
  align-items: center;
  justify-content: center;
}
.vibefit-eye-icon .vibefit-icon { width: 24px; height: 24px; } /* w-6 h-6 */
.vibefit-palm-icon {
  position: relative;
  width: 56px;
  height: 56px;
  border-radius: 9999px;
  background: rgba(13, 148, 136, 0.1);
  border: 1px solid rgba(13, 148, 136, 0.3);
  color: #0F766E;
  display: flex;
  align-items: center;
  justify-content: center;
}
.vibefit-palm-icon .vibefit-icon { width: 28px; height: 28px; }
/* palm halo: the hands pulse fast while rubbing, slowly while cupping (CSS-driven) */
.vibefit-halo-wrap[data-pulse="fast"] .vibefit-palm-icon { animation: vibefit-pulse-fast 0.8s ease-in-out infinite; }
.vibefit-halo-wrap[data-pulse="slow"] .vibefit-palm-icon { animation: vibefit-pulse-slow 3.2s ease-in-out infinite; }
.vibefit-halo-wrap[data-pulse="fast"] .vibefit-halo { animation-duration: 1.6s; }
.vibefit-halo-wrap[data-pulse="slow"] .vibefit-halo { animation-duration: 5s; }
.vibefit-breathing-text { margin-top: 10px; font-size: 13px; font-weight: 500; color: #334155; line-height: 1.5; text-align: center; }
.vibefit-ring-stage .vibefit-media-hint { margin-top: 4px; }
@keyframes vibefit-breathe {
  0%, 100% { transform: scale(0.88); opacity: 0.55; }
  50% { transform: scale(1.14); opacity: 0.95; }
}
@keyframes vibefit-pulse-fast {
  0%, 100% { transform: scale(1); }
  50% { transform: scale(1.12); }
}
@keyframes vibefit-pulse-slow {
  0%, 100% { transform: scale(1); }
  50% { transform: scale(1.06); }
}

/* ── quick-peek popover (L327–333) ── */
.vibefit-peek {
  position: absolute;
  left: 16px;
  right: 16px;
  bottom: 8px;
  z-index: 20;
  padding: 14px;
  border-radius: 16px;
  background: rgba(255, 255, 255, 0.96);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  border: 1px solid #E2E8F0;
  box-shadow: 0 10px 15px -3px rgba(0, 0, 0, 0.1), 0 4px 6px -4px rgba(0, 0, 0, 0.1); /* shadow-lg */
  font-size: 12px;
  text-align: left;
}
.vibefit-peek-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 6px; }
.vibefit-peek-title { font-size: 12px; font-weight: 600; color: #0F172A; }
.vibefit-peek-close { font-size: 12px; color: #94A3B8; transition: color 0.15s ease; }
.vibefit-peek-close:hover { color: #334155; }
.vibefit-peek-list > * + * { margin-top: 6px; }
.vibefit-peek-step { display: flex; align-items: baseline; gap: 6px; line-height: 1.625; }
.vibefit-peek-tag { flex: none; font-size: 11px; font-weight: 500; color: #0D9488; white-space: nowrap; }
.vibefit-peek-item { font-size: 11px; font-weight: 600; color: #1E293B; }
.vibefit-peek-contra { display: flex; align-items: flex-start; gap: 6px; margin-top: 8px; padding-top: 8px; border-top: 1px solid #F1F5F9; font-size: 11px; line-height: 1.5; color: #B45309; }
.vibefit-peek-contra-tag { flex: none; padding: 0 6px; border-radius: 9999px; background: #FEF3C7; font-size: 10px; font-weight: 600; line-height: 16px; }

/* ── completion overlay (L336–342) ── */
.vibefit-celebrating {
  position: absolute;
  inset: 0;
  z-index: 30;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 0 24px;
  text-align: center;
  background: rgba(255, 255, 255, 0.96);
  backdrop-filter: blur(2px);
  -webkit-backdrop-filter: blur(2px);
}
.vibefit-celebrate-icon {
  width: 48px;
  height: 48px;
  margin-bottom: 10px;
  border-radius: 9999px;
  background: #F0FDFA;
  color: #0D9488;
  display: flex;
  align-items: center;
  justify-content: center;
}
.vibefit-celebrate-icon .vibefit-icon { width: 24px; height: 24px; }
.vibefit-celebrate-text { font-size: 15px; font-weight: 600; color: #0F172A; line-height: 1.333; }
.vibefit-celebrate-sub { margin-top: 4px; font-size: 12px; color: #64748B; line-height: 1.333; }

/* ── one-stage info strip: teaching ↔ doing swap inside a fixed box ──
   The card keeps ONE layout from t=0: media at practice size, then this
   92px border-box strip, then the progress hairline. Only the strip's
   contents change at practiceStartSec, so the media and card never resize. */
.vibefit-info-strip {
  position: relative;
  height: 92px;
  box-sizing: border-box;
  padding: 6px 20px 5px;
  background: #FFFFFF;
  border-top: 1px solid #F1F5F9;
  overflow: hidden;
}
.vibefit-info-strip[data-mode="doing"] { display: flex; align-items: center; padding: 0; }
.vibefit-teach { height: 100%; display: flex; flex-direction: column; gap: 2px; }
.vibefit-teach-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 16px; }
.vibefit-step-tag { font-size: 11px; font-weight: 600; line-height: 16px; color: #0F766E; white-space: nowrap; }
.vibefit-skip {
  flex: none;
  padding: 1px 6px;
  border-radius: 8px;
  background: transparent;
  color: #0F766E;
  font-size: 11px;
  font-weight: 500;
  line-height: 16px;
  white-space: nowrap;
  transition: background-color 0.15s ease;
}
.vibefit-skip:hover { background: #F0FDFA; }
.vibefit-step-card {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  justify-content: center;
  overflow: hidden;
}
.vibefit-step-text {
  font-size: 13px;
  font-weight: 600;
  color: #0F172A;
  line-height: 1.25;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
}
.vibefit-step-detail {
  margin-top: 1px;
  font-size: 10.5px;
  color: #64748B;
  line-height: 1.3;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
}
.vibefit-steps { display: grid; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); gap: 6px; }
.vibefit-step-bar { height: 3px; border-radius: 9999px; background: #F1F5F9; overflow: hidden; }
.vibefit-step-fill { height: 100%; background: #0D9488; transition: width 0.1s ease; }
.vibefit-step[data-active="true"] .vibefit-step-bar { background: #CCFBF1; }
.vibefit-contraindication { display: flex; align-items: flex-start; gap: 6px; font-size: 10.5px; line-height: 14px; color: #B45309; }
.vibefit-contraindication-tag { flex: none; padding: 0 5px; border-radius: 9999px; background: #FEF3C7; font-size: 9.5px; font-weight: 600; line-height: 14px; }

/* ── practice HUD (L397–439), now the strip's doing contents ── */
.vibefit-practice { width: 100%; background: #FFFFFF; }
.vibefit-practice-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 14px 20px; }
.vibefit-practice-left { display: flex; align-items: baseline; gap: 12px; min-width: 0; }
.vibefit-countdown-group { display: flex; align-items: baseline; gap: 2px; }
.vibefit-countdown {
  font-size: 30px;
  line-height: 1; /* leading-none */
  font-weight: 600;
  letter-spacing: -0.025em; /* tracking-tight */
  color: #0F172A;
  font-variant-numeric: tabular-nums;
}
.vibefit-countdown-unit { font-size: 12px; font-weight: 500; color: #94A3B8; }
.vibefit-phase-group { display: flex; align-items: center; gap: 6px; }
.vibefit-phase-label {
  padding: 2px 10px;
  border-radius: 6px; /* rounded-md */
  border: 1px solid transparent;
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
  background: #0D9488;
  color: #FFFFFF;
}
.vibefit-phase-label[data-kind="move"] { background: #F0FDFA; color: #115E59; border-color: #99F6E4; }
.vibefit-phase-label[data-kind="relax"],
.vibefit-phase-label[data-kind="rest"],
.vibefit-phase-label[data-kind="exhale"],
.vibefit-phase-label[data-kind="lower"] { background: #F1F5F9; color: #334155; }
.vibefit-phase-label[data-kind="done"] { background: #F1F5F9; color: #475569; }
.vibefit-rep-badge {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', 'Courier New', monospace;
  font-size: 12px;
  color: #94A3B8;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.vibefit-practice-actions { display: flex; align-items: center; gap: 6px; flex: none; }
.vibefit-help {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border-radius: 9999px;
  border: 1px solid #E2E8F0;
  background: transparent;
  color: #64748B;
  font-size: 12px;
  font-weight: 600;
  transition: background-color 0.15s ease, color 0.15s ease;
}
.vibefit-help:hover,
.vibefit-help[data-open="true"] { background: #F8FAFC; color: #0F172A; }
.vibefit-progress { width: 100%; height: 4px; background: #F1F5F9; overflow: hidden; }
.vibefit-progress-fill { height: 100%; background: #0D9488; transition: width 0.15s ease; }

@media (prefers-reduced-motion: reduce) {
  .vibefit-halo,
  .vibefit-spinner,
  .vibefit-ring-core,
  .vibefit-palm-icon { animation: none; }
  .vibefit-media,
  .vibefit-step-fill,
  .vibefit-progress-fill,
  .vibefit-pill,
  .vibefit-overlay[data-view="hub"],
  .vibefit-overlay[data-view="practice"],
  .vibefit-overlay[data-view="celebrating"] { transition: none; }
  .vibefit-overlay[data-view="pill"] { transition: none; }
}
`;

    /**
     * injectStyles(doc) → cleanup
     * Mounts `<style id="vibefit-styles" data-plugin="vibefit">` with the
     * full stylesheet in `doc.head`. Idempotent: an existing element is
     * reused and still returned a cleanup. Without a usable document (no
     * `<head>`/createElement — test doubles, SSR) nothing is injected and a
     * no-op cleanup comes back: the overlay still renders, just unstyled.
     */
    function injectStyles(doc) {
      const noop = () => {};
      if (
        !doc ||
        typeof doc.createElement !== 'function' ||
        !doc.head ||
        typeof doc.head.appendChild !== 'function'
      ) {
        return noop;
      }
      let el = typeof doc.getElementById === 'function' ? doc.getElementById(STYLE_ID) : null;
      if (!el) {
        el = doc.createElement('style');
        el.id = STYLE_ID;
        if (typeof el.setAttribute === 'function') el.setAttribute('data-plugin', 'vibefit');
        el.textContent = STYLE_TEXT;
        doc.head.appendChild(el);
      }
      let removed = false;
      return () => {
        if (removed) return;
        removed = true;
        if (el.parentNode && typeof el.parentNode.removeChild === 'function') el.parentNode.removeChild(el);
        else if (typeof el.remove === 'function') el.remove();
      };
    }

    // ═════════════════════════════════════════════════════════════════════
    // Overlay renderer (Task 8; v2 migration: Tasks 3 and 4)
    //
    // renderVibeFit(h, ui, data, str, handlers, view) → vdom is pure: `h` is
    // React.createElement, `ui` the store snapshot, `data` the exercise
    // library (v2: `exercises[]`, `tiers`, `policy`, `commonAudio`), `str`
    // merged over the Chinese defaults below (locale/*.json mirror these
    // keys; the library's policy.uiCopy wins for the pill label and the hub
    // title), `handlers` the callbacks and `view` the component-local UI
    // state ({peekOpen, gifStatus, pillOpen, hubHelp}).
    //
    // v2 — one timeline for text, picture and sound. Every second below is
    // `session.elapsedMs / 1000`, the audio clock: an ABSOLUTE timeline
    // second looked up in the library, never practice-relative.
    //   - teaching = tSec < timeline.practiceStartSec; the cue on screen is
    //     the latest introCue whose cardSwitchAtSec ≤ tSec. Teaching is a
    //     CONTENT mode of the one fixed info strip, not a second card
    //     layout: the media is practice-size from t=0 and never resizes;
    //   - the phase label, the set/rep badge and the picture read the
    //     phases[] element under tSec (phaseAt); the practice is over at
    //     timeline.bellDoneAtSec ("完成");
    //   - "today n/N" counts the completion log (Σ completedByTier[tier]
    //     .length) against the policy's dailyTargetTotal (Σ dailyMax);
    //   - the pill is a rail collapsed against the right edge (design §5),
    //     the preview card announces the next break for 10s and any input
    //     drops it, and the hub lists the moves flat in data.tiers order —
    //     no tier word, icon or code — with a `?` per tile for the
    //     contraindication and the evidence summary;
    //   - the media area branches on visual.type: gif → the WebCodecs frame
    //     locker on a <canvas> (<img> without ImageDecoder), svg_2frame →
    //     an inline <svg> driven by data-phase, breath_ring / eye_halo /
    //     palm_halo → rings driven by the phase. Every failure ends in the
    //     ring placeholder and the countdown keeps running. A gif loop that
    //     stretches one side of its figure is mirrored (visual.mirror, M60)
    //     while the badge names the other side.
    // The visual components are function components (they own effects:
    // fetch → decode, SVG adoption, the rAF frame loop); the card head and
    // both info-strip contents stay plain vdom mirroring the v1 prototype.
    // ═════════════════════════════════════════════════════════════════════

    const DEFAULT_STRINGS = {
      // pill + hub (v2): the library's policy.uiCopy is the source of the
      // pill label and the hub title template; these are the fallbacks.
      pillLabel: 'vibefit',
      hubTitleTemplate: 'vibefit · 今日 {done}/9 次', // {done} = today's completions (R18/M61)
      hubSubtitle: '点选任意一节立即跟练 · 完整做完计入今日次数',
      hubSubtitleDone: '今日的次数已全部完成 · 仍可点击任意动作自由加练',
      hubNote: '本地存储 · DSH_HOME/vibefit/',
      randomStart: '随机抽一节跟练',
      moveDone: '今日已完成', // the ✓ on a move done today (title)
      moveHelp: '禁忌与证据说明', // a hub tile's ? (title + aria-label)
      evidenceTag: '证据', // the tag before an evidence summary
      close: '关闭',
      // preview card (v2): the announcement's fallback text (the library's
      // commonAudio.common_preview.text wins), the "next up" prefix, the button
      previewText: 'AI 还在思考，要不要站起来松一下？',
      previewNext: '接下来',
      previewSkip: '跳过',
      // practice card
      countdownHint: '后收起提示进入纯净跟练',
      skip: '跳过要点',
      muteHintMuted: '默认静音 · 点右上角喇叭听女声讲解',
      muteHintUnmuted: '真人女声同步讲解中',
      gifLoading: '正在加载动作示范...',
      gifError: '外网动作库连接受限，请跟随语音与要点完成本节放松',
      peekTitle: '动作要点速览',
      peekClose: '收起',
      contraindicationTag: '禁忌',
      helpHint: '查看动作要点',
      immersing: '沉浸放松中',
      phaseDone: '完成',
      muteOn: '静音',
      muteOff: '取消静音',
      celebrateClosing: '即将自动关闭',
      celebrateAllDone: '当天后续不再自动弹窗',
    };

    const AUDIO_BASE = 'vibefit-assets/audio';
    const GIF_BASE = 'vibefit-assets/gif';
    const SVG_BASE = 'vibefit-assets/visual';

    // Inline lucide glyphs (24×24, stroke = currentColor). The prototype
    // loads lucide from a CDN; the overlay cannot, so the icons it uses are
    // inlined as vdom. Children are spread as arguments, never arrays, so
    // React raises no key warnings.
    function icon(h, name, className) {
      const path = (d) => h('path', { d });
      const shapes = {
        'volume-x': [
          h('polygon', { points: '11 5 6 9 2 9 2 15 6 15 11 19 11 5' }),
          h('line', { x1: '22', x2: '16', y1: '9', y2: '15' }),
          h('line', { x1: '16', x2: '22', y1: '9', y2: '15' }),
        ],
        'volume-2': [
          h('polygon', { points: '11 5 6 9 2 9 2 15 6 15 11 19 11 5' }),
          path('M15.54 8.46a5 5 0 0 1 0 7.07'),
          path('M19.07 4.93a10 10 0 0 1 0 14.14'),
        ],
        x: [path('M18 6 6 18'), path('m6 6 12 12')],
        eye: [path('M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z'), h('circle', { cx: '12', cy: '12', r: '3' })],
        check: [path('M20 6 9 17l-5-5')],
        hand: [
          path('M18 11V6a2 2 0 0 0-2-2v0a2 2 0 0 0-2 2v0'),
          path('M14 10V4a2 2 0 0 0-2-2v0a2 2 0 0 0-2 2v2'),
          path('M10 10.5V6a2 2 0 0 0-2-2v0a2 2 0 0 0-2 2v8'),
          path('M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15'),
        ],
        shuffle: [
          path('M2 18h1.4c1.3 0 2.5-.6 3.3-1.7l6.1-8.6c.7-1.1 2-1.7 3.3-1.7H22'),
          path('m18 2 4 4-4 4'),
          path('M2 6h1.9c1.5 0 2.9.9 3.6 2.2'),
          path('M22 18h-5.9c-1.3 0-2.6-.7-3.3-1.8l-.5-.8'),
          path('m18 14 4 4-4 4'),
        ],
      };
      return h(
        'svg',
        {
          className,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: '2',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        ...(shapes[name] || []),
      );
    }

    // ── v2 renderer lookups (pure) ──

    /** loggedCount(record) → entries in the day's completion log. Every
     *  entry counts, light re-dos included (R18); the pill, the hub head and
     *  the completion card all show this one number. */
    function loggedCount(record) {
      const log = record?.completedByTier;
      if (!log || typeof log !== 'object') return 0;
      let count = 0;
      for (const tier of TIER_ORDER) {
        const list = log[tier];
        if (Array.isArray(list)) count += list.length;
      }
      return count;
    }

    /** isDone(record, ex) → whether `ex` is in today's completion log under
     *  its OWN tier (the log is kept per tier; a re-do adds an entry, the ✓
     *  stays one per move). */
    function isDone(record, ex) {
      const tier = ex?.tier;
      const list = record?.completedByTier?.[tier];
      return typeof tier === 'string' && Array.isArray(list) && list.includes(ex.id);
    }

    // ── the library's copy (policy.uiCopy) over the Chinese defaults ──

    /** uiCopyOf(data, key, s) → policy.uiCopy[key] when the library carries
     *  a non-empty string there, else the default `s[key]`. */
    function uiCopyOf(data, key, s) {
      const value = data?.policy?.uiCopy?.[key];
      return typeof value === 'string' && value.trim() !== '' ? value : s[key];
    }

    /** hubTitle(data, doneCount, s) → policy.uiCopy.hubTitleTemplate with
     *  every `{done}` replaced by the completion count (R18/M61: the title
     *  counts breaks done, light re-dos included). */
    function hubTitle(data, doneCount, s) {
      return uiCopyOf(data, 'hubTitleTemplate', s).replace(/\{done\}/g, String(doneCount));
    }

    /** pillTitle(label) → the pill's visible label: uiCopy.pillLabel without
     *  a leading bullet glyph (「● vibefit」→「vibefit」) — the dot span draws
     *  the bullet. Never empty: a label that is only a bullet shows as is. */
    function pillTitle(label) {
      const text = String(label ?? '');
      const stripped = text.replace(/^[●•⋅·]\s*/, '').trim();
      return stripped !== '' ? stripped : text.trim();
    }

    /** dayBudget(data) → the "今日 n/N" denominator: the policy's
     *  dailyTargetTotal when it carries one, else Σ quotas.dailyMax (the
     *  module defaults stand in for a missing quota, as in pickUnfinished). */
    function dayBudget(data) {
      const quotas = data?.policy?.quotas;
      const table = quotas && typeof quotas === 'object' ? quotas : {};
      const target = Number(table.dailyTargetTotal);
      if (Number.isFinite(target) && target > 0) return Math.floor(target);
      let total = 0;
      for (const tier of TIER_ORDER) {
        const max = Number(table[tier]?.dailyMax);
        total += Number.isFinite(max) && max >= 0 ? Math.floor(max) : DEFAULT_QUOTAS[tier].dailyMax;
      }
      return total;
    }

    const basename = (path) => String(path ?? '').split('/').pop();
    const gifSource = (ex) => `${GIF_BASE}/${basename(ex?.visual?.gif)}`; // route key = visual.gif basename (R15)
    const svgSource = (ex) => `${SVG_BASE}/${basename(ex?.visual?.svg)}`;
    const visualType = (ex) => (typeof ex?.visual?.type === 'string' ? ex.visual.type : 'none');

    /** The WebCodecs path needs the decoder, the bitmap factory and a
     *  document (the frame thumbnails are read off a scratch canvas). */
    function canDecodeGif() {
      return (
        typeof ImageDecoder === 'function' &&
        typeof createImageBitmap === 'function' &&
        typeof document !== 'undefined' &&
        typeof document.createElement === 'function'
      );
    }

    // Speaker button (prototype renderSpeakerButtons L1141–1156): muted →
    // slate volume-x; unmuted → teal-50 disc with volume-2.
    function muteButton(h, isMuted, s, handlers) {
      return h(
        'button',
        {
          className: 'vibefit-mute',
          type: 'button',
          'data-muted': isMuted ? 'true' : 'false',
          title: isMuted ? s.muteOff : s.muteOn,
          onClick: () => handlers.onToggleMute?.(),
        },
        icon(h, isMuted ? 'volume-x' : 'volume-2', 'vibefit-icon'),
      );
    }

    function closeButton(h, s, handlers) {
      return h(
        'button',
        { className: 'vibefit-close', type: 'button', title: s.close, onClick: () => handlers.onClose?.() },
        icon(h, 'x', 'vibefit-icon'),
      );
    }

    // ── pill (v2: a rail collapsed against the right edge, design §5) ──
    // 「● vibefit」 + n/9 — one label for every state (uiCopy.pillLabel; the
    // count says the rest), a <button> so Tab reaches the collapsed rail and
    // Enter/Space opens the hub in one go (the overlay's handler keeps the
    // rail out and toggles the hub together).

    function pillDom(h, doneCount, total, data, s, handlers, open) {
      const title = pillTitle(uiCopyOf(data, 'pillLabel', s));
      return h(
        'button',
        {
          className: 'vibefit-pill',
          type: 'button',
          'data-vibefit-pill': 'true',
          'aria-label': title,
          'aria-expanded': open ? 'true' : 'false',
          onClick: () => handlers.onPillClick?.(),
        },
        h('span', { className: 'vibefit-pill-dot', 'aria-hidden': 'true' }),
        h('span', { className: 'vibefit-pill-title' }, title),
        h('span', { className: 'vibefit-pill-badge' }, `${doneCount}/${total}`),
      );
    }

    // ── hub (v2) ──
    // One flat grid in `data.tiers` order (light first); nothing names a
    // tier — no word, icon, id or code. A tile is the move's zhName +
    // postureLabel with a ✓ once it is in today's log, plus a `?` that opens
    // a detail line under the tile: the contraindication (AC-v2-7) and the
    // evidence summary in plain words. The title counts completions
    // (R18/M61); the random pick is disabled exactly when the automatic
    // picker has nothing left (M52).

    function tierOrder(data) {
      const tiers = data?.tiers && typeof data.tiers === 'object' ? data.tiers : {};
      const keys = Object.keys(tiers);
      const ordered = TIER_ORDER.filter((tier) => keys.includes(tier));
      for (const key of keys) if (!ordered.includes(key)) ordered.push(key);
      return { tiers, ordered };
    }

    function hubDom(h, record, data, doneCount, total, s, handlers, view) {
      const { tiers, ordered } = tierOrder(data);
      const allDone = total > 0 && doneCount >= total;
      // M52: `disabled` follows the picker, not the day's total budget.
      const nothingToPick = pickUnfinished({ record }, data, () => 0) === null;
      const helpId = typeof view?.hubHelp === 'string' ? view.hubHelp : null;

      const head = h(
        'div',
        { className: 'vibefit-hub-head', key: 'hub-head' },
        h(
          'div',
          { className: 'vibefit-hub-head-text' },
          h('h3', { className: 'vibefit-hub-title' }, hubTitle(data, doneCount, s)),
          h('p', { className: 'vibefit-hub-subtitle' }, allDone ? s.hubSubtitleDone : s.hubSubtitle),
        ),
        h('div', { className: 'vibefit-hub-actions' }, muteButton(h, !!record.isMuted, s, handlers), closeButton(h, s, handlers)),
      );

      const tiles = [];
      for (const tier of ordered) {
        const ids = Array.isArray(tiers[tier]) ? tiers[tier] : [];
        for (const id of ids) {
          const ex = findExercise(data, id);
          if (!ex) continue;
          const done = isDone(record, ex);
          const open = helpId === id;
          tiles.push(
            h(
              'div',
              { className: 'vibefit-move', 'data-vibefit-move': id, 'data-done': done ? 'true' : 'false', key: id },
              h(
                'button',
                { className: 'vibefit-move-start', type: 'button', onClick: () => handlers.onStart?.(id) },
                h('span', { className: 'vibefit-move-name' }, ex.zhName),
                ex.postureLabel ? h('span', { className: 'vibefit-move-posture' }, ex.postureLabel) : null,
                done ? h('span', { className: 'vibefit-move-done', title: s.moveDone }, '✓') : null,
              ),
              h(
                'button',
                {
                  className: 'vibefit-move-help',
                  type: 'button',
                  title: s.moveHelp,
                  'aria-label': `${s.moveHelp}：${ex.zhName}`,
                  'aria-expanded': open ? 'true' : 'false',
                  'data-open': open ? 'true' : 'false',
                  onClick: () => handlers.onToggleHubHelp?.(id),
                },
                '?',
              ),
            ),
            open ? moveDetailDom(h, ex, s, `detail-${id}`) : null,
          );
        }
      }
      const list = h('div', { className: 'vibefit-hub-list', key: 'hub-list' }, h('div', { className: 'vibefit-move-grid' }, ...tiles));

      const foot = h(
        'div',
        { className: 'vibefit-hub-foot', key: 'hub-foot' },
        h('span', { className: 'vibefit-hub-note' }, s.hubNote),
        h(
          'button',
          { className: 'vibefit-random', type: 'button', disabled: nothingToPick, onClick: () => handlers.onRandomStart?.() },
          icon(h, 'shuffle', 'vibefit-icon'),
          s.randomStart,
        ),
      );

      return [head, list, foot];
    }

    // The open `?` of a hub tile (a full-width line under the tile): the
    // contraindication and the evidence summary — never the evidence
    // grade/label or the exercise code: they encode the tier the UI must
    // not name (AC-v2-6).
    function moveDetailDom(h, ex, s, key) {
      const contraindication = typeof ex?.contraindication === 'string' ? ex.contraindication : '';
      const summary = typeof ex?.evidence?.summary === 'string' ? ex.evidence.summary : '';
      const citations = (Array.isArray(ex?.evidence?.citations) ? ex.evidence.citations : []).filter(
        (item) => typeof item === 'string' && item !== '',
      );
      return h(
        'div',
        { className: 'vibefit-move-detail', 'data-vibefit-detail': ex?.id, key },
        contraindication
          ? h(
              'p',
              { className: 'vibefit-detail-line vibefit-detail-contra' },
              h('span', { className: 'vibefit-detail-tag vibefit-detail-contra-tag' }, s.contraindicationTag),
              contraindication,
            )
          : null,
        summary
          ? h(
              'p',
              { className: 'vibefit-detail-line' },
              h('span', { className: 'vibefit-detail-tag vibefit-detail-evidence-tag' }, s.evidenceTag),
              summary,
            )
          : null,
        citations.length > 0 ? h('p', { className: 'vibefit-detail-cite' }, citations.join(' · ')) : null,
      );
    }

    // ── practice card: head / media / one info strip / completion ──

    // Card head (prototype L232–262): exercise title + posture badge,
    // speaker + close on the right. Shared by teaching, doing and the
    // completion overlay — the head never changes across the boundary.
    // v2 has no pain domain, so no domain pill.
    function cardHeadDom(h, ex, record, s, handlers) {
      return h(
        'div',
        { className: 'vibefit-card-head', key: 'card-head' },
        h(
          'div',
          { className: 'vibefit-card-head-text' },
          h('h3', { className: 'vibefit-exercise-title', title: ex.zhName }, ex.zhName),
          ex.postureLabel ? h('span', { className: 'vibefit-posture-badge' }, ex.postureLabel) : null,
        ),
        h('div', { className: 'vibefit-card-actions' }, muteButton(h, !!record.isMuted, s, handlers), closeButton(h, s, handlers)),
      );
    }

    // ── media area: the v2 visual components ──
    //
    // Each visual is a function component owning its effects. Their ref
    // callbacks are created once per instance (a useState initializer): React
    // attaches a stable callback to its element once, so the element never
    // churns between 250ms re-renders. `handlers.onReadClock` (the overlay
    // passes the <audio> position while it is the trusted master clock) is
    // read on every animation frame, never captured in an effect's deps.

    /** The timeline second a frame loop should draw: the live audio clock
     *  when the overlay offers one, else the render-time prop. */
    function liveClockSec(handlers, tSec) {
      const read = typeof handlers?.onReadClock === 'function' ? handlers.onReadClock() : undefined;
      return Number.isFinite(read) && read >= 0 ? read / 1000 : tSec;
    }

    function loadingDom(h, s) {
      return h(
        'div',
        { className: 'vibefit-media-loading', key: 'loading' },
        h('span', { className: 'vibefit-spinner' }),
        h('span', { className: 'vibefit-media-hint' }, s.gifLoading),
      );
    }

    // The wrapper every visual renders: data-visual = the library's
    // visual.type, data-mode = what is inside (canvas | img | svg | ring),
    // data-visual-state = loading | ready | error. For a gif (canvas | img)
    // data-mirrored says whether the frame is flipped (M60, see
    // visualFlipped); a flipped wrapper also carries the class the CSS keys on.
    function visualShell(h, ex, mode, state, s, phase, ...children) {
      const attrs = { className: 'vibefit-visual', 'data-visual': visualType(ex), 'data-mode': mode, 'data-visual-state': state };
      if (mode === 'canvas' || mode === 'img') {
        const flipped = visualFlipped(ex, phase);
        attrs['data-mirrored'] = flipped ? 'true' : 'false';
        if (flipped) attrs.className = 'vibefit-visual vibefit-media-mirrored';
      }
      return h('div', attrs, ...(state === 'loading' ? [loadingDom(h, s)] : []), ...children);
    }

    // ── M60: which side of the picture is on screen ──
    // `phases[].side` names the STRETCHED side (the badge 「左 · 1/2」 = "the
    // left side, set 1 of 2"). A third-party loop stretches ONE side of its
    // figure and cannot switch, so the picture is flipped (CSS scaleX(-1) on
    // the canvas/img) while the badge names the other side: the first side
    // of the loop follows `visual.mirror` (true = the raw asset stretches the
    // other side), every further side is the flipped picture. Without a phase
    // (onboarding, the done bell) the first set's picture is shown, so the
    // figure does not jump when the practice begins. A symmetric loop (no
    // sided phase) and every non-gif visual are never flipped.
    const sidedPhases = (ex) => (Array.isArray(ex?.phases) ? ex.phases : []).filter((phase) => sideLabel(phase?.side) !== '');

    function visualFlipped(ex, phase) {
      if (visualType(ex) !== 'gif') return false;
      const sides = sidedPhases(ex);
      if (sides.length === 0) return false;
      const wanted = sideLabel(phase?.side) ? phase.side : sides[0].side;
      const mirror = ex?.visual?.mirror === true;
      return sides.findIndex((sided) => sided.side === wanted) > 0 ? !mirror : mirror;
    }

    // ── GIF: the <img> path (no WebCodecs) ──
    // Plain vdom: the <img> is always mounted (hidden while pending) so the
    // browser starts the fetch and can report; onError falls back to the
    // ring. The load status is the overlay's (view.gifStatus, keyed to the
    // session), so a new session starts over.
    function gifImgDom(h, ex, tSec, phase, s, handlers, view) {
      const status = view?.gifStatus === 'ready' || view?.gifStatus === 'error' ? view.gifStatus : 'loading';
      if (status === 'error') return h(RingVisual, { ex, tSec, phase, s, handlers, kind: 'fallback', state: 'error' });
      const ready = status === 'ready';
      return visualShell(
        h,
        ex,
        'img',
        status,
        s,
        phase,
        h('img', {
          className: 'vibefit-gif',
          key: 'gif',
          src: gifSource(ex),
          alt: ex.zhName,
          'data-pending': ready ? 'false' : 'true',
          onLoad: () => handlers.onGifLoad?.(ex.id),
          onError: () => handlers.onGifError?.(ex.id),
        }),
      );
    }

    // ── GIF: the WebCodecs frame locker ──
    //
    // fetch the same-origin GIF → ImageDecoder decodes every frame → each
    // becomes an ImageBitmap (the VideoFrame is closed at once) → the 32×32
    // diff series + planLock pick the peak pose (visual.peakFrameHint as the
    // prior) → a requestAnimationFrame loop draws the frame the phase under
    // the clock selects (currentFrameIndex: move eases to the peak, hold
    // locks it, relax returns, rest waits). Degradation chain: a fetch
    // failure → the ring (an <img> would hit the same route); a decode
    // failure → the <img> (the browser's own GIF decoder may still cope),
    // whose error → the ring. A decode that stops past its first frame keeps
    // the frames it has (a shorter loop still locks).

    const MAX_GIF_FRAMES = 600;
    const GIF_MAX_SIDE = 640; // bitmaps are capped on their long side; a 256px stage never needs more

    const frameCountOf = (decoder) => {
      const count = Number(decoder?.tracks?.selectedTrack?.frameCount);
      return Number.isFinite(count) && count > 0 ? Math.floor(count) : null;
    };

    const releaseBitmaps = (bitmaps) => {
      for (const bitmap of bitmaps.splice(0)) {
        if (bitmap && typeof bitmap.close === 'function') bitmap.close();
      }
    };

    // 32×32 nearest-neighbour luma thumbnail of a decoded frame, read off a
    // scratch canvas (the display canvas is never read back).
    function bitmapThumbnail(bitmap, scratch, context) {
      scratch.width = bitmap.width;
      scratch.height = bitmap.height;
      context.drawImage(bitmap, 0, 0, bitmap.width, bitmap.height);
      return thumbnailLuma(context.getImageData(0, 0, bitmap.width, bitmap.height).data, bitmap.width, bitmap.height);
    }

    function bitmapResizeOptions(image) {
      const width = Number(image?.displayWidth) || 0;
      const height = Number(image?.displayHeight) || 0;
      const longest = Math.max(width, height);
      if (!(longest > GIF_MAX_SIDE)) return undefined;
      const ratio = GIF_MAX_SIDE / longest;
      return { resizeWidth: Math.round(width * ratio), resizeHeight: Math.round(height * ratio), resizeQuality: 'medium' };
    }

    /** decodeGif(url, owned, isCancelled, peakHint) → Promise<{frames, plan,
     *  width, height}>; every bitmap lands in `owned` as soon as it exists,
     *  so the caller's cleanup can release a run that is still in flight.
     *  The decoder handle is closed on every path (success, a failed decode,
     *  a cancelled run): Chrome caps the live ImageDecoder handles, and one
     *  is created per exercise. Rejects with `vibefitStage: 'fetch' | 'decode'`. */
    async function decodeGif(url, owned, isCancelled, peakHint) {
      const stageError = (stage, cause) => Object.assign(new Error(cause?.message ? cause.message : String(cause)), { vibefitStage: stage });
      let data;
      try {
        if (typeof fetch !== 'function') throw new TypeError('fetch is unavailable');
        const response = await fetch(url);
        if (!response || !response.ok) throw new Error(`vibefit: GET ${url} → HTTP ${response?.status ?? '?'}`);
        data = await response.arrayBuffer();
      } catch (error) {
        throw stageError('fetch', error);
      }
      let decoder = null;
      try {
        decoder = new ImageDecoder({ data, type: 'image/gif' });
        // The track (and its frameCount) is readable only once the header is
        // parsed, and Chrome may report no track at all for a GIF (it does
        // for the shipped ones): then the loop simply stops at the decoder's
        // out-of-range rejection, one probe frame past the last.
        if (decoder?.completed && typeof decoder.completed.then === 'function') await decoder.completed;
        const scratch = document.createElement('canvas');
        const context = typeof scratch.getContext === 'function' ? scratch.getContext('2d', { willReadFrequently: true }) : null;
        if (!context) throw new Error('no 2d context for the frame thumbnails');
        const count = frameCountOf(decoder);
        const thumbs = [];
        let width = 0;
        let height = 0;
        for (let index = 0; (count === null || index < count) && index < MAX_GIF_FRAMES; index++) {
          if (isCancelled()) throw new Error('decode cancelled');
          let bitmap;
          try {
            const { image } = await decoder.decode({ frameIndex: index });
            try {
              bitmap = await createImageBitmap(image, bitmapResizeOptions(image));
            } finally {
              image.close();
            }
          } catch (error) {
            if (owned.length === 0) throw error; // nothing decoded: a genuine failure
            break; // truncated past the first frame: keep what we have
          }
          owned.push(bitmap);
          width = bitmap.width;
          height = bitmap.height;
          thumbs.push(bitmapThumbnail(bitmap, scratch, context));
        }
        if (owned.length === 0) throw new Error('the GIF decoded no frames');
        const plan = planLock(computeDiffSeries(thumbs, THUMB, THUMB), owned.length, peakHint);
        return { frames: owned, plan, width, height };
      } catch (error) {
        throw stageError('decode', error);
      } finally {
        if (decoder && typeof decoder.close === 'function') decoder.close();
      }
    }

    function GifCanvasVisual({ ex, tSec, phase, s, handlers = {} }) {
      const React = require('react');
      const h = React.createElement;
      const src = gifSource(ex);
      // stage: 'canvas' (decoding) | 'ready' | 'img' (the browser decoder) | 'error'
      const [stage, setStage] = React.useState('canvas');
      const [imgStatus, setImgStatus] = React.useState('loading'); // on the 'img' stage
      // The overlay keeps ONE media element, so React reuses this instance
      // when the exercise changes: a new source puts the stage back to
      // decoding during the render itself (nothing of the previous GIF —
      // its state or its last frame — is committed under the new title).
      const [seenSrc, setSeenSrc] = React.useState(src);
      if (seenSrc !== src) {
        setSeenSrc(src);
        setStage('canvas');
        setImgStatus('loading');
      }
      const canvasRef = React.useRef(null);
      const packRef = React.useRef(null); // { frames, plan, width, height } | null
      const liveRef = React.useRef({ ex, tSec, handlers });
      liveRef.current = { ex, tSec, handlers };
      const [setCanvas] = React.useState(() => (el) => {
        canvasRef.current = el;
      });

      React.useEffect(() => {
        let cancelled = false;
        const owned = [];
        decodeGif(src, owned, () => cancelled, liveRef.current.ex?.visual?.peakFrameHint).then(
          (pack) => {
            if (cancelled) {
              releaseBitmaps(owned); // unmounted mid-flight: the cleanup already ran
              return;
            }
            packRef.current = pack;
            setStage('ready');
          },
          (error) => {
            if (cancelled) {
              releaseBitmaps(owned);
            } else if (error?.vibefitStage === 'decode') {
              setStage('img');
            } else {
              setStage('error');
            }
          },
        );
        return () => {
          cancelled = true;
          packRef.current = null;
          releaseBitmaps(owned);
        };
      }, [src]);

      React.useEffect(() => {
        if (stage !== 'ready') return undefined;
        let id = null;
        let painted = { el: null, index: -1 };
        const paint = () => {
          const pack = packRef.current;
          const el = canvasRef.current;
          if (pack && el) {
            const context = typeof el.getContext === 'function' ? el.getContext('2d') : null;
            if (context) {
              const live = liveRef.current;
              const index = currentFrameIndex(pack.plan, live.ex, liveClockSec(live.handlers, live.tSec));
              // one draw per change: a hold never redraws, the picture is locked
              if (el !== painted.el || index !== painted.index) {
                if (el.width !== pack.width) el.width = pack.width;
                if (el.height !== pack.height) el.height = pack.height;
                context.drawImage(pack.frames[index] ?? pack.frames[0], 0, 0);
                painted = { el, index };
              }
            }
          }
          if (typeof requestAnimationFrame === 'function') id = requestAnimationFrame(paint);
        };
        paint(); // the first frame at once; then once per animation frame
        return () => {
          if (id !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id);
        };
      }, [stage]);

      if (stage === 'error' || (stage === 'img' && imgStatus === 'error')) {
        return h(RingVisual, { ex, tSec, phase, s, handlers, kind: 'fallback', state: 'error' });
      }
      if (stage === 'img') {
        return visualShell(
          h,
          ex,
          'img',
          imgStatus,
          s,
          phase,
          h('img', {
            className: 'vibefit-gif',
            key: 'gif',
            src,
            alt: ex.zhName,
            'data-pending': imgStatus === 'ready' ? 'false' : 'true',
            onLoad: () => setImgStatus('ready'),
            onError: () => setImgStatus('error'),
          }),
        );
      }
      const ready = stage === 'ready';
      return visualShell(
        h,
        ex,
        'canvas',
        ready ? 'ready' : 'loading',
        s,
        phase,
        h('canvas', {
          className: 'vibefit-canvas',
          role: 'img',
          'aria-label': ex.zhName,
          'data-pending': ready ? 'false' : 'true',
          ref: setCanvas,
        }),
      );
    }

    // ── SVG two-state visual ──
    //
    // fetch the same-origin SVG → DOMParser (an inert document) → the <svg>
    // root is sanitized, then adopted into a shadow root on the stage. The
    // shadow root is the isolation: the shipped visuals carry their own
    // <style> (generic class names such as .label), which must never reach
    // the host document — and nothing of the host reaches the figure. The
    // stage and the <svg> root both carry data-phase ("contract" while the
    // phase kind is contract, "relax" otherwise): that is what the shipped
    // SVG's CSS reads to freeze its two poses.

    const SVG_PHASE_CONTRACT = 'contract';
    const SVG_PHASE_REST = 'relax';

    /** svgPhaseAttr(phase) → 'contract' | 'relax' (a kind string, a phases[]
     *  element, or nothing → the neutral pose). */
    function svgPhaseAttr(phase) {
      const kind = typeof phase === 'string' ? phase : phase?.kind;
      return kind === SVG_PHASE_CONTRACT ? SVG_PHASE_CONTRACT : SVG_PHASE_REST;
    }

    // Never adopted: executables, embedding, and SMIL (it can rewrite
    // attributes at runtime). <style> stays unless it reaches out.
    const SVG_DROP_ELEMENTS = new Set([
      'script',
      'foreignobject',
      'iframe',
      'object',
      'embed',
      'audio',
      'video',
      'canvas',
      'link',
      'meta',
      'base',
      'handler',
      'animate',
      'animatemotion',
      'animatetransform',
      'set',
      'discard',
    ]);
    const SVG_FRAGMENT_HREF = /^#[\w:.-]*$/; // in-document references only
    const SVG_EXTERNAL_REF = /@import|url\s*\(/i;

    const elementName = (el) => String(el?.localName ?? el?.tagName ?? '').toLowerCase();
    const childElements = (el) => Array.from(el?.children ?? []);

    /** sanitizeSvgElement(root) → root (in place). Event-handler attributes,
     *  non-fragment hrefs and external references go; ordinary attributes,
     *  classes and data-* stay. Fail-closed: an element that cannot be
     *  enumerated (no getAttributeNames) is rejected before this runs. */
    function sanitizeSvgElement(root) {
      const visit = (el) => {
        for (const name of el.getAttributeNames()) {
          const value = String(el.getAttribute(name) ?? '');
          const unsafe =
            /^on/i.test(name) ||
            ((name === 'href' || name === 'xlink:href') && !SVG_FRAGMENT_HREF.test(value.trim())) ||
            (name === 'style' && SVG_EXTERNAL_REF.test(value));
          if (unsafe) el.removeAttribute(name);
        }
        for (const child of childElements(el)) {
          const name = elementName(child);
          if (SVG_DROP_ELEMENTS.has(name) || (name === 'style' && SVG_EXTERNAL_REF.test(child.textContent || ''))) {
            el.removeChild(child);
          } else {
            visit(child);
          }
        }
      };
      visit(root);
      return root;
    }

    const canSanitize = (el) =>
      !!el &&
      typeof el.getAttributeNames === 'function' &&
      typeof el.removeAttribute === 'function' &&
      typeof el.removeChild === 'function';

    /** loadSvgElement(url, fetchImpl, ParserClass) → Promise<<svg>>: the
     *  sanitized root element of the fetched document, not yet mounted.
     *  Rejects on a non-OK response, a network error, a document without an
     *  <svg> root, or an environment without fetch / DOMParser / the DOM
     *  surface the sanitizer needs. */
    async function loadSvgElement(url, fetchImpl, ParserClass) {
      if (typeof fetchImpl !== 'function') throw new TypeError('vibefit: fetch is unavailable');
      const response = await fetchImpl(url);
      if (!response || !response.ok) throw new Error(`vibefit: GET ${url} → HTTP ${response?.status ?? '?'}`);
      const text = await response.text();
      if (typeof ParserClass !== 'function') throw new TypeError('vibefit: DOMParser is unavailable');
      const doc = new ParserClass().parseFromString(text, 'image/svg+xml');
      const svg = typeof doc?.querySelector === 'function' ? doc.querySelector('svg') : null;
      if (!svg) throw new Error(`vibefit: ${url} is not an <svg> document`);
      if (!canSanitize(svg)) throw new Error(`vibefit: ${url} cannot be sanitized in this environment`);
      return sanitizeSvgElement(svg);
    }

    // Where an adopted <svg> lives: the stage's shadow root when the
    // platform has one (the isolation above), else the stage itself.
    function svgMountRoot(stage) {
      if (!stage) return null;
      if (typeof stage.attachShadow !== 'function') return stage;
      if (!stage.shadowRoot) stage.attachShadow({ mode: 'open' });
      return stage.shadowRoot;
    }

    function mountSvg(stage, svg) {
      const root = svgMountRoot(stage);
      if (!root) return false;
      // sized by its own attributes: the shadow tree is out of the overlay stylesheet's reach
      svg.setAttribute('width', '100%');
      svg.setAttribute('height', '100%');
      if (!childElements(root).includes(svg)) root.appendChild(svg);
      return true;
    }

    function unmountSvg(svg) {
      const parent = svg?.parentNode;
      if (parent && typeof parent.removeChild === 'function') parent.removeChild(svg);
    }

    function SvgVisual({ ex, tSec, phase, s, handlers = {} }) {
      const React = require('react');
      const h = React.createElement;
      const src = svgSource(ex);
      const attr = svgPhaseAttr(phase);
      const [status, setStatus] = React.useState('loading'); // 'loading' | 'ready' | 'error'
      // Same instance, new exercise (one media element): back to loading
      // during the render, so the next adopted <svg> goes through the
      // ready transition that stamps its data-phase.
      const [seenSrc, setSeenSrc] = React.useState(src);
      if (seenSrc !== src) {
        setSeenSrc(src);
        setStatus('loading');
      }
      const stageRef = React.useRef(null);
      const svgRef = React.useRef(null);
      const [setStage] = React.useState(() => (el) => {
        stageRef.current = el;
        // a stage element that remounts (not the component) takes the visual over again
        if (el && svgRef.current) mountSvg(el, svgRef.current);
      });

      React.useEffect(() => {
        let cancelled = false;
        loadSvgElement(src, typeof fetch === 'function' ? fetch : undefined, typeof DOMParser === 'function' ? DOMParser : undefined).then(
          (svg) => {
            if (cancelled) return;
            svgRef.current = svg;
            mountSvg(stageRef.current, svg);
            setStatus('ready');
          },
          () => {
            if (!cancelled) setStatus('error');
          },
        );
        return () => {
          cancelled = true;
          unmountSvg(svgRef.current);
          svgRef.current = null;
        };
      }, [src]);

      // the declarative data-phase on the stage is React's; the adopted
      // <svg> root is outside React, so its attribute follows imperatively
      React.useEffect(() => {
        if (status === 'ready' && svgRef.current) svgRef.current.setAttribute('data-phase', attr);
      }, [attr, status]);

      if (status === 'error') return h(RingVisual, { ex, tSec, phase, s, handlers, kind: 'fallback', state: 'error' });
      return visualShell(h, ex, 'svg', status, s, null, h('div', { className: 'vibefit-svg-stage', 'data-phase': attr, ref: setStage }));
    }

    // ── breathing ring / eye halo / palm halo / placeholder ──
    //
    // One component, three clock-driven or CSS-driven faces:
    //   - breath ring (inhale/exhale, raise/lower): scale = 0.55 + 0.45·amount,
    //     inhale grows 0→1 across the phase, exhale shrinks 1→0, anything
    //     else holds; the second halo lags the first by 1.5s;
    //   - eye halo: the halos contract and the eye closes (scaleY 1→0.1→1)
    //     around every blinkAtSec (absolute seconds, ±0.3s);
    //   - walk prompts: the ring swells around every promptsAtSec (±0.3s);
    //   - palm halo: CSS-driven — the hands pulse fast while rubbing, slowly
    //     while cupping (data-pulse).
    // The clock-driven faces render their state as data-* attributes (the
    // first paint, the static markup) and a frame loop writes the transforms
    // from the live clock between the 250ms ticks. The placeholder (a failed
    // visual, an unknown type) is the CSS-breathing ring carrying the name.

    const RING_REST_SCALE = 0.55; // halo scale at amount 0 (1.0 at amount 1)
    const RING_CORE_REST_SCALE = 0.6; // the disc: 0.6 → 1.0
    const RING_PULSE_WINDOW_SEC = 0.3;
    const RING_HALO_LAG_SEC = 1.5;
    const RING_BREATH_KINDS = new Set(['inhale', 'exhale', 'raise', 'lower']);
    const fmtScale = (value) => String(Number(value.toFixed(3)));

    const hasPhaseKind = (ex, predicate) => (Array.isArray(ex?.phases) ? ex.phases : []).some(predicate);

    /** ringAmount(ex, phase, tSec) → 0..1 at tSec: the driven kinds move the
     *  amount across their phase, every other kind holds what the previous
     *  driven phase ended on (0 before the first one). */
    function ringAmount(ex, phase, tSec) {
      if (!phase) return 0;
      const p = phaseProgress(phase, tSec);
      if (phase.kind === 'inhale' || phase.kind === 'raise') return p;
      if (phase.kind === 'exhale' || phase.kind === 'lower') return 1 - p;
      let amount = 0;
      for (const previous of Array.isArray(ex?.phases) ? ex.phases : []) {
        if (!(Number(previous?.endSec) <= tSec)) break;
        if (previous?.kind === 'inhale' || previous?.kind === 'raise') amount = 1;
        else if (previous?.kind === 'exhale' || previous?.kind === 'lower') amount = 0;
      }
      return amount;
    }

    /** pulseAt(times, tSec) → {hit, amount}: a triangular envelope around
     *  every instant (0 at the ±window edge, 1 on it); times are absolute
     *  timeline seconds — the library's promptsAtSec/blinkAtSec already are. */
    function pulseAt(times, tSec) {
      let hit = false;
      let amount = 0;
      for (const at of Array.isArray(times) ? times : []) {
        const distance = Math.abs(tSec - Number(at));
        if (!Number.isFinite(distance) || distance > RING_PULSE_WINDOW_SEC + 1e-9) continue;
        hit = true;
        amount = Math.max(amount, 1 - distance / RING_PULSE_WINDOW_SEC);
      }
      return { hit, amount: Math.min(1, Math.max(0, amount)) };
    }

    /** ringModel(ex, kind, tSec) → what the ring shows at tSec. */
    function ringModel(ex, kind, tSec) {
      const phase = phaseAt(ex, tSec);
      const breath = kind === 'breath_ring' && hasPhaseKind(ex, (p) => RING_BREATH_KINDS.has(p?.kind));
      const prompted = kind === 'breath_ring' && hasPhaseKind(ex, (p) => Array.isArray(p?.promptsAtSec) && p.promptsAtSec.length > 0);
      let drive = 'idle';
      let pulse = { hit: false, amount: 0 };
      if (kind === 'eye_halo') {
        drive = 'timeline';
        pulse = pulseAt(phase?.blinkAtSec, tSec);
      } else if (breath || prompted) {
        drive = 'timeline';
        if (prompted) pulse = pulseAt(phase?.promptsAtSec, tSec);
      }
      const pulseKind = phase?.kind === 'rub_hands' ? 'fast' : phase?.kind === 'cup_warm' ? 'slow' : 'idle';
      return { phase, drive, breath, prompted, pulse, pulseKind, amount: breath ? ringAmount(ex, phase, tSec) : 0 };
    }

    function RingVisual({ ex, tSec, s, handlers = {}, kind, state = 'ready' }) {
      const React = require('react');
      const h = React.createElement;
      const liveRef = React.useRef({ ex, tSec, handlers });
      liveRef.current = { ex, tSec, handlers };
      const haloARef = React.useRef(null);
      const haloBRef = React.useRef(null);
      const coreRef = React.useRef(null);
      const [setHaloA] = React.useState(() => (el) => { haloARef.current = el; });
      const [setHaloB] = React.useState(() => (el) => { haloBRef.current = el; });
      const [setCore] = React.useState(() => (el) => { coreRef.current = el; });
      const model = ringModel(ex, kind, tSec);

      React.useEffect(() => {
        if (model.drive !== 'timeline') return undefined;
        const apply = (at) => {
          const live = liveRef.current;
          const current = ringModel(live.ex, kind, at);
          const swell = current.prompted ? 1 + 0.45 * current.pulse.amount : 1;
          const shrink = kind === 'eye_halo' ? 1 - 0.45 * current.pulse.amount : 1;
          const factor = swell * shrink;
          const lagged = current.breath ? ringAmount(live.ex, phaseAt(live.ex, at - RING_HALO_LAG_SEC), at - RING_HALO_LAG_SEC) : current.amount;
          if (haloARef.current) haloARef.current.style.transform = `scale(${fmtScale((RING_REST_SCALE + 0.45 * current.amount) * factor)})`;
          if (haloBRef.current) haloBRef.current.style.transform = `scale(${fmtScale((RING_REST_SCALE + 0.45 * lagged) * factor)})`;
          const core = coreRef.current;
          if (core && kind === 'eye_halo') core.style.transform = `scaleY(${fmtScale(1 - 0.9 * current.pulse.amount)})`;
          else if (core) core.style.transform = `scale(${fmtScale(RING_CORE_REST_SCALE + 0.4 * current.amount)})`;
        };
        let id = null;
        const tick = () => {
          apply(liveClockSec(liveRef.current.handlers, liveRef.current.tSec));
          if (typeof requestAnimationFrame === 'function') id = requestAnimationFrame(tick);
        };
        tick(); // applied at once; then once per animation frame, from the live clock
        return () => {
          if (id !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id);
        };
      }, [model.drive, kind]);

      const wrapAttrs = { className: 'vibefit-halo-wrap', 'data-drive': model.drive, 'data-amount': model.amount.toFixed(2) };
      if (kind === 'eye_halo') wrapAttrs['data-blink'] = model.pulse.hit ? 'true' : 'false';
      if (model.prompted) wrapAttrs['data-prompt'] = model.pulse.hit ? 'true' : 'false';
      if (kind === 'palm_halo') wrapAttrs['data-pulse'] = model.pulseKind;

      const center =
        kind === 'eye_halo'
          ? h('span', { className: 'vibefit-eye-icon', ref: setCore }, icon(h, 'eye', 'vibefit-icon'))
          : kind === 'palm_halo'
            ? h('span', { className: 'vibefit-palm-icon' }, icon(h, 'hand', 'vibefit-icon'))
            : h('span', { className: 'vibefit-ring-core', ref: setCore });
      const loaded = visualType(ex) === 'gif' || visualType(ex) === 'svg_2frame';
      return visualShell(
        h,
        ex,
        'ring',
        state,
        s,
        null,
        h(
          'div',
          { className: 'vibefit-ring-stage' },
          h(
            'div',
            wrapAttrs,
            h('div', { className: 'vibefit-halo vibefit-halo-a', ref: setHaloA }),
            h('div', { className: 'vibefit-halo vibefit-halo-b', ref: setHaloB }),
            center,
          ),
          h('div', { className: 'vibefit-breathing-text' }, ex.zhName),
          state === 'error' && loaded ? h('div', { className: 'vibefit-media-hint' }, s.gifError) : null,
        ),
      );
    }

    // The visual component an exercise's visual.type selects. An unknown or
    // missing type is the placeholder ring in its error state — never a crash.
    function visualComponent(ex) {
      const type = visualType(ex);
      if (type === 'gif') return { component: GifCanvasVisual, kind: type };
      if (type === 'svg_2frame') return { component: SvgVisual, kind: type };
      if (type === 'breath_ring' || type === 'eye_halo' || type === 'palm_halo') return { component: RingVisual, kind: type };
      return { component: RingVisual, kind: 'fallback', state: 'error' };
    }

    // Media stage: one fixed practice-size window (256px) from t=0 — the
    // teaching and doing phases share it, so the picture never jumps when the
    // strip swaps at practiceStartSec. (The hidden <audio> is NOT here: since
    // v2 it is the overlay root's first child in every view, so the preview
    // announcement and the skip cue play through the very element the
    // practice uses.)
    function mediaDom(h, ex, tSec, phase, s, handlers, view, extras) {
      let visual;
      if (visualType(ex) === 'gif' && !canDecodeGif()) {
        visual = gifImgDom(h, ex, tSec, phase, s, handlers, view);
      } else {
        const { component, kind, state } = visualComponent(ex);
        visual = h(component, { key: 'visual', ex, tSec, phase, s, handlers, kind, state });
      }
      return h(
        'div',
        { className: 'vibefit-media', key: 'media', 'data-phase': 'practice', 'data-visual': visualType(ex) },
        visual,
        ...(extras || []),
      );
    }

    // Quick-peek key points popover (prototype L327–333, togglePeekKeyPoints
    // L1606): the intro cards as one-liners, then the contraindication.
    function peekDom(h, ex, s, handlers) {
      const cues = Array.isArray(ex.introCues) ? ex.introCues : [];
      const contraindication = typeof ex.contraindication === 'string' ? ex.contraindication : '';
      return h(
        'div',
        { className: 'vibefit-peek', key: 'peek' },
        h(
          'div',
          { className: 'vibefit-peek-head' },
          h('span', { className: 'vibefit-peek-title' }, s.peekTitle),
          h('button', { className: 'vibefit-peek-close', type: 'button', onClick: () => handlers.onTogglePeek?.() }, s.peekClose),
        ),
        cues.length > 0
          ? h(
              'div',
              { className: 'vibefit-peek-list' },
              ...cues.map((cue, index) =>
                h(
                  'div',
                  { className: 'vibefit-peek-step', key: index },
                  h('span', { className: 'vibefit-peek-tag' }, `${index + 1} / ${cues.length}`),
                  h('span', { className: 'vibefit-peek-item' }, cue?.text ?? ''),
                ),
              ),
            )
          : null,
        contraindication
          ? h(
              'div',
              { className: 'vibefit-peek-contra' },
              h('span', { className: 'vibefit-peek-contra-tag' }, s.contraindicationTag),
              contraindication,
            )
          : null,
      );
    }

    // Onboarding windows: card i is up from its own cardSwitchAtSec until the
    // next card's (the last one until practiceStartSec); its step bar fills
    // across exactly that window. Without cues there is nothing to fill.
    function introCues(ex) {
      const cues = Array.isArray(ex?.introCues) ? ex.introCues : [];
      const end = Number(ex?.timeline?.practiceStartSec);
      return cues.map((cue, index) => {
        const start = Number(cue?.cardSwitchAtSec);
        const next = index + 1 < cues.length ? Number(cues[index + 1]?.cardSwitchAtSec) : end;
        return {
          start: Number.isFinite(start) && start >= 0 ? start : 0,
          end: Number.isFinite(next) ? next : Number.isFinite(end) ? end : 0,
        };
      });
    }

    /** stepFills(ex, tSec) → 0..100 per intro card at tSec. */
    function stepFills(ex, tSec) {
      const t = Math.max(0, Number(tSec) || 0);
      return introCues(ex).map(({ start, end }) => {
        if (t < start || !(end > start)) return t < start ? 0 : 100;
        return Math.min(100, ((t - start) / (end - start)) * 100);
      });
    }

    const pctText = (value) => `${value.toFixed(1)}%`;

    // One intro cue holds one sentence. The teaching strip reads it as a
    // headline (the action before the first comma) plus a smaller detail (the
    // qualifier after it), so the eye gets a hierarchy without inventing any
    // copy; a sentence without a comma is all headline. CSS clamps the detail
    // to two lines (and the headline to two) whatever the library ships.
    function splitCueText(text) {
      const value = typeof text === 'string' ? text.trim() : '';
      const comma = value.indexOf('，');
      if (comma <= 0 || comma >= value.length - 1) return { headline: value, detail: '' };
      return { headline: value.slice(0, comma), detail: value.slice(comma + 1) };
    }

    // Stage 1 contents of the one info strip (teaching, t < practiceStartSec):
    // the active intro cue as tag + headline + detail, one thin progress bar
    // per cue (filled across its own cardSwitchAtSec window), the
    // contraindication in small print and a compact 「跳过要点」 text button.
    function teachingStripDom(h, ex, tSec, s, handlers) {
      const cues = Array.isArray(ex.introCues) ? ex.introCues : [];
      const active = introCueIndex(ex, tSec);
      const fills = stepFills(ex, tSec);
      const cue = cues[active];
      const { headline, detail } = splitCueText(cue?.text);
      const contraindication = typeof ex.contraindication === 'string' ? ex.contraindication : '';
      return h(
        'div',
        { className: 'vibefit-teach', key: 'teach' },
        h(
          'div',
          { className: 'vibefit-teach-head', key: 'teach-head' },
          cues.length > 0
            ? h('span', { className: 'vibefit-step-tag', key: 'tag' }, `第 ${active + 1} / ${cues.length} 步`)
            : h('span', { className: 'vibefit-step-tag', key: 'tag' }, s.immersing),
          h('button', { className: 'vibefit-skip', type: 'button', key: 'skip', onClick: () => handlers.onSkip?.() }, s.skip),
        ),
        h(
          'div',
          { className: 'vibefit-step-card', key: 'cue' },
          h('div', { className: 'vibefit-step-text' }, headline),
          detail ? h('div', { className: 'vibefit-step-detail' }, detail) : null,
        ),
        cues.length > 0
          ? h(
              'div',
              { className: 'vibefit-steps', key: 'steps' },
              ...fills.map((fill, index) =>
                h(
                  'div',
                  { className: 'vibefit-step', 'data-active': index === active ? 'true' : 'false', key: index },
                  h('div', { className: 'vibefit-step-bar' }, h('div', { className: 'vibefit-step-fill', style: { width: pctText(fill) } })),
                ),
              ),
            )
          : null,
        contraindication
          ? h(
              'div',
              { className: 'vibefit-contraindication', key: 'contra' },
              h('span', { className: 'vibefit-contraindication-tag' }, s.contraindicationTag),
              contraindication,
            )
          : null,
      );
    }

    // The one strip under the media (fixed 92px, CSS-fixed): teaching before
    // practiceStartSec, the HUD after it. Only data-mode and the contents
    // change — the card box, the media and the progress bar never move.
    function infoStripDom(h, ex, tSec, phase, s, handlers, view) {
      const startSec = Number(ex?.timeline?.practiceStartSec);
      const teaching = !(Number.isFinite(startSec) && tSec >= startSec);
      return h(
        'div',
        { className: 'vibefit-info-strip', key: 'info-strip', 'data-mode': teaching ? 'teaching' : 'doing' },
        teaching ? teachingStripDom(h, ex, tSec, s, handlers) : practiceHudDom(h, ex, tSec, phase, s, handlers, view),
      );
    }

    // The HUD's remaining seconds: ceil(end − t) so the number changes on the
    // same tick the audio crosses a second (a hair of slack keeps 43.0000000001 → 44 away).
    const secondsLeft = (ex, tSec) => {
      const endSec = Number(ex?.timeline?.bellDoneAtSec);
      const left = Number.isFinite(endSec) ? endSec - tSec : 0;
      return Math.max(0, Math.ceil(left - 1e-9));
    };

    // Doing contents of the one info strip: big countdown + phase pill +
    // set/rep badge and the ? peek button. The progress hairline lives below
    // the strip in BOTH modes, so the strip height never changes.
    function practiceHudDom(h, ex, tSec, phase, s, handlers, view) {
      const endSec = Number(ex?.timeline?.bellDoneAtSec);
      const done = !phase && Number.isFinite(endSec) && tSec >= endSec;
      const label = phase ? phaseLabel(ex, phase) : done ? s.phaseDone : '';
      const kind = phase ? String(phase.kind ?? '') : done ? 'done' : '';
      const badge = phase ? progressLabel(ex, phase) || s.immersing : '';
      const peekOpen = !!view?.peekOpen;
      return h(
        'div',
        { className: 'vibefit-practice', key: 'practice' },
        h(
          'div',
          { className: 'vibefit-practice-row' },
          h(
            'div',
            { className: 'vibefit-practice-left' },
            h(
              'div',
              { className: 'vibefit-countdown-group' },
              h('span', { className: 'vibefit-countdown' }, String(secondsLeft(ex, tSec)).padStart(2, '0')),
              h('span', { className: 'vibefit-countdown-unit' }, 's'),
            ),
            h(
              'div',
              { className: 'vibefit-phase-group' },
              h('span', { className: 'vibefit-phase-label', 'data-kind': kind }, label),
              h('span', { className: 'vibefit-rep-badge' }, badge),
            ),
          ),
          h(
            'div',
            { className: 'vibefit-practice-actions' },
            h(
              'button',
              {
                className: 'vibefit-help',
                type: 'button',
                title: s.helpHint,
                'data-open': peekOpen ? 'true' : 'false',
                onClick: () => handlers.onTogglePeek?.(),
              },
              '?',
            ),
          ),
        ),
      );
    }

    // The edge-to-edge hairline under the strip, across the practice window
    // (practiceStartSec → bellDoneAtSec). Always rendered: 0% while teaching,
    // so adding it never resizes the card at the boundary.
    function progressDom(h, ex, tSec) {
      const startSec = Number(ex?.timeline?.practiceStartSec);
      const endSec = Number(ex?.timeline?.bellDoneAtSec);
      const span = Number.isFinite(startSec) && Number.isFinite(endSec) && endSec > startSec ? endSec - startSec : 1;
      const progress = Math.min(100, Math.max(0, ((tSec - startSec) / span) * 100));
      return h('div', { className: 'vibefit-progress', key: 'progress' }, h('div', { className: 'vibefit-progress-fill', style: { width: pctText(progress) } }));
    }

    // Completion overlay (prototype L336–342 + markCurrentDomainCompleted
    // L1676–1680): covers the media area, never the whole card. The log is
    // written when the celebration ends, so the count excludes this break.
    function celebratingDom(h, ex, doneCount, total, s) {
      // The count is today's completions (R18/M61) — the number the hub title
      // shows, 次 included.
      const sub =
        total > 0 && doneCount >= total
          ? `今日 ${doneCount} / ${total} 次 · ${s.celebrateAllDone}`
          : `今日 ${doneCount} / ${total} 次 · ${s.celebrateClosing}`;
      return h(
        'div',
        { className: 'vibefit-celebrating', key: 'celebrating' },
        h('div', { className: 'vibefit-celebrate-icon' }, icon(h, 'check', 'vibefit-icon')),
        h('div', { className: 'vibefit-celebrate-text' }, `「${ex.zhName}」今日放松已完成`),
        h('div', { className: 'vibefit-celebrate-sub' }, sub),
      );
    }

    // The 10s announcement card (v2, design §5): the cue's own sentence, the
    // move that is about to start, the countdown in big type and 「跳过」.
    // Nothing else sits on it: any pointer or key is "no, thanks" already
    // (wireSession dispatches `input` for both).
    function previewDom(h, ui, data, s, handlers) {
      const remainingMs = Number(ui?.preview?.remainingMs);
      const left = Number.isFinite(remainingMs) ? remainingMs : 0;
      const seconds = Math.max(0, Math.ceil(left / 1000));
      const ex = ui?.preview ? findExercise(data, ui.preview.id) : null;
      const countdownSec = Number(data?.policy?.previewCountdownSeconds);
      const fraction = countdownSec > 0 ? Math.min(1, Math.max(0, left / (countdownSec * 1000))) : 0;
      const text =
        typeof data?.commonAudio?.common_preview?.text === 'string' ? data.commonAudio.common_preview.text : s.previewText;
      return h(
        'div',
        { className: 'vibefit-preview', key: 'preview' },
        h('p', { className: 'vibefit-preview-text' }, text),
        ex ? h('p', { className: 'vibefit-preview-move' }, `${s.previewNext}：${ex.zhName}`) : null,
        h(
          'div',
          { className: 'vibefit-countdown-group' },
          h('span', { className: 'vibefit-preview-countdown', role: 'timer' }, String(seconds)),
          h('span', { className: 'vibefit-countdown-unit' }, 's'),
        ),
        h('button', { className: 'vibefit-preview-skip', type: 'button', onClick: () => handlers.onPreviewSkip?.() }, s.previewSkip),
        h('div', { className: 'vibefit-progress' }, h('div', { className: 'vibefit-progress-fill', style: { width: pctText(fraction * 100) } })),
      );
    }

    /** renderVibeFit(h, ui, data, str, handlers, view) → vdom.
     *  view: {peekOpen, gifStatus, pillOpen, hubHelp} — the overlay's
     *  component-local UI state (never the reducer's). A practice/celebrating
     *  snapshot whose session id is not in the library renders the bare
     *  overlay root (the reducer never starts one). */
    function renderVibeFit(h, ui, data, str, handlers = {}, view = {}) {
      const s = { ...DEFAULT_STRINGS, ...(str || {}) };
      const viewMode = ui?.viewMode || 'pill';
      const record = ui?.record || {};
      const doneCount = loggedCount(record);
      const total = dayBudget(data);

      let body = null;
      if (viewMode === 'hub') {
        body = hubDom(h, record, data, doneCount, total, s, handlers, view);
      } else if (viewMode === 'preview') {
        body = previewDom(h, ui, data, s, handlers);
      } else if (viewMode === 'practice' || viewMode === 'celebrating') {
        const session = ui?.session;
        const ex = session ? findExercise(data, session.id) : null;
        if (ex) {
          const tSec = (Number(session.elapsedMs) || 0) / 1000;
          const startSec = Number(ex?.timeline?.practiceStartSec);
          // Teaching is only a CONTENT mode of the one strip: the media, the
          // card box and the progress hairline are identical on both sides.
          const teaching = viewMode === 'practice' && !(Number.isFinite(startSec) && tSec >= startSec);
          const peekOpen = viewMode === 'practice' && !teaching && !!view?.peekOpen;
          const phase = phaseAt(ex, tSec);
          const extras = [];
          if (viewMode === 'celebrating') extras.push(celebratingDom(h, ex, doneCount, total, s));
          else if (peekOpen) extras.push(peekDom(h, ex, s, handlers));
          body = [
            cardHeadDom(h, ex, record, s, handlers),
            mediaDom(h, ex, tSec, phase, s, handlers, view, extras),
            infoStripDom(h, ex, tSec, phase, s, handlers, { peekOpen }),
            progressDom(h, ex, tSec),
          ];
        }
      } else {
        // pill (default): the collapsed rail, unless the overlay says it is open
        body = pillDom(h, doneCount, total, data, s, handlers, !!view?.pillOpen);
      }

      // The one shared <audio> is the root's FIRST child in every view: same
      // position → the same element for React → its ref never detaches. The
      // preview announcement and the skip cue play through it just like a
      // practice track.
      const audio = h('audio', { className: 'vibefit-audio', preload: 'auto', key: 'audio', ref: handlers.onAttachAudio });
      const rootAttrs = { className: 'vibefit-overlay', 'data-vibefit-overlay': 'true', 'data-view': viewMode };
      if (viewMode === 'pill') rootAttrs['data-pill-open'] = view?.pillOpen ? 'true' : 'false';
      return h('div', rootAttrs, audio, ...(Array.isArray(body) ? body : [body]));
    }

    // ═════════════════════════════════════════════════════════════════════
    // Overlay component (Task 8): mounts Task 7's store and drives audio.
    // The media area's visuals are the v2 components above (WebCodecs GIF
    // frame locker, two-state SVG, phase-driven rings; <img> and the ring
    // placeholder as degradations); the audio command surface is applied
    // through planAudioCommands to the attached element.
    // ═════════════════════════════════════════════════════════════════════

    // The shared cues of the v2 preview: the library's commonAudio names them
    // (the host whitelists exactly those basenames); these are the fallbacks.
    const PREVIEW_AUDIO_BASENAME = 'common_preview.mp3';
    const SKIP_AUDIO_BASENAME = 'common_skip.mp3';
    // How long the skip cue may hold the <audio> when its `ended` never fires.
    const SKIP_RELEASE_MS = 2500;

    /** commonAudioSource(data, key, fallbackName) → 'vibefit-assets/audio/<basename>'. */
    const commonAudioSource = (data, key, fallbackName) =>
      `${AUDIO_BASE}/${basename(data?.commonAudio?.[key]?.file) || fallbackName}`;

    // A short shared cue: free-running (never positioned) and one-shot.
    const commonAudioTarget = (state, key, fallbackName, isMuted) => ({
      src: commonAudioSource(state?.data, key, fallbackName),
      elapsedMs: 0,
      isMuted,
      playing: true,
      freeRunning: true,
      once: true,
    });

    /** audioTarget(state, opts) → the surface the <audio> should show.
     *  opts.skip: while nothing else wants the element, the skip cue the
     *  reducer asked for ({to:'ui', op:'skip-audio'}) takes it. */
    function audioTarget(state, opts = {}) {
      const session = state?.session;
      // The library is `exercises[]` (M53: an id-keyed map is no library).
      // The track name is the exercise id (every audioFile is
      // `assets/audio/<id>.mp3`).
      const ex = session && state?.data ? findExercise(state.data, session.id) : null;
      const view = state?.viewMode;
      const isMuted = !!state?.record?.isMuted;
      // v2 preview: the announcement cue, ONE-shot — it is shorter than the
      // countdown it announces and the tail of the countdown is silent.
      if (view === 'preview') return commonAudioTarget(state, 'common_preview', PREVIEW_AUDIO_BASENAME, isMuted);
      // The track keeps running through the 850ms completion overlay so the
      // ~4s outro chime after practiceEndSec finishes (prototype
      // markCurrentDomainCompleted lets the outro play). It is released only
      // when the card closes — pill/hub drop the session, src becomes '' and
      // the planner pauses. During celebrating `elapsedMs` is frozen at the
      // crossing tick, so the tail is `freeRunning`: never re-positioned.
      const active = !!session && !!ex && (view === 'practice' || view === 'celebrating');
      if (!active && opts.skip) return commonAudioTarget(state, 'common_skip', SKIP_AUDIO_BASENAME, isMuted);
      return {
        src: active ? `${AUDIO_BASE}/${session.id}.mp3` : '',
        elapsedMs: active ? Number(session.elapsedMs) || 0 : 0,
        isMuted,
        playing: active && !state?.pending,
        freeRunning: active && view === 'celebrating',
      };
    }

    // A seek assigned before the element has metadata (`readyState < 1`) may
    // be silently dropped by Chrome, and playback then starts at 0 — the live
    // "unmute restarts the track" bug. Defer such a seek until the one-shot
    // `loadedmetadata`, keeping at most one pending target/handler per element
    // (no DOM attribute, no listener pile-up).
    const pendingSeeks = new WeakMap(); // element → target seconds
    const pendingSeekHandlers = new WeakMap(); // element → its loadedmetadata handler

    function clearPendingSeek(el) {
      const handler = pendingSeekHandlers.get(el);
      if (handler) {
        pendingSeekHandlers.delete(el);
        if (typeof el.removeEventListener === 'function') el.removeEventListener('loadedmetadata', handler);
      }
      pendingSeeks.delete(el);
    }

    function applySeek(el, sec) {
      const target = Number(sec);
      if (!Number.isFinite(target)) return;
      if (Number(el.readyState) >= 1 || typeof el.addEventListener !== 'function') {
        clearPendingSeek(el);
        el.currentTime = Math.max(0, target);
        return;
      }
      // No metadata yet: remember the latest target and apply it once, when
      // the media element is actually seekable.
      pendingSeeks.set(el, target);
      const handler = () => {
        if (pendingSeekHandlers.get(el) !== handler) return; // superseded
        const pending = pendingSeeks.get(el);
        pendingSeekHandlers.delete(el);
        pendingSeeks.delete(el);
        if (typeof el.removeEventListener === 'function') el.removeEventListener('loadedmetadata', handler);
        if (Number.isFinite(pending)) el.currentTime = Math.max(0, pending);
      };
      const previous = pendingSeekHandlers.get(el);
      if (previous && typeof el.removeEventListener === 'function') {
        el.removeEventListener('loadedmetadata', previous);
      }
      pendingSeekHandlers.set(el, handler);
      el.addEventListener('loadedmetadata', handler);
    }

    function applyCommands(el, cmds, next) {
      if (!el) return;
      for (const cmd of cmds) {
        if (cmd === 'load') {
          // A new source supersedes any seek still waiting for metadata.
          clearPendingSeek(el);
          el.src = next.src;
          el.load();
        } else if (cmd === 'play') {
          const playing = el.play();
          if (playing && typeof playing.catch === 'function') playing.catch(() => {});
        } else if (cmd === 'pause') {
          el.pause();
        } else if (cmd && typeof cmd === 'object') {
          if ('seek' in cmd) applySeek(el, Number(cmd.seek) / 1000);
          else if ('setMuted' in cmd) el.muted = cmd.setMuted;
          else if ('setLoop' in cmd) el.loop = cmd.setLoop;
        }
      }
    }

    // audioHolder: the one mutable bridge between the component that owns the
    // <audio> element (below, mounted by React into the overlay slot) and the
    // host wiring that runs outside React (the tick's readAudioClock, the
    // one-shot seek listener). `el` is set by the element's ref callback.
    function createOverlayComponent(store, strings, audioHolder = null) {
      // src is tracked here (element.src is absolute; we set it relative);
      // muted/paused/currentTime read back from the real element so the
      // mirror never drifts from reality (Task 10 polishes this live path).
      let prevSrc = '';
      let audioEl = null;
      // Stable across renders ON PURPOSE: React 18 detaches a ref callback
      // whose identity changed (old ref called with null) before attaching
      // the new one. An inline `handlers.onAttachAudio` therefore fired
      // `onAttachAudio(null)` on every 250ms tick, which reset prevSrc and
      // made the audio effect reload + restart the track 4× a second.
      const onAttachAudio = (el) => {
        if (!el && audioEl) audioEl.pause(); // genuine unmount: a detached element is stopped explicitly
        audioEl = el;
        if (audioHolder) audioHolder.el = el;
        // A detached element loses its src: force a reload on the next
        // mount even if the same exercise restarts.
        if (!el) prevSrc = '';
      };

      return function OverlayComponent() {
        const React = require('react');
        const state = React.useSyncExternalStore(store.subscribe, store.getSnapshot);
        const viewMode = state?.viewMode ?? 'pill';

        // Component-local UI state — pure presentation, never in the
        // reducer. The peek popover and the <img> fallback's load status are
        // keyed to the session they belong to, so a new session resets them
        // on the next render without an effect. The v2 shell adds the rail
        // the user pulled out (data-pill-open), the hub tile whose ? is open
        // and the skip cue's slot (0 = none; every skip-audio effect bumps it).
        const sessionId = state?.session?.id ?? null;
        const [peek, setPeek] = React.useState({ id: null, open: false });
        const [gif, setGif] = React.useState({ id: null, status: 'loading' });
        const [pillOpen, setPillOpen] = React.useState(false);
        const [hubHelp, setHubHelp] = React.useState({ id: null });
        const [skipSlot, setSkipSlot] = React.useState(0);
        // Ref-like holders through useState initialisers (the wiring tests'
        // React doubles implement useState/useEffect only).
        const [lastView] = React.useState(() => ({ current: null }));
        const [skipHold] = React.useState(() => ({ current: null }));
        const view = {
          peekOpen: peek.id === sessionId && peek.open,
          gifStatus: gif.id === sessionId ? gif.status : 'loading',
          pillOpen: viewMode === 'pill' && pillOpen,
          hubHelp: hubHelp.id,
        };

        // Unmount only: release the audio element and the skip cue's guards.
        React.useEffect(
          () => () => {
            if (skipHold.current) skipHold.current.release();
            if (audioEl) audioEl.pause();
          },
          [],
        );

        // The reducer's `{to:'ui', op:'skip-audio'}` (a preview was skipped):
        // arm the skip cue. Subscribed once, released with the component.
        React.useEffect(
          () =>
            store.onEffect((effect) => {
              if (effect.to === 'ui' && effect.op === 'skip-audio') setSkipSlot((slot) => slot + 1);
            }),
          [],
        );

        // The rail the user pulled out tucks itself away when the hub closes.
        React.useEffect(() => {
          if (lastView.current === 'hub' && viewMode === 'pill') setPillOpen(false);
          lastView.current = viewMode;
        }, [viewMode]);

        React.useEffect(() => {
          const base = audioTarget(state);
          // The skip cue only ever takes an idle element: a practice that
          // starts while it plays claims the element and the cue yields.
          const skipActive = skipSlot > 0 && !base.src;
          const next = skipActive ? audioTarget(state, { skip: true }) : base;
          const prev = {
            src: prevSrc,
            muted: audioEl ? !!audioEl.muted : true,
            paused: audioEl ? !!audioEl.paused : true,
            currentTime: audioEl ? Number(audioEl.currentTime) || 0 : 0,
            ended: audioEl ? !!audioEl.ended : false,
          };
          applyCommands(audioEl, planAudioCommands(prev, next), next);
          prevSrc = next.src;

          if (skipActive && !skipHold.current) {
            // Hold the element until the cue ends — or 2.5s at most, should
            // the media event never fire — then hand it back (src '' → the
            // planner pauses it).
            const token = skipSlot;
            const el = audioEl;
            const release = () => {
              const hold = skipHold.current;
              if (!hold || hold.token !== token) return; // a stale call (timer and `ended` both fired)
              skipHold.current = null;
              clearTimeout(hold.timer);
              if (el && typeof el.removeEventListener === 'function') el.removeEventListener('ended', release);
              setSkipSlot(0);
            };
            const timer = setTimeout(release, SKIP_RELEASE_MS);
            skipHold.current = { token, timer, release };
            if (el && typeof el.addEventListener === 'function') el.addEventListener('ended', release);
          } else if (!skipActive && skipHold.current) {
            skipHold.current.release(); // something else took the element over
          }
        });

        const handlers = {
          // One click on the rail: it stays out AND the hub opens (design §5
          // — never "slide out first, then click again").
          onPillClick: () => {
            setPillOpen(true);
            store.dispatch({ type: 'toggle-hub' });
          },
          onClose: () => store.dispatch({ type: 'close' }),
          onStart: (id) => store.dispatch({ type: 'start', id }),
          onSkip: () => store.dispatch({ type: 'skip' }),
          // 「跳过」 on the preview card: an input like any key or pointer —
          // the reducer drops the preview and asks for the skip cue.
          onPreviewSkip: () => store.dispatch({ type: 'input' }),
          onToggleMute: () => store.dispatch({ type: 'toggle-mute' }),
          onToggleHubHelp: (id) => setHubHelp((current) => ({ id: current.id === id ? null : id })),
          // Random pick among the moves the automatic picker may still offer
          // (R18); nothing left → no-op, the hub button is disabled anyway.
          onRandomStart: () => {
            const id = pickUnfinished(state, state.data, Math.random);
            if (id) store.dispatch({ type: 'start', id });
          },
          onTogglePeek: () => setPeek((current) => ({ id: sessionId, open: !(current.id === sessionId && current.open) })),
          onGifLoad: (id) => setGif({ id, status: 'ready' }),
          onGifError: (id) => setGif({ id, status: 'error' }),
          onAttachAudio,
          // The visuals' clock between ticks: the <audio> position while the
          // element is the trusted master (readAudioClockMs), else the
          // render-time elapsedMs — one clock for picture and sound.
          onReadClock: () =>
            state.viewMode === 'practice' && state.session ? readAudioClockMs(audioEl, state.session.elapsedMs) : undefined,
        };

        return renderVibeFit(React.createElement, state, state.data, strings, handlers, view);
      };
    }

    return {
      inject: ['slots', 'uiSession', 'locale'],
      apply(ctx) {
        // Guard rail: without the slots service there is no UI seat at all —
        // leave before any subscription or fetch is created.
        if (!ctx || !ctx.slots) return;
        // Stylesheet first, before the overlay takes its seat, so the very
        // first frame is already styled. Released with the plugin.
        // Never touch `ctx.document`: Cordis rejects reading a property that is
        // not in `inject` ("cannot get property "document" without inject"),
        // which took the whole plugin down on the live host. The browser
        // global is the only document there is.
        ctx.effect(() => injectStyles(typeof document !== 'undefined' ? document : undefined));
        const store = createDispatcher({
          createState: () => createInitialState({ now: Date.now() }),
          advance,
        });
        // Master clock: while the overlay's <audio> is audibly running, every
        // tick carries its playback position and the reducer follows it (one
        // clock for picture and sound). The holder is filled by the element's
        // ref once the overlay mounts.
        const audioHolder = { el: null };
        wireSession(ctx, store, {
          readAudioClock: () => readAudioClockMs(audioHolder.el, store.getSnapshot().session?.elapsedMs),
        });
        // One-shot timeline jumps are reducer intent (`skip` → {to:'ui',
        // op:'seek'}): position the element HERE, exactly once, before the
        // listeners re-render — so the planner's steady state never has to
        // seek (the prototype's syncMasterAudioElementToTimeline does the same
        // on skip; a muted element is seeked too — inaudible, and it keeps
        // picture and sound aligned for the unmute). The seek goes through
        // `applyCommands`, i.e. the same deferred path as the unmute
        // correction: with no metadata a direct `currentTime` write may be
        // dropped by Chrome and the track starts at 0 while the picture is
        // already at practiceStartSec. Bound to the store (it dies with the
        // plugin), not the host.
        store.onEffect((effect) => {
          const el = audioHolder.el;
          if (!el || effect.to !== 'ui' || effect.op !== 'seek') return;
          try {
            applyCommands(el, [{ seek: Number(effect.elapsedMs) || 0 }], {});
          } catch {
            // element not seekable yet: the deferred path applies the seek on
            // `loadedmetadata`; meanwhile the clock stays on the wall clock
          }
        });
        boot(ctx, store);
        ctx.slots.inject('shell.overlay', () =>
          ctx.slots.register(
            { name: 'shell.overlay', id: 'vibefit-wellness-overlay', order: 90 },
            createOverlayComponent(store, DEFAULT_STRINGS, audioHolder),
          ),
        );
      },
      __test: {
        createInitialState,
        advance,
        pickUnfinished,
        introCueIndex,
        formatCountdown,
        phaseAt,
        phaseFrameIndex,
        phaseLabel,
        setLabel,
        progressLabel,
        loggedCount,
        dayBudget,
        visuals: { canDecodeGif, gifSource, svgSource, svgPhaseAttr, sanitizeSvgElement, loadSvgElement, ringModel, visualFlipped },
        uiCopy: { pillTitle, hubTitle, isDone },
        DEFAULT_STRINGS,
        createDispatcher,
        wireSession,
        boot,
        planAudioCommands,
        applyCommands,
        audioTarget,
        readAudioClockMs,
        GifFramePlanner,
        renderVibeFit,
        STYLE_ID,
        STYLE_TEXT,
        injectStyles,
      },
    };
  },
});
