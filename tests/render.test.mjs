// Overlay vdom renderer tests (Task 8).
//
// `renderVibeFit` is a pure vdom function: it receives `h` (React.createElement)
// and a snapshot (`ui`) + library (`data`) + string map (`str`), and returns a
// single React element tree. These tests serialize it with react-dom/server
// and assert on the real strings the overlay must surface.
import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadClient } from './helpers/load-client.mjs';

const { renderVibeFit } = loadClient();
const h = React.createElement;

// ── fixtures ──

const DOMAINS = [
  { id: 'waist', name: '腰酸', sub: '腰椎与侧腰减压', moves: ['waist_1', 'waist_2'] },
  { id: 'shoulder', name: '肩周疼', sub: '颈侧与肩胛松解', moves: ['shoulder_1', 'shoulder_2'] },
  { id: 'finger', name: '手指僵硬', sub: '指屈肌与腕管滑润', moves: ['finger_1', 'finger_2'] },
  { id: 'leg', name: '腿僵硬', sub: '小腿静脉回流泵血', moves: ['leg_1', 'leg_2'] },
  { id: 'eye', name: '眼睛干涩', sub: '远眺与掌心温敷', moves: ['eye_1', 'eye_2'] },
];

const ZH = {
  waist_1: '站立交扣上举侧腰拉伸',
  waist_2: '站立骨盆后倾松解下腰',
  shoulder_1: '站立扶头颈侧斜方肌拉伸',
  shoulder_2: '站立前推展背松解肩胛缝',
  finger_1: '站立伸臂扳五指屈肌牵伸',
  finger_2: '站立五指张握与双腕环绕',
  leg_1: '站立扶桌双脚慢速提踵',
  leg_2: '站立扶桌弓步小腿后侧牵伸',
  eye_1: '坐姿六米远眺与完全眨眼',
  eye_2: '坐姿搓热掌心闭眼温敷',
};

function makeExercise(id, domainId, practice, timeline, gifId = id) {
  return {
    id,
    domainId,
    domainName: domainId,
    zhName: ZH[id],
    postureTag: '推椅站立',
    gifId,
    endpoints: [],
    exactNames: [],
    timeline: { totalSec: timeline.practiceEndSec + 4, ...timeline },
    practice,
    steps: [
      { tag: '1 / 3 · 起立准备', title: '起立准备：站直延展脊柱', detail: '进入起立准备，双脚踩稳，先把脊柱向上拔长。' },
      { tag: '2 / 3 · 发力与酸胀点', title: '呼气侧弯：找到发力酸胀点', detail: '缓慢发力侧倾，感受目标肌群的牵拉。' },
      { tag: '3 / 3 · 避坑红线', title: '保持躯干稳定别屏息', detail: '保持姿势正确，呼吸均匀不要憋气。' },
    ],
  };
}

const HOLD = { mode: 'hold', unilateral: true, reps: 2, moveSec: 4, holdSec: 8, relaxSec: 3.2 };
const RHYTHMIC = { mode: 'rhythmic', unilateral: false, reps: 6, moveSec: 2.2, holdSec: 0, relaxSec: 2.2 };
const EYE = { mode: 'eye', unilateral: false, reps: 1, moveSec: 22, holdSec: 0, relaxSec: 0 };

function buildData() {
  const exercises = {};
  for (const domain of DOMAINS) {
    for (const id of domain.moves) {
      const isEye = id.startsWith('eye');
      const isRhythmic = id === 'finger_2' || id === 'leg_1';
      exercises[id] = makeExercise(
        id,
        domain.id,
        isEye ? EYE : isRhythmic ? RHYTHMIC : HOLD,
        { step2At: 7, step3At: 14, onboardingSec: isEye ? 18 : 19, practiceEndSec: 50 },
        isEye ? null : id,
      );
    }
  }
  return { painDomains: DOMAINS, exercises };
}

function ui(viewMode, { completedDomains = [], isMuted = false, session = null } = {}) {
  return { viewMode, record: { completedDomains, isMuted }, session };
}

function render(state, data, view) {
  return renderToStaticMarkup(renderVibeFit(h, state, data, undefined, {}, view));
}

