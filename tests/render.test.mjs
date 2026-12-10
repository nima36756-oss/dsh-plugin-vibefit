// Overlay vdom renderer tests (Task 8) + v2 phase-locked visuals (Task 3).
//
// `renderVibeFit` is a pure vdom function: it receives `h` (React.createElement)
// and a snapshot (`ui`) + library (`data`) + string map (`str`), and returns a
// single React element tree whose media area embeds the v2 visual components
// (GIF frame locker, SVG two-state, breathing ring / halos). Three lenses:
//   - real React (`renderToStaticMarkup`): the markup the overlay surfaces;
//   - a hook runtime (`makeHookRuntime`): renders the component functions
//     with useState/useRef/useEffect so their effects can be driven by hand
//     (fetch → decode → draw, SVG injection, rAF clock steps);
//   - sandbox globals (a fake ImageDecoder, fetch, DOMParser, canvas) that
//     stand in for the browser the way the page exposes them to client.js.
//
// The practice fixtures are the SHIPPED data/exercises.json: phases[],
// introCues[] and contraindication are read from it, never re-typed here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadClient } from './helpers/load-client.mjs';

const h = React.createElement;
const reactRequire = (name) => {
  if (name === 'react') return React;
  throw new Error(`unexpected require('${name}')`);
};

// The browser without WebCodecs: the <img> fallback path.
const plainClient = loadClient(undefined, { require: reactRequire });

const LIB = JSON.parse(readFileSync(new URL('../data/exercises.json', import.meta.url), 'utf8'));
const byId = (id) => LIB.exercises.find((ex) => ex.id === id);

// ── fixtures ──

const tiers = (light = [], medium = [], heavy = []) => ({ light, medium, heavy });
const FULL = tiers(['a', 'b', 'c', 'd'], ['e', 'f', 'g'], ['h', 'i']); // 9 = the day's budget

// The shipped policy defaults the overlay to muted (policy.defaultMuted).
function ui(viewMode, { session = null, isMuted = true, completedByTier = tiers(), pending = false, data = LIB, preview = null } = {}) {
  return { viewMode, record: { version: 2, dayKey: '2026-12-04', completedByTier, lastBreakEndAt: 0, isMuted }, data, session, preview, pending };
}
const sessionAt = (id, tSec) => ({ id, elapsedMs: tSec * 1000, credited: false });
const practice = (id, tSec, opts = {}) => ui('practice', { session: sessionAt(id, tSec), ...opts });
// The 10s announcement card: `preview` = { id, remainingMs } (the reducer's shape).
const preview = (remainingMs, id = 'neck_side_stretch', opts = {}) =>
  ui('preview', { preview: { id, remainingMs }, ...opts });
const celebrating = (id, completedByTier = tiers()) =>
  ui('celebrating', { session: { ...sessionAt(id, byId(id).timeline.bellDoneAtSec), credited: true }, completedByTier });

// Real-React markup of a snapshot (the strings the overlay must surface).
function markup(state, view = {}, handlers = {}, client = plainClient) {
  return renderToStaticMarkup(client.renderVibeFit(h, state, state.data, undefined, handlers, view));
}

// ── a hook runtime for the component paths ──
//
// One component instance, React-18 commit order: render → refs → passive
// effects; an effect whose deps changed re-runs after its previous cleanup;
// a setState marks the tree dirty and the test re-renders by rendering
// again. Only what the visual components use is implemented.
function makeHookRuntime() {
  const slots = [];
  let cursor = 0;
  let pending = [];
  const sameDeps = (a, b) => !!a && !!b && a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
  const runtime = {
    React: {
      createElement: (type, props, ...children) => {
        const merged = { ...(props === undefined ? {} : props) };
        if (children.length) merged.children = children.length === 1 ? children[0] : children;
        return { type, props: merged };
      },
      useState(initial) {
        const index = cursor++;
        if (!(index in slots)) slots[index] = { value: typeof initial === 'function' ? initial() : initial };
        const slot = slots[index];
        return [
          slot.value,
          (next) => {
            slot.value = typeof next === 'function' ? next(slot.value) : next;
            runtime.dirty = true;
          },
        ];
      },
      useRef(initial) {
        const index = cursor++;
        if (!(index in slots)) slots[index] = { current: initial };
        return slots[index];
      },
      useEffect(fn, deps) {
        const index = cursor++;
        const previous = slots[index];
        if (!sameDeps(previous?.deps, deps)) {
          slots[index] = { deps };
          pending.push(() => {
            if (typeof previous?.cleanup === 'function') previous.cleanup();
            slots[index].cleanup = fn();
          });
        }
      },
      useMemo(fn, deps) {
        const index = cursor++;
        const previous = slots[index];
        if (!sameDeps(previous?.deps, deps)) slots[index] = { deps, value: fn() };
        return slots[index].value;
      },
    },
    dirty: false,
    render(produce, attach) {
      cursor = 0;
      pending = [];
      runtime.dirty = false;
      const tree = produce();
      if (attach) attach(tree);
      const effects = pending;
      pending = [];
      for (const effect of effects) effect();
      return tree;
    },
    unmount() {
      for (const slot of slots) if (typeof slot?.cleanup === 'function') slot.cleanup();
      slots.length = 0;
    },
  };
  return runtime;
}

// Expand function components (depth-first, inside the runtime's render so
// their hooks land on the runtime's slots).
function flatten(node) {
  if (node === null || node === undefined || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(flatten);
  if (typeof node.type === 'function') return flatten(node.type(node.props));
  return { ...node, props: { ...node.props, children: flatten(node.props.children) } };
}

// Minimal DOM doubles: enough element for a ref target, enough canvas for
// thumbnails (getImageData hands back the pixels of the bitmap last drawn).
function fakeNode(tag) {
  const node = {
    tagName: String(tag).toUpperCase(),
    className: '',
    style: {},
    attrs: {},
    children: [],
    parentNode: null,
    removed: [],
    width: 0,
    height: 0,
    textContent: '',
    setAttribute(name, value) {
      this.attrs[name] = String(value);
    },
    getAttribute(name) {
      return this.attrs[name];
    },
    getAttributeNames() {
      return Object.keys(this.attrs);
    },
    removeAttribute(name) {
      delete this.attrs[name];
    },
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    removeChild(child) {
      this.children = this.children.filter((c) => c !== child);
      this.removed.push(child);
      child.parentNode = null;
      return child;
    },
    // Element.attachShadow: a #shadow-root node with the ParentNode face
    attachShadow() {
      this.shadowRoot = fakeNode('#shadow-root');
      return this.shadowRoot;
    },
  };
  if (tag === 'canvas') {
    node.ctx = {
      draws: [],
      drawImage(bitmap) {
        this.draws.push(bitmap);
        this.last = bitmap;
      },
      getImageData() {
        return { data: this.last ? this.last.pixels : new Uint8ClampedArray(32 * 32 * 4) };
      },
    };
    node.getContext = () => node.ctx;
  }
  return node;
}

// Give every ref in a flattened tree a fake node; returns them in tree order.
// Faithful to React's commit: a ref callback with a stable identity keeps
// the SAME element across re-renders (it is attached once), and the
// element's data-* / aria-* props are its attributes.
function attachRefs(node, out = [], nodes = new Map()) {
  if (node === null || node === undefined || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) attachRefs(child, out, nodes);
    return out;
  }
  const props = node.props;
  if (props && typeof props === 'object') {
    if (typeof props.ref === 'function') {
      let target = nodes.get(props.ref);
      if (!target) {
        target = fakeNode(node.type);
        nodes.set(props.ref, target);
      }
      target.className = props.className || '';
      for (const [name, value] of Object.entries(props)) {
        if ((name.startsWith('data-') || name.startsWith('aria-')) && value !== undefined && value !== null) {
          target.setAttribute(name, value);
        }
      }
      props.ref(target);
      out.push(target);
    }
    attachRefs(props.children, out, nodes);
  }
  return out;
}

// ── the browser stand-ins ──

// 30 synthetic GIF frames modelling a single-rep stretch loop: neutral
// 0..5 | motion 5→15 | hold at the peak 15..20 | return 20→28 | neutral 28..29.
// Every pixel carries the frame's brightness in all four channels.
const FRAME_COUNT = 30;
function frameBrightness(i) {
  if (i <= 5) return 10;
  if (i <= 15) return Math.round(10 + (190 * (i - 5)) / 10);
  if (i <= 20) return 200;
  if (i <= 28) return Math.round(200 - (190 * (i - 20)) / 8);
  return 10;
}
const SYNTH_FRAMES = Array.from({ length: FRAME_COUNT }, (_, i) => ({
  index: i,
  pixels: new Uint8ClampedArray(32 * 32 * 4).fill(frameBrightness(i)),
}));
const GIF_BYTES = new Uint8Array([71, 73, 70, 89, 97, 1, 2, 3]); // "GIF89a" + a tail

class FakeImageDecoder {
  constructor(init, log) {
    this.log = log;
    this.tracks = { selectedTrack: { frameCount: init.frameCount ?? FRAME_COUNT } };
    log.decoderInit = { type: init.type, bytes: init.data.byteLength };
  }
  async decode({ frameIndex }) {
    this.log.decodes.push(frameIndex);
    if (frameIndex >= FRAME_COUNT) {
      throw new RangeError(`The frameIndex provided (${frameIndex}) is outside the range`);
    }
    const log = this.log;
    return {
      image: {
        index: frameIndex,
        displayWidth: 32,
        displayHeight: 32,
        closed: false,
        close() {
          this.closed = true;
          log.closes.push(frameIndex);
        },
      },
    };
  }
}

// A decoder double that counts its close() calls (Chrome caps the live
// ImageDecoder handles: the overlay must close the one it opens per
// exercise). `decode` may be overridden by a subclass to fail or to stall.
class CountingDecoder {
  constructor(init, log) {
    this.inner = new FakeImageDecoder(init, log);
    this.log = log;
    this.closes = 0;
    (log.decoders ??= []).push(this);
  }
  get tracks() {
    return this.inner.tracks;
  }
  decode(options) {
    return this.inner.decode(options);
  }
  close() {
    this.closes += 1;
  }
}

// A DOMParser double: the parsed document answers `querySelector('svg')`
// with a fresh fake <svg> element (recorded on the env log) — or with null
// when asked for a non-SVG document.
function makeFakeParser(log, { svgRoot = true } = {}) {
  return class FakeDOMParser {
    parseFromString(text, type) {
      const svg = svgRoot ? fakeNode('svg') : null;
      log.parsed.push({ text, type });
      if (svg) log.svgEls.push(svg);
      return { querySelector: (selector) => (svg && selector === 'svg' ? svg : null) };
    }
  };
}

const gifResponse = () => ({ ok: true, status: 200, arrayBuffer: async () => GIF_BYTES.buffer.slice(0) });
const svgResponse = (text = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 320"></svg>') => ({
  ok: true,
  status: 200,
  text: async () => text,
});

function makeEnv({
  decoder = 'fake', // 'fake' | false | a class standing in for ImageDecoder
  createBitmap = 'fake', // 'fake' | false | async (frame) => bitmap
  fetchResponses = [],
  fetchImpl = null,
  domParser = false, // false | true | 'none' (a document whose root is not <svg>)
  raf = true,
} = {}) {
  const runtime = makeHookRuntime();
  const log = { decodes: [], closes: [], bitmapCloses: [], fetches: [], rafCancelled: [], parsed: [], svgEls: [] };
  const rafQueue = [];
  let rafId = 0;
  const globals = {
    document: { createElement: (tag) => fakeNode(tag) },
  };
  if (raf) {
    globals.requestAnimationFrame = (cb) => {
      rafQueue.push({ id: ++rafId, cb });
      return rafId;
    };
    globals.cancelAnimationFrame = (id) => {
      log.rafCancelled.push(id);
    };
  }
  if (decoder === 'fake') globals.ImageDecoder = class {
    constructor(init) {
      return new FakeImageDecoder(init, log);
    }
  };
  else if (typeof decoder === 'function') globals.ImageDecoder = class {
    constructor(init) {
      return new decoder(init, log);
    }
  };
  if (createBitmap === 'fake') {
    globals.createImageBitmap = async (frame) => ({
      index: frame.index,
      width: frame.displayWidth,
      height: frame.displayHeight,
      pixels: SYNTH_FRAMES[frame.index]?.pixels ?? new Uint8ClampedArray(32 * 32 * 4),
      closed: false,
      close() {
        this.closed = true;
        log.bitmapCloses.push(this.index);
      },
    });
  } else if (typeof createBitmap === 'function') {
    globals.createImageBitmap = (frame) => createBitmap(frame, log);
  }
  globals.fetch = async (url) => {
    log.fetches.push(url);
    if (fetchImpl) return fetchImpl(url);
    const next = fetchResponses.shift();
    if (next instanceof Error) throw next;
    return next ?? { ok: false, status: 404 };
  };
  if (domParser) globals.DOMParser = makeFakeParser(log, { svgRoot: domParser !== 'none' });
  const client = loadClient(undefined, {
    globals,
    require: (name) => (name === 'react' ? runtime.React : reactRequire(name)),
  });
  const env = {
    client,
    runtime,
    log,
    nodes: [],
    // ref callback → its fake element, for the env's whole life: a stable
    // callback keeps one element across renders, exactly like React
    refNodes: new Map(),
    // Render a snapshot through `client` (the env's by default): function
    // components expanded, refs attached to fake nodes, effects run.
    render(state, view = {}, handlers = {}, subject = client) {
      const data = state.data;
      return runtime.render(
        () => flatten(subject.renderVibeFit(h, state, data, undefined, handlers, view)),
        (tree) => {
          env.nodes = [];
          attachRefs(tree, env.nodes, env.refNodes);
        },
      );
    },
    async settle() {
      for (let i = 0; i < 8; i++) await new Promise((resolve) => setImmediate(resolve));
    },
    stepFrames(count = 1) {
      for (let i = 0; i < count; i++) {
        const due = rafQueue.splice(0);
        for (const entry of due) entry.cb();
      }
    },
    nodeByClass: (cls) => env.nodes.find((node) => node.className.split(/\s+/).includes(cls)),
  };
  return env;
}

// A structural tree of a snapshot under the no-decoder client: function
// components expanded through the env's hook runtime (a different env, or a
// client, may be passed explicitly), refs attached so nothing trips on null.
const plainEnv = makeEnv({ decoder: false });
function tree(state, view = {}, handlers = {}, env = plainEnv, subject = env.client) {
  return env.render(state, view, handlers, subject);
}

// ── tree + markup helpers ──

function nodesWithClass(node, name, out = []) {
  if (node === null || node === undefined) return out;
  if (Array.isArray(node)) {
    for (const child of node) nodesWithClass(child, name, out);
    return out;
  }
  if (typeof node !== 'object') return out;
  const cls = node.props?.className;
  if (typeof cls === 'string' && cls.split(/\s+/).includes(name)) out.push(node);
  nodesWithClass(node.props?.children, name, out);
  return out;
}
const textOf = (node) => {
  if (node === null || node === undefined) return '';
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node !== 'object') return String(node);
  return textOf(node.props?.children);
};
const textOfClass = (tree_, name) => textOf(nodesWithClass(tree_, name)[0]);

