// Client-side wiring tests (Task 7).
//
// wireSession, boot, createDispatcher and apply connect the Task 6 reducer
// (seam `__test.advance / createInitialState`) to the host: the
// uiSession.sessionStatus observable reduced to any-running/any-pending, the
// page input/visibility events, the 250ms tick timer (carrying the overlay
// <audio> element's position while it is healthy: the practice's master
// clock), the data/state fetch boot, the one-shot `skip` seek, and the
// shell.overlay slot registration. Every dependency is a fake
// injected through the vm sandbox — a publish-able session-status observable,
// a fetch router that routes data/state URLs and records the call sequence,
// a recording document, and step-able timers/clock — so nothing here touches
// real network, real time, or a real DOM.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const CLIENT_PATH = fileURLToPath(new URL('../client.js', import.meta.url));

// Browser-relative routes (ruling R5): public data download + /api state.
const DATA_URL = 'vibefit-assets/data/exercises.json';
const STATE_URL = 'api/vibefit/state';

// ── deterministic local-day fixtures (noon-anchored, tz-robust) ──
const pad2 = (n) => String(n).padStart(2, '0');
const dayKeyOf = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};
const START_MS = (() => {
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  return d.getTime();
})();
const DAY_KEY = dayKeyOf(START_MS);

// Minimal exercise library (hydrate stores it as-is). The reducer reads the
// v2 contract — `policy`, `tiers`, each exercise's `tier` and its v2
// timeline (practiceStartSec / bellDoneAtSec) — over `exercises[]`, the
// array the shipped library carries (M53: an id-keyed map is tolerated
// nowhere). The overlay renders exactly the v2 fields the shipped library
// carries (visual, introCues, phases, postureLabel, contraindication); no v1
// field remains, so a renderer still reading one (painDomains, gifId,
// step2At/onboardingSec, …) fails here.
const DATA_FIXTURE = {
  schemaVersion: '2.0.0',
  policy: {
    waitGateSeconds: 8,
    inputIdleSeconds: 3.5,
    previewCountdownSeconds: 10,
    minBreakIntervalMinutes: 30,
    defaultMuted: true,
    quotas: {
      light: { dailyMin: 2, dailyMax: 4 },
      medium: { dailyMin: 0, dailyMax: 3 },
      heavy: { dailyMin: 0, dailyMax: 2 },
      dailyTargetTotal: 7,
    },
  },
  tiers: { light: ['waist_a'], medium: [], heavy: [] },
  exercises: [
    {
      id: 'waist_a',
      tier: 'light',
      skeleton: 'stretch_bilateral2',
      posture: 'standing',
      postureLabel: '推椅站立',
      zhName: '站立交扣上举侧腰拉伸',
      contraindication: '腰痛加重即停',
      visual: { type: 'gif', gif: 'assets/gifs/waist_a.gif', peakFrameHint: 0.5 },
      timeline: {
        bellStartAtSec: 0,
        introStartSec: 0.5,
        readyBellAtSec: 19.15,
        practiceStartSec: 19.65,
        bellDoneAtSec: 50.05,
        completeCueStartSec: 50.4,
        totalSec: 54.05,
      },
      introCues: [
        { step: 1, startSec: 0.5, endSec: 7.1, cardSwitchAtSec: 0, text: '站稳，双手在头顶交扣。' },
        { step: 2, startSec: 7.55, endSec: 13.9, cardSwitchAtSec: 7.55, text: '呼气，身体侧倾，感受侧腰拉长。' },
        { step: 3, startSec: 14.37, endSec: 19.1, cardSwitchAtSec: 14.37, text: '肩膀放松，不要耸肩。' },
      ],
      phases: [
        { set: 1, side: 'right', kind: 'move', startSec: 19.65, endSec: 22.65 },
        { set: 1, side: 'right', kind: 'hold', startSec: 22.65, endSec: 34.35 },
        { set: 1, side: 'right', kind: 'relax', startSec: 34.35, endSec: 36.35 },
        { set: 1, side: 'right', kind: 'rest', startSec: 36.35, endSec: 37.35 },
        { set: 2, side: 'left', kind: 'move', startSec: 37.35, endSec: 40.35 },
        { set: 2, side: 'left', kind: 'hold', startSec: 40.35, endSec: 48.05 },
        { set: 2, side: 'left', kind: 'relax', startSec: 48.05, endSec: 50.05 },
      ],
    },
  ],
};

// Host state envelope (v2: tier lists + break timestamp) as GET
// api/vibefit/state hands it over (ruling R5).
const STATE_RECORD = (dayKey = DAY_KEY) => ({
  version: 2,
  dayKey,
  completedByTier: { light: [], medium: [], heavy: [] },
  lastBreakEndAt: 0,
  isMuted: false,
});

// vm-realm objects carry a foreign Object.prototype, so object comparisons
// round-trip through JSON (same convention as core.test.mjs).
const plain = (value) => JSON.parse(JSON.stringify(value));

// ── sandbox loader ──

function loadWiredClient(extras, reactOverride) {
  const code = readFileSync(CLIENT_PATH, 'utf8');
  let factory = null;
  const sandbox = {
    console,
    window: {
      __ModuleLoader__: {
        load(spec) {
          factory = spec.factory;
        },
      },
    },
    ...extras,
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: CLIENT_PATH });
  assert.equal(typeof factory, 'function', 'client.js registered its factory');
  // The overlay component renders through the browser module table's react;
  // faking createElement keeps the slot test element-level, while the hooks
  // shim (snapshot-read + no-op effect) lets the component call
  // useSyncExternalStore/useEffect without a real React renderer.
  const fakeReact = reactOverride ?? {
    // Faithful to React: children land in props.children (single child
    // unwrapped, several as an array) so tests can walk the element tree.
    createElement(type, props, ...children) {
      const merged = { ...(props === undefined ? {} : props) };
      if (children.length) merged.children = children.length === 1 ? children[0] : children;
      return { type, props: merged };
    },
    useSyncExternalStore(_subscribe, getSnapshot) {
      return getSnapshot();
    },
    useEffect() {},
    // Local UI state (peek popover, gif load status) renders its initial
    // value; setters are inert in this element-level harness.
    useState(initial) {
      return [typeof initial === 'function' ? initial() : initial, () => {}];
    },
  };
  const fakeRequire = (name) => {
    if (name === 'react') return fakeReact;
    throw new Error(`wiring tests must not require('${name}')`);
  };
  const client = factory(fakeRequire);
  if (!client || typeof client.apply !== 'function') {
    throw new Error('client factory result missing apply');
  }
  if (!client.__test || typeof client.__test !== 'object') {
    throw new Error('client factory exposed no __test seam');
  }
  return client;
}

// ── fakes ──

// Step-able wall clock: Date.now() reads `state.now`; new Date(ms) still
// formats any explicit epoch so day keys stay deterministic.
function makeClock(startMs) {
  const state = { now: startMs };
  function FakeDate(...args) {
    if (args.length > 0) return new globalThis.Date(args[0]);
    return new globalThis.Date(state.now);
  }
  FakeDate.now = () => state.now;
  FakeDate.parse = globalThis.Date.parse;
  FakeDate.UTC = globalThis.Date.UTC;
  return { state, FakeDate, set: (ms) => { state.now = ms; } };
}