// Raw vdom tree for structural assertions (no HTML serialization).
function vdom(state, data, handlers = {}, view = {}) {
  return renderVibeFit(h, state, data, undefined, handlers, view);
}

// ── tests ──

test('pill-shows-progress', () => {
  const data = buildData();
  const idle = render(ui('pill', { completedDomains: [] }), data);
  assert.ok(idle.includes('工位放松'), 'idle pill label is the default');
  assert.ok(idle.includes('0/5'), '0 of 5 progress badge');

  const done = render(ui('pill', { completedDomains: ['waist', 'shoulder', 'finger', 'leg', 'eye'] }), data);
  assert.ok(done.includes('今日已放松'), 'completed pill label');
  assert.ok(done.includes('5/5'), '5 of 5 progress badge');
});

test('hub-lists-10-move-buttons', () => {
  const data = buildData();
  const markup = render(ui('hub'), data);
  assert.equal((markup.match(/data-vibefit-move=/g) ?? []).length, 10, '5 domains × 2 moves each');
  assert.ok(markup.includes('站立交扣上举侧腰拉伸'), 'waist_1 zhName rendered');
});

test('onboarding-shows-step1-and-skip', () => {
  const data = buildData();
  const t0 = render(ui('practice', { session: { id: 'waist_1', elapsedMs: 0 } }), data);
  assert.ok(t0.includes('起立准备'), 'step 1 tag is shown at t=0');
  assert.ok(t0.includes('跳过要点'), 'skip button is shown during onboarding');

  const tMid = render(ui('practice', { session: { id: 'waist_1', elapsedMs: 10 * 1000 } }), data);
  assert.ok(tMid.includes('发力'), 'step 2 card at t=10 (between step2At and step3At)');
});

test('practice-hides-text-shows-countdown', () => {
  const data = buildData();
  const markup = render(ui('practice', { session: { id: 'waist_1', elapsedMs: 20 * 1000 } }), data);
  assert.ok(markup.includes('30s'), 'countdown shows ceil(50 − 20) = 30s');
  assert.ok(!markup.includes('进入起立准备'), 'onboarding detail text is hidden');
  assert.ok(!markup.includes('缓慢发力'), 'step detail text is hidden in practice');
});

test('eye-exercise-shows-eye-prompt', () => {
  const data = buildData();
  const markup = render(ui('practice', { session: { id: 'eye_1', elapsedMs: 19 * 1000 } }), data);
  assert.ok(markup.includes('远眺闭眼'), 'eye mode phase label');
});

// ═════════════════════════════════════════════════════════════════════════
// Stylesheet: the overlay's CSS ships inside client.js as `STYLE_TEXT` and
// `apply` injects it through `injectStyles`. These tests are the regression
// net for the "overlay renders with browser default styles" defect: every
// class the vdom can emit must have a selector, no rule may leak into host
// globals, the overlay must be pinned bottom-right with pointer events
// restored, and the prototype's visual spec must be ported verbatim.
// ═════════════════════════════════════════════════════════════════════════

const { STYLE_TEXT, injectStyles } = loadClient();

// Walk a React element tree and collect every className token.
function collectClassNames(node, out = new Set()) {
  if (node === null || node === undefined) return out;
  if (Array.isArray(node)) {
    for (const child of node) collectClassNames(child, out);
    return out;
  }
  if (typeof node !== 'object') return out; // text / number
  const props = node.props;
  if (props && typeof props === 'object') {
    if (typeof props.className === 'string') {
      for (const token of props.className.split(/\s+/)) if (token) out.add(token);
    }
    collectClassNames(props.children, out);
  }
  return out;
}

// Every element in the tree whose className list contains `name`.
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