// Elements of a markup string carrying `class="… name …"` as
// [{tag, attrs, inner}] in document order (React's static markup is
// well-formed; a tag stack handles the nesting).
function markupEls(html, name) {
  const out = [];
  const stack = [];
  const tagRe = /<(\/?)([a-zA-Z0-9]+)((?:\s+[^<>]*?)?)>/g;
  let match;
  const matches = (attrs) => (attrs.class || '').split(/\s+/).includes(name);
  while ((match = tagRe.exec(html))) {
    const closing = match[1] === '/';
    const tag = match[2];
    const attrText = match[3];
    if (closing) {
      const open = stack.pop();
      if (open && open.tag === tag && matches(open.attrs)) {
        out.push({ tag, attrs: open.attrs, inner: html.slice(open.contentStart, match.index) });
      }
      continue;
    }
    const attrs = {};
    for (const attribute of attrText.matchAll(/([\w:-]+)="([^"]*)"/g)) attrs[attribute[1]] = attribute[2];
    if (attrText.endsWith('/')) {
      if (matches(attrs)) out.push({ tag, attrs, inner: '' });
      continue;
    }
    stack.push({ tag, attrs, contentStart: match.index + match[0].length });
  }
  return out;
}
const stripTags = (html) => html.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');

// ═════════════════════════════════════════════════════════════════════════
// pill + hub + preview card (v2 copy and layout, Task 4)
//
// v2 names: the pill is 「● vibefit」+ n/9 (policy.uiCopy.pillLabel), the hub
// title is policy.uiCopy.hubTitleTemplate (R18/M61: it counts completions —
// 「次」— light re-dos included), and no v1 string (「工位放松」「五大久坐痛点」
// 「今日已放松」) survives anywhere. 无感 (AC-v2-6): no tier word, icon or code.
// ═════════════════════════════════════════════════════════════════════════

const TIER_WORDS = /轻度|中度|重度|light|medium|heavy/i;
const V1_COPY = ['工位放松', '五大久坐痛点', '今日已放松', '痛点'];
// the tier order of the shipped library, the order the hub lists its tiles in
const TIER_ORDER_IDS = [...LIB.tiers.light, ...LIB.tiers.medium, ...LIB.tiers.heavy];
// lucide volume-2's sound arcs (the "audible" glyph); volume-x has none
const VOLUME_2_ARCS = 'M15.54 8.46a5 5 0 0 1 0 7.07';

test('pill-shows-today-progress-from-the-completion-log', () => {
  // One label for every state: the count says the rest.
  const idle = markup(ui('pill'));
  assert.equal(markupEls(idle, 'vibefit-pill-title')[0].inner, 'vibefit', 'the uiCopy.pillLabel text (its ● is drawn by the dot span)');
  assert.equal(markupEls(idle, 'vibefit-pill-dot').length, 1, 'the label\'s bullet is a styled dot');
  assert.ok(idle.includes('>0/9<'), "0 of the day's budget (Σ dailyMax = 9)");
  assert.ok(idle.includes('vibefit'), 'named vibefit');

  const partial = markup(ui('pill', { completedByTier: tiers(['walk_break', 'gaze_blink'], ['chin_tuck']) }));
  assert.ok(partial.includes('>3/9<'), 'every log entry counts (light re-dos included, R18)');

  const reDone = markup(ui('pill', { completedByTier: tiers(['walk_break', 'walk_break', 'gaze_blink', 'gaze_blink']) }));
  assert.ok(reDone.includes('>4/9<'), 'a repeated light break is one more entry');

  const done = markup(ui('pill', { completedByTier: FULL }));
  assert.ok(done.includes('>9/9<'), 'the budget spent → 9/9, still the same label');
  assert.equal(markupEls(done, 'vibefit-pill-title')[0].inner, 'vibefit', 'no "done" wording: v2 has a single pill label');
  // the policy's dailyTargetTotal is the denominator when it carries one
  const custom = { ...LIB, policy: { ...LIB.policy, quotas: { ...LIB.policy.quotas, dailyTargetTotal: 12 } } };
  const customHtml = markup(ui('pill', { data: custom }));
  assert.ok(customHtml.includes('>0/12<'));
  // the label is the library's: a library without uiCopy falls back to the default
  const noCopy = markup(ui('pill', { data: { ...LIB, policy: { ...LIB.policy, uiCopy: undefined } } }));
  assert.equal(markupEls(noCopy, 'vibefit-pill-title')[0].inner, 'vibefit');
  const renamed = { ...LIB, policy: { ...LIB.policy, uiCopy: { ...LIB.policy.uiCopy, pillLabel: '● 站起来' } } };
  assert.equal(markupEls(markup(ui('pill', { data: renamed })), 'vibefit-pill-title')[0].inner, '站起来');
  assert.equal(markupEls(markup(ui('pill', { data: renamed })), 'vibefit-overlay')[0].inner.includes('站起来'), true);
});

test('pill-is-a-labelled-button-that-opens-the-hub-in-one-click', () => {
  const pill = markupEls(markup(ui('pill')), 'vibefit-pill')[0];
  assert.equal(pill.tag, 'button', 'a <button>: Tab reaches the collapsed rail, Enter/Space opens it');
  assert.equal(pill.attrs.type, 'button');
  assert.equal(pill.attrs['aria-label'], 'vibefit', 'the collapsed rail keeps an accessible name (design §5), without the decorative bullet');
  assert.equal(pill.attrs['aria-expanded'], 'false');
  assert.equal(markupEls(markup(ui('pill'), { pillOpen: true }), 'vibefit-pill')[0].attrs['aria-expanded'], 'true');
  // one click = the rail stays out AND the hub opens (design §5: never "slide out, then click again")
  const calls = [];
  const wired = tree(ui('pill'), {}, { onPillClick: () => calls.push('pill') });
  nodesWithClass(wired, 'vibefit-pill')[0].props.onClick();
  assert.deepEqual(calls, ['pill'], 'the click reaches the overlay\'s pill handler');
});

test('pill-defaults-to-collapsed-rail', () => {
  const rules = selectorRules(STYLE_TEXT);
  const collapsed = rules.find((rule) => rule.prelude === '.vibefit-overlay[data-view="pill"]');
  assert.ok(collapsed, 'the pill view carries its own root rule');
  assert.match(collapsed.body, /transform:\s*translateX\(calc\(100% - 6px\)\)/, 'all but a 6px handle slides past the right edge');
  assert.match(collapsed.body, /transition:\s*transform 0\.25s ease/, 'design §5: transform .25s ease');
  assert.match(collapsed.body, /right:\s*0/, 'flush with the screen edge: the handle is the 6px that stays, and an expanded pill stays under the hovering pointer');
  assert.ok(!/(?:^|;)\s*position:/.test(collapsed.body), 'it never re-positions the root (the base rule keeps it fixed)');
  // hover, the forced-open state and keyboard focus share the slid-out rule
  const expanded = rules.filter((rule) => /transform:\s*none/.test(rule.body));
  const open = expanded.find((rule) => splitSelectors(rule.prelude).some((s) => s.includes('.vibefit-overlay[data-view="pill"]:hover')));
  assert.ok(open, ':hover slides the rail out');
  for (const selector of ['.vibefit-overlay[data-view="pill"]:hover', '.vibefit-overlay[data-view="pill"][data-pill-open="true"]']) {
    assert.ok(splitSelectors(open.prelude).some((s) => s.trim() === selector), `${selector} slides out with transform: none`);
  }
  // the attribute is the overlay's view state: collapsed unless it says otherwise
  assert.equal(markupEls(markup(ui('pill')), 'vibefit-overlay')[0].attrs['data-pill-open'], 'false', 'collapsed by default');
  assert.equal(markupEls(markup(ui('pill'), { pillOpen: true }), 'vibefit-overlay')[0].attrs['data-pill-open'], 'true');
  // reduced motion drops the slide like every other transition
  assert.match(STYLE_TEXT.replace(/\s+/g, ' '), /\.vibefit-overlay\[data-view="pill"\][^}]*\{ transition: none; \}/);
});

test('pill-collapse-rule-scoped-to-pill-view', () => {
  // every rule that slides the overlay sideways is the pill view's (the
  // pill's own :hover lift is a 1px translateY on the button, not the rail)
  const movers = selectorRules(STYLE_TEXT).filter((rule) => /transform:\s*translateX/.test(rule.body));
  assert.ok(movers.length >= 1, 'the rail translates');
  for (const rule of movers) {
    for (const selector of splitSelectors(rule.prelude)) {
      assert.ok(selector.includes('.vibefit-overlay[data-view="pill"]'), `${selector.trim()} is the pill view only`);
    }
  }
  for (const rule of selectorRules(STYLE_TEXT)) {
    const selectors = splitSelectors(rule.prelude).map((selector) => selector.trim());
    const other = selectors.filter((selector) => /\.vibefit-overlay\[data-view="(?!pill")/.test(selector));
    if (other.length === 0) continue;
    assert.ok(!/transform:/.test(rule.body), `${rule.prelude} carries no transform (hub/preview/practice cards stay put)`);
    assert.ok(!/(?:^|;)\s*right:/.test(rule.body), `${rule.prelude} keeps the 24px right margin`);
  }
  // and the attribute exists in the pill view only
  for (const viewMode of ['hub', 'preview', 'practice', 'celebrating']) {
    const state = viewMode === 'preview' ? preview(7000) : viewMode === 'hub' ? ui('hub') : practice('neck_side_stretch', 5);
    const html = markup({ ...state, viewMode });
    assert.equal(markupEls(html, 'vibefit-overlay')[0].attrs['data-pill-open'], undefined, `${viewMode} carries no rail state`);
    assert.equal(markupEls(html, 'vibefit-pill').length, 0, `${viewMode} shows no pill`);
  }
});

test('preview-card-renders-countdown-and-skip', () => {
  const html = markup(preview(7000));
  const root = markupEls(html, 'vibefit-overlay')[0];
  assert.equal(root.attrs['data-view'], 'preview');
  const card = markupEls(html, 'vibefit-preview')[0];
  assert.ok(card, 'the preview card');
  assert.equal(
    markupEls(html, 'vibefit-preview-text')[0].inner,
    LIB.commonAudio.common_preview.text,
    'the announcement word for word from commonAudio.common_preview.text (the cue that is playing)',
  );
  assert.ok(html.includes('站立颈侧拉伸'), 'names the move that is about to start');
  // the countdown is ceil(remainingMs / 1000)
  const shown = (remainingMs) => markupEls(markup(preview(remainingMs)), 'vibefit-preview-countdown')[0].inner;
  assert.equal(shown(10_000), '10');
  assert.equal(shown(9000), '9');
  assert.equal(shown(7001), '8');
  assert.equal(shown(7000), '7');
  assert.equal(shown(1), '1');
  assert.equal(shown(0), '0', 'clamped at 0, never negative');
  assert.equal(markupEls(markup(preview(-300)), 'vibefit-preview-countdown')[0].inner, '0');
  // 「跳过」 — a button of its own, never the practice card's skip
  const skip = markupEls(html, 'vibefit-preview-skip')[0];
  assert.equal(skip.tag, 'button');
  assert.equal(skip.inner, '跳过');
  assert.equal(markupEls(html, 'vibefit-skip').length, 0, 'the onboarding skip button is not here');
  const calls = [];
  const wired = tree(preview(7000), {}, { onPreviewSkip: () => calls.push('skip') });
  nodesWithClass(wired, 'vibefit-preview-skip')[0].props.onClick();
  assert.deepEqual(calls, ['skip']);
  // nothing else competes for the pointer: a click anywhere is "no, thanks" already
  assert.equal(markupEls(html, 'vibefit-mute').length + markupEls(html, 'vibefit-close').length, 0, 'no speaker / close on the interruptible card');
  assert.equal(markupEls(html, 'vibefit-audio').length, 1, 'the one shared <audio> rides along here too: the announcement cue plays through it');
  assert.equal(markupEls(html, 'vibefit-media').length, 0, 'no media stage: the practice card is not up yet');
  // 260px (design §5), styled like the other cards
  const cardRule = selectorRules(STYLE_TEXT).find((rule) => rule.prelude === '.vibefit-overlay[data-view="preview"]');
  assert.ok(cardRule, 'the preview view has its own root rule');
  assert.match(cardRule.body, /width:\s*260px/);
  assert.match(cardRule.body, /border-radius:\s*24px/);
  // the card has no tier words, and neither has the move line
  assert.ok(!TIER_WORDS.test(html));
});

test('hub-lists-11-moves-in-tier-order-without-tier-words', () => {
  // the shipped library: 11 moves in data.tiers order (light first)
  assert.equal(TIER_ORDER_IDS.length, 11);
  const doneIds = ['walk_break', 'chin_tuck', 'breath_reset'];
  const html = markup(ui('hub', { completedByTier: tiers(['walk_break'], ['chin_tuck', 'breath_reset']) }));
  // head: the title template from policy.uiCopy (R18/M61: it counts completions), speaker + close
  assert.equal(markupEls(html, 'vibefit-hub-title')[0].inner, 'vibefit · 今日 3/9 次');
  assert.equal(markupEls(html, 'vibefit-hub-progress').length, 0, 'the count lives in the title, not twice');
  assert.equal((html.match(/class="vibefit-mute"/g) ?? []).length, 1, 'hub header carries the speaker button');
  assert.equal((html.match(/class="vibefit-close"/g) ?? []).length, 1, 'hub header carries the close button');
  assert.equal(markupEls(html, 'vibefit-hub-subtitle')[0].inner, '点选任意一节立即跟练 · 完整做完计入今日次数', 'subtitle while something is left');
  // a library without uiCopy falls back to the default title template
  const noCopy = markup(ui('hub', { data: { ...LIB, policy: { ...LIB.policy, uiCopy: undefined } } }));
  assert.equal(markupEls(noCopy, 'vibefit-hub-title')[0].inner, 'vibefit · 今日 0/9 次');

  // a day with 9 completions over 7 distinct moves: the title says 9/9, only 7 tiles carry a ✓ (M61)
  const spent = tiers(
    ['walk_break', 'gaze_blink', 'walk_break', 'gaze_blink'],
    ['chin_tuck', 'scapula_squeeze', 'breath_reset'],
    ['neck_side_stretch', 'side_stretch'],
  );
  const spentHtml = markup(ui('hub', { completedByTier: spent }));
  assert.equal(markupEls(spentHtml, 'vibefit-hub-title')[0].inner, 'vibefit · 今日 9/9 次');
  assert.equal(markupEls(spentHtml, 'vibefit-move-done').length, 7, '✓ per distinct move in the log');
  assert.equal(markupEls(spentHtml, 'vibefit-hub-subtitle')[0].inner, '今日的次数已全部完成 · 仍可点击任意动作自由加练', 'all-done subtitle');
  assert.equal(markupEls(spentHtml, 'vibefit-random')[0].attrs.disabled, '', 'random pick is disabled once the day is spent');
  assert.equal(markupEls(html, 'vibefit-random')[0].attrs.disabled, undefined, 'enabled while something is left');
  // the template is the library's: a {done} slot, filled with the completion count
  const custom = { ...LIB, policy: { ...LIB.policy, uiCopy: { ...LIB.policy.uiCopy, hubTitleTemplate: '今日 {done} 次 · vibefit' } } };
  assert.equal(markupEls(markup(ui('hub', { data: custom, completedByTier: spent })), 'vibefit-hub-title')[0].inner, '今日 9 次 · vibefit');

  // one flat grid in data.tiers order: every move as zhName + postureLabel, a ✓ once it is in today's log
  const moves = markupEls(html, 'vibefit-move');
  assert.equal(moves.length, 11, 'every move of the library');
  assert.deepEqual(moves.map((move) => move.attrs['data-vibefit-move']), TIER_ORDER_IDS, 'data.tiers order, light first');
  assert.deepEqual(
    moves.map((move) => move.attrs['data-done']),
    TIER_ORDER_IDS.map((id) => (doneIds.includes(id) ? 'true' : 'false')),
    'done follows completedByTier, whatever the tier',
  );
  assert.equal(markupEls(html, 'vibefit-move-done').length, 3, 'a ✓ per move in the log');
  assert.ok(moves[4].inner.includes('膈肌呼吸') && moves[4].inner.includes('坐姿'), 'move name + posture line (postureLabel)');
  assert.ok(moves[6].inner.includes('站立颈侧拉伸') && !moves[6].inner.includes('vibefit-move-done'), 'a move not done today carries no ✓');
  assert.equal(markupEls(html, 'vibefit-move-help').length, 11, 'a ? on every tile');
  assert.equal(markupEls(html, 'vibefit-move-detail').length, 0, 'nothing is explained until a ? is pressed');
  // nothing names a tier — not the words, not the ids, not a tier-encoding code or an evidence grade/label (AC-v2-6)
  assert.ok(!TIER_WORDS.test(html), 'no tier word anywhere in the hub');
  assert.ok(!/🌱|🪷|🔥/.test(html), 'no tier-encoding icon either');
  for (const ex of LIB.exercises) {
    for (const token of [ex.code, ex.skeleton, ex.tier, ex.evidence?.grade, ex.evidence?.label]) {
      if (typeof token !== 'string' || token === '') continue;
      assert.ok(!html.includes(`"${token}"`) && !html.includes(`>${token}<`), `"${token}" (${ex.id}) stays out of the hub markup`);
    }
  }
  assert.equal(markupEls(html, 'vibefit-domain-tag').length + markupEls(html, 'vibefit-domain').length, 0, 'no pain-domain pill or card in v2');
  assert.ok(html.includes('随机抽一节跟练') && html.includes('vibefit-hub-note'), 'footer note + random pick');
  // the clicks route to the handlers
  const calls = [];
  const wired = tree(ui('hub'), {}, { onStart: (id) => calls.push(id), onRandomStart: () => calls.push('random') });
  nodesWithClass(wired, 'vibefit-move-start')[6].props.onClick();
  nodesWithClass(wired, 'vibefit-random')[0].props.onClick();
  assert.deepEqual(calls, [TIER_ORDER_IDS[6], 'random']);
});

