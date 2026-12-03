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
     * wireSession(ctx, store) — host session / input / tick subscriptions.
     * - uiSession.sessionStatus → any-running/any-pending → 'session-status'
     * - document keydown + pointerdown (passive) → 'input'
     * - document visibilitychange → 'visibility'
     * - 250ms interval → 'tick' with a fresh now per tick
     * Everything is created inside ctx.effect and released by one cleanup.
     * With no session-status observable the whole wiring is skipped (the
     * overlay still mounts): a missing service never breaks the UI.
     */
    function wireSession(ctx, store) {
      const sessionStatus = ctx.uiSession && ctx.uiSession.sessionStatus;
      if (!sessionStatus || typeof sessionStatus.subscribe !== 'function') {
        return () => {};
      }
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
          store.dispatch({ type: 'tick', now: Date.now() });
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
    // ═════════════════════════════════════════════════════════════════════

    /**
     * planAudioCommands(prev, next, opts) → cmd[]
     *   prev: {src, muted, paused, currentTime}  — the element now
     *   next: {src, elapsedMs, isMuted, playing} — the surface we want
     *   opts: {driftSec} (default 0.22)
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

      // (e) unmuted: reconcile position, then play/pause.
      const drift = Math.abs(currentTime - elapsedSec);
      const becameUnmuted = pMuted && !nMuted;
      if (becameUnmuted && drift > driftSec) {
        cmds.push({ seek: elapsedMs });
        cmds.push('play');
        return cmds;
      }
      if (drift > driftSec) cmds.push({ seek: elapsedMs });
      if (next.playing) {
        if (prev.paused || drift > driftSec) cmds.push('play');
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

.vibefit-overlay {
  position: fixed;
  right: 24px;
  bottom: 80px;
  z-index: 1;
  max-width: 404px;
  color: #0F172A;
  font-family: Inter, -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif;
  font-size: 12px;
  line-height: 1.4;
  -webkit-font-smoothing: antialiased;
  user-select: none;
}
.vibefit-overlay button {
  font: inherit;
  color: inherit;
  margin: 0;
  padding: 0;
  border: none;
  background: none;
  cursor: pointer;
}

/* ── pill ── */
.vibefit-pill {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 14px;
  border-radius: 9999px;
  background: rgba(255, 255, 255, 0.96);
  backdrop-filter: blur(16px);
  -webkit-backdrop-filter: blur(16px);
  box-shadow: 0 12px 30px -6px rgba(15, 23, 42, 0.12), 0 0 0 1px rgba(15, 23, 42, 0.08);
  font-size: 12px;
  font-weight: 500;
  color: #1E293B;
  cursor: pointer;
  transition: transform 0.15s ease, box-shadow 0.15s ease;
}
.vibefit-pill::before {
  content: '';
  flex: none;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #0D9488;
}
.vibefit-pill:hover { transform: translateY(-1px); }
.vibefit-pill-title { white-space: nowrap; }
.vibefit-pill-badge {
  padding: 2px 6px;
  border-radius: 999px;
  background: #F1F5F9;
  font-size: 11px;
  color: #475569;
  font-variant-numeric: tabular-nums;
}

/* ── card shell (hub / practice / celebrating) ── */
.vibefit-overlay[data-view="hub"],
.vibefit-overlay[data-view="practice"],
.vibefit-overlay[data-view="celebrating"] {
  width: 384px;
  background: #FFFFFF;
  border-radius: 24px;
  overflow: hidden;
  box-shadow:
    0 28px 70px -14px rgba(15, 23, 42, 0.16),
    0 10px 24px -8px rgba(15, 23, 42, 0.07),
    0 0 0 1px rgba(15, 23, 42, 0.07);
}
.vibefit-overlay[data-view="practice"],
.vibefit-overlay[data-view="celebrating"] { width: 404px; }

/* ── hub ── (the fixed root already positions the absolute close button) */
.vibefit-hub-title {
  padding: 16px 56px 12px 20px;
  font-size: 15px;
  font-weight: 600;
  border-bottom: 1px solid #F1F5F9;
}
.vibefit-overlay[data-view="hub"] .vibefit-close {
  position: absolute;
  top: 12px;
  right: 12px;
}
.vibefit-domain {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
  margin: 12px 16px 0;
  padding: 10px 12px;
  border: 1px solid #E2E8F0;
  border-radius: 14px;
}
.vibefit-domain:last-of-type { margin-bottom: 16px; }
.vibefit-domain-head {
  grid-column: 1 / -1;
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.vibefit-domain-name { font-size: 13px; font-weight: 600; }
.vibefit-domain-done { font-size: 11px; color: #0D9488; }
.vibefit-domain .vibefit-move {
  text-align: left;
  padding: 6px 8px;
  border-radius: 10px;
  border: 1px solid #E2E8F0;
  background: #F8FAFC;
  cursor: pointer;
  font-size: 11px;
  color: #1E293B;
  transition: background 0.15s ease;
}
.vibefit-domain .vibefit-move:hover { background: #F1F5F9; }

/* ── media area ── */
.vibefit-media {
  width: 100%;
  height: 248px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: #FFFFFF;
  overflow: hidden;
}
.vibefit-onboarding + .vibefit-media { height: 156px; }
.vibefit-gif { height: 100%; width: auto; max-width: 100%; object-fit: contain; }
.vibefit-audio { display: none; }

/* ── onboarding ── */
.vibefit-onboarding {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  margin: 10px 14px 12px;
  padding: 12px 14px;
  background: #F8FAFC;
  border: 1px solid #F1F5F9;
  border-radius: 16px;
}
.vibefit-step-tag { font-size: 11px; font-weight: 600; color: #0D9488; margin-bottom: 4px; }
.vibefit-step-title { font-size: 14px; font-weight: 600; margin-bottom: 4px; }
.vibefit-step-detail { font-size: 12px; color: #64748B; line-height: 1.5; }
.vibefit-skip {
  margin-top: 10px;
  padding: 6px 12px;
  border-radius: 10px;
  background: #0F172A;
  color: #fff;
  font-size: 12px;
  cursor: pointer;
}
.vibefit-skip-hint { margin-top: 6px; font-size: 11px; color: #94A3B8; }

/* ── practice bar ── */
.vibefit-practice {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  padding: 12px 20px 14px;
  border-top: 1px solid #F1F5F9;
}
.vibefit-countdown {
  font-size: 30px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}
.vibefit-phase-label {
  padding: 4px 10px;
  border-radius: 8px;
  background: #0D9488;
  color: #fff;
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
}
.vibefit-immersing { font-size: 11px; color: #94A3B8; }
.vibefit-help {
  width: 26px;
  height: 26px;
  border-radius: 999px;
  border: 1px solid #E2E8F0;
  background: #fff;
  color: #64748B;
  font-size: 12px;
  cursor: pointer;
}
.vibefit-mute,
.vibefit-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border-radius: 999px;
  border: none;
  background: transparent;
  color: #94A3B8;
  font-size: 14px;
  cursor: pointer;
}
.vibefit-mute[data-muted="false"] { background: #F0FDFA; color: #0D9488; }
.vibefit-mute[data-muted="true"] { filter: grayscale(1); opacity: 0.6; }

/* ── celebrating ── */
.vibefit-celebrating { padding: 28px 20px; text-align: center; }
.vibefit-celebrate-text { font-size: 16px; font-weight: 600; color: #0D9488; }

/* ── breathing ring (eye poses / gif fallback) ── */
.vibefit-breathing {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 140px;
  height: 140px;
  color: #0F766E;
}
.vibefit-ring {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  animation: vibefit-breathe 6s ease-in-out infinite;
}
@keyframes vibefit-breathe {
  0%, 100% { transform: scale(0.88); opacity: 0.55; }
  50% { transform: scale(1.14); opacity: 0.95; }
}
.vibefit-breathing-text {
  font-size: 13px;
  font-weight: 500;
  text-align: center;
  padding: 0 12px;
  color: #0F766E;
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
    // renderVibeFit(h, ui, data, str, handlers) → vdom is pure: `h` is
    // React.createElement, `ui` is the store snapshot, `data` the exercise
    // library, `str` merged over the Chinese defaults below (Task 9 layers
    // ctx.locale over these keys), and `handlers` the six callbacks. Phase
    // labels are a fixed mode table, not locale strings.
    // ═════════════════════════════════════════════════════════════════════

    const DEFAULT_STRINGS = {
      pillIdle: '工位放松',
      pillDone: '今日已放松',
      hubTitle: '选择一个动作开始放松',
      countdownHint: '后进入纯净跟练',
      skip: '跳过要点 →',
      immersing: '纯净跟练',
      muteOn: '静音',
      muteOff: '取消静音',
      close: '关闭',
      helpHint: '速览要点',
      domainDone: '✓ 已完成',
    };

    const PHASE_LABELS = {
      hold: ['慢慢到位', '定格保持', '慢慢回正'],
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
      return PHASE_LABELS.hold[ph === 'move' ? 0 : ph === 'hold' ? 1 : 2];
    }

    function mediaDom(h, ex, handlers) {
      const audio = h('audio', {
        className: 'vibefit-audio',
        preload: 'auto',
        ref: handlers.onAttachAudio,
      });
      const visual = ex.gifId
        ? h('img', { className: 'vibefit-gif', src: `${GIF_BASE}/${ex.gifId}.gif`, alt: ex.zhName })
        : h(
            'div',
            { className: 'vibefit-breathing' },
            h(
              'svg',
              { className: 'vibefit-ring', viewBox: '0 0 100 100' },
              h('circle', { cx: '50', cy: '50', r: '40', fill: 'none', stroke: 'currentColor', strokeWidth: '4' }),
            ),
            h('div', { className: 'vibefit-breathing-text' }, ex.zhName),
          );
      return h('div', { className: 'vibefit-media', key: 'media' }, audio, visual);
    }

    function renderVibeFit(h, ui, data, str, handlers = {}) {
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
        body = [
          h('div', { className: 'vibefit-hub-title', key: 'hub-title' }, s.hubTitle),
          ...domains.map((domain) =>
            h(
              'div',
              { className: 'vibefit-domain', key: domain.id },
              h(
                'div',
                { className: 'vibefit-domain-head' },
                h('span', { className: 'vibefit-domain-name' }, domain.name),
                completed.includes(domain.id)
                  ? h('span', { className: 'vibefit-domain-done' }, s.domainDone)
                  : null,
              ),
              ...domain.moves.map((moveId) => {
                const ex = exercises[moveId];
                if (!ex) return null;
                return h(
                  'button',
                  {
                    className: 'vibefit-move',
                    'data-vibefit-move': moveId,
                    key: moveId,
                    onClick: () => handlers.onStart?.(moveId),
                  },
                  ex.zhName,
                );
              }),
            ),
          ),
          h(
            'button',
            { className: 'vibefit-close', key: 'hub-close', onClick: () => handlers.onClose?.() },
            s.close,
          ),
        ];
      } else if (viewMode === 'practice') {
        const session = ui?.session;
        const ex = session ? exercises[session.id] : undefined;
        if (ex) {
          const tSec = (Number(session.elapsedMs) || 0) / 1000;
          if (tSec < ex.timeline.onboardingSec) {
            const step = ex.steps?.[currentStepIndex(ex, tSec)];
            const remain = Math.ceil(ex.timeline.onboardingSec - tSec);
            body = [
              h(
                'div',
                { className: 'vibefit-onboarding', key: 'onboarding' },
                h('div', { className: 'vibefit-step-tag' }, step?.tag ?? ''),
                h('div', { className: 'vibefit-step-title' }, step?.title ?? ''),
                h('div', { className: 'vibefit-step-detail' }, step?.detail ?? ''),
                h(
                  'button',
                  { className: 'vibefit-skip', onClick: () => handlers.onSkip?.() },
                  s.skip,
                ),
                h('div', { className: 'vibefit-skip-hint' }, `${remain}s ${s.countdownHint}`),
              ),
              mediaDom(h, ex, handlers),
            ];
          } else {
            const practiceT = Math.max(0, tSec - ex.timeline.onboardingSec);
            body = [
              h(
                'div',
                { className: 'vibefit-practice', key: 'practice' },
                h('div', { className: 'vibefit-countdown' }, formatCountdown(ex, tSec)),
                h('div', { className: 'vibefit-immersing' }, s.immersing),
                h('div', { className: 'vibefit-phase-label' }, practicePhaseLabel(ex, practiceT)),
                h('button', { className: 'vibefit-help', title: s.helpHint, onClick: () => {} }, '?'),
                h(
                  'button',
                  {
                    className: 'vibefit-mute',
                    'data-muted': record.isMuted ? 'true' : 'false',
                    title: record.isMuted ? s.muteOff : s.muteOn,
                    onClick: () => handlers.onToggleMute?.(),
                  },
                  '🔊',
                ),
                h('button', { className: 'vibefit-close', onClick: () => handlers.onClose?.() }, '×'),
              ),
              mediaDom(h, ex, handlers),
            ];
          }
        }
      } else if (viewMode === 'celebrating') {
        const session = ui?.session;
        const ex = session ? exercises[session.id] : undefined;
        const domainName =
          ex?.domainName || domains.find((d) => d.id === ex?.domainId)?.name || ex?.domainId || '';
        body = h(
          'div',
          { className: 'vibefit-celebrating' },
          h('div', { className: 'vibefit-celebrate-text' }, `✓「${domainName}」放松已完成`),
        );
      } else {
        // pill (default)
        const title = total > 0 && doneCount >= total ? s.pillDone : s.pillIdle;
        body = h(
          'button',
          { className: 'vibefit-pill', 'data-vibefit-pill': 'true', onClick: () => handlers.onPillClick?.() },
          h('span', { className: 'vibefit-pill-title' }, title),
          h('span', { className: 'vibefit-pill-badge' }, `${doneCount}/${total}`),
        );
      }

      return h(
        'div',
        { className: 'vibefit-overlay', 'data-vibefit-overlay': 'true', 'data-view': viewMode },
        body,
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
      const active = state?.viewMode === 'practice' && !!session && !!ex;
      return {
        src: active ? `${AUDIO_BASE}/${session.id}.mp3` : '',
        elapsedMs: active ? Number(session.elapsedMs) || 0 : 0,
        isMuted: !!state?.record?.isMuted,
        playing: active && !state?.pending,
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

    function createOverlayComponent(store, strings) {
      // src is tracked here (element.src is absolute; we set it relative);
      // muted/paused/currentTime read back from the real element so the
      // mirror never drifts from reality (Task 10 polishes this live path).
      let prevSrc = '';
      let audioEl = null;

      return function OverlayComponent() {
        const React = require('react');
        const state = React.useSyncExternalStore(store.subscribe, store.getSnapshot);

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
          onAttachAudio: (el) => {
            audioEl = el;
          },
        };

        return renderVibeFit(React.createElement, state, state.data, strings, handlers);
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
        ctx.effect(() => injectStyles(ctx.document || (typeof globalThis !== 'undefined' ? globalThis.document : undefined)));
        const store = createDispatcher({
          createState: () => createInitialState({ now: Date.now() }),
          advance,
        });
        wireSession(ctx, store);
        boot(ctx, store);
        ctx.slots.inject('shell.overlay', () =>
          ctx.slots.register(
            { name: 'shell.overlay', id: 'vibefit-wellness-overlay', order: 90 },
            createOverlayComponent(store, DEFAULT_STRINGS),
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
        GifFramePlanner,
        renderVibeFit,
        STYLE_ID,
        STYLE_TEXT,
        injectStyles,
      },
    };
  },
});
