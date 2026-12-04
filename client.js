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

    // The exercise library as a list. v2 ships `exercises[]`; an id-keyed
    // map is tolerated so a not-yet-migrated consumer (and its fixtures)
    // keeps working — the reducer only ever looks exercises up by id.
    function exerciseList(data) {
      if (!data || typeof data !== 'object') return [];
      const list = data.exercises;
      if (Array.isArray(list)) return list;
      return list && typeof list === 'object' ? Object.values(list) : [];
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
        record: stored, // persisted host envelope {version, dayKey, completedByTier (completion log), lastBreakEndAt, isMuted}
        data: null, // exercises library, set by hydrate
        visible: true,
        running: false, // any session running (wiring consolidates the map)
        pending: false, // any session pendingInteraction (approval)
        lastInputAt: now,
        lastTickAt: now, // last tick's now — ticks are the only clock for accumulation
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
     * currentStepIndex(ex, tSec) → 0|1|2 — the three onboarding cards.
     * v1 timeline rule (step2At/step3At), kept because the renderer's card
     * stack still reads it; the v2 switch points (introCues[].cardSwitchAtSec)
     * belong to that renderer migration.
     */
    function currentStepIndex(ex, tSec) {
      if (tSec < ex.timeline.step2At) return 0;
      if (tSec < ex.timeline.step3At) return 1;
      return 2;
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
    // finished break is one entry, a re-do included (R18) — stamp when the
    // break ended (the interval is measured from here, the pill return, not
    // from the hold's last second) and release the session. One-shot by
    // construction: with the session gone a second call no-ops.
    function finishBreak(s, effects, now) {
      const session = s.session;
      if (!session || !session.credited) return false;
      const ex = findExercise(s.data, session.id);
      if (TIER_ORDER.includes(ex?.tier)) s.record.completedByTier[ex.tier].push(session.id);
      s.record.lastBreakEndAt = now;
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
          // (AC-7, AC-v2-2), also consumes the turn lock so the same turn
          // cannot re-pop right after. The completion card may still be up —
          // the finished break is committed before its session is replaced.
          const ex = findExercise(s.data, event.id);
          if (!ex) break;
          if (s.viewMode === 'celebrating') finishBreak(s, effects, now);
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
            now - s.record.lastBreakEndAt >= intervalMs
          ) {
            const id = pickUnfinished(s, s.data, random);
            if (id) {
              // Not the practice yet: a 10s preview the user may dismiss.
              s.triggeredThisTurn = true;
              s.viewMode = 'preview';
              s.preview = { id, remainingMs: previewSec * 1000 };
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
     *   prev: {src, muted, paused, currentTime}  — the element now
     *   next: {src, elapsedMs, isMuted, playing, freeRunning} — the surface
     *     we want (freeRunning: let the element run to its end, never seek)
     *   opts: {driftSec} (default 0.22; only the unmute edge is corrected)
     *   cmd ∈ 'load' | 'play' | 'pause' | {seek:mSec} | {setMuted:bool} | {setLoop:false}
     */
    function planAudioCommands(prev, next, opts = {}) {
      const driftSec = opts.driftSec === undefined ? 0.22 : opts.driftSec;
      const cmds = [];
      const pMuted = !!prev.muted;
      const nMuted = !!next.isMuted;
      const currentTime = Number(prev.currentTime) || 0;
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

      // (d) muted keep-playing: never pause/seek while muted — the element
      // runs inaudibly so it stays in sync. But a muted element that is not
      // running (freshly loaded, or stalled) must be STARTED: muted playback
      // is exempt from the autoplay policy, which is the premise of the
      // continuous-mute design (review M33). Without this the element sat
      // paused for the whole muted session and the first unmute had to
      // cold-start it.
      if (nMuted) {
        if (loaded || prev.paused) cmds.push('play');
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
      if (becameUnmuted && positioned && drift > driftSec) {
        cmds.push({ seek: elapsedMs });
        cmds.push('play');
        return cmds;
      }
      if (next.playing) {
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

    function phaseOf(ex, tSec) {
      if ((ex?.practice?.mode || 'hold') === 'eye') return 'hold';
      const { moveSec, holdSec, repTotal, tInRep } = repTiming(ex, tSec);
      if (repTotal <= 0) return 'hold';
      if (tInRep < moveSec) return 'move';
      if (tInRep < moveSec + holdSec) return 'hold';
      return 'relax';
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

    /** currentFrameIndex(plan, ex, tSec) → idx (displayed frame) */
    function currentFrameIndex(plan, ex, tSec) {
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

    const GifFramePlanner = { computeDiffSeries, analyze, currentFrameIndex };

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
.vibefit-hub-title-row { display: flex; align-items: center; gap: 8px; }
.vibefit-hub-title { font-size: 15px; font-weight: 600; color: #0F172A; line-height: 1.333; }
.vibefit-hub-progress {
  padding: 2px 8px;
  border-radius: 9999px;
  background: #F0FDFA;
  color: #0F766E;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', 'Courier New', monospace;
  font-size: 11px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.vibefit-hub-subtitle { margin-top: 2px; font-size: 11px; color: #94A3B8; line-height: 1.333; }

/* ── hub domain list + cards (L212, L1935–1955) ── */
.vibefit-domain-list { padding: 14px; max-height: 380px; overflow-y: auto; }
.vibefit-domain-list > * + * { margin-top: 8px; }
.vibefit-domain-list::-webkit-scrollbar { width: 5px; height: 5px; }
.vibefit-domain-list::-webkit-scrollbar-thumb { background: rgba(148, 163, 184, 0.3); border-radius: 9999px; }
.vibefit-domain {
  padding: 12px;
  border-radius: 16px;
  border: 1px solid rgba(226, 232, 240, 0.8);
  background: #FFFFFF;
}
.vibefit-domain[data-done="true"] { border-color: rgba(153, 246, 228, 0.8); background: rgba(240, 253, 250, 0.3); }
.vibefit-domain-head { display: flex; align-items: center; justify-content: space-between; }
.vibefit-domain-name-group { display: flex; align-items: center; gap: 8px; min-width: 0; }
.vibefit-domain-name { font-size: 13px; font-weight: 600; color: #0F172A; white-space: nowrap; }
.vibefit-domain-sub { font-size: 11px; color: #94A3B8; white-space: nowrap; }
.vibefit-domain-status {
  flex: none;
  padding: 2px 8px;
  border-radius: 9999px;
  background: #F1F5F9;
  color: #64748B;
  font-size: 10px;
  font-weight: 500;
  white-space: nowrap;
}
.vibefit-domain-status[data-done="true"] { background: #CCFBF1; color: #115E59; }
.vibefit-move-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; margin-top: 8px; }
.vibefit-move {
  min-width: 0;
  padding: 6px 10px;
  border-radius: 12px;
  background: #F8FAFC;
  border: 1px solid rgba(226, 232, 240, 0.6);
  text-align: left;
  transition: background-color 0.15s ease;
}
.vibefit-move:hover { background: #F1F5F9; }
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
.vibefit-domain-tag {
  flex: none;
  padding: 2px 8px;
  border-radius: 9999px;
  background: #F1F5F9;
  color: #475569;
  font-size: 11px;
  font-weight: 500;
  white-space: nowrap;
}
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

/* ── media stage: h-40 → h-64 (L286, L1979, L2019) ── */
.vibefit-media {
  position: relative;
  width: 100%;
  height: 160px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: #FFFFFF;
  overflow: hidden;
  transition: height 0.3s ease;
}
.vibefit-media[data-phase="practice"] { height: 256px; }
.vibefit-audio { display: none; }
.vibefit-media-loading {
  display: flex;
  flex-direction: column;
  align-items: center;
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

/* ── eye relief stage (L313–324) ── */
.vibefit-eye-stage {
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
.vibefit-halo { position: absolute; border-radius: 9999px; animation: vibefit-breathe 6s ease-in-out infinite; /* eye-halo-anim */ }
.vibefit-halo-a { inset: 0; background: rgba(45, 212, 191, 0.15); }
.vibefit-halo-b { inset: 12px; background: rgba(20, 184, 166, 0.15); animation-delay: -1.5s; }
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
.vibefit-breathing-text { margin-top: 10px; font-size: 13px; font-weight: 500; color: #334155; line-height: 1.5; text-align: center; }
@keyframes vibefit-breathe {
  0%, 100% { transform: scale(0.88); opacity: 0.55; }
  50% { transform: scale(1.14); opacity: 0.95; }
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

/* ── onboarding panel (L348–392) ── */
.vibefit-onboarding { padding: 8px 20px 16px; background: #FFFFFF; }
.vibefit-onboarding > * + * { margin-top: 12px; } /* space-y-3 */
.vibefit-steps { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; }
.vibefit-step-bar { height: 4px; border-radius: 9999px; background: #F1F5F9; overflow: hidden; }
.vibefit-step-fill { height: 100%; background: #0D9488; transition: width 0.1s ease; }
.vibefit-step-label { margin-top: 4px; font-size: 10px; font-weight: 500; color: #94A3B8; }
.vibefit-step[data-active="true"] .vibefit-step-label { font-weight: 600; color: #0F172A; }
.vibefit-step-card {
  min-height: 92px;
  display: flex;
  flex-direction: column;
  justify-content: center;
  padding: 14px;
  border-radius: 16px;
  background: #F8FAFC;
  border: 1px solid #F1F5F9;
}
.vibefit-step-card > * + * { margin-top: 4px; } /* space-y-1 */
.vibefit-step-card-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.vibefit-step-tag { font-size: 11px; font-weight: 600; color: #0F766E; white-space: nowrap; }
.vibefit-step-mute-hint { font-size: 10px; color: #94A3B8; text-align: right; }
.vibefit-step-title { font-size: 14px; font-weight: 600; color: #0F172A; line-height: 1.375; } /* leading-snug */
.vibefit-step-detail { font-size: 12px; color: #475569; line-height: 1.625; } /* leading-relaxed */
.vibefit-onboarding-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding-top: 2px; font-size: 12px; }
.vibefit-skip-hint { font-size: 11px; color: #94A3B8; font-variant-numeric: tabular-nums; }
.vibefit-skip {
  flex: none;
  padding: 6px 12px;
  border-radius: 12px;
  background: #0F172A;
  color: #FFFFFF;
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  transition: background-color 0.15s ease;
}
.vibefit-skip:hover { background: #1E293B; }

/* ── practice HUD (L397–439) ── */
.vibefit-practice { background: #FFFFFF; border-top: 1px solid #F1F5F9; }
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
.vibefit-phase-label[data-kind="relax"] { background: #F1F5F9; color: #334155; }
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
  .vibefit-spinner { animation: none; }
  .vibefit-media,
  .vibefit-step-fill,
  .vibefit-progress-fill,
  .vibefit-pill,
  .vibefit-overlay[data-view="hub"],
  .vibefit-overlay[data-view="practice"],
  .vibefit-overlay[data-view="celebrating"] { transition: none; }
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
    // Overlay renderer (Task 8)
    //
    // renderVibeFit(h, ui, data, str, handlers, view) → vdom is pure: `h` is
    // React.createElement, `ui` the store snapshot, `data` the exercise
    // library, `str` merged over the Chinese defaults below (Task 9 layers
    // ctx.locale over these keys), `handlers` the callbacks and `view` the
    // component-local UI state ({peekOpen, gifStatus}). The element tree
    // mirrors reference-prototype/vibefit_v1_reference.html one-to-one —
    // pill L178–190, hub L191–226 + domain cards L1921–1958, card head
    // L229–252, media L284–337, onboarding L345–393, HUD L397–440 — and every
    // Tailwind atomic class of the prototype is translated in STYLE_TEXT.
    // Phase labels are a fixed mode table, not locale strings. Deliberately
    // omitted from the prototype: the drag handles (no drag in the v1
    // reducer) and the pause/resume button (no pause event either).
    // ═════════════════════════════════════════════════════════════════════

    const DEFAULT_STRINGS = {
      pillIdle: '工位放松',
      pillDone: '今日已放松',
      hubTitle: '五大久坐痛点放松',
      hubSubtitle: '点选任意痛点立即跟练 · 完整做完才计入今日达成',
      hubSubtitleDone: '今日目标已全部达成 · 仍可点击任意部位自由加练',
      hubNote: '本地存储 · DSH_HOME/vibefit/',
      randomStart: '随机抽一节跟练',
      domainDone: '✓ 今日已完成',
      domainTodo: '待放松',
      close: '关闭',
      stepLabels: ['1. 准备姿态', '2. 发力感受', '3. 避坑红线'],
      countdownHint: '后收起提示进入纯净跟练',
      skip: '跳过要点，直接开始 →',
      muteHintMuted: '默认静音 · 点右上角喇叭听女声讲解',
      muteHintUnmuted: '真人女声同步讲解中',
      gifLoading: '正在加载连续动作示范...',
      gifError: '外网动作库连接受限，请跟随语音与要点完成本节放松',
      peekTitle: '动作要点速览',
      peekClose: '收起',
      helpHint: '查看动作要点',
      immersing: '沉浸放松中',
      muteOn: '静音',
      muteOff: '取消静音',
      celebrateClosing: '即将自动关闭',
      celebrateAllDone: '当天后续不再自动弹窗',
    };

    const PHASE_LABELS = {
      hold: ['慢慢到位', '定格保持', '慢慢回正', '换边到位'], // [3] = move phase of a unilateral rep 2 (prototype L1470)
      rhythmic: ['上抬', '慢落'],
      eye: ['远眺闭眼'],
    };

    const AUDIO_BASE = 'vibefit-assets/audio';
    const GIF_BASE = 'vibefit-assets/gif';

    function practicePhaseLabel(ex, tSec) {
      const mode = ex?.practice?.mode || 'hold';
      if (mode === 'eye') return PHASE_LABELS.eye[0];
      const ph = phaseOf(ex, tSec);
      if (mode === 'rhythmic') return ph === 'move' ? PHASE_LABELS.rhythmic[0] : PHASE_LABELS.rhythmic[1];
      if (ph === 'move') {
        const switchingSide = repTiming(ex, tSec).repIndex > 0 && !!ex?.practice?.unilateral;
        return PHASE_LABELS.hold[switchingSide ? 3 : 0];
      }
      return PHASE_LABELS.hold[ph === 'hold' ? 1 : 2];
    }

    // Inline lucide glyphs (24×24, stroke = currentColor). The prototype
    // loads lucide from a CDN; the overlay cannot, so the six icons it uses
    // are inlined as vdom. Children are spread as arguments, never arrays,
    // so React raises no key warnings.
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

    // ── pill (prototype L181–190) ──

    function pillDom(h, doneCount, total, s, handlers) {
      const title = total > 0 && doneCount >= total ? s.pillDone : s.pillIdle;
      return h(
        'button',
        {
          className: 'vibefit-pill',
          type: 'button',
          'data-vibefit-pill': 'true',
          onClick: () => handlers.onPillClick?.(),
        },
        h('span', { className: 'vibefit-pill-dot' }),
        h('span', { className: 'vibefit-pill-title' }, title),
        h('span', { className: 'vibefit-pill-badge' }, `${doneCount}/${total}`),
      );
    }

    // ── hub (prototype L193–226 + domain cards L1921–1958) ──

    function hubDom(h, record, data, doneCount, total, s, handlers) {
      const completed = Array.isArray(record.completedDomains) ? record.completedDomains : [];
      const domains = Array.isArray(data?.painDomains) ? data.painDomains : [];
      const exercises = (data && data.exercises) || {};
      const allDone = total > 0 && doneCount >= total;

      const head = h(
        'div',
        { className: 'vibefit-hub-head', key: 'hub-head' },
        h(
          'div',
          { className: 'vibefit-hub-head-text' },
          h(
            'div',
            { className: 'vibefit-hub-title-row' },
            h('h3', { className: 'vibefit-hub-title' }, s.hubTitle),
            h('span', { className: 'vibefit-hub-progress' }, `今日 ${doneCount}/${total}`),
          ),
          h('p', { className: 'vibefit-hub-subtitle' }, allDone ? s.hubSubtitleDone : s.hubSubtitle),
        ),
        h('div', { className: 'vibefit-hub-actions' }, muteButton(h, !!record.isMuted, s, handlers), closeButton(h, s, handlers)),
      );

      const list = h(
        'div',
        { className: 'vibefit-domain-list', key: 'domain-list' },
        ...domains.map((domain) => {
          const isDone = completed.includes(domain.id);
          return h(
            'div',
            { className: 'vibefit-domain', 'data-domain': domain.id, 'data-done': isDone ? 'true' : 'false', key: domain.id },
            h(
              'div',
              { className: 'vibefit-domain-head' },
              h(
                'div',
                { className: 'vibefit-domain-name-group' },
                h('span', { className: 'vibefit-domain-name' }, domain.name),
                domain.sub ? h('span', { className: 'vibefit-domain-sub' }, domain.sub) : null,
              ),
              h(
                'span',
                { className: 'vibefit-domain-status', 'data-done': isDone ? 'true' : 'false' },
                isDone ? s.domainDone : s.domainTodo,
              ),
            ),
            h(
              'div',
              { className: 'vibefit-move-grid' },
              ...domain.moves.map((moveId) => {
                const ex = exercises[moveId];
                if (!ex) return null;
                return h(
                  'button',
                  {
                    className: 'vibefit-move',
                    type: 'button',
                    'data-vibefit-move': moveId,
                    key: moveId,
                    onClick: () => handlers.onStart?.(moveId),
                  },
                  h('span', { className: 'vibefit-move-name' }, ex.zhName),
                  ex.postureTag ? h('span', { className: 'vibefit-move-posture' }, ex.postureTag) : null,
                );
              }),
            ),
          );
        }),
      );

      const foot = h(
        'div',
        { className: 'vibefit-hub-foot', key: 'hub-foot' },
        h('span', { className: 'vibefit-hub-note' }, s.hubNote),
        h(
          'button',
          { className: 'vibefit-random', type: 'button', disabled: allDone, onClick: () => handlers.onRandomStart?.() },
          icon(h, 'shuffle', 'vibefit-icon'),
          s.randomStart,
        ),
      );

      return [head, list, foot];
    }

    // ── practice card: head / media / onboarding / HUD / completion ──

    // Card head (prototype L232–262): domain pill + exercise title + posture
    // badge, speaker + close on the right. Shared by onboarding, HUD and
    // the completion overlay.
    function cardHeadDom(h, ex, record, s, handlers) {
      return h(
        'div',
        { className: 'vibefit-card-head', key: 'card-head' },
        h(
          'div',
          { className: 'vibefit-card-head-text' },
          h('span', { className: 'vibefit-domain-tag' }, ex.domainName || ''),
          h('h3', { className: 'vibefit-exercise-title', title: ex.zhName }, ex.zhName),
          ex.postureTag ? h('span', { className: 'vibefit-posture-badge' }, ex.postureTag) : null,
        ),
        h('div', { className: 'vibefit-card-actions' }, muteButton(h, !!record.isMuted, s, handlers), closeButton(h, s, handlers)),
      );
    }

    // Eye relief stage (prototype L313–324): gradient floor, two
    // phase-shifted breathing halos, the eye disc and a prompt line. Also
    // the degradation fallback when a GIF cannot load (design §7).
    function eyeStageDom(h, text) {
      return h(
        'div',
        { className: 'vibefit-eye-stage' },
        h(
          'div',
          { className: 'vibefit-halo-wrap' },
          h('div', { className: 'vibefit-halo vibefit-halo-a' }),
          h('div', { className: 'vibefit-halo vibefit-halo-b' }),
          h('span', { className: 'vibefit-eye-icon' }, icon(h, 'eye', 'vibefit-icon')),
        ),
        h('div', { className: 'vibefit-breathing-text' }, text),
      );
    }

    // Media stage (prototype L286–343): 160px in onboarding → 256px in
    // practice. GIF poses show a loading state until the <img> reports
    // onLoad — the <img> is always mounted (hidden while pending) so the
    // browser starts the fetch and can report; onError falls back to the
    // eye stage. Eye poses always show the eye stage.
    function mediaDom(h, ex, s, handlers, view, phase, extras) {
      const gifStatus = view?.gifStatus || 'loading';
      const isEye = !ex.gifId;
      const stage = h('audio', { className: 'vibefit-audio', preload: 'auto', ref: handlers.onAttachAudio });
      if (isEye) {
        return h(
          'div',
          { className: 'vibefit-media', key: 'media', 'data-phase': phase, 'data-visual': 'eye' },
          stage,
          eyeStageDom(h, ex.eyePrompt || ex.zhName),
          ...(extras || []),
        );
      }
      const img = h('img', {
        className: 'vibefit-gif',
        key: `gif-${ex.gifId}`,
        src: `${GIF_BASE}/${ex.gifId}.gif`,
        alt: ex.zhName,
        'data-pending': gifStatus === 'loading' ? 'true' : 'false',
        onLoad: () => handlers.onGifLoad?.(ex.gifId),
        onError: () => handlers.onGifError?.(ex.gifId),
      });
      if (gifStatus === 'error') {
        return h(
          'div',
          { className: 'vibefit-media', key: 'media', 'data-phase': phase, 'data-visual': 'fallback' },
          stage,
          eyeStageDom(h, s.gifError),
          ...(extras || []),
        );
      }
      return h(
        'div',
        { className: 'vibefit-media', key: 'media', 'data-phase': phase, 'data-visual': gifStatus === 'ready' ? 'gif' : 'loading' },
        stage,
        gifStatus === 'ready'
          ? null
          : h(
              'div',
              { className: 'vibefit-media-loading', key: 'loading' },
              h('span', { className: 'vibefit-spinner' }),
              h('span', { className: 'vibefit-media-hint' }, s.gifLoading),
            ),
        img,
        ...(extras || []),
      );
    }

    // Quick-peek key points popover (prototype L327–333, togglePeekKeyPoints
    // L1606): titles only, tags as the step index.
    function peekDom(h, ex, s, handlers) {
      const steps = Array.isArray(ex.steps) ? ex.steps : [];
      return h(
        'div',
        { className: 'vibefit-peek', key: 'peek' },
        h(
          'div',
          { className: 'vibefit-peek-head' },
          h('span', { className: 'vibefit-peek-title' }, s.peekTitle),
          h('button', { className: 'vibefit-peek-close', type: 'button', onClick: () => handlers.onTogglePeek?.() }, s.peekClose),
        ),
        h(
          'div',
          { className: 'vibefit-peek-list' },
          ...steps.map((step, index) =>
            h(
              'div',
              { className: 'vibefit-peek-step', key: index },
              h('span', { className: 'vibefit-peek-tag' }, step?.tag ?? ''),
              h('span', { className: 'vibefit-peek-item' }, step?.title ?? ''),
            ),
          ),
        ),
      );
    }

    // Three segmented step bars (prototype L1984–2008): each fills across
    // its own step window (0.5s floor per window), the active label darkens.
    function stepFills(ex, tSec) {
      const tl = ex?.timeline || {};
      const step2At = Number(tl.step2At) || 0;
      const step3At = Number(tl.step3At) || 0;
      const onboardingSec = Number(tl.onboardingSec) || 0;
      const t = Math.max(0, Number(tSec) || 0);
      const pct = (ratio) => Math.min(100, Math.max(0, ratio * 100));
      if (t < step2At) return [pct(t / Math.max(0.5, step2At)), 0, 0];
      if (t < step3At) return [100, pct((t - step2At) / Math.max(0.5, step3At - step2At)), 0];
      return [100, 100, pct((t - step3At) / Math.max(0.5, onboardingSec - step3At))];
    }

    const pctText = (value) => `${value.toFixed(1)}%`;

    // Stage 1 panel (prototype L348–392): step bars, the active step card
    // (tag + mute hint / headline / detail) and the skip row.
    function onboardingDom(h, ex, tSec, record, s, handlers) {
      const steps = Array.isArray(ex.steps) ? ex.steps : [];
      const active = currentStepIndex(ex, tSec);
      const fills = stepFills(ex, tSec);
      const step = steps[active];
      const remain = Math.max(1, Math.ceil(ex.timeline.onboardingSec - tSec));
      const labels = Array.isArray(s.stepLabels) ? s.stepLabels : [];
      return h(
        'div',
        { className: 'vibefit-onboarding', key: 'onboarding' },
        h(
          'div',
          { className: 'vibefit-steps' },
          ...fills.map((fill, index) =>
            h(
              'div',
              { className: 'vibefit-step', 'data-active': index === active ? 'true' : 'false', key: index },
              h('div', { className: 'vibefit-step-bar' }, h('div', { className: 'vibefit-step-fill', style: { width: pctText(fill) } })),
              h('div', { className: 'vibefit-step-label' }, labels[index] ?? ''),
            ),
          ),
        ),
        h(
          'div',
          { className: 'vibefit-step-card' },
          h(
            'div',
            { className: 'vibefit-step-card-head' },
            h('span', { className: 'vibefit-step-tag' }, step?.tag ?? ''),
            h('span', { className: 'vibefit-step-mute-hint' }, record.isMuted ? s.muteHintMuted : s.muteHintUnmuted),
          ),
          h('div', { className: 'vibefit-step-title' }, step?.title ?? ''),
          h('div', { className: 'vibefit-step-detail' }, step?.detail ?? ''),
        ),
        h(
          'div',
          { className: 'vibefit-onboarding-foot' },
          h('span', { className: 'vibefit-skip-hint' }, `${remain}s ${s.countdownHint}`),
          h('button', { className: 'vibefit-skip', type: 'button', onClick: () => handlers.onSkip?.() }, s.skip),
        ),
      );
    }

    // Stage 2 HUD (prototype L397–439): big countdown + phase pill + rep
    // badge, the ? peek button, and the edge-to-edge hairline progress bar
    // (practice window only: (t − onboarding) / (end − onboarding)).
    function practiceHudDom(h, ex, tSec, s, handlers, view) {
      const practiceT = Math.max(0, tSec - ex.timeline.onboardingSec);
      const left = Math.max(0, Math.ceil(ex.timeline.practiceEndSec - tSec));
      const { reps, repIndex } = repTiming(ex, practiceT);
      const kind = phaseOf(ex, practiceT);
      const practiceDur = Math.max(1, ex.timeline.practiceEndSec - ex.timeline.onboardingSec);
      const progress = Math.min(100, (practiceT / practiceDur) * 100);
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
              h('span', { className: 'vibefit-countdown' }, String(left).padStart(2, '0')),
              h('span', { className: 'vibefit-countdown-unit' }, 's'),
            ),
            h(
              'div',
              { className: 'vibefit-phase-group' },
              h('span', { className: 'vibefit-phase-label', 'data-kind': kind }, practicePhaseLabel(ex, practiceT)),
              h('span', { className: 'vibefit-rep-badge' }, reps > 1 ? `第 ${repIndex + 1} / ${reps} 组` : s.immersing),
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
        h('div', { className: 'vibefit-progress' }, h('div', { className: 'vibefit-progress-fill', style: { width: pctText(progress) } })),
      );
    }

    // Completion overlay (prototype L336–342 + markCurrentDomainCompleted
    // L1676–1680): covers the media area, never the whole card.
    function celebratingDom(h, domainName, doneCount, total, s) {
      const sub =
        total > 0 && doneCount >= total
          ? `今日 ${doneCount}/${total} 全部达成 · ${s.celebrateAllDone}`
          : `今日保养进度 ${doneCount} / ${total} · ${s.celebrateClosing}`;
      return h(
        'div',
        { className: 'vibefit-celebrating', key: 'celebrating' },
        h('div', { className: 'vibefit-celebrate-icon' }, icon(h, 'check', 'vibefit-icon')),
        h('div', { className: 'vibefit-celebrate-text' }, `「${domainName}」今日放松已完成`),
        h('div', { className: 'vibefit-celebrate-sub' }, sub),
      );
    }

    function renderVibeFit(h, ui, data, str, handlers = {}, view = {}) {
      const s = { ...DEFAULT_STRINGS, ...(str || {}) };
      const viewMode = ui?.viewMode || 'pill';
      const record = ui?.record || {};
      const completed = Array.isArray(record.completedDomains) ? record.completedDomains : [];
      const domains = Array.isArray(data?.painDomains) ? data.painDomains : [];
      const exercises = (data && data.exercises) || {};
      const total = domains.length;
      const doneCount = domains.filter((d) => completed.includes(d.id)).length;

      let body;
      if (viewMode === 'hub') {
        body = hubDom(h, record, data, doneCount, total, s, handlers);
      } else if (viewMode === 'practice') {
        const session = ui?.session;
        const ex = session ? exercises[session.id] : undefined;
        if (ex) {
          const tSec = (Number(session.elapsedMs) || 0) / 1000;
          const onboarding = tSec < ex.timeline.onboardingSec;
          const peekOpen = !onboarding && !!view?.peekOpen;
          body = [
            cardHeadDom(h, ex, record, s, handlers),
            onboarding
              ? mediaDom(h, ex, s, handlers, view, 'onboarding')
              : mediaDom(h, ex, s, handlers, view, 'practice', peekOpen ? [peekDom(h, ex, s, handlers)] : []),
            onboarding ? onboardingDom(h, ex, tSec, record, s, handlers) : practiceHudDom(h, ex, tSec, s, handlers, view),
          ];
        }
      } else if (viewMode === 'celebrating') {
        const session = ui?.session;
        const ex = session ? exercises[session.id] : undefined;
        if (ex) {
          const domainName = ex.domainName || domains.find((d) => d.id === ex.domainId)?.name || ex.domainId || '';
          const finished = { ...ex, domainName };
          const tSec = (Number(session.elapsedMs) || 0) / 1000;
          body = [
            cardHeadDom(h, finished, record, s, handlers),
            mediaDom(h, ex, s, handlers, view, 'practice', [celebratingDom(h, domainName, doneCount, total, s)]),
            practiceHudDom(h, ex, tSec, s, handlers, { peekOpen: false }),
          ];
        }
      } else {
        // pill (default)
        body = pillDom(h, doneCount, total, s, handlers);
      }

      return h(
        'div',
        { className: 'vibefit-overlay', 'data-vibefit-overlay': 'true', 'data-view': viewMode },
        ...(Array.isArray(body) ? body : [body]),
      );
    }

    // ═════════════════════════════════════════════════════════════════════
    // Overlay component (Task 8): mounts Task 7's store and drives audio.
    // The WebCodecs/ImageDecoder → canvas GIF live path is Task 10; here the
    // media area falls back to <img> (or a breathing ring for the no-GIF eye
    // poses) and the audio command surface is applied through
    // planAudioCommands to the attached element.
    // ═════════════════════════════════════════════════════════════════════

    function audioTarget(state) {
      const session = state?.session;
      const ex = session && state?.data ? state.data.exercises?.[session.id] : null;
      const view = state?.viewMode;
      // The track keeps running through the 850ms completion overlay so the
      // ~4s outro chime after practiceEndSec finishes (prototype
      // markCurrentDomainCompleted lets the outro play). It is released only
      // when the card closes — pill/hub drop the session, src becomes '' and
      // the planner pauses. During celebrating `elapsedMs` is frozen at the
      // crossing tick, so the tail is `freeRunning`: never re-positioned.
      const active = !!session && !!ex && (view === 'practice' || view === 'celebrating');
      return {
        src: active ? `${AUDIO_BASE}/${session.id}.mp3` : '',
        elapsedMs: active ? Number(session.elapsedMs) || 0 : 0,
        isMuted: !!state?.record?.isMuted,
        playing: active && !state?.pending,
        freeRunning: active && view === 'celebrating',
      };
    }

    function applyCommands(el, cmds, next) {
      if (!el) return;
      for (const cmd of cmds) {
        if (cmd === 'load') {
          el.src = next.src;
          el.load();
        } else if (cmd === 'play') {
          const playing = el.play();
          if (playing && typeof playing.catch === 'function') playing.catch(() => {});
        } else if (cmd === 'pause') {
          el.pause();
        } else if (cmd && typeof cmd === 'object') {
          if ('seek' in cmd) el.currentTime = Number(cmd.seek) / 1000;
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

        // Component-local UI state — pure presentation, never in the
        // reducer: the peek popover and the <img> load status. Both are
        // keyed to the exercise they belong to, so a session change resets
        // them on the next render without an effect.
        const sessionId = state?.session?.id ?? null;
        const gifId = sessionId ? state?.data?.exercises?.[sessionId]?.gifId ?? null : null;
        const [peek, setPeek] = React.useState({ id: null, open: false });
        const [gif, setGif] = React.useState({ id: null, status: 'loading' });
        const view = {
          peekOpen: peek.id === sessionId && peek.open,
          gifStatus: gif.id === gifId ? gif.status : 'loading',
        };

        // Unmount only: release the audio element.
        React.useEffect(
          () => () => {
            if (audioEl) audioEl.pause();
          },
          [],
        );

        React.useEffect(() => {
          const next = audioTarget(state);
          const prev = {
            src: prevSrc,
            muted: audioEl ? !!audioEl.muted : true,
            paused: audioEl ? !!audioEl.paused : true,
            currentTime: audioEl ? Number(audioEl.currentTime) || 0 : 0,
          };
          applyCommands(audioEl, planAudioCommands(prev, next), next);
          prevSrc = next.src;
        });

        const handlers = {
          onPillClick: () => store.dispatch({ type: 'toggle-hub' }),
          onClose: () => store.dispatch({ type: 'close' }),
          onStart: (id) => store.dispatch({ type: 'start', id }),
          onSkip: () => store.dispatch({ type: 'skip' }),
          onToggleMute: () => store.dispatch({ type: 'toggle-mute' }),
          // Random pick among UNFINISHED domains only (prototype
          // triggerRandomUnfinishedNow → pickRandomExerciseFromPool(true));
          // nothing left → no-op, the hub button is disabled anyway.
          onRandomStart: () => {
            const id = pickUnfinished(state, state.data, Math.random);
            if (id) store.dispatch({ type: 'start', id });
          },
          onTogglePeek: () => setPeek((current) => ({ id: sessionId, open: !(current.id === sessionId && current.open) })),
          onGifLoad: (id) => setGif({ id, status: 'ready' }),
          onGifError: (id) => setGif({ id, status: 'error' }),
          onAttachAudio,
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
        // picture and sound aligned for the unmute). Bound to the store (it
        // dies with the plugin), not the host.
        store.onEffect((effect) => {
          const el = audioHolder.el;
          if (!el || effect.to !== 'ui' || effect.op !== 'seek') return;
          try {
            el.currentTime = (Number(effect.elapsedMs) || 0) / 1000;
          } catch {
            // element not seekable yet (no metadata): the clock simply stays
            // on the wall clock until the element is healthy and in window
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
        currentStepIndex,
        formatCountdown,
        createDispatcher,
        wireSession,
        boot,
        planAudioCommands,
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