test('hub-help-shows-contraindication', () => {
  // a tile's ? opens a line under the tile: the contraindication (AC-v2-7) and
  // the evidence summary — never the evidence grade/label that encodes a tier
  const html = markup(ui('hub'), { hubHelp: 'palm_warm' });
  const details = markupEls(html, 'vibefit-move-detail');
  assert.equal(details.length, 1, 'one open help line');
  const palm = byId('palm_warm');
  assert.ok(details[0].inner.includes(palm.contraindication), 'the contraindication, word for word');
  assert.ok(details[0].inner.includes(palm.evidence.summary), 'the evidence summary');
  assert.ok(!details[0].inner.includes(palm.evidence.label), `not the label "${palm.evidence.label}"`);
  assert.equal(details[0].attrs['data-vibefit-detail'], 'palm_warm', 'keyed to its move');
  assert.ok(markupEls(html, 'vibefit-detail-contra-tag')[0].inner.includes('禁忌'), 'the contraindication is tagged 禁忌');
  assert.ok(markupEls(html, 'vibefit-detail-evidence-tag')[0].inner.includes('证据'), 'the evidence is tagged 证据');
  // it sits right after its own tile, inside the list
  const tileAt = html.indexOf('data-vibefit-move="palm_warm"');
  const detailAt = html.indexOf('vibefit-move-detail');
  const nextId = TIER_ORDER_IDS[TIER_ORDER_IDS.indexOf('palm_warm') + 1];
  const nextTileAt = html.indexOf(`data-vibefit-move="${nextId}"`);
  assert.ok(tileAt < detailAt && detailAt < nextTileAt, `between its tile and the next one (${nextId})`);
  // every move explains itself
  for (const ex of LIB.exercises) {
    const open = markupEls(markup(ui('hub'), { hubHelp: ex.id }), 'vibefit-move-detail')[0];
    assert.ok(open, `${ex.id} opens`);
    assert.ok(open.inner.includes(ex.contraindication), `${ex.id}: contraindication`);
    assert.ok(open.inner.includes(ex.evidence.summary), `${ex.id}: evidence summary`);
  }
  // the ? toggles it through the handler, with the move id
  const calls = [];
  const wired = tree(ui('hub'), { hubHelp: 'palm_warm' }, { onToggleHubHelp: (id) => calls.push(id) });
  const helps = nodesWithClass(wired, 'vibefit-move-help');
  const palmAt = TIER_ORDER_IDS.indexOf('palm_warm');
  assert.equal(helps.length, 11);
  assert.equal(helps[palmAt].props['data-open'], 'true', 'the pressed ? shows as open');
  assert.equal(helps[palmAt - 1].props['data-open'], 'false', 'the others stay closed');
  helps[palmAt].props.onClick();
  assert.deepEqual(calls, ['palm_warm']);
  // an unknown id opens nothing
  assert.equal(markupEls(markup(ui('hub'), { hubHelp: 'nope' }), 'vibefit-move-detail').length, 0);
});

test('hub-speaker-follows-is-muted', () => {
  // One source of truth for the speaker on every card that carries it:
  // record.isMuted → data-muted + the crossed-out glyph; unmuted → the arcs.
  const speaker = (state, view = {}) => markupEls(markup(state, view), 'vibefit-mute')[0];
  for (const state of [ui('hub'), ui('hub', { completedByTier: FULL }), practice('neck_side_stretch', 6), celebrating('walk_break')]) {
    const muted = speaker({ ...state, record: { ...state.record, isMuted: true } });
    assert.equal(muted.attrs['data-muted'], 'true', `${state.viewMode} muted`);
    assert.ok(!muted.inner.includes(VOLUME_2_ARCS), `${state.viewMode} muted: volume-x`);
    assert.equal(muted.attrs.title, '取消静音');
    const audible = speaker({ ...state, record: { ...state.record, isMuted: false } });
    assert.equal(audible.attrs['data-muted'], 'false', `${state.viewMode} unmuted`);
    assert.ok(audible.inner.includes(VOLUME_2_ARCS), `${state.viewMode} unmuted: volume-2`);
    assert.equal(audible.attrs.title, '静音');
  }
  // (the two T3 hub screenshots disagreed because one was shot with `muted=0`)
  assert.equal(speaker(ui('hub')).attrs['data-muted'], 'true', 'the shipped policy defaults to muted');
});

test('no-v1-copy-remains', () => {
  // The v1 vocabulary is gone from the shipped text sources …
  const sources = ['../client.js', '../locale/zh.json', '../locale/en.json', '../README.md', '../docs/DETAIL.md'];
  for (const file of sources) {
    const text = readFileSync(new URL(file, import.meta.url), 'utf8');
    for (const phrase of V1_COPY) assert.ok(!text.includes(phrase), `${file} carries no 「${phrase}」`);
    assert.ok(!/pain point/i.test(text), `${file} carries no v1 "pain point" wording`);
  }
  // … and from every surface, with everything open that can be open
  const surfaces = [
    ui('pill'),
    ui('pill', { completedByTier: FULL }),
    ui('hub'),
    ui('hub', { completedByTier: FULL, isMuted: false }),
    preview(7000),
    preview(3000, 'walk_break', { completedByTier: FULL }),
    practice('neck_side_stretch', 6),
    practice('neck_side_stretch', 35, { isMuted: false }),
    celebrating('neck_side_stretch', FULL),
  ];
  for (const state of surfaces) {
    const html = markup(state, { hubHelp: 'palm_warm', peekOpen: true, pillOpen: true });
    for (const phrase of V1_COPY) assert.ok(!html.includes(phrase), `${state.viewMode}: no 「${phrase}」`);
    assert.ok(!TIER_WORDS.test(html), `${state.viewMode}: no tier word`);
  }
});