// Self-capturing timers: handles recorded with their callbacks so tests step
// them manually; a cleared handle is dead (never fired by the fake).
function makeTimers() {
  const intervals = [];
  const timeouts = [];
  let intervalSeq = 0;
  let timeoutSeq = 0;
  return {
    intervals,
    timeouts,
    setInterval(fn, ms) {
      const id = ++intervalSeq;
      intervals.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearInterval(id) {
      const entry = intervals.find((candidate) => candidate.id === id);
      if (entry) entry.cleared = true;
    },
    setTimeout(fn, ms) {
      const id = ++timeoutSeq;
      timeouts.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout(id) {
      const entry = timeouts.find((candidate) => candidate.id === id);
      if (entry) entry.cleared = true;
    },
    liveIntervals() {
      return intervals.filter((entry) => !entry.cleared);
    },
    pendingTimeouts() {
      return timeouts.filter((entry) => !entry.cleared);
    },
    runPendingTimeouts() {
      const pending = timeouts.filter((entry) => !entry.cleared);
      for (const entry of pending) entry.cleared = true;
      for (const entry of pending) entry.fn();
    },
  };
}

// Recording document with a settable visibilityState. `head` is a minimal
// <head> double (appendChild/removeChild + getElementById by scan) so the
// stylesheet injection in apply() can be observed and disposed.
function makeDocument() {
  const byType = new Map();
  const head = {
    children: [],
    appendChild(child) {
      child.parentNode = head;
      head.children.push(child);
      return child;
    },
    removeChild(child) {
      const index = head.children.indexOf(child);
      if (index >= 0) head.children.splice(index, 1);
      child.parentNode = null;
      return child;
    },
  };
  return {
    visibilityState: 'visible',
    head,
    createElement(tagName) {
      return {
        tagName: String(tagName).toUpperCase(),
        id: '',
        attrs: {},
        textContent: '',
        parentNode: null,
        setAttribute(name, value) {
          this.attrs[name] = String(value);
        },
        remove() {
          if (this.parentNode) this.parentNode.removeChild(this);
        },
      };
    },
    getElementById(id) {
      return head.children.find((child) => child.id === id) ?? null;
    },
    addEventListener(type, fn, options) {
      const list = byType.get(type) ?? [];
      list.push({ fn, options });
      byType.set(type, list);
    },
    removeEventListener(type, fn) {
      const list = byType.get(type) ?? [];
      byType.set(type, list.filter((entry) => entry.fn !== fn));
    },
    fire(type) {
      for (const entry of [...(byType.get(type) ?? [])]) entry.fn();
    },
    listeners(type) {
      return [...(byType.get(type) ?? [])];
    },
  };
}

// Host-faithful session-status observable: subscribe registers without an
// immediate notification; publish replaces the snapshot and notifies.
function makeSessionStatus(initial = new Map()) {
  let snapshot = new Map(initial);
  const listeners = new Set();
  const observable = {
    getSnapshot() {
      return snapshot;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    publish(next) {
      snapshot = new Map(next);
      for (const listener of [...listeners]) listener();
    },
  };
  Object.defineProperty(observable, 'listenerCount', {
    get: () => listeners.size,
    enumerable: true,
  });
  return observable;
}

const okJson = (value) => ({ ok: true, status: 200, json: async () => value });

// URL-routed fetch fake: `calls` records the exact sequence; per-route
// handlers receive the attempt number (GET) or the init (PUT) and return the
// response (or a rejected promise) to steer failure/retry sequences.
function makeFetchRouter({ onDataGet, onStateGet, onStatePut } = {}) {
  const calls = [];
  let dataGets = 0;
  let stateGets = 0;
  const router = {
    calls,
    get dataGetCount() {
      return dataGets;
    },
    get stateGetCount() {
      return stateGets;
    },
    async fetch(input, init) {
      calls.push({ url: String(input), init });
      const method = init && init.method ? String(init.method) : 'GET';
      if (String(input) === DATA_URL) {
        dataGets += 1;
        const handler = onDataGet ?? (() => okJson(DATA_FIXTURE));
        return handler(dataGets);
      }
      if (String(input) === STATE_URL) {
        if (method === 'PUT') {
          const handler = onStatePut ?? (() => ({ ok: true, status: 204 }));
          return handler(init);
        }
        stateGets += 1;
        const handler = onStateGet ?? (() => okJson(STATE_RECORD()));
        return handler(stateGets);
      }
      throw new Error(`unexpected fetch URL: ${input}`);
    },
  };
  return router;
}

// Recording ctx: slots.inject invokes its callback immediately (host
// behavior verified in the conversation plugin), register records
// {options, component}, and effect runs the callback eagerly while keeping
// its cleanup under a disposer handle.
function makeCtx({ sessionStatus, withSlots = true } = {}) {
  const effects = [];
  const slots = {
    injectCalls: [],
    registrations: [],
    inject(area, callback) {
      slots.injectCalls.push({ area, callback });
      callback();
    },
    register(options, component) {
      slots.registrations.push({ options, component });
    },
  };
  const ctx = { slots, effects };
  ctx.effect = (fn, key) => {
    const cleanup = fn();
    const entry = {
      key,
      cleanup: typeof cleanup === 'function' ? cleanup : () => {},
      disposed: false,
    };
    effects.push(entry);
    return () => {
      if (!entry.disposed) {
        entry.disposed = true;
        entry.cleanup();
      }
    };
  };
  Object.defineProperty(ctx, 'uiSession', {
    value: sessionStatus ? { sessionStatus } : undefined,
    enumerable: true,
  });
  if (!withSlots) delete ctx.slots;
  return ctx;
}

// One fresh sandbox per test so no fake leaks across cases.
function freshClient(routerOptions = {}, reactOverride) {
  const { state: clockState, FakeDate, set: setClock } = makeClock(START_MS);
  const timers = makeTimers();
  const doc = makeDocument();
  const router = makeFetchRouter(routerOptions);
  const client = loadWiredClient({
    Date: FakeDate,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    fetch: router.fetch,
    document: doc,
  }, reactOverride);
  return { client, seal: client.__test, clockState, setClock, timers, doc, router };
}

// Real store around the Task 6 reducer, plus a test-side dispatch recorder.
function makeStore(seal, now) {
  const store = seal.createDispatcher({
    createState: () => seal.createInitialState({ now: now() }),
    advance: seal.advance,
  });
  return store;
}

function recordEvents(store) {
  const events = [];
  const original = store.dispatch.bind(store);
  store.dispatch = function recordedDispatch(event, opts) {
    events.push(event);
    return original(event, opts);
  };
  return events;
}

// flush pending microtask chains (async fakes resolve stepwise).
const settle = async (rounds = 10) => {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
};

// ── cases (verbatim names from the Task 7 brief) ──

test('status-running-maps-to-session-status-event', () => {
  const env = freshClient();
  const status = makeSessionStatus();
  const ctx = makeCtx({ sessionStatus: status });
  const store = makeStore(env.seal, () => env.clockState.now);
  const events = recordEvents(store);

  const disposer = env.seal.wireSession(ctx, store);
  assert.equal(status.listenerCount, 1, 'wireSession subscribes to sessionStatus');
  assert.equal(env.timers.liveIntervals().length, 1, 'tick interval starts');
  assert.equal(env.timers.liveIntervals()[0].ms, 250, 'tick interval is 250ms');
  assert.equal(env.doc.listeners('keydown').length, 1, 'keydown listener attached');
  assert.equal(env.doc.listeners('pointerdown').length, 1, 'pointerdown listener attached');
  assert.equal(env.doc.listeners('visibilitychange').length, 1, 'visibilitychange listener attached');

  status.publish(
    new Map([['s1', { running: true, pendingInteraction: undefined, completionUnread: false }]]),
  );
  assert.deepEqual(plain(events.at(-1)), { type: 'session-status', running: true, pending: false });
  assert.equal(store.getSnapshot().running, true, 'reducer state running ↔ any running session');
  assert.equal(store.getSnapshot().pending, false);
  disposer();
});

test('status-pending-maps-to-pending-true', () => {
  const env = freshClient();
  const status = makeSessionStatus();
  const ctx = makeCtx({ sessionStatus: status });
  const store = makeStore(env.seal, () => env.clockState.now);
  const events = recordEvents(store);

  env.seal.wireSession(ctx, store);
  status.publish(
    new Map([
      [
        's1',
        {
          running: false,
          pendingInteraction: { key: 'approve-1', kind: 'approval', sessionId: 's1' },
          completionUnread: false,
        },
      ],
    ]),
  );
  assert.deepEqual(plain(events.at(-1)), { type: 'session-status', running: false, pending: true });
  assert.equal(store.getSnapshot().pending, true, 'pendingInteraction maps to pending: true');
  assert.equal(store.getSnapshot().running, false);

  // Approval resolves: both flags drop together.
  status.publish(new Map([['s1', { running: false, pendingInteraction: undefined, completionUnread: false }]]));
  assert.deepEqual(plain(events.at(-1)), { type: 'session-status', running: false, pending: false });
  assert.equal(store.getSnapshot().pending, false);
});

test('keydown-publishes-input', () => {
  const env = freshClient();
  const ctx = makeCtx({ sessionStatus: makeSessionStatus() });
  const store = makeStore(env.seal, () => env.clockState.now);
  const events = recordEvents(store);

  env.seal.wireSession(ctx, store);
  env.setClock(START_MS + 4000);
  env.doc.fire('keydown');
  assert.deepEqual(plain(events.at(-1)), { type: 'input' });
  assert.equal(store.getSnapshot().lastInputAt, START_MS + 4000, 'input stamps the injected clock');

  assert.deepEqual(plain(env.doc.listeners('keydown')[0].options), { passive: true }, 'keydown is passive');
  env.doc.fire('pointerdown');
  assert.deepEqual(plain(events.at(-1)), { type: 'input' }, 'pointerdown publishes input too');
  assert.deepEqual(plain(env.doc.listeners('pointerdown')[0].options), { passive: true }, 'pointerdown is passive');
});

test('visibilitychange-publishes-visibility', () => {
  const env = freshClient();
  const ctx = makeCtx({ sessionStatus: makeSessionStatus() });
  const store = makeStore(env.seal, () => env.clockState.now);
  const events = recordEvents(store);

  env.seal.wireSession(ctx, store);
  env.doc.visibilityState = 'hidden';
  env.doc.fire('visibilitychange');
  assert.deepEqual(plain(events.at(-1)), { type: 'visibility', visible: false });
  assert.equal(store.getSnapshot().visible, false, 'hidden tab → visible false');

  env.doc.visibilityState = 'visible';
  env.doc.fire('visibilitychange');
  assert.deepEqual(plain(events.at(-1)), { type: 'visibility', visible: true });
  assert.equal(store.getSnapshot().visible, true);
});

test('interval-ticks-250ms', () => {
  const env = freshClient();
  const ctx = makeCtx({ sessionStatus: makeSessionStatus() });
  const store = makeStore(env.seal, () => env.clockState.now);
  const events = recordEvents(store);

  env.seal.wireSession(ctx, store);
  assert.equal(env.timers.liveIntervals().length, 1);
  const tick = env.timers.liveIntervals()[0];
  assert.equal(tick.ms, 250, 'interval registered at 250ms');

  env.setClock(START_MS);
  tick.fn();
  assert.deepEqual(plain(events.at(-1)), { type: 'tick', now: START_MS });
  assert.equal(store.getSnapshot().lastTickAt, START_MS);

  // One now per tick — never a cached timestamp.
  env.setClock(START_MS + 250);
  tick.fn();
  assert.deepEqual(plain(events.at(-1)), { type: 'tick', now: START_MS + 250 });
  assert.equal(store.getSnapshot().lastTickAt, START_MS + 250);
});

test('tick-feeds-audio-clock-when-healthy', () => {
  // wireSession's optional readAudioClock is sampled ONCE per tick: a number
  // rides on the tick as `audioMs` (the reducer's master clock while the
  // element is healthy); anything else leaves the event exactly as before.
  const env = freshClient();
  const ctx = makeCtx({ sessionStatus: makeSessionStatus() });
  const store = makeStore(env.seal, () => env.clockState.now);
  const events = recordEvents(store);

  let reading = 4200;
  let samples = 0;
  env.seal.wireSession(ctx, store, {
    readAudioClock: () => {
      samples += 1;
      return reading;
    },
  });
  const tick = env.timers.liveIntervals()[0];
  assert.equal(tick.ms, 250, 'the tick interval is unchanged');

  env.setClock(START_MS);
  tick.fn();
  assert.deepEqual(plain(events.at(-1)), { type: 'tick', now: START_MS, audioMs: 4200 }, 'a healthy clock rides on the tick');
  assert.equal(samples, 1, 'the clock is read once per tick');

  reading = undefined; // element muted / paused / buffering
  env.setClock(START_MS + 250);
  tick.fn();
  assert.deepEqual(plain(events.at(-1)), { type: 'tick', now: START_MS + 250 }, 'no audioMs key without a healthy clock');
  assert.equal(samples, 2);
});

test('boot-fetches-data-and-state', async () => {
  const env = freshClient();
  const ctx = makeCtx({ sessionStatus: null });
  const store = makeStore(env.seal, () => env.clockState.now);
  const events = recordEvents(store);

  env.seal.boot(ctx, store);
  assert.equal(env.router.calls.length, 2, 'boot issues both GETs at once');
  assert.deepEqual(
    env.router.calls.map((call) => call.url),
    [DATA_URL, STATE_URL],
    'data then state, browser-relative URLs',
  );
  assert.equal(env.router.calls[0].init, undefined, 'data GET is anonymous');
  assert.equal(env.router.calls[1].init, undefined, 'state GET is anonymous');

  await settle();
  assert.equal(events.length, 1, 'exactly one hydrate after both fetches settle');
  assert.deepEqual(plain(events[0]), {
    type: 'hydrate',
    data: DATA_FIXTURE,
    record: STATE_RECORD(DAY_KEY),
  });
  const snapshot = store.getSnapshot();
  assert.deepEqual(plain(snapshot.data), DATA_FIXTURE, 'library hydrated into state');
  assert.deepEqual(plain(snapshot.record), STATE_RECORD(DAY_KEY), 'host envelope adopted');
});

test('boot-retries-on-state-failure-then-hydrates', async () => {
  const env = freshClient({
    onStateGet: (attempt) => {
      if (attempt === 1) return { ok: false, status: 500, json: async () => ({}) };
      return okJson(STATE_RECORD(DAY_KEY));
    },
  });
  const ctx = makeCtx({ sessionStatus: null });
  const store = makeStore(env.seal, () => env.clockState.now);
  const events = recordEvents(store);

  env.seal.boot(ctx, store);
  assert.equal(env.router.calls.length, 2, 'first round: data + state GET');
  await settle();
  assert.equal(env.router.stateGetCount, 1, 'state failed its first attempt');
  assert.equal(events.length, 0, 'hydrate waits for the retry');
  assert.equal(env.timers.pendingTimeouts().length, 1, 'retry delay scheduled');
  assert.equal(env.timers.pendingTimeouts()[0].ms, 1000, 'retry delay is 1s');

  env.timers.runPendingTimeouts();
  await settle();
  assert.equal(env.router.stateGetCount, 2, 'second state attempt after the 1s delay');
  assert.deepEqual(
    env.router.calls.map((call) => call.url),
    [DATA_URL, STATE_URL, STATE_URL],
    'the failed state GET is retried, data is not re-fetched',
  );
  assert.deepEqual(plain(events.at(-1)), {
    type: 'hydrate',
    data: DATA_FIXTURE,
    record: STATE_RECORD(DAY_KEY),
  });
  assert.equal(env.router.dataGetCount, 1, 'data fetched exactly once');
});

test('store-put-effect-calls-put-state', async () => {
  const env = freshClient();
  const ctx = makeCtx({ sessionStatus: null });
  const store = makeStore(env.seal, () => env.clockState.now);
  const bootDispose = env.seal.boot(ctx, store);
  await settle();
  assert.equal(env.router.calls.length, 2, 'hydration GETs done');

  // A record change (mute flip) emits {to:'store',op:'put',record} — boot
  // must ship that exact record over the PUT route.
  store.dispatch({ type: 'toggle-mute' });
  await settle();
  const puts = env.router.calls.filter((call) => call.init && call.init.method === 'PUT');
  assert.equal(puts.length, 1, 'one PUT for the record change');
  assert.equal(puts[0].url, STATE_URL);
  assert.equal(puts[0].init.method, 'PUT');
  assert.equal(puts[0].init.headers['content-type'], 'application/json');
  assert.deepEqual(
    plain(JSON.parse(puts[0].init.body)),
    plain(store.getSnapshot().record),
    'PUT payload equals the effect record',
  );
  assert.equal(store.getSnapshot().record.isMuted, true, 'hydrated false flipped to true');

  // Disposing boot unsubscribes the store-put channel: later changes persist
  // nothing.
  bootDispose();
  store.dispatch({ type: 'toggle-mute' });
  await settle();
  const putsAfter = env.router.calls.filter((call) => call.init && call.init.method === 'PUT');
  assert.equal(putsAfter.length, 1, 'disposed boot stops persisting store-put effects');
});

test('store-put-retries-once-silently', async () => {
  let putAttempts = 0;
  const env = freshClient({
    onStatePut: () => {
      putAttempts += 1;
      if (putAttempts === 1) return Promise.reject(new Error('offline'));
      return { ok: true, status: 204 };
    },
  });
  const ctx = makeCtx({ sessionStatus: null });
  const store = makeStore(env.seal, () => env.clockState.now);
  env.seal.boot(ctx, store);
  await settle();

  store.dispatch({ type: 'toggle-mute' });
  await settle();
  assert.equal(putAttempts, 2, 'failed PUT retried exactly once');
  const bodies = env.router.calls
    .filter((call) => call.init && call.init.method === 'PUT')
    .map((call) => plain(JSON.parse(call.init.body)));
  assert.equal(bodies.length, 2);
  assert.deepEqual(bodies[0], bodies[1], 'retry repeats the identical payload');
  assert.equal(store.getSnapshot().record.isMuted, true, 'store state untouched by persistence');
});

test('store-put-gated-until-hydrate', async () => {
  const env = freshClient({
    onStateGet: (attempt) => {
      if (attempt === 1) return { ok: false, status: 500, json: async () => ({}) };
      return okJson(STATE_RECORD(DAY_KEY));
    },
  });
  const ctx = makeCtx({ sessionStatus: null });
  const store = makeStore(env.seal, () => env.clockState.now);
  const events = recordEvents(store);
  env.seal.boot(ctx, store);
  await settle();
  assert.equal(env.router.stateGetCount, 1, 'state entered its 1s retry window');

  // Pre-hydrate record change (placeholder envelope): must NOT hit the wire.
  store.dispatch({ type: 'toggle-mute' });
  await settle();
  assert.equal(
    env.router.calls.filter((call) => call.init && call.init.method === 'PUT').length,
    0,
    'no PUT before hydration settles, not even for a record-mutating event',
  );
  assert.equal(env.timers.pendingTimeouts().length, 1, 'state retry still pending');

  // Step the 1s retry: both GETs succeed and hydrate dispatches.
  env.timers.runPendingTimeouts();
  await settle();
  assert.equal(env.router.stateGetCount, 2, 'second state attempt after the delay');
  assert.deepEqual(plain(events.at(-1)), {
    type: 'hydrate',
    data: DATA_FIXTURE,
    record: STATE_RECORD(DAY_KEY),
  });

  // Post-hydrate record change: persists normally.
  store.dispatch({ type: 'toggle-mute' });
  await settle();
  const puts = env.router.calls.filter((call) => call.init && call.init.method === 'PUT');
  assert.equal(puts.length, 1, 'first PUT only after hydration');
  assert.equal(puts[0].url, STATE_URL);
  assert.deepEqual(
    plain(JSON.parse(puts[0].init.body)),
    plain(store.getSnapshot().record),
    'payload equals the hydrated record',
  );
  assert.equal(store.getSnapshot().record.isMuted, true, 'hydrated false flipped to true');
});

test('dispose-removes-everything', () => {
  const env = freshClient();
  const status = makeSessionStatus();
  const ctx = makeCtx({ sessionStatus: status });
  const store = makeStore(env.seal, () => env.clockState.now);
  const events = recordEvents(store);

  const disposer = env.seal.wireSession(ctx, store);
  assert.equal(status.listenerCount, 1);
  assert.equal(env.doc.listeners('keydown').length, 1);
  assert.equal(env.doc.listeners('pointerdown').length, 1);
  assert.equal(env.doc.listeners('visibilitychange').length, 1);
  assert.equal(env.timers.liveIntervals().length, 1);

  disposer();
  assert.equal(status.listenerCount, 0, 'sessionStatus subscription released');
  assert.equal(env.doc.listeners('keydown').length, 0, 'keydown listener removed');
  assert.equal(env.doc.listeners('pointerdown').length, 0, 'pointerdown listener removed');
  assert.equal(env.doc.listeners('visibilitychange').length, 0, 'visibilitychange listener removed');
  assert.equal(env.timers.liveIntervals().length, 0, 'tick interval cleared');
  assert.equal(ctx.effects.length, 1, 'exactly one effect was registered');
  assert.equal(ctx.effects[0].disposed, true);

  // Nothing after disposal produces a dispatch anymore.
  const countBefore = events.length;
  status.publish(new Map([['s1', { running: true, pendingInteraction: undefined, completionUnread: false }]]));
  env.doc.fire('keydown');
  env.doc.fire('pointerdown');
  env.doc.fire('visibilitychange');
  assert.equal(events.length, countBefore, 'no dispatch after dispose');
});

test('apply-early-returns-without-slots', async () => {
  const env = freshClient();
  const ctx = makeCtx({ sessionStatus: makeSessionStatus(), withSlots: false });
  env.client.apply(ctx);
  await settle();
  assert.equal(ctx.effects.length, 0, 'no effect registered without slots');
  assert.equal(env.router.calls.length, 0, 'no boot fetch without slots');
  assert.equal(env.timers.liveIntervals().length, 0, 'no tick timer without slots');
  assert.equal(env.doc.listeners('keydown').length, 0, 'no keydown listener without slots');
});

test('apply-registers-shell-overlay', async () => {
  const env = freshClient();
  const ctx = makeCtx({ sessionStatus: makeSessionStatus() });
  env.client.apply(ctx);

  assert.equal(ctx.slots.injectCalls.length, 1, 'one slot area injected');
  assert.equal(ctx.slots.injectCalls[0].area, 'shell.overlay');
  assert.equal(typeof ctx.slots.injectCalls[0].callback, 'function');
  assert.equal(ctx.slots.registrations.length, 1, 'the inject callback registered exactly once');
  assert.deepEqual(plain(ctx.slots.registrations[0].options), {
    name: 'shell.overlay',
    id: 'vibefit-wellness-overlay',
    order: 90,
  });
  const component = ctx.slots.registrations[0].component;
  assert.equal(typeof component, 'function', 'overlay component registered');
  const vdom = plain(component());
  assert.equal(vdom.type, 'div', 'overlay renders as a div');
  assert.equal(vdom.props['data-vibefit-overlay'], 'true');
  assert.equal(vdom.props['data-view'], 'pill', 'initial snapshot is the pill view');

  assert.equal(ctx.effects.length, 3, 'stylesheet + wiring + boot effects registered');
  assert.equal(env.timers.liveIntervals().length, 1, 'wiring started the tick interval');

  // The stylesheet is injected into the document BEFORE the slot registers,
  // under the plugin-scoped id, carrying the full STYLE_TEXT.
  const style = env.doc.getElementById('vibefit-styles');
  assert.ok(style, 'document received <style id="vibefit-styles">');
  assert.equal(style.tagName, 'STYLE');
  assert.equal(style.attrs['data-plugin'], 'vibefit');
  assert.equal(style.textContent, env.seal.STYLE_TEXT, 'style element carries the full stylesheet');
  assert.equal(env.doc.head.children.length, 1, 'exactly one style element');
  await settle();
  assert.equal(env.router.calls.length, 2, 'boot hydration ran');
});

test('dispose-removes-style-element', () => {
  const env = freshClient();
  const ctx = makeCtx({ sessionStatus: makeSessionStatus() });
  env.client.apply(ctx);
  assert.ok(env.doc.getElementById('vibefit-styles'), 'style injected on apply');

  // Host disposal runs every registered effect cleanup.
  for (const entry of ctx.effects) entry.cleanup();
  for (const entry of ctx.effects) entry.disposed = true;
  assert.equal(env.doc.getElementById('vibefit-styles'), null, 'style element removed on dispose');
  assert.equal(env.doc.head.children.length, 0, 'document head left clean');

  // Disposing twice is harmless.
  for (const entry of ctx.effects) entry.cleanup();
  assert.equal(env.doc.head.children.length, 0);
});

test('apply-without-document-still-registers-overlay', () => {
  // No `document` in the sandbox and none on ctx: injection is skipped
  // silently and the overlay still gets its seat.
  const { state: clockState, FakeDate } = makeClock(START_MS);
  const client = loadWiredClient({ Date: FakeDate });
  const ctx = makeCtx({ sessionStatus: null });
  assert.doesNotThrow(() => client.apply(ctx));
  assert.equal(ctx.slots.registrations.length, 1, 'overlay registered without a document');
  assert.equal(ctx.effects.length, 2, 'stylesheet + boot effects registered');
});

test('apply-registers-overlay-when-uiSession-missing', async () => {
  const env = freshClient();
  const ctx = makeCtx({ sessionStatus: null });
  env.client.apply(ctx); // must not throw

  assert.equal(ctx.slots.registrations.length, 1, 'overlay still registered without uiSession');
  assert.deepEqual(plain(ctx.slots.registrations[0].options), {
    name: 'shell.overlay',
    id: 'vibefit-wellness-overlay',
    order: 90,
  });
  assert.equal(ctx.effects.length, 2, 'session/input/tick wiring skipped, stylesheet + boot still on');
  assert.equal(env.timers.liveIntervals().length, 0, 'no tick interval without uiSession');
  assert.equal(env.doc.listeners('keydown').length, 0, 'no input listeners without uiSession');
  await settle();
  assert.equal(env.router.calls.length, 2, 'boot hydration still runs without uiSession');
});

// Element finder for the wiring harness's fake createElement trees.
function findByClass(node, name, out = []) {
  if (node === null || node === undefined) return out;
  if (Array.isArray(node)) {
    for (const child of node) findByClass(child, name, out);
    return out;
  }
  if (typeof node !== 'object') return out;
  const cls = node.props && node.props.className;
  if (typeof cls === 'string' && cls.split(/\s+/).includes(name)) out.push(node);
  findByClass(node.props && node.props.children, name, out);
  return out;
}

// Element finder by tag name for the wiring harness's fake trees.
function findByType(node, type, out = []) {
  if (node === null || node === undefined) return out;
  if (Array.isArray(node)) {
    for (const child of node) findByType(child, type, out);
    return out;
  }
  if (typeof node !== 'object') return out;
  if (node.type === type) out.push(node);
  findByType(node.props && node.props.children, type, out);
  return out;
}

// React-18-faithful commit harness: hooks keep per-component slots, passive
// effects run after the commit, and a ref whose identity changed between
// renders is detached with `null` before the new one is attached
// (react-dom 18.3 markRef → safelyDetachRef).
function makeCommittingReact() {
  const slots = [];
  const effects = [];
  let cursor = 0;
  let latestSnapshot = null;
  const React = {
    createElement(type, props, ...children) {
      const merged = { ...(props === undefined ? {} : props) };
      if (children.length) merged.children = children.length === 1 ? children[0] : children;
      return { type, props: merged };
    },
    useSyncExternalStore(_subscribe, getSnapshot) {
      latestSnapshot = getSnapshot; // lets a test read the store the component renders from
      return getSnapshot();
    },
    useEffect(fn) {
      effects.push(fn);
    },
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial;
      return [
        slots[index],
        (value) => {
          slots[index] = typeof value === 'function' ? value(slots[index]) : value;
        },
      ];
    },
  };
  return {
    React,
    snapshot: () => (latestSnapshot ? latestSnapshot() : null),
    beginRender() {
      cursor = 0;
      effects.length = 0;
    },
    commit() {
      for (const fn of effects) fn();
    },
  };
}

test('audio-ref-detach-between-renders-does-not-reload', async () => {
  const commitReact = makeCommittingReact();
  const env = freshClient(
    { onStateGet: () => okJson({ version: 2, dayKey: DAY_KEY, completedByTier: { light: [], medium: [], heavy: [] }, lastBreakEndAt: 0, isMuted: true }) },
    commitReact.React,
  );
  const ctx = makeCtx({ sessionStatus: makeSessionStatus() });
  env.client.apply(ctx);
  await settle();
  const component = ctx.slots.registrations[0].component;

  // Real-ish <audio>: load() resets to paused, play/pause flip the flag.
  const audio = {
    src: '',
    muted: false,
    loop: true,
    paused: true,
    currentTime: 0,
    loads: 0,
    plays: 0,
    detaches: 0,
    load() {
      this.loads += 1;
      this.paused = true;
      this.currentTime = 0;
    },
    play() {
      this.plays += 1;
      this.paused = false;
      return Promise.resolve();
    },
    pause() {
      this.paused = true;
    },
  };
  let committedRef = null;
  // One commit: render → refs reconcile (detach-before-attach on identity
  // change) → passive effects, exactly React 18's order.
  const render = () => {
    commitReact.beginRender();
    const tree = component();
    const ref = findByType(tree, 'audio')[0]?.props.ref ?? null;
    if (committedRef && committedRef !== ref) {
      audio.detaches += 1;
      committedRef(null);
    }
    if (ref && ref !== committedRef) ref(audio);
    committedRef = ref;
    commitReact.commit();
    return tree;
  };

  let tree = render();
  assert.equal(tree.props['data-view'], 'pill');
  findByClass(tree, 'vibefit-pill')[0].props.onClick();
  tree = render();
  findByClass(tree, 'vibefit-move-start')[0].props.onClick();
  tree = render();
  assert.equal(tree.props['data-view'], 'practice');
  assert.equal(audio.loads, 1, 'exactly one load when the track mounts');
  assert.equal(audio.plays, 1, 'started once (muted playback, M33)');
  assert.equal(audio.detaches, 0);

  // 6 ticks × 250ms: every store notify re-renders; a playing element advances.
  for (let i = 0; i < 6; i++) {
    env.setClock(env.clockState.now + 250);
    if (!audio.paused) audio.currentTime += 0.25;
    env.timers.liveIntervals()[0].fn();
    render();
  }
  assert.equal(audio.loads, 1, 'ticks never reload the track');
  assert.equal(audio.detaches, 0, 'ref callback identity is stable across renders, so React never detaches');
  assert.ok(audio.plays <= 2, `at most the initial start (+ one unmute); got ${audio.plays}`);
  assert.equal(audio.paused, false, 'the track is still running');
});

// ── master-clock harness: a mounted overlay with a controllable <audio> ──

// Real-ish <audio> whose position only moves when the test says so. `currentTime`
// is an accessor so a host-side seek is COUNTED (`seeks`) — the property the
// live stutter was made of.
function makeFakeAudio() {
  let time = 0;
  const listeners = new Map();
  const audio = {
    src: '',
    muted: false,
    loop: true,
    paused: true,
    readyState: 4,
    ended: false,
    loads: 0,
    plays: 0,
    seeks: 0,
    get currentTime() {
      return time;
    },
    set currentTime(value) {
      this.seeks += 1;
      time = Number(value) || 0;
    },
    load() {
      this.loads += 1;
      this.paused = true;
      this.ended = false; // as in a browser: a new source is not "ended"
      time = 0;
    },
    play() {
      this.plays += 1;
      this.paused = false;
      this.ended = false;
      return Promise.resolve();
    },
    pause() {
      this.paused = true;
    },
    advance(sec) {
      if (!this.paused) time += sec;
    },
    addEventListener(type, fn) {
      listeners.set(type, [...(listeners.get(type) ?? []), fn]);
    },
    removeEventListener(type, fn) {
      listeners.set(type, (listeners.get(type) ?? []).filter((entry) => entry !== fn));
    },
    // The element ran to its end: the media event a real <audio> fires.
    emit(type) {
      if (type === 'ended') {
        this.ended = true;
        this.paused = true;
      }
      for (const fn of [...(listeners.get(type) ?? [])]) fn();
    },
    listenerCount(type) {
      return (listeners.get(type) ?? []).length;
    },
  };
  return audio;
}

// Mount the registered overlay with React-18 commit order (render → refs →
// passive effects), attach the fake element through the stable ref, and
// expose the store snapshot the component renders from.
function mountAudioHarness(env, commitReact, ctx, audio) {
  const component = ctx.slots.registrations[0].component;
  let committedRef = null;
  let tree = null;
  const render = () => {
    commitReact.beginRender();
    tree = component();
    const ref = findByType(tree, 'audio')[0]?.props.ref ?? null;
    if (committedRef && committedRef !== ref) committedRef(null);
    if (ref && ref !== committedRef) ref(audio);
    committedRef = ref;
    commitReact.commit();
    return tree;
  };
  const click = (className) => {
    const node = findByClass(tree, className)[0];
    assert.ok(node, `.${className} is rendered`);
    node.props.onClick();
  };
  const session = () => commitReact.snapshot()?.session ?? null;
  return {
    render,
    click,
    session,
    viewMode: () => commitReact.snapshot()?.viewMode,
    // One 250ms wall-clock tick; the element moves by `audioSec` first.
    step(audioSec) {
      env.setClock(env.clockState.now + 250);
      audio.advance(audioSec);
      env.timers.liveIntervals()[0].fn();
      return render();
    },
  };
}

// Unmuted overlay taken from the pill into a running practice.
async function startUnmutedPractice(audio = makeFakeAudio()) {
  const commitReact = makeCommittingReact();
  const env = freshClient(
    { onStateGet: () => okJson({ version: 2, dayKey: DAY_KEY, completedByTier: { light: [], medium: [], heavy: [] }, lastBreakEndAt: 0, isMuted: false }) },
    commitReact.React,
  );
  const ctx = makeCtx({ sessionStatus: makeSessionStatus() });
  env.client.apply(ctx);
  await settle(); // library hydrated
  const ui = mountAudioHarness(env, commitReact, ctx, audio);
  ui.render();
  assert.equal(ui.viewMode(), 'pill');
  ui.click('vibefit-pill');
  ui.render();
  ui.click('vibefit-move-start');
  ui.render();
  assert.equal(ui.viewMode(), 'practice');
  assert.equal(audio.loads, 1, 'the track loaded once');
  assert.equal(audio.plays, 1, 'and started once (unmuted)');
  assert.equal(audio.seeks, 0);
  return { env, audio, ui };
}

test('overlay-practice-clock-follows-healthy-audio', async () => {
  const { audio, ui } = await startUnmutedPractice();

  // The element runs at half speed for 1s of wall clock: the session clock IS
  // the element clock — no seek, no extra play, nothing emitted at all.
  for (let i = 0; i < 4; i++) ui.step(0.125);
  assert.equal(ui.session().elapsedMs, 500, 'slaved to the element position (4 × 0.125s), not the wall clock (1s)');
  assert.equal(audio.seeks, 0, 'a running element is never re-seeked');
  assert.equal(audio.plays, 1, 'nor re-started');

  // The element buffers (readyState < 2): the wall clock takes over.
  audio.readyState = 1;
  ui.step(0);
  assert.equal(ui.session().elapsedMs, 750, 'no healthy audio → +250ms of wall clock');

  // Healthy again and 0.25s behind: inside the 1.2s sanity window, so the
  // visuals snap back to what the user actually hears.
  audio.readyState = 4;
  ui.step(0);
  assert.equal(ui.session().elapsedMs, 500, 'back in sync with the audible position');

  // An element far away from the session clock (> 1.2s ahead) is not trusted:
  // the wall clock keeps running and the planner does NOT yank it back.
  audio.advance(5);
  ui.step(0);
  assert.equal(ui.session().elapsedMs, 750, 'outside the sanity window → wall clock');
  assert.equal(audio.seeks, 0, 'never seeked back in steady state');

  // Muting hands the clock to the wall clock too (the element is inaudible),
  // while the muted element itself keeps running untouched.
  ui.click('vibefit-mute');
  ui.render();
  assert.equal(audio.muted, true);
  ui.step(0.25);
  assert.equal(ui.session().elapsedMs, 1000, 'muted → +250ms of wall clock');
  assert.equal(audio.paused, false, 'the muted element keeps running (continuous mute)');
  assert.equal(audio.seeks, 0);
});

test('skip-seeks-the-audio-once-through-the-ui-seek-effect', async () => {
  const { audio, ui } = await startUnmutedPractice();

  // 3s into the onboarding, in sync.
  for (let i = 0; i < 12; i++) ui.step(0.25);
  assert.equal(ui.session().elapsedMs, 3000);
  assert.equal(audio.currentTime, 3);
  assert.equal(audio.seeks, 0);

  // Skip: the reducer's one-shot `{to:'ui', op:'seek'}` positions the element
  // immediately (dispatch → effects → listeners), so the planner never has to.
  ui.click('vibefit-skip');
  assert.equal(ui.session().elapsedMs, 19650, 'elapsed jumps to practiceStartSec');
  assert.equal(audio.currentTime, 19.65, 'the element is seeked by the reducer effect');
  assert.equal(audio.seeks, 1, 'exactly one seek');

  // The re-render right after adds nothing: no second seek, no reload, no play.
  ui.render();
  assert.equal(audio.seeks, 1, 'the planner adds no second seek');
  assert.equal(audio.loads, 1, 'skip never reloads the source');
  assert.equal(audio.plays, 1, 'the running element is not restarted');

  // And the visual clock keeps following the element from its new position.
  ui.step(0.25);
  assert.ok(Math.abs(ui.session().elapsedMs - 19900) < 1e-6, `slaved after the skip; got ${ui.session().elapsedMs}`);
  assert.equal(audio.seeks, 1, 'still exactly one seek (the view is past onboarding: no skip button, no rewind)');
});

test('skip-seek-is-deferred-until-metadata', async () => {
  // Same DOM failure as the unmute bug, on the reducer's one-shot
  // `{to:'ui', op:'seek'}`: if the element has no metadata yet, Chrome may
  // drop a direct currentTime write and start the track at 0 while the
  // picture is already at practiceStartSec. The effect must use the deferred
  // seek path too.
  const audio = makeFakeAudio();
  audio.readyState = 0; // metadata never loaded (e.g. play() still pending)
  const { ui } = await startUnmutedPractice(audio);

  ui.click('vibefit-skip');
  assert.equal(ui.session().elapsedMs, 19650, 'the picture jumps to practiceStartSec');
  assert.equal(audio.currentTime, 0, 'no currentTime write before metadata');
  assert.equal(audio.seeks, 0, 'nothing was applied yet');
  assert.equal(audio.listenerCount('loadedmetadata'), 1, 'one deferred seek is armed');

  audio.readyState = 1;
  audio.emit('loadedmetadata');
  assert.equal(audio.currentTime, 19.65, 'the deferred skip lands at practiceStartSec');
  assert.equal(audio.seeks, 1, 'exactly once');
  assert.equal(audio.listenerCount('loadedmetadata'), 0, 'the listener is one-shot');

  audio.emit('loadedmetadata');
  assert.equal(audio.seeks, 1, 'a duplicate event never re-applies');
});

test('overlay-random-start-dispatches-an-unfinished-move', async () => {
  const env = freshClient();
  const ctx = makeCtx({ sessionStatus: makeSessionStatus() });
  env.client.apply(ctx);
  await settle(); // library hydrated
  const component = ctx.slots.registrations[0].component;

  let tree = component();
  assert.equal(tree.props['data-view'], 'pill');
  findByClass(tree, 'vibefit-pill')[0].props.onClick();
  tree = component();
  assert.equal(tree.props['data-view'], 'hub');
  assert.equal(findByClass(tree, 'vibefit-random')[0].props.disabled, false, 'something is left to pick');

  findByClass(tree, 'vibefit-random')[0].props.onClick();
  tree = component();
  assert.equal(tree.props['data-view'], 'practice', 'the random pick started a session through the store');
  assert.equal(
    findByClass(tree, 'vibefit-gif')[0].props.src,
    'vibefit-assets/gif/waist_a.gif',
    "the only move in data.tiers was picked",
  );
});

test('overlay-random-start-is-a-no-op-when-everything-is-done', async () => {
  // The fixture's only exercise is light; four entries fill light's dailyMax,
  // so nothing is eligible for an automatic pick (R18: light may be redone up
  // to its dailyMax, then the tier is spent).
  const env = freshClient({
    onStateGet: () =>
      okJson({
        version: 2,
        dayKey: DAY_KEY,
        completedByTier: { light: ['waist_a', 'waist_a', 'waist_a', 'waist_a'], medium: [], heavy: [] },
        lastBreakEndAt: 0,
        isMuted: true,
      }),
  });
  const ctx = makeCtx({ sessionStatus: makeSessionStatus() });
  env.client.apply(ctx);
  await settle();
  const component = ctx.slots.registrations[0].component;

  let tree = component();
  findByClass(tree, 'vibefit-pill')[0].props.onClick();
  tree = component();
  assert.equal(tree.props['data-view'], 'hub');
  // Light's dailyMax is spent and the fixture has nothing else: the picker
  // has nothing left, so the random pick is disabled (M52: `disabled` derives
  // from pickUnfinished(...) === null, not from the day's total budget — only
  // 4 of the 9 daily breaks are logged).
  assert.equal(findByClass(tree, 'vibefit-random')[0].props.disabled, true, 'nothing eligible to pick → disabled');
  // A disabled button never clicks in a browser; the handler stays a no-op
  // too, so a programmatic dispatch starts nothing either.
  findByClass(tree, 'vibefit-random')[0].props.onClick();
  tree = component();
  assert.equal(tree.props['data-view'], 'hub', 'still in the hub: the pick found nothing eligible');
});

test('random-button-disabled-when-day-spent', async () => {
  // M52: the hub's random pick is disabled exactly when the automatic picker
  // has nothing left (pickUnfinished(...) === null). Light is the fixture's
  // only tier (dailyMax 4, dailyMin 2).
  const mount = async (light) => {
    const commitReact = makeCommittingReact();
    const env = freshClient(
      {
        onStateGet: () =>
          okJson({ version: 2, dayKey: DAY_KEY, completedByTier: { light, medium: [], heavy: [] }, lastBreakEndAt: 0, isMuted: true }),
      },
      commitReact.React,
    );
    const ctx = makeCtx({ sessionStatus: makeSessionStatus() });
    env.client.apply(ctx);
    await settle();
    const component = ctx.slots.registrations[0].component;
    const render = () => {
      commitReact.beginRender();
      return component();
    };
    let tree = render();
    findByClass(tree, 'vibefit-pill')[0].props.onClick();
    tree = render();
    const snapshot = commitReact.snapshot();
    return {
      random: findByClass(tree, 'vibefit-random')[0],
      spent: env.seal.pickUnfinished(snapshot, snapshot.data, () => 0) === null,
    };
  };
  const four = await mount(['waist_a', 'waist_a', 'waist_a', 'waist_a']);
  assert.equal(four.spent, true, "light's dailyMax reached: the picker is out of moves");
  assert.equal(four.random.props.disabled, true, '4 of the 9 daily breaks logged, yet nothing to pick → disabled');
  const three = await mount(['waist_a', 'waist_a', 'waist_a']);
  assert.equal(three.spent, false);
  assert.equal(three.random.props.disabled, false, 'one light re-do left → enabled');
  const none = await mount([]);
  assert.equal(none.random.props.disabled, false, 'a fresh day → enabled');
});

// ── v2 preview (Task 4): the announcement cue, the skip cue, the input gate ──

const RUNNING = new Map([['s1', { running: true, pendingInteraction: undefined }]]);
const IDLE = new Map([['s1', { running: false, pendingInteraction: undefined }]]);
const PREVIEW_CUE = 'vibefit-assets/audio/common_preview.mp3';
const SKIP_CUE = 'vibefit-assets/audio/common_skip.mp3';

// An unmuted overlay on a fresh day (the fake <audio> starts unmuted), mounted
// like the master-clock tests: commit-ordered renders around a controllable
// element. The library is the single-exercise fixture.
async function mountPreviewable() {
  const commitReact = makeCommittingReact();
  const env = freshClient(
    {
      onStateGet: () =>
        okJson({ version: 2, dayKey: DAY_KEY, completedByTier: { light: [], medium: [], heavy: [] }, lastBreakEndAt: 0, isMuted: false }),
    },
    commitReact.React,
  );
  const status = makeSessionStatus();
  const ctx = makeCtx({ sessionStatus: status });
  // The first automatic preview needs 30 minutes of PAGE USE, so boot the
  // page 31 minutes before the test clock: every other gate condition (8s
  // running, idle, no break on record) is then unchanged.
  env.setClock(START_MS - 31 * 60_000);
  env.client.apply(ctx);
  await settle(); // library hydrated
  env.setClock(START_MS);
  // One tick while still idle: the page really had 31 minutes of ticks since
  // boot, but the tests below count the 8s WAITING gate from here.
  env.timers.liveIntervals()[0].fn();
  const audio = makeFakeAudio();
  const ui = mountAudioHarness(env, commitReact, ctx, audio);
  ui.render();
  assert.equal(ui.viewMode(), 'pill');
  assert.equal(audio.loads, 0, 'the pill owns no audio');
  return { env, audio, ui, status };
}

// The AI starts thinking: 250ms ticks until the preview pops (the gate: 8s
// running, idle since mount, no break yet today).
function enterPreview({ ui, status }) {
  status.publish(RUNNING);
  let steps = 0;
  while (ui.viewMode() !== 'preview' && steps < 100) {
    ui.step(0);
    steps += 1;
  }
  assert.equal(ui.viewMode(), 'preview', `the preview is up (after ${steps} ticks)`);
  return steps;
}

// The turn ends and a new one begins, so the one-pop-per-turn lock releases
// and the preview can pop again.
function nextTurn(context) {
  context.status.publish(IDLE);
  for (let i = 0; i < 8; i++) context.ui.step(0); // > 1s all-idle: the turn is over
  return enterPreview(context);
}

test('preview-plays-common-preview-once', async () => {
  const context = await mountPreviewable();
  const { audio, ui } = context;
  const steps = enterPreview(context);
  assert.ok(steps >= 32, `the 8s waiting gate held (${steps} × 250ms)`);

  // Entering the preview puts the announcement cue on THE shared <audio>.
  assert.equal(audio.src, PREVIEW_CUE, 'src = vibefit-assets/audio/common_preview.mp3');
  assert.equal(audio.loads, 1, 'loaded once, on entry');
  assert.equal(audio.plays, 1, 'and started once');
  assert.equal(audio.paused, false);
  assert.equal(audio.loop, false, 'a cue never loops');

  // The cue (7.44s) is shorter than the countdown (10s): ticks never reload
  // or restart it — 20 ticks = 5s into the countdown.
  for (let i = 0; i < 20; i++) ui.step(0.25);
  assert.equal(ui.viewMode(), 'preview', 'still counting down');
  assert.equal(audio.currentTime, 5, 'the cue ran on the element undisturbed');
  assert.equal(audio.loads, 1, 'no reload on a tick');
  assert.equal(audio.plays, 1, 'no restart on a tick');
  assert.equal(audio.seeks, 0, 'a free-running cue is never re-positioned');

  // … not even once it has run to its end: it is a one-shot.
  audio.emit('ended');
  ui.step(0);
  assert.equal(audio.plays, 1, 'an ended one-shot cue is not replayed');
  assert.equal(audio.paused, true, 'the element stays ended');
  assert.equal(audio.listenerCount('ended'), 0, 'the preview leaves no ended-listener behind');

  // The countdown runs out → the practice takes the element over.
  let guard = 0;
  while (ui.viewMode() === 'preview' && guard++ < 100) ui.step(0);
  assert.equal(ui.viewMode(), 'practice', '10s without input → the practice begins');
  assert.equal(audio.src, 'vibefit-assets/audio/waist_a.mp3', "the session's own track");
  assert.equal(audio.loads, 2, 'loaded over the cue');
  assert.equal(audio.plays, 2);
});

test('preview-plays-the-announcement-through-the-root-audio', async () => {
  // The preview announcement rides the ONE shared root <audio> every view
  // renders (the ref the wiring reads back), and its target is the short
  // common_preview.mp3 cue — never the session track.
  const context = await mountPreviewable();
  const { env, audio, ui } = context;
  enterPreview(context);
  assert.equal(ui.viewMode(), 'preview');

  const tree = ui.render();
  assert.equal(findByType(tree, 'audio').length, 1, 'the overlay root renders exactly one <audio>');
  assert.equal(audio.src, PREVIEW_CUE, 'and that element carries the preview cue');

  const target = env.seal.audioTarget({ viewMode: 'preview', data: DATA_FIXTURE, record: { isMuted: false } });
  assert.equal(target.src, 'vibefit-assets/audio/common_preview.mp3', 'preview audioTarget = common_preview.mp3');
  assert.equal(audio.src, target.src, 'the shared element plays exactly that target');
});

test('preview-cancel-plays-common-skip', async () => {
  const context = await mountPreviewable();
  const { env, audio, ui } = context;
  enterPreview(context);
  assert.equal(audio.src, PREVIEW_CUE);
  const loadsBefore = audio.loads;

  // Any input — here a keydown — cancels the preview; the reducer emits
  // {to:'ui', op:'skip-audio'} and the short skip cue takes the element.
  env.doc.fire('keydown');
  ui.render();
  assert.equal(ui.viewMode(), 'pill', 'back to the pill');
  assert.equal(audio.src, SKIP_CUE, 'src = vibefit-assets/audio/common_skip.mp3');
  assert.equal(audio.loads, loadsBefore + 1, 'loaded once');
  assert.equal(audio.paused, false, 'playing');
  const playsAfterSkip = audio.plays;
  for (let i = 0; i < 4; i++) ui.step(0.25);
  assert.equal(audio.loads, loadsBefore + 1, 'ticks never reload the cue');
  assert.equal(audio.plays, playsAfterSkip, 'nor restart it');

  // Released when the cue ends …
  audio.emit('ended');
  ui.render();
  assert.equal(audio.paused, true, 'the element is released after `ended`');
  assert.equal(env.timers.pendingTimeouts().length, 0, 'and the fallback timer is gone');
  assert.equal(audio.listenerCount('ended'), 0);
  // … and never played twice.
  ui.step(0.25);
  ui.render();
  assert.equal(audio.loads, loadsBefore + 1);
  assert.equal(audio.plays, playsAfterSkip);
  assert.equal(ui.viewMode(), 'pill', 'a skip never starts a practice');

  // The fallback: a cue whose `ended` never fires is released after 2.5s.
  // The trigger started a 30-minute cooldown, so move the clock past it
  // before asking for the next turn.
  env.setClock(env.clockState.now + 31 * 60_000);
  nextTurn(context);
  assert.equal(audio.src, PREVIEW_CUE, 'the next preview announces again');
  const loadsAtSkip = audio.loads;
  ui.click('vibefit-preview-skip'); // the card's 「跳过」 button
  assert.equal(ui.viewMode(), 'pill');
  ui.render(); // the cue is armed by the dispatch and placed by the audio effect
  assert.equal(audio.src, SKIP_CUE);
  assert.equal(audio.loads, loadsAtSkip + 1, 'loaded once');
  assert.equal(audio.paused, false, 'playing');
  const fallback = env.timers.pendingTimeouts();
  assert.equal(fallback.length, 1, 'a release timer guards the cue');
  assert.equal(fallback[0].ms, 2500);
  env.timers.runPendingTimeouts();
  ui.render();
  assert.equal(audio.paused, true, 'released by the timer');
  assert.equal(audio.listenerCount('ended'), 0, 'the timer path detaches the listener too');
});

test('input-during-preview-dispatches-input', () => {
  const env = freshClient();
  const status = makeSessionStatus();
  const ctx = makeCtx({ sessionStatus: status });
  // Boot 31 minutes before the test clock: the first automatic preview needs
  // 30 minutes of page use (the boot gate).
  env.setClock(START_MS - 31 * 60_000);
  const store = makeStore(env.seal, () => env.clockState.now);
  env.setClock(START_MS);
  const events = recordEvents(store);
  const effects = [];
  store.onEffect((effect) => effects.push(effect));
  env.seal.wireSession(ctx, store);

  // Re-anchor the reducer's tick clock at START_MS while still idle, so the
  // 8s WAITING gate below is measured from here (the page booted 31 min ago).
  store.dispatch({ type: 'tick', now: START_MS });

  // Hydrate, the AI starts thinking, 8s of ticks → the preview is up.
  let now = START_MS;
  store.dispatch({
    type: 'hydrate',
    now,
    data: DATA_FIXTURE,
    record: { version: 2, dayKey: DAY_KEY, completedByTier: { light: [], medium: [], heavy: [] }, lastBreakEndAt: 0, isMuted: true },
  });
  status.publish(RUNNING);
  const tick = (count) => {
    for (let i = 0; i < count; i++) {
      now += 250;
      env.setClock(now);
      store.dispatch({ type: 'tick', now });
    }
  };
  tick(32);
  assert.equal(store.getSnapshot().viewMode, 'preview', 'the preview is up');

  // A key while it counts down is "no, thanks": the page listener dispatches
  // exactly `input` (the reducer owns the cancel). The trigger's store put
  // was already recorded; only the cancel's answer is under test here.
  events.length = 0;
  effects.length = 0;
  env.doc.fire('keydown');
  assert.deepEqual(plain(events), [{ type: 'input' }], 'keydown → one input event, nothing else');
  assert.deepEqual(plain(effects), [{ to: 'ui', op: 'skip-audio' }], 'the reducer answers with the skip cue');
  let state = store.getSnapshot();
  assert.equal(state.viewMode, 'pill');
  assert.equal(state.preview, null);
  assert.equal(state.session, null, 'no practice, no credit');
  assert.equal(state.triggeredThisTurn, true, 'the turn stays locked');
  assert.equal(state.lastInputAt, now, 'the input is stamped (the idle gate restarts)');

  // A pointer press does the same — in the next turn, the preview pops again.
  // The first trigger started a 30-minute cooldown: advance the test clock
  // past it before asking for the next turn.
  now += 31 * 60_000;
  env.setClock(now);
  status.publish(IDLE);
  tick(6);
  status.publish(RUNNING);
  tick(32);
  assert.equal(store.getSnapshot().viewMode, 'preview', 'the preview again in the next turn');
  events.length = 0;
  env.doc.fire('pointerdown');
  assert.deepEqual(plain(events), [{ type: 'input' }], 'pointerdown → input');
  assert.equal(store.getSnapshot().viewMode, 'pill');

  // Outside a preview the same keydown is a plain input stamp: no effect.
  events.length = 0;
  effects.length = 0;
  env.doc.fire('keydown');
  assert.deepEqual(plain(events), [{ type: 'input' }]);
  assert.deepEqual(plain(effects), [], 'nothing is skipped when no preview is up');
});

test('dispatcher-subscribe-calls-once-and-unsubscribes', () => {
  const env = freshClient();
  const store = makeStore(env.seal, () => env.clockState.now);
  const calls = [];
  const unsubscribe = store.subscribe(() => calls.push(store.getSnapshot()));
  assert.equal(calls.length, 1, 'subscribe invokes the listener once immediately');

  const first = store.getSnapshot();
  assert.equal(store.getSnapshot(), first, 'getSnapshot is identity-stable between dispatches');
  store.dispatch({ type: 'toggle-hub' });
  assert.equal(calls.length, 2, 'each dispatch notifies subscribers');
  assert.notEqual(store.getSnapshot(), first, 'dispatch publishes a fresh snapshot');
  assert.equal(store.getSnapshot().viewMode, 'hub');

  unsubscribe();
  store.dispatch({ type: 'toggle-hub' });
  assert.equal(calls.length, 2, 'unsubscribe stops notifications');
  assert.equal(store.getSnapshot().viewMode, 'pill');
});
