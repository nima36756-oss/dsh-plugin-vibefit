window.__ModuleLoader__.load({
  id: 'dsh-plugin-vibefit',
  factory(require) {
    'use strict';

    // ═════════════════════════════════════════════════════════════════════
    // Core client state machine (Task 6)
    //
    // A pure, deterministic reducer: every time source is injected
    // (`opts.now`, every `tick` event carries `now`), randomness is
    // injected (`opts.random`, default for pickUnfinished is Math.random),
    // and nothing here touches React/DOM/timers/browser storage. The wiring
    // (Task 7) and renderer (Task 8) consume the state + effects this
    // module produces; `__test` is a test seam nobody calls at runtime.
    // ═════════════════════════════════════════════════════════════════════

    // ── product constants (Global Constraints, values verbatim) ──
    const GRACE_SECONDS = 8;
    const IDLE_SECONDS = 3.5;
    const AUTO_CLOSE_DELAY_MS = 850;
    const HYSTERESIS_MS = 1000;

    // ── pure helpers ──
    // Local calendar day, same semantics as the host's normalizeDayKey:
    // dates are only ever *formatted* from the injected `now`.
    const pad2 = (n) => String(n).padStart(2, '0');
    function dayKeyOfNow(now) {
      const d = new Date(now);
      return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
    }

    function cloneRecord(record) {
      return {
        ...record,
        completedDomains: [...(Array.isArray(record.completedDomains) ? record.completedDomains : [])],
      };
    }

    // Host-envelope-shaped record with `defaultMuted=true` when absent.
    function normalizeRecord(record, fallbackDayKey) {
      const base = record && typeof record === 'object' ? record : {};
      return {
        version: base.version === undefined ? 1 : base.version,
        dayKey:
          typeof base.dayKey === 'string' && base.dayKey !== '' ? base.dayKey : (fallbackDayKey || ''),
        completedDomains: Array.isArray(base.completedDomains) ? [...base.completedDomains] : [],
        isMuted: base.isMuted !== false,
      };
    }

    // A record is only re-keyed when the injected clock moved the day
    // FORWARD — ISO 'YYYY-MM-DD' dayKeys compare lexicographically, so
    // `todayKey > record.dayKey` means a genuinely newer day. A backward
    // clock (NTP correction, manual date change, timezone fix) keeps the
    // record and its quota exactly as they are and persists nothing: the
    // same monotonicity principle as the negative-delta guard in `tick`.
    function rekeyForward(record, todayKey) {
      if (record.dayKey === '' || !(todayKey > record.dayKey)) return null;
      const rekeyed = cloneRecord(record);
      rekeyed.dayKey = todayKey;
      rekeyed.completedDomains = [];
      return rekeyed;
    }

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
        viewMode: 'pill', // 'pill' | 'hub' | 'practice' | 'celebrating'
        record: stored, // persisted host envelope {version, dayKey, completedDomains, isMuted}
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
        session: null, // null | { id, elapsedMs, credited }
        celebrateRemainingMs: 0, // check window after practiceEndSec
      };
    }

    /**
     * pickUnfinished(S, data, random = Math.random) → id|null
     * Unfinished domains only: one random domain, then one random move of
     * that domain. Determinism is injected through `random` (R2).
     */
    function pickUnfinished(S, data, random = Math.random) {
      if (!data || !Array.isArray(data.painDomains)) return null;
      const done = new Set(S.record.completedDomains);
      const pool = data.painDomains
        .filter((domain) => !done.has(domain.id))
        .map((domain) => domain.id);
      if (pool.length === 0) return null;
      const domainId = pool[Math.floor(random() * pool.length) % pool.length];
      const domain = data.painDomains.find((d) => d.id === domainId);
      const moves = Array.isArray(domain?.moves) ? domain.moves : [];
      if (moves.length === 0) return null;
      return moves[Math.floor(random() * moves.length) % moves.length];
    }

    /** currentStepIndex(ex, tSec) → 0|1|2 — the three onboarding cards. */
    function currentStepIndex(ex, tSec) {
      if (tSec < ex.timeline.step2At) return 0;
      if (tSec < ex.timeline.step3At) return 1;
      return 2;
    }

    /** formatCountdown(ex, tSec) → 'NNs' — ceil(practiceEndSec − tSec), floored at 0. */
    function formatCountdown(ex, tSec) {
      return `${Math.max(0, Math.ceil(ex.timeline.practiceEndSec - tSec))}s`;
    }

    // ── the reducer ──

    /**
     * advance(S, event, opts) → {state: S2, effects: E[]}
     * opts: { now, graceSec, idleSec, autoCloseDelayMs, hysteresisMs, random }
     * — all injected so the machine is fully deterministic. The effective
     * now is `event.now ?? opts.now`; every tick event MUST carry `now` (R3).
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

      const graceSec = opts.graceSec === undefined ? GRACE_SECONDS : opts.graceSec;
      const idleSec = opts.idleSec === undefined ? IDLE_SECONDS : opts.idleSec;
      const autoCloseMs =
        opts.autoCloseDelayMs === undefined ? AUTO_CLOSE_DELAY_MS : opts.autoCloseDelayMs;
      const hysteresisMs = opts.hysteresisMs === undefined ? HYSTERESIS_MS : opts.hysteresisMs;
      const random = typeof opts.random === 'function' ? opts.random : Math.random;

      const s = {
        ...prev,
        record: cloneRecord(prev.record),
        session: prev.session ? { ...prev.session } : null,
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
          }
          s.running = running;
          s.pending = !!event.pending;
          break;
        }

        case 'input': {
          s.lastInputAt = now;
          break;
        }

        case 'visibility': {
          s.visible = !!event.visible;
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
          // User-initiated (×/Esc): collapse to the pill, never credit,
          // keep the turn lock (AC-6). Emits nothing — the UI already knows.
          if (s.viewMode === 'practice' || s.viewMode === 'celebrating' || s.viewMode === 'hub') {
            s.viewMode = 'pill';
            s.session = null; // release audio (Task 8 derives stop from this)
            s.celebrateRemainingMs = 0;
          }
          break;
        }

        case 'start': {
          // Manual hub start: never quota-gated (AC-7), also consumes the
          // turn lock so the same turn cannot re-pop right after.
          const ex = s.data && s.data.exercises ? s.data.exercises[event.id] : undefined;
          if (!ex) break;
          s.viewMode = 'practice';
          s.celebrateRemainingMs = 0;
          s.session = { id: event.id, elapsedMs: 0, credited: false };
          s.triggeredThisTurn = true;
          effects.push({ to: 'ui', op: 'start', id: event.id, elapsedMs: 0 });
          break;
        }

        case 'skip': {
          // Elapsed jumps to onboardingSec (only forward); the audio surface
          // gets the seek so the track continues seamlessly (AC-2/AC-3).
          if (s.viewMode !== 'practice' || !s.session) break;
          const ex = s.data?.exercises?.[s.session.id];
          if (!ex) break;
          const onbMs = ex.timeline.onboardingSec * 1000;
          if (s.session.elapsedMs < onbMs) {
            s.session.elapsedMs = onbMs;
            effects.push({ to: 'ui', op: 'seek', elapsedMs: onbMs });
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
            const ex = s.data?.exercises?.[s.session.id];
            const endMs = ex ? ex.timeline.practiceEndSec * 1000 : null;
            if (!s.pending && dd > 0) s.session.elapsedMs += dd; // approval pauses the countdown
            if (!s.session.credited && endMs !== null && s.session.elapsedMs >= endMs) {
              s.session.credited = true; // idempotent: a second crossing credits nothing
              const domainId = ex.domainId;
              if (domainId && !s.record.completedDomains.includes(domainId)) {
                s.record.completedDomains.push(domainId);
                effects.push({ to: 'store', op: 'put', record: cloneRecord(s.record) });
              }
              s.viewMode = 'celebrating';
              s.celebrateRemainingMs = autoCloseMs;
              effects.push({ to: 'ui', op: 'auto-close' });
            }
          } else if (s.viewMode === 'celebrating') {
            if (dd > 0) {
              s.celebrateRemainingMs -= dd;
              if (s.celebrateRemainingMs <= 0) {
                s.celebrateRemainingMs = 0;
                s.viewMode = 'pill'; // back to the pill
                s.session = null; // release audio
              }
            }
          } else if (
            s.viewMode === 'pill' &&
            s.running &&
            s.waitMs >= graceSec * 1000 &&
            now - s.lastInputAt > idleSec * 1000 &&
            s.visible &&
            !s.triggeredThisTurn &&
            s.data !== null
          ) {
            const id = pickUnfinished(s, s.data, random);
            if (id) {
              s.triggeredThisTurn = true;
              s.viewMode = 'practice';
              s.session = { id, elapsedMs: 0, credited: false };
              effects.push({ to: 'ui', op: 'start', id, elapsedMs: 0 });
            }
          }
          break;
        }

        default:
          break;
      }

      return { state: s, effects };
    }

    return {
      inject: ['slots', 'uiSession', 'locale'],
      apply() {
        // Task 7 wires the dispatcher, session/input/tick subscriptions and
        // the shell.overlay registration here.
      },
      __test: {
        createInitialState,
        advance,
        pickUnfinished,
        currentStepIndex,
        formatCountdown,
      },
    };
  },
});