test('gif-visual-flips-to-the-badged-side', () => {
  // M60: `side` names the stretched side and the picture shows it. A
  // third-party loop stretches one side of its figure only, so the canvas/img
  // is mirrored (scaleX(-1)) while the badge names the other side.
  const visual = (id, tSec) => markupEls(markup(practice(id, tSec)), 'vibefit-visual')[0];
  const badge = (id, tSec) => markupEls(markup(practice(id, tSec)), 'vibefit-rep-badge')[0].inner;
  const holds = (id) => byId(id).phases.filter((phase) => phase.kind === 'hold');
  const mid = (phase) => (phase.startSec + phase.endSec) / 2;

  // neck: the raw loop already shows the cue's motion (head to the figure's
  // right shoulder = the left neck stretched) → set 1 「左」 unflipped, set 2 flipped
  assert.equal(badge('neck_side_stretch', 35), '左 · 1/2');
  assert.equal(visual('neck_side_stretch', 35).attrs['data-mirrored'], 'false', 'set 1: the raw loop');
  assert.equal(badge('neck_side_stretch', 60), '右 · 2/2');
  assert.equal(visual('neck_side_stretch', 60).attrs['data-mirrored'], 'true', 'set 2: flipped to the other side');
  assert.ok(visual('neck_side_stretch', 60).attrs.class.split(/\s+/).includes('vibefit-media-mirrored'));
  assert.equal(visual('neck_side_stretch', 5).attrs['data-mirrored'], 'false', 'onboarding waits on the first set\'s picture');
  assert.equal(visual('neck_side_stretch', 47.5).attrs['data-mirrored'], 'false', 'the rest between sets still belongs to set 1');

  // side stretch / wrist stretch: the scripts name no side (一侧 / 对侧), the
  // data order is right → left, and both raw loops stretch the left side →
  // set 1 flipped, set 2 raw
  for (const id of ['side_stretch', 'wrist_flexor_stretch']) {
    assert.equal(badge(id, mid(holds(id)[0])), '右 · 1/2');
    assert.equal(visual(id, mid(holds(id)[0])).attrs['data-mirrored'], 'true', `${id} set 1 flipped`);
    assert.equal(badge(id, mid(holds(id)[1])), '左 · 2/2');
    assert.equal(visual(id, mid(holds(id)[1])).attrs['data-mirrored'], 'false', `${id} set 2 raw`);
  }
  // symmetric loops never flip; non-gif visuals carry no flag at all
  for (const id of ['upper_back_stretch', 'calf_raise']) {
    const midAll = (byId(id).timeline.practiceStartSec + byId(id).timeline.bellDoneAtSec) / 2;
    assert.equal(visual(id, 1).attrs['data-mirrored'], 'false', `${id} onboarding`);
    assert.equal(visual(id, midAll).attrs['data-mirrored'], 'false', `${id} practice`);
  }
  for (const id of ['chin_tuck', 'scapula_squeeze', 'walk_break', 'gaze_blink', 'breath_reset', 'palm_warm']) {
    assert.equal(visual(id, 30).attrs['data-mirrored'], undefined, `${id}: not a gif`);
  }
  // the flip is CSS on the canvas/img, never on the spinner or the hint text
  const css = STYLE_TEXT.replace(/\s+/g, ' ');
  assert.match(css, /\.vibefit-media-mirrored \.vibefit-canvas, \.vibefit-media-mirrored \.vibefit-gif \{ transform: scaleX\(-1\); \}/);
  assert.equal(/\.vibefit-media-mirrored\s*\{/.test(css), false, 'the wrapper itself is not flipped (its loading text would read backwards)');
  // the WebCodecs path stamps the same flag on its own wrapper
  const live = makeEnv({ fetchResponses: [gifResponse()] });
  const stamped = (id, tSec) => nodesWithClass(live.render(practice(id, tSec)), 'vibefit-visual')[0].props['data-mirrored'];
  assert.equal(stamped('side_stretch', 36), 'true', 'canvas stage, set 1');
  assert.equal(stamped('side_stretch', 64), 'false', 'canvas stage, set 2');
  assert.equal(nodesWithClass(live.render(practice('side_stretch', 36)), 'vibefit-canvas').length, 1, 'the canvas itself is mounted');
});

// ═════════════════════════════════════════════════════════════════════════
// practice card: phase label / set badge follow phases[]
// ═════════════════════════════════════════════════════════════════════════

test('phase-label-follows-phases', () => {
  const label = (id, tSec) => markupEls(markup(practice(id, tSec)), 'vibefit-phase-label')[0];
  const neck = byId('neck_side_stretch');
  const [move, hold, relax, rest] = neck.phases;
  // the stretch cycle: move → hold → relax → rest, switching exactly at startSec
  assert.equal(label('neck_side_stretch', 23).inner, '慢慢到位');
  assert.equal(label('neck_side_stretch', 23).attrs['data-kind'], 'move');
  assert.equal(label('neck_side_stretch', hold.startSec).inner, '定格保持', 'at startSec the new label is up');
  assert.equal(label('neck_side_stretch', hold.startSec - 0.001).inner, '慢慢到位', 'one tick before it is still the old one');
  assert.equal(label('neck_side_stretch', 35).attrs['data-kind'], 'hold');
  assert.equal(label('neck_side_stretch', relax.startSec + 0.5).inner, '慢慢回正');
  assert.equal(label('neck_side_stretch', rest.startSec + 0.5).inner, '休息');
  assert.equal(label('neck_side_stretch', 60).inner, '定格保持', 'second set holds too');
  // the whole vocabulary, read off the shipped phases
  assert.equal(label('chin_tuck', 30).inner, '收');
  assert.equal(label('chin_tuck', 28.1).inner, '放', 'isometric relax releases');
  assert.equal(label('calf_raise', 20.2).inner, '抬');
  assert.equal(label('calf_raise', 22.2).inner, '落');
  assert.equal(label('breath_reset', 23.8).inner, '吸');
  assert.equal(label('breath_reset', 28.8).inner, '呼');
  assert.equal(label('walk_break', 30).inner, '走动');
  assert.equal(label('gaze_blink', 30).inner, '远眺眨眼');
  assert.equal(label('palm_warm', 20).inner, '搓手');
  assert.equal(label('palm_warm', 40).inner, '温敷');
  // done: the practice is over
  const done = label('neck_side_stretch', 78);
  assert.equal(done.inner, '完成');
  assert.equal(done.attrs['data-kind'], 'done');
  assert.equal(markupEls(markup(celebrating('neck_side_stretch')), 'vibefit-phase-label')[0].inner, '完成');
  // no English ever reaches the label (the whole library, every phase)
  for (const ex of LIB.exercises) {
    for (const phase of ex.phases) {
      const el = label(ex.id, (phase.startSec + phase.endSec) / 2);
      assert.ok(!/[A-Za-z]/.test(el.inner), `${ex.id} ${phase.kind} → "${el.inner}"`);
    }
  }
});

test('set-badge-shows-side-and-set-then-reps-and-cycles', () => {
  const badge = (id, tSec) => markupEls(markup(practice(id, tSec)), 'vibefit-rep-badge')[0].inner;
  // M60: `side` is the STRETCHED side — the neck script pulls the head to the
  // right shoulder first (「带向右肩，感到左侧脖子拉长」), so set 1 is 左.
  assert.equal(badge('neck_side_stretch', 23), '左 · 1/2');
  assert.equal(badge('neck_side_stretch', 60), '右 · 2/2');
  assert.equal(badge('upper_back_stretch', 50), '第 2 / 3 组', 'sets without a side');
  assert.equal(badge('chin_tuck', 30), '第 2 / 10 次');
  assert.equal(badge('calf_raise', 24.2), '第 2 / 15 次');
  assert.equal(badge('breath_reset', 28), '第 1 / 6 轮');
  assert.equal(badge('walk_break', 30), '沉浸放松中', 'single continuous phase');
  assert.equal(badge('gaze_blink', 30), '沉浸放松中');
});

test('practice-card-head-shows-title-posture-mute-close', () => {
  for (const tSec of [0, 35]) {
    const html = markup(practice('neck_side_stretch', tSec, { isMuted: true }));
    assert.ok(html.includes('站立颈侧拉伸'), 'exercise title');
    assert.equal(markupEls(html, 'vibefit-posture-badge')[0].inner, '站立', 'posture badge shows postureLabel');
    assert.equal(markupEls(html, 'vibefit-domain-tag').length, 0, 'no pain-domain pill in v2');
    const mute = markupEls(html, 'vibefit-mute');
    assert.equal(mute.length, 1, 'the speaker lives in the card head');
    assert.equal(mute[0].attrs['data-muted'], 'true');
    assert.equal(mute[0].attrs.title, '取消静音');
    assert.equal(markupEls(html, 'vibefit-close').length, 1, 'the close lives in the card head');
    const hud = markupEls(html, 'vibefit-practice')[0];
    if (hud) assert.ok(!hud.inner.includes('vibefit-mute') && !hud.inner.includes('vibefit-close'), 'no speaker/close inside the HUD row');
  }
  const unmuted = markup(practice('neck_side_stretch', 0, { isMuted: false }));
  assert.equal(markupEls(unmuted, 'vibefit-mute')[0].attrs['data-muted'], 'false');
  assert.equal(markupEls(unmuted, 'vibefit-mute')[0].attrs.title, '静音');
  // order: head → media → HUD
  const html = markup(practice('neck_side_stretch', 35));
  assert.ok(html.indexOf('vibefit-card-head') < html.indexOf('class="vibefit-media"'));
  assert.ok(html.indexOf('class="vibefit-media"') < html.indexOf('class="vibefit-practice"'));
  assert.equal(markupEls(html, 'vibefit-card-head-text')[0].inner, '<h3 class="vibefit-exercise-title" title="站立颈侧拉伸">站立颈侧拉伸</h3><span class="vibefit-posture-badge">站立</span>');
});

// ═════════════════════════════════════════════════════════════════════════
// onboarding: intro cards switch at cardSwitchAtSec, contraindication
// ═════════════════════════════════════════════════════════════════════════

// ═════════════════════════════════════════════════════════════════════════
// single-stage practice card: media at practice size from t=0, one fixed
// info strip that swaps teaching ↔ doing content in place
// ═════════════════════════════════════════════════════════════════════════

test('single-stage-card-has-the-same-layout-across-the-boundary', () => {
  const neck = byId('neck_side_stretch');
  const boundary = neck.timeline.practiceStartSec;
  const before = markup(practice('neck_side_stretch', boundary - 0.5));
  const after = markup(practice('neck_side_stretch', boundary + 0.5));

  // exactly one media stage in both, with the same class modifier / no
  // inline size: the boundary only changes the strip's contents.
  for (const [label, html] of [
    ['teaching', before],
    ['doing', after],
  ]) {
    const media = markupEls(html, 'vibefit-media');
    assert.equal(media.length, 1, `${label}: exactly one media stage`);
    assert.equal(media[0].attrs.class, 'vibefit-media', `${label}: no onboarding modifier`);
    assert.equal(media[0].attrs.style, undefined, `${label}: no inline height`);
    assert.equal(media[0].attrs['data-phase'], 'practice', `${label}: the practice stage from the first frame`);
  }
  assert.deepEqual(
    markupEls(before, 'vibefit-media')[0].attrs,
    markupEls(after, 'vibefit-media')[0].attrs,
    'the media stage attributes are identical across the boundary',
  );

  // the overlay root is the same box on both sides
  const rootBefore = markupEls(before, 'vibefit-overlay')[0];
  const rootAfter = markupEls(after, 'vibefit-overlay')[0];
  assert.equal(rootBefore.attrs.class, rootAfter.attrs.class, 'the overlay classes are identical');
  assert.equal(rootBefore.attrs['data-view'], 'practice');
  assert.equal(rootAfter.attrs['data-view'], 'practice');

  // one info strip, same class box in both modes — only data-mode differs
  const stripBefore = markupEls(before, 'vibefit-info-strip');
  const stripAfter = markupEls(after, 'vibefit-info-strip');
  assert.equal(stripBefore.length, 1, 'teaching: exactly one info strip');
  assert.equal(stripAfter.length, 1, 'doing: exactly one info strip');
  assert.equal(stripBefore[0].attrs.class, stripAfter[0].attrs.class, 'the strip box is the same element/class');
  assert.equal(stripBefore[0].attrs['data-mode'], 'teaching');
  assert.equal(stripAfter[0].attrs['data-mode'], 'doing');

  // card order: head → media → info strip → progress, in both modes
  for (const [label, html] of [
    ['teaching', before],
    ['doing', after],
  ]) {
    const at = (name) => html.indexOf(`class="vibefit-${name}`);
    assert.ok(at('card-head') >= 0, `${label}: card head`);
    assert.ok(at('card-head') < at('media'), `${label}: media after the head`);
    assert.ok(at('media') < at('info-strip'), `${label}: info strip after the media`);
    assert.ok(at('info-strip') < at('progress'), `${label}: progress after the strip`);
  }

  // outer size: the CSS gives every row a fixed height, so swapping the strip
  // contents cannot change the card height. The media never animates at the
  // old boundary and the strip is one 92px border-box.
  const rules = selectorRules(STYLE_TEXT);
  const mediaRule = rules.find((rule) => rule.prelude === '.vibefit-media');
  assert.match(mediaRule.body, /height:\s*256px/, 'one fixed practice media height');
  assert.equal(
    rules.some((rule) => /\.vibefit-media\[data-phase/.test(rule.prelude)),
    false,
    'no per-stage media height modifier',
  );
  assert.equal(
    rules.some((rule) => /\.vibefit-media(?:\[[^\]]*\])?\s*$/.test(rule.prelude.trim()) && /transition:\s*height/.test(rule.body)),
    false,
    'the media height never transitions (nothing jumps at practiceStartSec)',
  );
  const stripRule = rules.find((rule) => rule.prelude === '.vibefit-info-strip');
  assert.ok(stripRule, 'the info strip has its own rule');
  assert.match(stripRule.body, /height:\s*92px/, 'one fixed ~92px strip');
  assert.match(stripRule.body, /box-sizing:\s*border-box/, 'border-box keeps the outer 92px');
});

test('teaching-strip-shows-cue-steps-and-skip', () => {
  const neck = byId('neck_side_stretch');
  const t = neck.introCues[0].cardSwitchAtSec + 1; // inside cue 1
  const html = markup(practice('neck_side_stretch', t));

  const strip = markupEls(html, 'vibefit-info-strip');
  assert.equal(strip.length, 1);
  assert.equal(strip[0].attrs['data-mode'], 'teaching');
  assert.ok(markupEls(html, 'vibefit-teach').length === 1, 'teaching contents in the strip');

  // the current intro cue: tag line, headline, still-running detail
  assert.equal(markupEls(html, 'vibefit-step-tag')[0].inner, '第 1 / 3 步');
  const cue = neck.introCues[0];
  const headline = markupEls(html, 'vibefit-step-text')[0].inner;
  const detail = markupEls(html, 'vibefit-step-detail')[0]?.inner ?? '';
  assert.equal(detail ? `${headline}，${detail}` : headline, cue.text, 'headline + detail is exactly the cue sentence');

  // one thin bar per cue, filled from its own cardSwitchAtSec window
  const bars = markupEls(html, 'vibefit-step');
  assert.equal(bars.length, neck.introCues.length, 'one step bar per intro cue');
  assert.deepEqual(bars.map((bar) => bar.attrs['data-active']), ['true', 'false', 'false']);
  const window = neck.introCues[1].cardSwitchAtSec - neck.introCues[0].cardSwitchAtSec;
  const expected = (((t - neck.introCues[0].cardSwitchAtSec) / window) * 100).toFixed(1);
  assert.match(bars[0].inner, new RegExp(`width:${expected.replace('.', '\\.')}%`), 'the active bar is coloured by its window');
  assert.match(bars[1].inner, /width:0\.0%/);
  assert.match(bars[2].inner, /width:0\.0%/);

  // compact skip text button inside the strip; it routes to onSkip
  const skip = markupEls(html, 'vibefit-skip');
  assert.equal(skip.length, 1);
  assert.equal(skip[0].tag, 'button');
  assert.equal(skip[0].inner, '跳过要点');
  let skipped = 0;
  const wired = tree(practice('neck_side_stretch', t), {}, { onSkip: () => (skipped += 1) });
  nodesWithClass(wired, 'vibefit-skip')[0].props.onClick();
  assert.equal(skipped, 1);

  // the contraindication stays visible, one small line, inside the strip
  const contra = markupEls(html, 'vibefit-contraindication');
  assert.equal(contra.length, 1);
  assert.equal(stripTags(contra[0].inner), `禁忌${neck.contraindication}`);
  assert.ok(strip[0].inner.includes('vibefit-contraindication'), 'inside the teaching strip');

  // the exercise animation keeps playing behind the text
  assert.equal(markupEls(html, 'vibefit-media').length, 1, 'the media is still full-size and mounted');
  assert.equal(markupEls(html, 'vibefit-gif').length, 1, 'the GIF visual is still there while teaching');
});

test('doing-strip-shows-countdown-and-phase', () => {
  const neck = byId('neck_side_stretch');
  const html = markup(practice('neck_side_stretch', 35)); // hold, set 1

  const strip = markupEls(html, 'vibefit-info-strip');
  assert.equal(strip.length, 1);
  assert.equal(strip[0].attrs['data-mode'], 'doing');
  assert.equal(markupEls(html, 'vibefit-teach').length, 0, 'no teaching contents');

  // big tabular countdown + phase pill + set/rep badge
  assert.equal(markupEls(html, 'vibefit-countdown')[0].inner, '43', 'ceil(77.29 − 35)');
  assert.equal(markupEls(html, 'vibefit-countdown-unit')[0].inner, 's');
  assert.equal(markupEls(html, 'vibefit-phase-label')[0].inner, '定格保持');
  assert.equal(markupEls(html, 'vibefit-phase-label')[0].attrs['data-kind'], 'hold');
  assert.equal(markupEls(html, 'vibefit-rep-badge')[0].inner, '左 · 1/2');

  // the ? peek stays available in the doing phase
  const help = markupEls(html, 'vibefit-help');
  assert.equal(help.length, 1);
  assert.equal(help[0].attrs.title, '查看动作要点');
  assert.equal(help[0].attrs['data-open'], 'false');

  // the progress bar still spans the practice window, below the strip
  assert.match(markupEls(html, 'vibefit-progress-fill')[0].attrs.style, /width:23\.8%/);
});

test('intro-card-switches-at-card-switch-at', () => {
  const neck = byId('neck_side_stretch');
  const [c1, c2, c3] = neck.introCues;
  // The strip renders one cue as headline + detail (split at its first
  // comma); together they are exactly the cue sentence.
  const cardText = (tSec) => {
    const html = markup(practice('neck_side_stretch', tSec));
    const headline = stripTags(markupEls(html, 'vibefit-step-text')[0].inner);
    const detail = markupEls(html, 'vibefit-step-detail')[0];
    return detail ? `${headline}，${stripTags(detail.inner)}` : headline;
  };
  assert.equal(cardText(0), c1.text, 'the first card is up from t=0');
  assert.equal(cardText(c2.cardSwitchAtSec - 0.001), c1.text, 'one tick before the switch point');
  assert.equal(cardText(c2.cardSwitchAtSec), c2.text, 'exactly at cardSwitchAtSec the new card is up');
  assert.equal(cardText(c3.cardSwitchAtSec), c3.text);
  assert.equal(cardText(neck.timeline.practiceStartSec - 0.01), c3.text, 'the last card until the practice begins');

  // step bars: one per cue, the active one fills across its window
  const bars = (tSec) => markupEls(markup(practice('neck_side_stretch', tSec)), 'vibefit-step');
  assert.deepEqual(bars(0).map((bar) => bar.attrs['data-active']), ['true', 'false', 'false']);
  assert.deepEqual(bars(c2.cardSwitchAtSec).map((bar) => bar.attrs['data-active']), ['false', 'true', 'false']);
  assert.deepEqual(bars(c3.cardSwitchAtSec).map((bar) => bar.attrs['data-active']), ['false', 'false', 'true']);
  const fills = (tSec) => bars(tSec).map((bar) => /width:([^;"]+)/.exec(bar.inner)[1]);
  assert.deepEqual(fills(0), ['0.0%', '0.0%', '0.0%']);
  assert.deepEqual(fills(c2.cardSwitchAtSec / 2), ['50.0%', '0.0%', '0.0%'], 'card 1 fills across [0, cardSwitchAtSec of card 2)');
  assert.deepEqual(fills(c2.cardSwitchAtSec), ['100.0%', '0.0%', '0.0%']);
  assert.deepEqual(fills((c2.cardSwitchAtSec + c3.cardSwitchAtSec) / 2), ['100.0%', '50.0%', '0.0%']);
  assert.deepEqual(fills(neck.timeline.practiceStartSec - 0.001).slice(0, 2), ['100.0%', '100.0%']);
  const lastWindow = neck.timeline.practiceStartSec - c3.cardSwitchAtSec;
  assert.equal(fills(c3.cardSwitchAtSec + lastWindow / 2)[2], '50.0%', 'card 3 fills up to practiceStartSec');
  assert.equal(fills(neck.timeline.practiceStartSec - 0.001)[2], '100.0%');
  // the tag counts the cards (the old three-line step labels are gone)
  assert.equal(markupEls(markup(practice('neck_side_stretch', c2.cardSwitchAtSec)), 'vibefit-step-tag')[0].inner, '第 2 / 3 步');
  assert.equal(markupEls(markup(practice('walk_break', 7)), 'vibefit-step-tag')[0].inner, '第 2 / 2 步');
  // two cards only → two bars
  assert.equal(markupEls(markup(practice('walk_break', 3)), 'vibefit-step').length, 2);
  // the practice begins → the same card swaps the strip to the doing contents
  const live = markup(practice('neck_side_stretch', neck.timeline.practiceStartSec));
  assert.equal(markupEls(live, 'vibefit-teach').length, 0, 'no teaching contents once practicing');
  assert.equal(markupEls(live, 'vibefit-info-strip')[0].attrs['data-mode'], 'doing', 'the one strip switches mode');
  assert.ok(!live.includes('跳过要点'));
  assert.ok(!live.includes(c3.text), 'intro text is gone once practicing');
  // the media stage is the SAME practice-size window on both sides
  const teachingMedia = markupEls(markup(practice('neck_side_stretch', 3)), 'vibefit-media')[0];
  const liveMedia = markupEls(live, 'vibefit-media')[0];
  assert.equal(teachingMedia.attrs['data-phase'], 'practice', 'full-size stage from t=0');
  assert.equal(liveMedia.attrs['data-phase'], 'practice', 'and it never switches');
  assert.equal(teachingMedia.attrs.class, liveMedia.attrs.class, 'no onboarding modifier');
  // the skip button routes to the handler
  let skipped = 0;
  const wired = tree(practice('neck_side_stretch', 3), {}, { onSkip: () => (skipped += 1) });
  assert.equal(skipped, 0, 'rendering skips nothing');
  nodesWithClass(wired, 'vibefit-skip')[0].props.onClick();
  assert.equal(skipped, 1);
  assert.equal(markupEls(markup(practice('neck_side_stretch', 3)), 'vibefit-skip')[0].inner, '跳过要点');
});

test('contraindication-shown-in-onboarding-and-peek', () => {
  const palm = byId('palm_warm');
  // teaching strip: small print at the bottom of the one info strip
  const html = markup(practice('palm_warm', 5));
  const contra = markupEls(html, 'vibefit-contraindication');
  assert.equal(contra.length, 1, 'one contraindication line in the teaching strip');
  assert.equal(stripTags(contra[0].inner), `禁忌${palm.contraindication}`);
  assert.ok(html.indexOf('vibefit-step-card') < html.indexOf('vibefit-contraindication'), 'below the cue card');
  assert.ok(markupEls(html, 'vibefit-info-strip')[0].inner.includes('vibefit-contraindication'), 'inside the info strip');
  assert.equal(markupEls(html, 'vibefit-contraindication-tag')[0].inner, '禁忌');
  // the ? peek lists it too
  const peek = markup(practice('palm_warm', 30), { peekOpen: true });
  const peekContra = markupEls(peek, 'vibefit-peek-contra');
  assert.equal(peekContra.length, 1);
  assert.equal(stripTags(peekContra[0].inner), `禁忌${palm.contraindication}`);
  assert.ok(markupEls(peek, 'vibefit-peek')[0].inner.includes('vibefit-peek-contra'), 'inside the popover');
  // every exercise carries one, and it is on every teaching card
  for (const ex of LIB.exercises) {
    assert.equal(stripTags(markupEls(markup(practice(ex.id, 1)), 'vibefit-contraindication')[0].inner), `禁忌${ex.contraindication}`, ex.id);
  }
});

test('peek-popover-lists-the-cue-cards-when-open', () => {
  const neck = byId('neck_side_stretch');
  const html = markup(practice('neck_side_stretch', 35), { peekOpen: true });
  assert.deepEqual(markupEls(html, 'vibefit-peek-tag').map((el) => el.inner), ['1 / 3', '2 / 3', '3 / 3']);
  assert.deepEqual(markupEls(html, 'vibefit-peek-item').map((el) => stripTags(el.inner)), neck.introCues.map((cue) => cue.text));
  assert.equal(markupEls(html, 'vibefit-peek-title')[0].inner, '动作要点速览');
  assert.equal(markupEls(html, 'vibefit-peek-detail').length, 0, 'cards are one sentence each; nothing more to expand');
  assert.equal(markupEls(html, 'vibefit-help')[0].attrs['data-open'], 'true');
  assert.ok(html.indexOf('class="vibefit-media"') < html.indexOf('class="vibefit-peek"'), 'popover sits inside the media area');
  assert.equal(markupEls(markup(practice('neck_side_stretch', 35)), 'vibefit-peek').length, 0, 'closed by default');
  assert.equal(markupEls(markup(practice('neck_side_stretch', 35)), 'vibefit-help')[0].attrs['data-open'], 'false');
  assert.equal(markupEls(markup(practice('neck_side_stretch', 3), { peekOpen: true }), 'vibefit-peek').length, 0, 'never during onboarding');
  // close link and ? button both toggle
  const calls = [];
  const wired = tree(practice('neck_side_stretch', 35), { peekOpen: true }, { onTogglePeek: () => calls.push('toggle') });
  nodesWithClass(wired, 'vibefit-peek-close')[0].props.onClick();
  nodesWithClass(wired, 'vibefit-help')[0].props.onClick();
  assert.deepEqual(calls, ['toggle', 'toggle']);
});

// ═════════════════════════════════════════════════════════════════════════
// HUD: countdown, progress bar, done card
// ═════════════════════════════════════════════════════════════════════════

test('practice-hud-has-countdown-and-progress-bar', () => {
  const neck = byId('neck_side_stretch');
  const html = (tSec) => markup(practice('neck_side_stretch', tSec));
  assert.equal(markupEls(html(35), 'vibefit-countdown')[0].inner, '43', 'ceil(77.29 − 35)');
  assert.equal(markupEls(html(35), 'vibefit-countdown-unit')[0].inner, 's');
  const progress = (tSec) => markupEls(html(tSec), 'vibefit-progress-fill')[0].attrs.style;
  assert.match(progress(35), /width:23\.8%/, '(35 − 21.79) / (77.29 − 21.79)');
  assert.match(progress(neck.timeline.practiceStartSec), /width:0\.0%/);
  assert.match(progress(80), /width:100\.0%/, 'clamped full past the end');
  assert.equal(markupEls(html(80), 'vibefit-countdown')[0].inner, '00', 'floored at 00');
  assert.equal(markupEls(html(35), 'vibefit-help').length, 1, 'peek button');
  assert.equal(markupEls(html(35), 'vibefit-help')[0].attrs.title, '查看动作要点');
  assert.equal(markupEls(html(35), 'vibefit-onboarding').length, 0, 'no onboarding panel while practicing');
  assert.ok(!html(35).includes('跳过要点'));
});

test('celebrating-overlays-the-media-with-check-and-progress', () => {
  const html = markup(celebrating('neck_side_stretch', tiers(['walk_break'])));
  assert.equal(markupEls(html, 'vibefit-overlay')[0].attrs['data-view'], 'celebrating');
  const media = markupEls(html, 'vibefit-media')[0];
  assert.equal(media.attrs['data-phase'], 'practice', 'keeps the tall practice stage');
  assert.ok(media.inner.includes('vibefit-celebrating'), 'completion overlay covers the media area, not the whole card');
  assert.equal(markupEls(html, 'vibefit-celebrate-icon').length, 1, 'teal check disc');
  assert.equal(markupEls(html, 'vibefit-celebrate-text')[0].inner, '「站立颈侧拉伸」今日放松已完成', 'names the exercise (v2 has no pain domain)');
  assert.equal(markupEls(html, 'vibefit-celebrate-sub')[0].inner, '今日 1 / 9 次 · 即将自动关闭', 'counts completions (R18/M61)');
  assert.ok(html.includes('站立颈侧拉伸'), 'card head still shows the finished exercise');
  assert.equal(markupEls(html, 'vibefit-countdown')[0].inner, '00');
  assert.match(markupEls(html, 'vibefit-progress-fill')[0].attrs.style, /width:100\.0%/);
  assert.equal(markupEls(html, 'vibefit-help')[0].attrs['data-open'], 'false', 'the ? button stays, popover closed');
  assert.equal(markupEls(html, 'vibefit-peek').length, 0, 'no popover on the done card');
  assert.equal(markupEls(markup(celebrating('neck_side_stretch', FULL)), 'vibefit-celebrate-sub')[0].inner, '今日 9 / 9 次 · 当天后续不再自动弹窗');
});

test('practice-with-an-unknown-exercise-renders-an-empty-overlay', () => {
  // The reducer never starts an unknown id; should it ever happen the
  // overlay must not throw — it simply has no card to show.
  const html = markup(ui('practice', { session: { id: 'missing', elapsedMs: 1000 } }));
  assert.ok(html.startsWith('<div class="vibefit-overlay"'), 'the overlay root still renders');
  assert.equal(markupEls(html, 'vibefit-media').length, 0, 'no card for an unknown exercise');
});

// ═════════════════════════════════════════════════════════════════════════
// GIF frame locker: WebCodecs path → <canvas>; no decoder → <img>
// ═════════════════════════════════════════════════════════════════════════

test('gif-visual-mounts-canvas-when-decoder-available', async () => {
  const env = makeEnv({ fetchResponses: [gifResponse()] });
  const state = practice('neck_side_stretch', 35); // hold (25.24 → 45.24)
  const clock = (tSec) => ({ onReadClock: () => tSec * 1000 });
  let tree_ = env.render(state, {}, clock(35));
  // the canvas is mounted at once (it receives the frames once decoded)
  let canvas = env.nodeByClass('vibefit-canvas');
  assert.ok(canvas, 'a <canvas> is mounted when ImageDecoder exists');
  assert.equal(env.nodes.some((node) => node.tagName === 'IMG'), false, 'no <img> on the WebCodecs path');
  assert.equal(textOfClass(tree_, 'vibefit-media-hint'), '正在加载动作示范...', 'loading hint while decoding');
  assert.deepEqual(
    nodesWithClass(tree_, 'vibefit-visual').map((node) => [node.props['data-visual'], node.props['data-mode'], node.props['data-visual-state']]),
    [['gif', 'canvas', 'loading']],
  );
  assert.equal(canvas.attrs['data-pending'], 'true', 'hidden until the frames are in');
  env.stepFrames(2);
  assert.equal(canvas.ctx.draws.length, 0, 'nothing to draw before the decode');

  // fetch → decode every frame → plan
  assert.deepEqual(env.log.fetches, ['vibefit-assets/gif/shoulder_1.gif'], 'same-origin route keyed by the visual.gif basename (R15)');
  await env.settle();
  assert.deepEqual(env.log.decoderInit, { type: 'image/gif', bytes: GIF_BYTES.byteLength }, 'ImageDecoder({data, type: image/gif})');
  assert.deepEqual(env.log.decodes, Array.from({ length: FRAME_COUNT }, (_, i) => i), 'every frame decoded once, in order');
  assert.equal(env.log.closes.length, FRAME_COUNT, 'every VideoFrame closed right after its bitmap was made');
  assert.equal(env.log.bitmapCloses.length, 0, 'bitmaps are kept for the canvas');
  assert.equal(env.runtime.dirty, true, 'the decode result is state');

  tree_ = env.render(state, {}, clock(35));
  canvas = env.nodeByClass('vibefit-canvas');
  const visual = nodesWithClass(tree_, 'vibefit-visual')[0];
  assert.equal(visual.props['data-visual-state'], 'ready');
  assert.equal(nodesWithClass(tree_, 'vibefit-spinner').length, 0, 'spinner gone');
  assert.equal(canvas.attrs['data-pending'], 'false');
  assert.equal(nodesWithClass(tree_, 'vibefit-canvas')[0].props.width, undefined, 'canvas width attr is not managed through React'); // sized imperatively, see below
  assert.equal(nodesWithClass(tree_, 'vibefit-audio').length, 1, 'the hidden <audio> still rides along');

  // the rAF loop draws the frame the phase picks: hold locks the peak (frame 15)
  env.stepFrames(1);
  assert.equal(canvas.ctx.draws.length, 1, 'one draw on the first frame');
  assert.equal(canvas.ctx.draws[0].index, 15, 'hold → the peak pose frame (static run nearest the 0.5 hint)');
  assert.equal(canvas.width, 32, 'canvas sized to the decoded frames');
  assert.equal(canvas.height, 32);
  env.stepFrames(5);
  assert.equal(canvas.ctx.draws.length, 1, 'hold never redraws: the picture is locked');
  // move mid-phase: a frame on the way up (clock-driven, not the prop)
  env.render(state, {}, clock(22.9));
  env.stepFrames(1);
  assert.equal(canvas.ctx.draws.length, 2);
  const moving = canvas.ctx.draws[1].index;
  assert.ok(moving > 0 && moving < 15, `move mid-phase shows an in-between frame (${moving})`);
  // later in move: still travelling, but closer to the peak. (24.5, not the
  // half-way frame: with ease-in-out sine the mid-phase frame is 7, the same
  // frame relax returns to, and the loop correctly does not redraw it.)
  env.render(state, {}, clock(24.5));
  env.stepFrames(1);
  assert.ok(canvas.ctx.draws[2].index > moving && canvas.ctx.draws[2].index < 15, 'later in move → closer to the peak');
  // relax → back down; rest → the opening frame
  env.render(state, {}, clock(46.34));
  env.stepFrames(1);
  assert.equal(canvas.ctx.draws[3].index, 7, 'relax midpoint (ease-in-out sine)');
  env.render(state, {}, clock(48));
  env.stepFrames(1);
  assert.equal(canvas.ctx.draws[4].index, 0, 'rest keeps the opening frame');
  // sub-tick resolution: the audio clock moves the picture between 250ms
  // ticks. Sample near the middle of 慢慢到位, where the gradual sine is
  // actually moving (50ms at the start of a 3.45s phase is under a frame).
  env.render(state, {}, clock(23.47));
  env.stepFrames(1);
  const before = canvas.ctx.draws.length;
  env.render(state, {}, clock(23.47 + 0.05));
  env.stepFrames(1);
  assert.equal(canvas.ctx.draws.length, before + 1, '50ms of clock advanced the frame');
  // no clock (the preview shell): the render-time tSec is used
  env.render(state, {});
  env.stepFrames(1);
  assert.equal(canvas.ctx.draws[canvas.ctx.draws.length - 1].index, 15, 'prop t=35 → hold');
  // unmount closes the bitmaps and stops the loop
  env.runtime.unmount();
  assert.equal(env.log.bitmapCloses.length, FRAME_COUNT, 'every bitmap released on unmount');
  assert.ok(env.log.rafCancelled.length >= 1, 'the rAF loop is cancelled');
});

test('gif-decoder-without-track-count-decodes-until-the-end', async () => {
  // Chrome may report frameCount 0 before the metadata lands: the loop
  // then stops at the decoder's out-of-range rejection, keeping every frame.
  const noCount = class {
    constructor(init, log) {
      this.inner = new FakeImageDecoder({ ...init, frameCount: FRAME_COUNT }, log);
      log.decoderInit = { type: init.type, bytes: init.data.byteLength };
    }
    get tracks() {
      return { selectedTrack: { frameCount: 0 } };
    }
    decode(options) {
      return this.inner.decode(options);
    }
  };
  const env = makeEnv({ decoder: noCount, fetchResponses: [gifResponse()] });
  env.render(practice('neck_side_stretch', 35));
  await env.settle();
  assert.deepEqual(env.log.decodes, [...Array.from({ length: FRAME_COUNT }, (_, i) => i), FRAME_COUNT], 'one probe past the last frame ends the loop');
  env.render(practice('neck_side_stretch', 35));
  env.stepFrames(1);
  assert.equal(env.nodeByClass('vibefit-canvas').ctx.draws[0].index, 15, 'the same plan as with a known count');
  env.runtime.unmount();
});

test('gif-decoder-is-closed-on-success-cancel-and-failure', async () => {
    // success: the handle is closed once the frames are in
  let env = makeEnv({ decoder: CountingDecoder, fetchResponses: [gifResponse()] });
  let tree_ = await afterSettle(env, practice('neck_side_stretch', 35));
  assert.equal(env.log.decoders.length, 1, 'one decoder per exercise');
  assert.equal(env.log.decoders[0].closes, 1, 'the decoder is closed exactly once after the frames are in');
  assert.equal(nodesWithClass(tree_, 'vibefit-visual')[0].props['data-visual-state'], 'ready');
  // failure on the very first frame
  env = makeEnv({
    decoder: class extends CountingDecoder {
      async decode() {
        throw new Error('decoder is broken');
      }
    },
    fetchResponses: [gifResponse()],
  });
  tree_ = await afterSettle(env, practice('neck_side_stretch', 35));
  assert.equal(env.log.decoders[0].closes, 1, 'a decoder that fails on the first frame is closed too');
  expectImgStage(tree_, '站立颈侧拉伸', 43);
  // cancelled: the component unmounts while a frame is still in flight
  let release = () => {};
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  env = makeEnv({
    decoder: class extends CountingDecoder {
      async decode(options) {
        const result = await super.decode(options);
        if (options.frameIndex === 1) await gate; // frame 1 hangs until the test lets it go
        return result;
      }
    },
    fetchResponses: [gifResponse()],
  });
  env.render(practice('neck_side_stretch', 35));
  await env.settle(); // frame 0 is in, frame 1 is waiting on the gate
  assert.equal(env.log.decoders[0].closes, 0, 'still decoding: the handle stays open');
  assert.equal(env.log.bitmapCloses.length, 0);
  env.runtime.unmount(); // cancelled
  assert.equal(env.log.bitmapCloses.length, 1, 'the frame decoded so far is released by the cleanup');
  assert.equal(env.log.decoders[0].closes, 0, 'the decoder outlives the cleanup only until its pending frame settles');
  release();
  await env.settle(); // frame 1 lands → the loop sees the cancel → the finally closes the decoder
  assert.equal(env.log.decoders[0].closes, 1, 'a cancelled run closes the decoder exactly once');
  assert.equal(env.log.bitmapCloses.length, 2, 'and the frame that landed after the unmount is released too');
  assert.deepEqual(env.log.decodes, [0, 1], 'no further frame is requested once cancelled');
});

test('visual-resets-when-exercise-changes', async () => {
  // The overlay keeps ONE media element (key 'media'), so React reuses the
  // GifCanvasVisual instance when the exercise changes (e.g. celebrating →
  // start). The two GIFs decode to different frame sizes, so the canvas
  // itself tells which pack is on screen.
  const GIF_B = new Uint8Array([71, 73, 70, 89, 97, 1, 2, 3, 4]); // a different byte length tells the double which exercise it is
  class SizedDecoder extends CountingDecoder {
    constructor(init, log) {
      super(init, log);
      this.size = init.data.byteLength === GIF_BYTES.byteLength ? 32 : 48;
    }
    async decode(options) {
      const { image } = await super.decode(options);
      image.displayWidth = this.size;
      image.displayHeight = this.size;
      return { image };
    }
  }
  const env = makeEnv({
    decoder: SizedDecoder,
    fetchImpl: async (url) => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => (url.endsWith('shoulder_1.gif') ? GIF_BYTES : GIF_B).buffer.slice(0),
    }),
  });
  const clock = (tSec) => ({ onReadClock: () => tSec * 1000 });
  env.render(practice('neck_side_stretch', 35), {}, clock(35));
  await env.settle();
  env.render(practice('neck_side_stretch', 35), {}, clock(35));
  env.stepFrames(1);
  let canvas = env.nodeByClass('vibefit-canvas');
  assert.equal(canvas.width, 32, 'A: the canvas is sized to its frames');
  assert.deepEqual(
    canvas.ctx.draws.map((bitmap) => bitmap.index),
    [15],
    'A: the hold frame',
  );

  // A → B in the same instance. The reset is requested during the render
  // itself; React re-renders before committing (the runtime re-renders by
  // rendering again).
  env.render(practice('calf_raise', 21), {}, clock(21));
  let tree_ = env.render(practice('calf_raise', 21), {}, clock(21));
  let visual = nodesWithClass(tree_, 'vibefit-visual')[0];
  assert.equal(visual.props['data-visual-state'], 'loading', 'the new GIF starts over: no stale ready state under the new title');
  assert.equal(visual.props['data-mode'], 'canvas');
  assert.equal(nodesWithClass(tree_, 'vibefit-spinner').length, 1, 'the loading indicator is back');
  assert.equal(env.nodeByClass('vibefit-canvas').attrs['data-pending'], 'true', "the canvas (still holding A's pixels) is hidden until B is in");
  assert.equal(env.log.bitmapCloses.length, FRAME_COUNT, "A's bitmaps are released at the switch");
  assert.ok(env.log.rafCancelled.length >= 1, "A's frame loop is stopped");
  assert.deepEqual(env.log.fetches, ['vibefit-assets/gif/shoulder_1.gif', 'vibefit-assets/gif/leg_1.gif'], 'B is fetched once');

  await env.settle();
  tree_ = env.render(practice('calf_raise', 21), {}, clock(21));
  env.stepFrames(1);
  canvas = env.nodeByClass('vibefit-canvas');
  visual = nodesWithClass(tree_, 'vibefit-visual')[0];
  assert.equal(visual.props['data-visual-state'], 'ready');
  assert.equal(nodesWithClass(tree_, 'vibefit-spinner').length, 0);
  assert.equal(canvas.attrs['data-pending'], 'false');
  assert.equal(canvas.width, 48, "B: the canvas is re-sized to B's frames (A's were 32)");
  assert.equal(canvas.ctx.draws.length, 2, 'exactly one draw since the switch');
  assert.equal(canvas.ctx.draws[1].index, 15, "B: drawn from B's pack (the raise, near its top → the peak)");
  assert.deepEqual(env.log.decoders.map((decoder) => decoder.closes), [1, 1], 'one decoder per exercise, each closed once');
  env.runtime.unmount();
  assert.equal(env.log.bitmapCloses.length, 2 * FRAME_COUNT, 'every bitmap of both runs is released in the end');
});

test('gif-visual-falls-back-to-img-without-decoder', () => {
  const state = practice('neck_side_stretch', 35);
  // loading: spinner + hint, the <img> mounted but hidden until onLoad
  const loading = markup(state, { gifStatus: 'loading' });
  const img = markupEls(loading, 'vibefit-gif')[0];
  assert.ok(img, 'an <img> is mounted when ImageDecoder is missing');
  assert.equal(img.attrs.src, 'vibefit-assets/gif/shoulder_1.gif');
  assert.equal(img.attrs.alt, '站立颈侧拉伸');
  assert.equal(img.attrs['data-pending'], 'true');
  assert.equal(markupEls(loading, 'vibefit-canvas').length, 0, 'no canvas without a decoder');
  assert.equal(markupEls(loading, 'vibefit-spinner').length, 1);
  assert.equal(markupEls(loading, 'vibefit-media-hint')[0].inner, '正在加载动作示范...');
  assert.equal(markupEls(loading, 'vibefit-visual')[0].attrs['data-mode'], 'img');
  assert.equal(markupEls(loading, 'vibefit-visual')[0].attrs['data-visual-state'], 'loading');
  // ready: the gif itself; load/error report the exercise id
  const events = [];
  const ready = tree(state, { gifStatus: 'ready' }, { onGifLoad: (id) => events.push(['load', id]), onGifError: (id) => events.push(['error', id]) });
  const readyImg = nodesWithClass(ready, 'vibefit-gif')[0];
  assert.equal(readyImg.props['data-pending'], 'false');
  assert.equal(nodesWithClass(ready, 'vibefit-spinner').length, 0);
  assert.equal(nodesWithClass(ready, 'vibefit-visual')[0].props['data-visual-state'], 'ready');
  readyImg.props.onLoad();
  readyImg.props.onError();
  assert.deepEqual(events, [
    ['load', 'neck_side_stretch'],
    ['error', 'neck_side_stretch'],
  ]);
  // error: the breathing-ring fallback carrying the exercise name
  const error = markup(state, { gifStatus: 'error' });
  assert.equal(markupEls(error, 'vibefit-gif').length, 0);
  assert.equal(markupEls(error, 'vibefit-spinner').length, 0);
  assert.equal(markupEls(error, 'vibefit-halo').length, 2, 'double halo');
  assert.equal(markupEls(error, 'vibefit-breathing-text')[0].inner, '站立颈侧拉伸');
  assert.equal(markupEls(error, 'vibefit-visual')[0].attrs['data-visual-state'], 'error');
  assert.equal(markupEls(error, 'vibefit-countdown')[0].inner, '43', 'the countdown keeps running');
});

// ═════════════════════════════════════════════════════════════════════════
// SVG two-state visuals
// ═════════════════════════════════════════════════════════════════════════

test('svg-visual-gets-data-phase-attribute', async () => {
  const attr = (tSec) => markupEls(markup(practice('chin_tuck', tSec)), 'vibefit-svg-stage')[0]?.attrs['data-phase'];
  // declarative: the wrapper mirrors the phase the whole time
  assert.equal(attr(30), 'contract', 'contract phase (28.61 → 33.61 is rep 2)');
  assert.equal(attr(28.61), 'contract', 'exactly at the contract startSec');
  assert.equal(attr(27.61), 'relax', 'the 1s release');
  assert.equal(attr(27.6), 'contract', 'one tick before the release');
  assert.equal(attr(10), 'relax', 'onboarding: the figure waits in the neutral pose');
  assert.equal(attr(0), 'relax');
  assert.equal(attr(83), 'relax', 'after the done bell');
  const html = markup(practice('chin_tuck', 30));
  assert.equal(markupEls(html, 'vibefit-visual')[0].attrs['data-visual'], 'svg_2frame');
  assert.equal(markupEls(html, 'vibefit-visual')[0].attrs['data-mode'], 'svg');
  assert.equal(markupEls(html, 'vibefit-gif').length + markupEls(html, 'vibefit-canvas').length, 0, 'no img/canvas for an svg exercise');
  assert.equal(markupEls(html, 'vibefit-media-hint')[0].inner, '正在加载动作示范...', 'loading until fetched');

  // the live path: fetch → DOMParser → inline <svg> adopted into a shadow
  // root on the stage → data-phase on its root
  const env = makeEnv({ decoder: false, fetchResponses: [svgResponse()], domParser: true });
  env.render(practice('chin_tuck', 30));
  assert.deepEqual(env.log.fetches, ['vibefit-assets/visual/chin_tuck.svg'], 'same-origin visual route');
  await env.settle();
  let tree_ = env.render(practice('chin_tuck', 30));
  const host = env.nodeByClass('vibefit-svg-stage');
  const svg = env.log.svgEls[0];
  assert.equal(env.log.parsed[0].type, 'image/svg+xml');
  // a shadow root: the visual's own <style> (generic class names such as
  // .label) must never reach the host document
  const root = host.shadowRoot;
  assert.ok(root, 'the stage carries a shadow root');
  assert.equal(root.children[0], svg, 'the parsed <svg> element is appended into it (no innerHTML)');
  assert.equal(host.children.length, 0, 'nothing of the visual lands in the light DOM');
  assert.equal(svg.attrs.width, '100%', 'sized by its own attributes: the shadow tree is out of the overlay stylesheet\'s reach');
  assert.equal(svg.attrs.height, '100%');
  assert.equal(svg.attrs['data-phase'], 'contract', "set on the svg root — what the shipped SVG's CSS reads");
  assert.equal(host.attrs['data-phase'], 'contract');
  assert.equal(nodesWithClass(tree_, 'vibefit-visual')[0].props['data-visual-state'], 'ready');
  assert.equal(nodesWithClass(tree_, 'vibefit-spinner').length, 0);
  // the phase flips → the attribute follows, the element is NOT re-fetched
  env.render(practice('chin_tuck', 28.1));
  assert.equal(svg.attrs['data-phase'], 'relax');
  assert.equal(env.log.fetches.length, 1, 'one fetch per mount');
  assert.equal(root.children.length, 1, 'the same <svg> stays mounted');
  env.render(practice('chin_tuck', 30.5));
  assert.equal(svg.attrs['data-phase'], 'contract');
  // unmount removes it
  env.runtime.unmount();
  assert.equal(root.children.length, 0, 'the <svg> is removed with the component');
  assert.deepEqual(root.removed, [svg]);
});

test('svg-visual-resets-when-exercise-changes', async () => {
  // Same instance, new exercise (one media element): the previous figure
  // goes at once, the new one is fetched, and its root gets its data-phase.
  const env = makeEnv({
    decoder: false,
    domParser: true,
    fetchResponses: [svgResponse(), svgResponse('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2 2"></svg>')],
  });
  env.render(practice('chin_tuck', 30));
  await env.settle();
  let tree_ = env.render(practice('chin_tuck', 30));
  const root = env.nodeByClass('vibefit-svg-stage').shadowRoot;
  const first = env.log.svgEls[0];
  assert.equal(nodesWithClass(tree_, 'vibefit-visual')[0].props['data-visual-state'], 'ready');
  assert.equal(root.children[0], first);
  assert.equal(first.attrs['data-phase'], 'contract');

  // chin_tuck → scapula_squeeze (the reset is requested during the render; re-render)
  env.render(practice('scapula_squeeze', 30));
  tree_ = env.render(practice('scapula_squeeze', 30));
  const visual = nodesWithClass(tree_, 'vibefit-visual')[0];
  assert.equal(visual.props['data-visual-state'], 'loading', 'the new visual starts over');
  assert.equal(visual.props['data-mode'], 'svg');
  assert.equal(nodesWithClass(tree_, 'vibefit-spinner').length, 1);
  assert.equal(root.children.length, 0, "the previous exercise's figure is gone at once");
  assert.deepEqual(env.log.fetches, ['vibefit-assets/visual/chin_tuck.svg', 'vibefit-assets/visual/scapula_squeeze.svg']);

  await env.settle();
  tree_ = env.render(practice('scapula_squeeze', 30));
  const second = env.log.svgEls[1];
  assert.notEqual(second, first, 'a freshly parsed element');
  assert.equal(nodesWithClass(tree_, 'vibefit-visual')[0].props['data-visual-state'], 'ready');
  assert.equal(root.children.length, 1);
  assert.equal(root.children[0], second, 'the new figure is adopted into the same shadow root');
  assert.equal(second.attrs['data-phase'], 'contract', "the new <svg> root gets its phase stamped (scapula_squeeze contracts at 30s)");
  env.render(practice('scapula_squeeze', 32.5));
  assert.equal(second.attrs['data-phase'], 'relax', 'and follows its own phases from there');
  env.runtime.unmount();
  assert.equal(root.children.length, 0, 'unmount removes the current figure');
});

test('svg-inline-is-sanitized-before-adoption', async () => {
  const { loadSvgElement, svgPhaseAttr } = plainClient.visuals;
  assert.equal(typeof loadSvgElement, 'function', 'visuals helpers are exposed on __test');
  assert.equal(svgPhaseAttr('contract'), 'contract');
  assert.equal(svgPhaseAttr('relax'), 'relax');
  assert.equal(svgPhaseAttr(undefined), 'relax', 'no phase → the neutral state');
  assert.equal(svgPhaseAttr({ kind: 'contract' }), 'contract', 'a phase object works too');
  // the parser double hands back an <svg> with a script node and handlers
  const script = fakeNode('script');
  const svg = fakeNode('svg');
  svg.appendChild(script);
  svg.setAttribute('onclick', 'alert(1)');
  svg.setAttribute('onload', 'alert(2)');
  svg.setAttribute('viewBox', '0 0 10 10');
  const inner = fakeNode('g');
  inner.setAttribute('onmouseover', 'x');
  inner.setAttribute('data-phase', 'contract');
  svg.appendChild(inner);
  // the double answers like a real XML parser: an <svg> root only for an <svg> document
  class Parser {
    parseFromString(text, type) {
      this.seen = { text, type };
      return { querySelector: (selector) => (selector === 'svg' && /^<svg[\s\/>]/.test(text) ? svg : null) };
    }
  }
  const el = await loadSvgElement('vibefit-assets/visual/x.svg', async () => ({ ok: true, status: 200, text: async () => '<svg/>' }), Parser);
  assert.equal(el, svg, 'the parsed root element is handed back');
  assert.equal(svg.children.includes(script), false, 'script elements are dropped');
  assert.equal(svg.attrs.onclick, undefined, 'event handler attributes are stripped');
  assert.equal(svg.attrs.onload, undefined);
  assert.equal(inner.attrs.onmouseover, undefined);
  assert.equal(svg.attrs.viewBox, '0 0 10 10', 'ordinary attributes stay');
  assert.equal(inner.attrs['data-phase'], 'contract');
  // embedding and SMIL go; an in-document reference stays, a javascript: href does not
  const foreign = fakeNode('foreignObject');
  const animate = fakeNode('animate');
  const anchor = fakeNode('a');
  anchor.setAttribute('href', 'javascript:alert(1)');
  const use = fakeNode('use');
  use.setAttribute('href', '#head');
  use.setAttribute('xlink:href', 'javascript:x');
  inner.appendChild(anchor);
  inner.appendChild(use);
  svg.appendChild(foreign);
  svg.appendChild(animate);
  await loadSvgElement('vibefit-assets/visual/x.svg', async () => ({ ok: true, status: 200, text: async () => '<svg/>' }), Parser);
  assert.equal(svg.children.includes(foreign), false, 'foreignObject is dropped');
  assert.equal(svg.children.includes(animate), false, 'SMIL animation elements are dropped');
  assert.equal(anchor.attrs.href, undefined, 'a javascript: href is stripped');
  assert.equal(use.attrs.href, '#head', 'an in-document reference stays');
  assert.equal(use.attrs['xlink:href'], undefined);
  // failures reject (the component turns them into the ring fallback)
  await assert.rejects(loadSvgElement('u', async () => ({ ok: false, status: 404 }), Parser), /HTTP 404/);
  await assert.rejects(loadSvgElement('u', async () => ({ ok: true, status: 200, text: async () => '<html/>' }), Parser), /not an <svg>/);
  await assert.rejects(loadSvgElement('u', async () => { throw new TypeError('Failed to fetch'); }, Parser), /Failed to fetch/);
  // no fetch, no DOMParser, or a root the sanitizer cannot enumerate: fail closed
  await assert.rejects(loadSvgElement('u', undefined, Parser), /fetch is unavailable/);
  await assert.rejects(loadSvgElement('u', async () => ({ ok: true, status: 200, text: async () => '<svg/>' }), undefined), /DOMParser is unavailable/);
  const opaque = fakeNode('svg');
  opaque.getAttributeNames = undefined;
  await assert.rejects(
    loadSvgElement('u', async () => ({ ok: true, status: 200, text: async () => '<svg/>' }), class {
      parseFromString() {
        return { querySelector: () => opaque };
      }
    }),
    /cannot be sanitized/,
  );
});

// ═════════════════════════════════════════════════════════════════════════
// Breathing ring / eye halo / palm halo phases
// ═════════════════════════════════════════════════════════════════════════

test('ring-visuals-follow-phases', () => {
  const wrap = (id, tSec) => markupEls(markup(practice(id, tSec)), 'vibefit-halo-wrap')[0].attrs;
  // breath ring: inhale grows 0→1 across the phase, exhale shrinks 1→0
  assert.equal(wrap('breath_reset', 21.82)['data-amount'], '0.00', 'inhale start');
  assert.equal(wrap('breath_reset', 23.82)['data-amount'], '0.50', 'inhale midpoint (4s)');
  assert.equal(wrap('breath_reset', 25.819)['data-amount'], '1.00', 'inhale end');
  assert.equal(wrap('breath_reset', 25.82)['data-amount'], '1.00', 'exhale starts full');
  assert.equal(wrap('breath_reset', 28.82)['data-amount'], '0.50', 'exhale midpoint (6s)');
  assert.equal(wrap('breath_reset', 31.819)['data-amount'], '0.00', 'exhale end');
  assert.equal(wrap('breath_reset', 31.82)['data-amount'], '0.00', 'next inhale starts empty');
  assert.equal(wrap('breath_reset', 10)['data-drive'], 'timeline', 'clock-driven');
  // eye halo: a contraction around every blinkAtSec (absolute seconds, ±0.3s)
  assert.equal(wrap('gaze_blink', 16.46)['data-blink'], 'true', 'blink instant');
  assert.equal(wrap('gaze_blink', 16.16)['data-blink'], 'true', 'blink window opens');
  assert.equal(wrap('gaze_blink', 16.76)['data-blink'], 'true', 'blink window closes');
  assert.equal(wrap('gaze_blink', 15)['data-blink'], 'false', 'between blinks');
  assert.equal(wrap('gaze_blink', 26.46)['data-blink'], 'true', 'the next blink 10s later');
  assert.equal(markupEls(markup(practice('gaze_blink', 30)), 'vibefit-eye-icon').length, 1, 'the eye disc');
  assert.equal(wrap('gaze_blink', 10)['data-drive'], 'timeline');
  // walk: a pulse at every promptsAtSec (absolute)
  assert.equal(wrap('walk_break', 26.93)['data-prompt'], 'true');
  assert.equal(wrap('walk_break', 41.93)['data-prompt'], 'true');
  assert.equal(wrap('walk_break', 26.5)['data-prompt'], 'false');
  assert.equal(wrap('walk_break', 38.86)['data-prompt'], 'false', 'prompt times are absolute: 26.93 + startSec (11.93) is where a re-offset prompt would be');
  // palm halo: fast pulse while rubbing, slow while cupping
  assert.equal(wrap('palm_warm', 20)['data-pulse'], 'fast');
  assert.equal(wrap('palm_warm', 28.53)['data-pulse'], 'slow', 'cup_warm from its startSec');
  assert.equal(wrap('palm_warm', 28.53)['data-drive'], 'idle', 'CSS-driven, not clock-driven');
  assert.equal(wrap('palm_warm', 5)['data-pulse'], 'idle');
  assert.equal(markupEls(markup(practice('palm_warm', 20)), 'vibefit-palm-icon').length, 1);
  assert.equal(markupEls(markup(practice('breath_reset', 23)), 'vibefit-ring-core').length, 1, 'the breathing disc');
  // the ring carries the exercise name; the media wrapper names the visual
  assert.equal(markupEls(markup(practice('breath_reset', 23)), 'vibefit-breathing-text')[0].inner, '膈肌呼吸');
  assert.equal(markupEls(markup(practice('breath_reset', 23)), 'vibefit-media')[0].attrs['data-visual'], 'breath_ring');
  assert.equal(markupEls(markup(practice('gaze_blink', 23)), 'vibefit-media')[0].attrs['data-visual'], 'eye_halo');
  assert.equal(markupEls(markup(practice('palm_warm', 23)), 'vibefit-media')[0].attrs['data-visual'], 'palm_halo');
  for (const id of ['breath_reset', 'gaze_blink', 'palm_warm', 'walk_break']) {
    const html = markup(practice(id, 23));
    assert.equal(markupEls(html, 'vibefit-halo').length, 2, `${id}: double halo`);
    assert.equal(markupEls(html, 'vibefit-gif').length + markupEls(html, 'vibefit-canvas').length, 0, `${id}: no gif/canvas`);
    assert.equal(markupEls(html, 'vibefit-visual')[0].attrs['data-visual-state'], 'ready', `${id}: nothing to load`);
    assert.equal(markupEls(html, 'vibefit-visual')[0].attrs['data-mode'], 'ring');
  }
});

test('ring-scale-is-driven-by-the-clock-between-ticks', () => {
  const env = makeEnv({ decoder: false });
  const scaleOf = (node) => Number(/scale\(([^)]+)\)/.exec(node.style.transform)[1]);
  const state = practice('breath_reset', 23);
  env.render(state, {}, { onReadClock: () => 23 * 1000 });
  const halos = env.nodes.filter((node) => /(^|\s)vibefit-halo(\s|$)/.test(node.className));
  const core = env.nodeByClass('vibefit-ring-core');
  assert.equal(halos.length, 2);
  const MIN = 0.55; // scale = 0.55 + 0.45·amount
  const scaleAt = (tSec) => {
    env.render(state, {}, { onReadClock: () => tSec * 1000 });
    env.stepFrames(1);
    return scaleOf(halos[0]);
  };
  assert.equal(scaleAt(21.82), MIN);
  assert.ok(Math.abs(scaleAt(23.82) - (MIN + 0.225)) < 1e-9, 'inhale midpoint: halfway up');
  assert.ok(Math.abs(scaleAt(25.82) - 1) < 1e-9, 'full at the end of the inhale');
  assert.ok(Math.abs(scaleAt(28.82) - (MIN + 0.225)) < 1e-9, 'exhale midpoint: halfway down');
  assert.equal(scaleAt(31.82), MIN, 'empty at the end of the exhale');
  // sub-tick resolution: the clock, not the 250ms prop, drives the scale
  const a = scaleAt(24.0);
  const b = scaleAt(24.1);
  assert.ok(b > a, '100ms of audio clock moves the ring');
  // the second halo lags the first by 1.5s (phase opposition, like the CSS)
  env.render(state, {}, { onReadClock: () => 24.0 * 1000 });
  env.stepFrames(1);
  assert.notEqual(scaleOf(halos[0]), scaleOf(halos[1]), `halos differ (${scaleOf(halos[0])} vs ${scaleOf(halos[1])})`);
  // the core disc follows the amount
  assert.ok(/scale\(/.test(core.style.transform), 'the core disc scales too');
  // eye blink: the halos contract and the eye closes around blinkAtSec
  const gaze = practice('gaze_blink', 16.46);
  env.render(gaze, {}, { onReadClock: () => 16.06 * 1000 }); // just outside the ±0.3s window
  const gHalos = env.nodes.filter((node) => /(^|\s)vibefit-halo(\s|$)/.test(node.className));
  const eye = env.nodeByClass('vibefit-eye-icon');
  env.stepFrames(1);
  const open = scaleOf(gHalos[0]);
  assert.equal(eye.style.transform, 'scaleY(1)', 'open eye between blinks');
  env.render(gaze, {}, { onReadClock: () => 16.46 * 1000 });
  env.stepFrames(1);
  assert.ok(scaleOf(gHalos[0]) < open * 0.8, 'the halo contracts at the blink');
  assert.equal(eye.style.transform, 'scaleY(0.1)', 'the eye closes');
  env.render(gaze, {}, { onReadClock: () => 16.86 * 1000 });
  env.stepFrames(1);
  assert.equal(eye.style.transform, 'scaleY(1)', 'and opens again');
  // walk prompt: the ring swells for an instant
  const walk = practice('walk_break', 26.93);
  env.render(walk, {}, { onReadClock: () => 26.5 * 1000 }); // just before the window opens
  const wHalos = env.nodes.filter((node) => /(^|\s)vibefit-halo(\s|$)/.test(node.className));
  env.stepFrames(1);
  const calm = scaleOf(wHalos[0]);
  env.render(walk, {}, { onReadClock: () => 26.93 * 1000 });
  env.stepFrames(1);
  assert.ok(scaleOf(wHalos[0]) > calm * 1.15, 'the pulse swells the halo');
});

// ═════════════════════════════════════════════════════════════════════════
// Degradation (Review Focus 5): nothing crashes, the countdown keeps running.
// Chain: canvas → <img> → ring (a fetch failure skips the <img>: it would
// only hit the same route again); every SVG failure → the ring.
// ═════════════════════════════════════════════════════════════════════════

async function afterSettle(env, state, view = {}, handlers = {}) {
  env.render(state, view, handlers);
  await env.settle();
  const tree_ = env.render(state, view, handlers);
  env.stepFrames(2);
  env.runtime.unmount();
  return tree_;
}

// The ring placeholder every failed visual ends in: nothing broken left on
// screen, the name on the ring, the countdown and the label keep running.
function expectFallback(tree_, zhName, countdown) {
  const visual = nodesWithClass(tree_, 'vibefit-visual')[0];
  assert.equal(visual.props['data-visual-state'], 'error', `${zhName}: error state`);
  assert.equal(visual.props['data-mode'], 'ring');
  assert.equal(textOfClass(tree_, 'vibefit-breathing-text'), zhName, `${zhName}: the ring carries the exercise name`);
  assert.equal(nodesWithClass(tree_, 'vibefit-halo').length, 2, `${zhName}: double halo`);
  assert.equal(nodesWithClass(tree_, 'vibefit-canvas').length + nodesWithClass(tree_, 'vibefit-gif').length, 0, `${zhName}: no broken canvas/img`);
  assert.equal(nodesWithClass(tree_, 'vibefit-svg-stage').length, 0, `${zhName}: no empty svg stage`);
  assert.equal(nodesWithClass(tree_, 'vibefit-spinner').length, 0, `${zhName}: not stuck loading`);
  assert.equal(textOfClass(tree_, 'vibefit-countdown'), String(countdown), `${zhName}: the countdown keeps running`);
  assert.equal(textOfClass(tree_, 'vibefit-phase-label'), zhName === '站立颈侧拉伸' ? '定格保持' : '收', `${zhName}: the label keeps running`);
  assert.equal(nodesWithClass(tree_, 'vibefit-audio').length, 1, `${zhName}: the audio element is still there`);
}

// The <img> stage of the WebCodecs path — a DECODE failure hands the GIF to
// the browser's own decoder (the plan's chain: canvas → <img> → ring) while
// the countdown keeps running. Returns the <img> node so a test can drive
// its onLoad / onError.
function expectImgStage(tree_, zhName, countdown) {
  const visual = nodesWithClass(tree_, 'vibefit-visual')[0];
  assert.equal(visual.props['data-mode'], 'img', `${zhName}: the browser decoder takes over`);
  assert.equal(visual.props['data-visual-state'], 'loading', `${zhName}: the <img> is still loading`);
  const img = nodesWithClass(tree_, 'vibefit-gif')[0];
  assert.ok(img, `${zhName}: an <img> is mounted`);
  assert.equal(img.props.src, 'vibefit-assets/gif/shoulder_1.gif', `${zhName}: the same route the decoder fetched`);
  assert.equal(img.props.alt, zhName);
  assert.equal(img.props['data-pending'], 'true');
  assert.equal(nodesWithClass(tree_, 'vibefit-canvas').length, 0, `${zhName}: no broken canvas`);
  assert.equal(nodesWithClass(tree_, 'vibefit-halo').length, 0, `${zhName}: not the ring yet`);
  assert.equal(textOfClass(tree_, 'vibefit-countdown'), String(countdown), `${zhName}: the countdown keeps running`);
  assert.equal(nodesWithClass(tree_, 'vibefit-audio').length, 1, `${zhName}: the audio element is still there`);
  return img;
}

test('visual-degradation-paths', async () => {
  const neck = practice('neck_side_stretch', 35);
  const chin = practice('chin_tuck', 30);
  // 1) decoder present, fetch 404 (the preview shell's case) → the ring: an
  //    <img> would only hit the same route again
  let env = makeEnv({ fetchResponses: [{ ok: false, status: 404 }] });
  let tree_ = await afterSettle(env, neck, {}, { onReadClock: () => 35_000 });
  expectFallback(tree_, '站立颈侧拉伸', 43);
  assert.equal(env.log.decodes.length, 0, 'nothing decoded from a 404');
  // 2) decoder present, the network rejects
  env = makeEnv({ fetchResponses: [new TypeError('Failed to fetch')] });
  tree_ = await afterSettle(env, neck);
  expectFallback(tree_, '站立颈侧拉伸', 43);
  // 3) decode throws on the very first frame → the <img>; its load → the
  //    GIF itself, its error → the ring (the whole chain, one session)
  env = makeEnv({
    decoder: class {
      async decode({ frameIndex }) {
        throw new Error(`decode failed at ${frameIndex}`);
      }
    },
    fetchResponses: [gifResponse()],
  });
  env.render(neck, {}, { onReadClock: () => 35_000 });
  await env.settle();
  assert.equal(env.log.closes.length, 0, 'no frame was ever handed out to close');
  tree_ = env.render(neck, {}, { onReadClock: () => 35_000 });
  let img = expectImgStage(tree_, '站立颈侧拉伸', 43);
  assert.equal(env.log.fetches.length, 1, 'the decode fetched once; the <img> is the browser\'s own load of the same route');
  img.props.onLoad();
  tree_ = env.render(neck, {}, { onReadClock: () => 35_000 });
  assert.equal(nodesWithClass(tree_, 'vibefit-visual')[0].props['data-visual-state'], 'ready', 'the <img> loaded → the GIF itself is the visual');
  assert.equal(nodesWithClass(tree_, 'vibefit-gif')[0].props['data-pending'], 'false');
  assert.equal(nodesWithClass(tree_, 'vibefit-spinner').length, 0);
  nodesWithClass(tree_, 'vibefit-gif')[0].props.onError();
  tree_ = env.render(neck, {}, { onReadClock: () => 35_000 });
  env.stepFrames(2);
  expectFallback(tree_, '站立颈侧拉伸', 43);
  env.runtime.unmount();
  // 3b) decode throws midway: the frames so far still lock (a shorter loop)
  env = makeEnv({
    decoder: class {
      constructor(init, log) {
        this.inner = new FakeImageDecoder(init, log);
      }
      get tracks() {
        return this.inner.tracks;
      }
      async decode({ frameIndex }) {
        if (frameIndex >= 20) throw new Error('truncated');
        return this.inner.decode({ frameIndex });
      }
    },
    fetchResponses: [gifResponse()],
  });
  tree_ = await afterSettle(env, neck);
  assert.equal(nodesWithClass(tree_, 'vibefit-visual')[0].props['data-visual-state'], 'ready', 'a truncated decode still locks');
  assert.equal(env.nodeByClass('vibefit-canvas').ctx.draws[0].index, 15, 'on the peak the frames so far contain');
  // 4) no createImageBitmap → the <img> path from the start (a degradation, not an error)
  env = makeEnv({ createBitmap: false, fetchResponses: [gifResponse()] });
  tree_ = env.render(neck, { gifStatus: 'loading' });
  assert.ok(nodesWithClass(tree_, 'vibefit-gif')[0], 'no bitmap API → <img>');
  assert.equal(env.log.fetches.length, 0, 'nothing fetched on the img path');
  env.runtime.unmount();
  // 4b) createImageBitmap rejects once the decoder is in play → the <img> stage
  env = makeEnv({ createBitmap: async () => { throw new Error('bitmap failed'); }, fetchResponses: [gifResponse()] });
  tree_ = await afterSettle(env, neck);
  expectImgStage(tree_, '站立颈侧拉伸', 43);
  // 5) SVG fetch 404
  env = makeEnv({ decoder: false, fetchResponses: [{ ok: false, status: 404 }], domParser: true });
  tree_ = await afterSettle(env, chin);
  expectFallback(tree_, '坐姿收下巴', 53);
  // 5b) the fetched document is not an <svg>
  env = makeEnv({ decoder: false, fetchResponses: [svgResponse('<html><body>nope</body></html>')], domParser: 'none' });
  tree_ = await afterSettle(env, chin);
  expectFallback(tree_, '坐姿收下巴', 53);
  // 5c) no DOMParser at all (an out-of-browser host) → the ring, never a hang
  env = makeEnv({ decoder: false, fetchResponses: [svgResponse()] });
  tree_ = await afterSettle(env, chin);
  expectFallback(tree_, '坐姿收下巴', 53);
  // 6) an unknown or missing visual type → the ring, never a crash
  const weird = { ...byId('walk_break'), visual: { type: 'hologram' } };
  const weirdData = { ...LIB, exercises: [weird] };
  tree_ = tree(ui('practice', { session: sessionAt('walk_break', 30), data: weirdData }), {}, {}, makeEnv({ decoder: false }));
  assert.equal(nodesWithClass(tree_, 'vibefit-visual')[0].props['data-visual-state'], 'error');
  assert.equal(textOfClass(tree_, 'vibefit-breathing-text'), '起身走动');
  const bare = { id: 'bare', zhName: '裸节', timeline: { practiceStartSec: 1, bellDoneAtSec: 5 }, introCues: [{ step: 1, cardSwitchAtSec: 0, text: '裸' }], phases: [{ kind: 'hold', startSec: 1, endSec: 5 }] };
  const bareData = { exercises: [bare] };
  const bareHtml = markup(ui('practice', { session: sessionAt('bare', 2), data: bareData }), {}, {}, undefined);
  assert.ok(bareHtml.includes('裸节'), 'an exercise without a visual renders the ring with its name');
  assert.ok(markup(ui('practice', { session: sessionAt('bare', 0.5), data: bareData })).includes('跳过要点'), 'and onboards without steps/contraindication');
  // 7) ImageDecoder that yields no frame at all → the <img> stage
  env = makeEnv({ decoder: class { async decode() { throw new RangeError('no frames'); } }, fetchResponses: [gifResponse()] });
  tree_ = await afterSettle(env, neck);
  expectImgStage(tree_, '站立颈侧拉伸', 43);
});

test('visuals-render-under-real-react', () => {
  // Every visual type through real React's server renderer (hook order, key
  // warnings, valid nesting): one markup per exercise and per view.
  const htmls = [markup(ui('pill')), markup(ui('celebrating', { session: null }))];
  for (const ex of LIB.exercises) {
    const mid = (ex.timeline.practiceStartSec + ex.timeline.bellDoneAtSec) / 2;
    htmls.push(markup(practice(ex.id, 1)));
    htmls.push(markup(practice(ex.id, mid, { isMuted: false }), { peekOpen: true }));
    htmls.push(markup(celebrating(ex.id, FULL)));
  }
  for (const html of htmls) {
    assert.ok(html.startsWith('<div class="vibefit-overlay"'), 'the overlay root');
  }
  const mid = markup(practice('neck_side_stretch', 35));
  assert.ok(mid.includes('<img'), 'no ImageDecoder in this sandbox → <img>');
  assert.equal((mid.match(/class="vibefit-audio"/g) ?? []).length, 1, 'exactly one <audio>');
  assert.ok(markup(practice('chin_tuck', 30)).includes('vibefit-svg-stage'));
});

// ═════════════════════════════════════════════════════════════════════════
// Stylesheet: the overlay's CSS ships inside client.js as `STYLE_TEXT` and
// `apply` injects it through `injectStyles`. Every class the vdom can emit
// must have a selector, no rule may leak into host globals, and the v2
// visual states must be styled (canvas, svg stage, ring drive/pulse).
// ═════════════════════════════════════════════════════════════════════════

const { STYLE_TEXT, injectStyles } = plainClient;

function collectClassNames(node, out = new Set()) {
  if (node === null || node === undefined) return out;
  if (Array.isArray(node)) {
    for (const child of node) collectClassNames(child, out);
    return out;
  }
  if (typeof node !== 'object') return out;
  const props = node.props;
  if (props && typeof props === 'object') {
    if (typeof props.className === 'string') {
      for (const token of props.className.split(/\s+/)) if (token) out.add(token);
    }
    collectClassNames(props.children, out);
  }
  return out;
}

// Top-level rules of a stylesheet as [{prelude, body, kind}]: @keyframes
// blocks are collapsed into one entry, @media/@supports groups are flattened
// so their inner rules are checked like any other.
function parseRules(rawCss) {
  const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, ''); // comments are not selectors
  const rules = [];
  let i = 0;
  function parseBlock() {
    while (i < css.length) {
      let prelude = '';
      while (i < css.length && css[i] !== '{' && css[i] !== '}') prelude += css[i++];
      if (i >= css.length) return;
      if (css[i] === '}') {
        i++; // closes the enclosing group
        return;
      }
      i++; // consume '{'
      const clean = prelude.trim();
      if (clean.startsWith('@keyframes')) {
        let depth = 1;
        while (i < css.length && depth > 0) {
          if (css[i] === '{') depth++;
          else if (css[i] === '}') depth--;
          i++;
        }
        rules.push({ prelude: clean, body: '', kind: 'keyframes' });
      } else if (clean.startsWith('@media') || clean.startsWith('@supports')) {
        parseBlock();
      } else {
        let body = '';
        while (i < css.length && css[i] !== '}') body += css[i++];
        i++; // consume '}'
        rules.push({ prelude: clean, body: body.trim(), kind: 'rule' });
      }
    }
  }
  parseBlock();
  return rules;
}
const selectorRules = (css) => parseRules(css).filter((rule) => rule.kind === 'rule');
function splitSelectors(prelude) {
  const out = [];
  let depth = 0;
  let current = '';
  for (const ch of prelude) {
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (ch === ',' && depth === 0) {
      out.push(current);
      current = '';
    } else current += ch;
  }
  out.push(current);
  return out;
}

test('style-text-covers-every-rendered-class', () => {
  assert.equal(typeof STYLE_TEXT, 'string');
  const env = makeEnv({ fetchResponses: [gifResponse()] });
  const trees = [
    tree(ui('pill')),
    tree(ui('pill', { completedByTier: FULL })),
    tree(ui('hub', { completedByTier: FULL, isMuted: false })),
  ];
  // every exercise onboarding, mid-practice, with the peek open, in the done
  // state, and every visual state (loading / ready / error, canvas and img)
  for (const ex of LIB.exercises) {
    const mid = (ex.timeline.practiceStartSec + ex.timeline.bellDoneAtSec) / 2;
    trees.push(tree(practice(ex.id, 1, { isMuted: false })));
    trees.push(tree(practice(ex.id, mid), { peekOpen: true }));
    trees.push(tree(celebrating(ex.id, FULL)));
  }
  for (const gifStatus of ['loading', 'ready', 'error']) {
    trees.push(tree(practice('neck_side_stretch', 35), { gifStatus }));
  }
  // the WebCodecs sandbox: canvas loading → ready → error
  const live = makeEnv({ fetchResponses: [gifResponse()] });
  trees.push(live.render(practice('neck_side_stretch', 35)));
  trees.push(tree(ui('practice', { session: sessionAt('missing', 1) }), {}, {}, makeEnv({ decoder: false })));
  const classes = new Set();
  for (const item of trees) collectClassNames(item, classes);
  assert.ok(classes.size >= 30, `the sweep renders every view (${classes.size} distinct classes)`);
  const css = STYLE_TEXT.replace(/\/\*[\s\S]*?\*\//g, '');
  const missing = [];
  for (const token of classes) {
    if (!token.startsWith('vibefit-')) continue;
    // Whole-token match: `.vibefit-pill` must not be satisfied by `.vibefit-pill-badge`.
    if (!new RegExp('\\.' + token + '(?![\\w-])').test(css)) missing.push(token);
  }
  assert.deepEqual(missing, [], 'every vibefit-* class has a selector in STYLE_TEXT');
  // the v2 visual states are styled explicitly
  for (const expected of [
    '.vibefit-canvas',
    '.vibefit-svg-stage',
    '.vibefit-visual',
    '.vibefit-contraindication',
    '.vibefit-contraindication-tag',
    '.vibefit-peek-contra',
    '.vibefit-peek-contra-tag',
    '.vibefit-palm-icon',
    '.vibefit-ring-core',
    '.vibefit-step-text',
    '[data-drive="timeline"]',
    '[data-pulse="fast"]',
    '[data-pulse="slow"]',
    '@keyframes vibefit-pulse-fast',
    '@keyframes vibefit-pulse-slow',
    '[data-kind="done"]',
  ]) {
    assert.ok(css.includes(expected), `STYLE_TEXT styles ${expected}`);
  }
  // the clock-driven halos must not fight a CSS animation (animations win over inline transforms)
  assert.match(css, /\.vibefit-halo-wrap\[data-drive="timeline"\] \.vibefit-halo \{ animation: none; \}/);
});

test('style-text-has-no-host-global-selectors', () => {
  const rules = selectorRules(STYLE_TEXT);
  assert.ok(rules.length >= 20, `stylesheet has real rules (${rules.length})`);
  const offenders = [];
  for (const rule of rules) {
    for (const selector of splitSelectors(rule.prelude)) {
      const s = selector.trim();
      // Every selector (also inside @media groups) is scoped to the plugin root
      // prefix; nothing targets body/html/:root/*, host ids, or `.dsw-` classes.
      if (!s.includes('.vibefit-') || /(^|[\s>+~])#/.test(s) || /\.dsw-/.test(s)) offenders.push(s);
    }
  }
  assert.deepEqual(offenders, [], 'every selector is scoped under a .vibefit- class');
});

test('style-text-pins-overlay-to-bottom-right', () => {
  const rule = selectorRules(STYLE_TEXT).find((r) => r.prelude === '.vibefit-overlay');
  assert.ok(rule, 'a bare .vibefit-overlay rule exists');
  assert.match(rule.body, /position:\s*fixed/, 'fixed to the viewport (the overlay layer has no transform)');
  assert.match(rule.body, /right:\s*24px/);
  assert.match(rule.body, /bottom:\s*80px/);
  // And no view variant may re-position the root (a `position: relative` on
  // `[data-view="hub"]` once dropped the card to the layer's top-left).
  const rootOnly = /^\.vibefit-overlay(\[[^\]]*\])*$/;
  for (const r of selectorRules(STYLE_TEXT)) {
    if (!r.prelude.split(',').every((s) => rootOnly.test(s.trim()))) continue;
    const position = /(?:^|;)\s*position:\s*([\w-]+)/.exec(r.body);
    if (position) assert.equal(position[1], 'fixed', `${r.prelude} keeps the root fixed`);
  }
});

test('style-text-restores-pointer-events', () => {
  const rules = selectorRules(STYLE_TEXT);
  const idx = rules.findIndex((r) => r.prelude.replace(/\s+/g, ' ') === '.vibefit-overlay, .vibefit-overlay *');
  assert.ok(idx >= 0, 'the pointer-events restore rule exists');
  assert.match(rules[idx].body, /pointer-events:\s*auto/);
  assert.equal(idx, 0, 'it is the very first rule so nothing later can override it');
  const pillIdx = rules.findIndex((r) => r.prelude === '.vibefit-pill');
  assert.ok(pillIdx > idx, 'and it precedes the .vibefit-pill rule');
});

test('style-text-ports-prototype-spec', () => {
  const css = STYLE_TEXT.replace(/\s+/g, ' ');
  for (const expected of [
    'border-radius: 24px',
    '0 28px 70px -14px rgba(15, 23, 42, 0.16)',
    '0 12px 30px -6px rgba(15, 23, 42, 0.12)',
    '#0D9488',
    '9999px',
    'backdrop-filter: blur(16px)',
    '-webkit-backdrop-filter: blur(16px)',
    'tabular-nums',
    '@keyframes vibefit-breathe',
    'transform: scale(0.88)',
    'transform: scale(1.14)',
  ]) {
    assert.ok(css.includes(expected), `STYLE_TEXT ports "${expected}"`);
  }
});

test('style-text-reduces-motion-for-the-decorative-animations', () => {
  const reduced = /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*)\}\s*$/.exec(STYLE_TEXT);
  assert.ok(reduced, 'the reduced-motion block closes the stylesheet');
  for (const expected of ['.vibefit-halo', '.vibefit-spinner', '.vibefit-palm-icon', 'animation: none']) {
    assert.ok(reduced[1].includes(expected), `reduced motion covers ${expected}`);
  }
});