test('style-text-covers-every-rendered-class', () => {
  assert.equal(typeof STYLE_TEXT, 'string', 'client.js exposes STYLE_TEXT on __test');
  const data = buildData();
  const session = (id, elapsedMs) => ({ id, elapsedMs });
  const all = ['waist', 'shoulder', 'finger', 'leg', 'eye'];
  const trees = [
    vdom(ui('pill'), data),
    vdom(ui('pill', { completedDomains: all }), data),
    vdom(ui('hub'), data),
    vdom(ui('hub', { completedDomains: ['waist', 'shoulder'] }), data),
    vdom(ui('hub', { completedDomains: all, isMuted: false }), data),
    vdom(ui('practice', { session: session('waist_1', 0) }), data),
    vdom(ui('practice', { session: session('waist_1', 10_500) }), data),
    vdom(ui('practice', { session: session('waist_1', 20_000) }), data),
    vdom(ui('practice', { session: session('waist_1', 20_000) }), data, {}, { peekOpen: true }),
    vdom(ui('practice', { session: session('waist_1', 20_000) }), data, {}, { gifStatus: 'loading' }),
    vdom(ui('practice', { session: session('waist_1', 20_000) }), data, {}, { gifStatus: 'error' }),
    vdom(ui('practice', { session: session('waist_1', 46_000) }), data),
    vdom(ui('practice', { session: session('finger_2', 30_000) }), data),
    vdom(ui('practice', { session: session('eye_1', 30_000) }), data),
    vdom(ui('practice', { session: session('eye_1', 30_000), isMuted: false }), data),
    vdom(ui('celebrating', { session: session('waist_1', 50_000), completedDomains: ['waist'] }), data),
    vdom(ui('celebrating', { session: session('waist_1', 50_000), completedDomains: all }), data),
    vdom(ui('practice', { session: session('missing', 1000) }), data),
  ];
  const classes = new Set();
  for (const tree of trees) collectClassNames(tree, classes);
  assert.ok(classes.size >= 25, `the sweep renders every view (${classes.size} distinct classes)`);
  const missing = [];
  for (const token of classes) {
    if (!token.startsWith('vibefit-')) continue;
    // Whole-token match: `.vibefit-pill` must not be satisfied by `.vibefit-pill-badge`.
    const selector = new RegExp('\\.' + token + '(?![\\w-])');
    if (!selector.test(STYLE_TEXT)) missing.push(token);
  }
  assert.deepEqual(missing, [], 'every vibefit-* class has a selector in STYLE_TEXT');
});

test('style-text-has-no-host-global-selectors', () => {
  assert.equal(typeof STYLE_TEXT, 'string');
  const rules = selectorRules(STYLE_TEXT);
  assert.ok(rules.length >= 20, `stylesheet has real rules (${rules.length})`);
  const offenders = [];
  for (const rule of rules) {
    for (const selector of rule.prelude.split(',')) {
      const s = selector.trim();
      // Every selector (also inside @media groups) is scoped to the plugin root
      // prefix; nothing targets body/html/:root/*, host ids, or `.dsw-` classes.
      if (!s.includes('.vibefit-') || /(^|[\s>+~])#/.test(s) || /\.dsw-/.test(s)) offenders.push(s);
    }
  }
  assert.deepEqual(offenders, [], 'every selector is scoped under a .vibefit- class');
});

test('style-text-pins-overlay-to-bottom-right', () => {
  assert.equal(typeof STYLE_TEXT, 'string', 'client.js exposes STYLE_TEXT on __test');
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
  assert.equal(typeof STYLE_TEXT, 'string', 'client.js exposes STYLE_TEXT on __test');
  const rules = selectorRules(STYLE_TEXT);
  const idx = rules.findIndex((r) => r.prelude.replace(/\s+/g, ' ') === '.vibefit-overlay, .vibefit-overlay *');
  assert.ok(idx >= 0, 'the pointer-events restore rule exists');
  assert.match(rules[idx].body, /pointer-events:\s*auto/);
  assert.equal(idx, 0, 'it is the very first rule so nothing later can override it');
  const pillIdx = rules.findIndex((r) => r.prelude === '.vibefit-pill');
  assert.ok(pillIdx > idx, 'and it precedes the .vibefit-pill rule');
});

test('style-text-ports-prototype-spec', () => {
  assert.equal(typeof STYLE_TEXT, 'string', 'client.js exposes STYLE_TEXT on __test');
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

// Minimal DOM fake: a <head> that records appended children and an
// getElementById that scans them (same shape the wiring tests use).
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