// Minimal DOM fake: a <head> that records appended children and an
// getElementById that scans them.
function fakeDocument() {
  const makeElement = (tagName) => ({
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
  });
  const head = {
    children: [],
    appendChild(child) {
      child.parentNode = head;
      head.children.push(child);
      return child;
    },
    removeChild(child) {
      const i = head.children.indexOf(child);
      if (i >= 0) head.children.splice(i, 1);
      child.parentNode = null;
      return child;
    },
  };
  return {
    head,
    createElement: makeElement,
    getElementById(id) {
      return head.children.find((c) => c.id === id) ?? null;
    },
  };
}

test('inject-styles-creates-and-removes-style-element', () => {
  assert.equal(typeof injectStyles, 'function', 'client.js exposes injectStyles on __test');
  const doc = fakeDocument();
  const cleanup = injectStyles(doc);
  assert.equal(typeof cleanup, 'function', 'returns a cleanup');
  assert.equal(doc.head.children.length, 1, 'one style element appended');
  const el = doc.head.children[0];
  assert.equal(el.tagName, 'STYLE');
  assert.equal(el.id, 'vibefit-styles');
  assert.equal(el.attrs['data-plugin'], 'vibefit');
  assert.equal(el.textContent, STYLE_TEXT, 'carries the full stylesheet');
  assert.equal(doc.getElementById('vibefit-styles'), el, 'findable by id');

  cleanup();
  assert.equal(doc.head.children.length, 0, 'cleanup removed the style element');
  cleanup();
  assert.equal(doc.head.children.length, 0, 'calling the cleanup twice is harmless');

  // Re-inject after removal → a fresh element, still exactly one.
  injectStyles(doc)();
  assert.equal(doc.head.children.length, 0, 'a second inject/cleanup cycle leaves nothing behind');

  // Existing element is reused, never duplicated, and still cleaned up.
  injectStyles(doc);
  const cleanupExisting = injectStyles(doc);
  assert.equal(doc.head.children.length, 1, 'no duplicate <style>');
  cleanupExisting();
  assert.equal(doc.head.children.length, 0, 'the reused element is removed by the cleanup');

  // No document at all: silent no-op cleanup, nothing thrown.
  const noop = injectStyles(undefined);
  assert.equal(typeof noop, 'function');
  assert.doesNotThrow(() => noop());
  // A document double without <head>/createElement: silent too (overlay still renders).
  assert.doesNotThrow(() => injectStyles({})());
});
