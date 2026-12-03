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
      const ex = makeExercise(
        id,
        domain.id,
        isEye ? EYE : isRhythmic ? RHYTHMIC : HOLD,
        { step2At: 7, step3At: 14, onboardingSec: isEye ? 18 : 19, practiceEndSec: 50 },
        isEye ? null : id,
      );
      ex.domainName = domain.name; // real library carries the Chinese domain name
      if (isEye) ex.eyePrompt = '请把视线移向 6 米外 · 慢速完全眨眼';
      exercises[id] = ex;
    }
  }
  return { painDomains: DOMAINS, exercises };
}

const ALL = ['waist', 'shoulder', 'finger', 'leg', 'eye'];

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
  assert.ok(t0.includes('1 / 3 · 起立准备'), 'step 1 tag is shown at t=0');
  assert.ok(t0.includes('跳过要点'), 'skip button is shown during onboarding');

  const tMid = render(ui('practice', { session: { id: 'waist_1', elapsedMs: 10 * 1000 } }), data);
  assert.ok(tMid.includes('2 / 3 · 发力与酸胀点'), 'step 2 card at t=10 (between step2At and step3At)');
  assert.ok(!tMid.includes('1 / 3 · 起立准备'), 'step 1 tag is gone at t=10');
});

test('practice-hides-text-shows-countdown', () => {
  const data = buildData();
  const tree = vdom(ui('practice', { session: { id: 'waist_1', elapsedMs: 20 * 1000 } }), data);
  assert.equal(textOf(nodesWithClass(tree, 'vibefit-countdown')[0]), '30', 'countdown shows ceil(50 − 20) = 30');
  assert.equal(textOf(nodesWithClass(tree, 'vibefit-countdown-unit')[0]), 's', 'unit sits beside the big number');
  const markup = renderToStaticMarkup(tree);
  assert.ok(!markup.includes('进入起立准备'), 'onboarding detail text is hidden');
  assert.ok(!markup.includes('缓慢发力'), 'step detail text is hidden in practice');
  assert.ok(!markup.includes('跳过要点'), 'no skip button once practicing');
});

test('eye-exercise-shows-eye-prompt', () => {
  const data = buildData();
  const markup = render(ui('practice', { session: { id: 'eye_1', elapsedMs: 19 * 1000 } }), data);
  assert.ok(markup.includes('远眺闭眼'), 'eye mode phase label');
});

// ═════════════════════════════════════════════════════════════════════════
// Prototype-faithful vdom structure. The reference prototype
// (reference-prototype/vibefit_v1_reference.html) is the acceptance
// baseline: pill L178–190, hub L191–226 + domain cards L1921–1958, card
// head L229–252, media L284–337, onboarding L345–393, HUD L397–440.
// ═════════════════════════════════════════════════════════════════════════

const session = (id, elapsedMs) => ({ id, elapsedMs });

test('pill-has-teal-dot-title-and-badge', () => {
  const data = buildData();
  const pill = nodesWithClass(vdom(ui('pill'), data), 'vibefit-pill')[0];
  assert.equal(pill.type, 'button');
  assert.deepEqual(
    pill.props.children.map((child) => child.props.className),
    ['vibefit-pill-dot', 'vibefit-pill-title', 'vibefit-pill-badge'],
    'dot → title → badge, nothing else in the capsule',
  );
  assert.equal(textOf(nodesWithClass(pill, 'vibefit-pill-title')[0]), '工位放松');
  assert.equal(textOf(nodesWithClass(pill, 'vibefit-pill-badge')[0]), '0/5');
});

test('hub-matches-prototype-head-domain-cards-and-footer', () => {
  const data = buildData();
  const tree = vdom(ui('hub', { completedDomains: ['waist', 'leg'] }), data);
  // head: title + today pill + two-state subtitle + speaker + close
  assert.equal(textOf(nodesWithClass(tree, 'vibefit-hub-title')[0]), '五大久坐痛点放松');
  assert.equal(textOf(nodesWithClass(tree, 'vibefit-hub-progress')[0]), '今日 2/5');
  assert.equal(textOf(nodesWithClass(tree, 'vibefit-hub-subtitle')[0]), '点选任意痛点立即跟练 · 完整做完才计入今日达成');
  assert.equal(nodesWithClass(tree, 'vibefit-mute').length, 1, 'hub header carries the speaker button');
  assert.equal(nodesWithClass(tree, 'vibefit-close').length, 1, 'hub header carries the close button');
  const done = vdom(ui('hub', { completedDomains: ALL }), data);
  assert.equal(textOf(nodesWithClass(done, 'vibefit-hub-progress')[0]), '今日 5/5');
  assert.equal(textOf(nodesWithClass(done, 'vibefit-hub-subtitle')[0]), '今日目标已全部达成 · 仍可点击任意部位自由加练');
  assert.equal(nodesWithClass(done, 'vibefit-random')[0].props.disabled, true, 'random pick is disabled once everything is done');

  // domain cards: name + sub + status pill + 2-col move buttons with posture line
  const cards = nodesWithClass(tree, 'vibefit-domain');
  assert.equal(cards.length, 5);
  assert.deepEqual(cards.map((card) => card.props['data-done']), ['true', 'false', 'false', 'true', 'false']);
  const [waist, shoulder] = cards;
  assert.equal(textOf(nodesWithClass(waist, 'vibefit-domain-name')[0]), '腰酸');
  assert.equal(textOf(nodesWithClass(waist, 'vibefit-domain-sub')[0]), '腰椎与侧腰减压');
  assert.equal(textOf(nodesWithClass(waist, 'vibefit-domain-status')[0]), '✓ 今日已完成');
  assert.equal(nodesWithClass(waist, 'vibefit-domain-status')[0].props['data-done'], 'true');
  assert.equal(textOf(nodesWithClass(shoulder, 'vibefit-domain-status')[0]), '待放松');
  assert.equal(nodesWithClass(shoulder, 'vibefit-domain-status')[0].props['data-done'], 'false');
  const moves = nodesWithClass(waist, 'vibefit-move');
  assert.equal(moves.length, 2);
  assert.equal(nodesWithClass(tree, 'vibefit-move').length, 10, '5 domains × 2 moves');
  assert.equal(moves[0].type, 'button');
  assert.equal(moves[0].props['data-vibefit-move'], 'waist_1');
  assert.equal(textOf(nodesWithClass(moves[0], 'vibefit-move-name')[0]), '站立交扣上举侧腰拉伸');
  assert.equal(textOf(nodesWithClass(moves[0], 'vibefit-move-posture')[0]), '推椅站立');
  const calls = [];
  const wired = vdom(ui('hub'), data, { onStart: (id) => calls.push(id), onRandomStart: () => calls.push('random') });
  nodesWithClass(wired, 'vibefit-move')[4].props.onClick();
  nodesWithClass(wired, 'vibefit-random')[0].props.onClick();
  assert.deepEqual(calls, ['finger_1', 'random'], 'move buttons and the random button route to their handlers');

  // footer: local-storage note + random pick
  assert.equal(nodesWithClass(tree, 'vibefit-hub-note').length, 1);
  assert.equal(textOf(nodesWithClass(tree, 'vibefit-random')[0]), '随机抽一节跟练');
});

test('practice-card-head-shows-domain-title-posture-mute-close', () => {
  const data = buildData();
  for (const elapsedMs of [0, 20_000]) {
    // onboarding and HUD share the same card head
    const tree = vdom(ui('practice', { session: session('waist_1', elapsedMs), isMuted: true }), data);
    assert.equal(textOf(nodesWithClass(tree, 'vibefit-domain-tag')[0]), '腰酸');
    assert.equal(textOf(nodesWithClass(tree, 'vibefit-exercise-title')[0]), '站立交扣上举侧腰拉伸');
    assert.equal(textOf(nodesWithClass(tree, 'vibefit-posture-badge')[0]), '推椅站立');
    const [mute] = nodesWithClass(tree, 'vibefit-mute');
    assert.equal(nodesWithClass(tree, 'vibefit-mute').length, 1, 'the speaker lives in the card head');
    assert.equal(mute.props['data-muted'], 'true');
    assert.equal(mute.props.title, '取消静音', 'title names the action the click performs');
    assert.equal(nodesWithClass(tree, 'vibefit-close').length, 1, 'the close lives in the card head');
    const hud = nodesWithClass(tree, 'vibefit-practice')[0];
    if (hud) {
      assert.equal(nodesWithClass(hud, 'vibefit-mute').length, 0, 'no speaker inside the HUD row');
      assert.equal(nodesWithClass(hud, 'vibefit-close').length, 0, 'no close inside the HUD row');
    }
  }
  const unmuted = vdom(ui('practice', { session: session('waist_1', 0), isMuted: false }), data);
  assert.equal(nodesWithClass(unmuted, 'vibefit-mute')[0].props['data-muted'], 'false');
  assert.equal(nodesWithClass(unmuted, 'vibefit-mute')[0].props.title, '静音');
  // head sits above the media area
  const tree = vdom(ui('practice', { session: session('waist_1', 20_000) }), data);
  const order = tree.props.children.map((child) => child.props.className.split(' ')[0]);
  assert.deepEqual(order, ['vibefit-card-head', 'vibefit-media', 'vibefit-practice'], 'head → media → HUD');
});

test('onboarding-has-step-progress-bars-and-mute-hint', () => {
  const data = buildData();
  // fixture timeline: step2At 7, step3At 14, onboardingSec 19 (prototype L1984–1997)
  const fills = (elapsedMs) =>
    nodesWithClass(vdom(ui('practice', { session: session('waist_1', elapsedMs) }), data), 'vibefit-step-fill').map(
      (node) => node.props.style.width,
    );
  assert.deepEqual(fills(0), ['0.0%', '0.0%', '0.0%']);
  assert.deepEqual(fills(3500), ['50.0%', '0.0%', '0.0%']);
  assert.deepEqual(fills(10_500), ['100.0%', '50.0%', '0.0%']);
  assert.deepEqual(fills(16_500), ['100.0%', '100.0%', '50.0%']);

  const tree = vdom(ui('practice', { session: session('waist_1', 10_500), isMuted: true }), data);
  assert.deepEqual(nodesWithClass(tree, 'vibefit-step').map((node) => node.props['data-active']), ['false', 'true', 'false']);
  assert.deepEqual(nodesWithClass(tree, 'vibefit-step-label').map(textOf), ['1. 准备姿态', '2. 发力感受', '3. 避坑红线']);
  assert.equal(textOf(nodesWithClass(tree, 'vibefit-step-tag')[0]), '2 / 3 · 发力与酸胀点');
  assert.equal(textOf(nodesWithClass(tree, 'vibefit-step-mute-hint')[0]), '默认静音 · 点右上角喇叭听女声讲解');
  assert.equal(textOf(nodesWithClass(tree, 'vibefit-skip-hint')[0]), '9s 后收起提示进入纯净跟练');
  assert.equal(textOf(nodesWithClass(tree, 'vibefit-skip')[0]), '跳过要点，直接开始 →');
  assert.equal(nodesWithClass(tree, 'vibefit-media')[0].props['data-phase'], 'onboarding');
  assert.equal(nodesWithClass(tree, 'vibefit-practice').length, 0, 'no HUD during onboarding');
  const unmuted = vdom(ui('practice', { session: session('waist_1', 0), isMuted: false }), data);
  assert.equal(textOf(nodesWithClass(unmuted, 'vibefit-step-mute-hint')[0]), '真人女声同步讲解中');
  assert.equal(textOf(nodesWithClass(unmuted, 'vibefit-skip-hint')[0]), '19s 后收起提示进入纯净跟练');
});

test('practice-hud-has-rep-badge-and-progress-bar', () => {
  const data = buildData();
  // waist_1: hold, 2 reps of 15.2s; onboarding 19s → t=20 is 1s into rep 1 (move)
  const tree = vdom(ui('practice', { session: session('waist_1', 20_000) }), data);
  assert.equal(textOf(nodesWithClass(tree, 'vibefit-countdown')[0]), '30');
  assert.equal(textOf(nodesWithClass(tree, 'vibefit-countdown-unit')[0]), 's');
  assert.equal(textOf(nodesWithClass(tree, 'vibefit-phase-label')[0]), '慢慢到位');
  assert.equal(nodesWithClass(tree, 'vibefit-phase-label')[0].props['data-kind'], 'move');
  assert.equal(textOf(nodesWithClass(tree, 'vibefit-rep-badge')[0]), '第 1 / 2 组');
  assert.equal(nodesWithClass(tree, 'vibefit-progress-fill')[0].props.style.width, '3.2%', '(20 − 19) / (50 − 19)');
  assert.equal(nodesWithClass(tree, 'vibefit-media')[0].props['data-phase'], 'practice');
  assert.equal(nodesWithClass(tree, 'vibefit-help').length, 1, 'peek button');
  assert.equal(nodesWithClass(tree, 'vibefit-help')[0].props['data-open'], 'false');
  assert.equal(nodesWithClass(tree, 'vibefit-peek').length, 0, 'peek popover closed by default');
  assert.equal(nodesWithClass(tree, 'vibefit-onboarding').length, 0, 'no onboarding panel while practicing');

  // t=36 → practiceT 17 → rep 2 (17 ≥ 15.2), 1.8s in → move, switch side
  const rep2 = vdom(ui('practice', { session: session('waist_1', 36_000) }), data);
  assert.equal(textOf(nodesWithClass(rep2, 'vibefit-rep-badge')[0]), '第 2 / 2 组');
  assert.equal(textOf(nodesWithClass(rep2, 'vibefit-phase-label')[0]), '换边到位');
  // t=25 → practiceT 6 → hold phase, teal solid pill
  const hold = vdom(ui('practice', { session: session('waist_1', 25_000) }), data);
  assert.equal(nodesWithClass(hold, 'vibefit-phase-label')[0].props['data-kind'], 'hold');
  assert.equal(textOf(nodesWithClass(hold, 'vibefit-countdown')[0]), '25');
  // past the end the bar is clamped full and the countdown floors at 00
  const late = vdom(ui('practice', { session: session('waist_1', 80_000) }), data);
  assert.equal(nodesWithClass(late, 'vibefit-progress-fill')[0].props.style.width, '100.0%');
  assert.equal(textOf(nodesWithClass(late, 'vibefit-countdown')[0]), '00');
  // eye: single rep → the immersing label instead of a rep counter
  const eye = vdom(ui('practice', { session: session('eye_1', 30_000) }), data);
  assert.equal(textOf(nodesWithClass(eye, 'vibefit-rep-badge')[0]), '沉浸放松中');
  assert.equal(nodesWithClass(eye, 'vibefit-phase-label')[0].props['data-kind'], 'hold');
});

test('peek-popover-lists-the-three-steps-when-open', () => {
  const data = buildData();
  const calls = [];
  const tree = vdom(ui('practice', { session: session('waist_1', 20_000) }), data, { onTogglePeek: () => calls.push('toggle') }, { peekOpen: true });
  const [peek] = nodesWithClass(tree, 'vibefit-peek');
  assert.ok(peek, 'popover rendered inside the media area');
  assert.equal(nodesWithClass(nodesWithClass(tree, 'vibefit-media')[0], 'vibefit-peek').length, 1);
  assert.equal(textOf(nodesWithClass(peek, 'vibefit-peek-title')[0]), '动作要点速览');
  assert.deepEqual(nodesWithClass(peek, 'vibefit-peek-tag').map(textOf), ['1 / 3 · 起立准备', '2 / 3 · 发力与酸胀点', '3 / 3 · 避坑红线']);
  assert.deepEqual(nodesWithClass(peek, 'vibefit-peek-item').map(textOf), ['起立准备：站直延展脊柱', '呼气侧弯：找到发力酸胀点', '保持躯干稳定别屏息']);
  assert.equal(nodesWithClass(peek, 'vibefit-peek-detail').length, 0, 'popover lists titles only (prototype L1612)');
  nodesWithClass(peek, 'vibefit-peek-close')[0].props.onClick();
  nodesWithClass(tree, 'vibefit-help')[0].props.onClick();
  assert.deepEqual(calls, ['toggle', 'toggle'], 'close link and ? button both toggle');
  assert.equal(nodesWithClass(tree, 'vibefit-help')[0].props['data-open'], 'true');
  // never during onboarding, even with a stale open flag
  assert.equal(nodesWithClass(vdom(ui('practice', { session: session('waist_1', 1000) }), data, {}, { peekOpen: true }), 'vibefit-peek').length, 0);
});

test('media-area-mirrors-gif-load-state-and-eye-stage', () => {
  const data = buildData();
  const practice = (view, handlers = {}, id = 'waist_1') =>
    vdom(ui('practice', { session: session(id, 20_000) }), data, handlers, view);
  // default = loading: spinner + hint, no <img> yet
  const loading = practice({});
  assert.equal(nodesWithClass(loading, 'vibefit-media')[0].props['data-visual'], 'loading');
  assert.equal(nodesWithClass(loading, 'vibefit-spinner').length, 1);
  assert.equal(textOf(nodesWithClass(loading, 'vibefit-media-hint')[0]), '正在加载连续动作示范...');
  assert.equal(nodesWithClass(loading, 'vibefit-gif')[0].props['data-pending'], 'true', 'the <img> is mounted (so it loads) but hidden until onLoad');
  // ready: the gif itself, load/error callbacks report the gif id
  const events = [];
  const ready = practice({ gifStatus: 'ready' }, { onGifLoad: (id) => events.push(['load', id]), onGifError: (id) => events.push(['error', id]) });
  const img = nodesWithClass(ready, 'vibefit-gif')[0];
  assert.equal(nodesWithClass(ready, 'vibefit-media')[0].props['data-visual'], 'gif');
  assert.equal(img.props.src, 'vibefit-assets/gif/waist_1.gif');
  assert.equal(nodesWithClass(ready, 'vibefit-spinner').length, 0);
  img.props.onLoad();
  img.props.onError();
  assert.deepEqual(events, [['load', 'waist_1'], ['error', 'waist_1']]);
  // error: breathing-ring fallback carrying the prototype's degraded copy
  const error = practice({ gifStatus: 'error' });
  assert.equal(nodesWithClass(error, 'vibefit-media')[0].props['data-visual'], 'fallback');
  assert.equal(nodesWithClass(error, 'vibefit-gif').length, 0);
  assert.equal(nodesWithClass(error, 'vibefit-spinner').length, 0);
  assert.equal(nodesWithClass(error, 'vibefit-halo').length, 2, 'double halo');
  assert.equal(textOf(nodesWithClass(error, 'vibefit-breathing-text')[0]), '外网动作库连接受限，请跟随语音与要点完成本节放松');
  // eye pose: gradient stage, halos, eye icon and the eyePrompt (gif state irrelevant)
  const eye = practice({ gifStatus: 'error' }, {}, 'eye_1');
  assert.equal(nodesWithClass(eye, 'vibefit-media')[0].props['data-visual'], 'eye');
  assert.equal(nodesWithClass(eye, 'vibefit-halo').length, 2);
  assert.equal(nodesWithClass(eye, 'vibefit-eye-icon').length, 1);
  assert.equal(nodesWithClass(eye, 'vibefit-gif').length, 0);
  assert.equal(textOf(nodesWithClass(eye, 'vibefit-breathing-text')[0]), '请把视线移向 6 米外 · 慢速完全眨眼');
  // the hidden <audio> rides along in every practice media area
  assert.equal(nodesWithClass(eye, 'vibefit-audio').length, 1);
});

test('celebrating-overlays-the-media-with-check-and-progress', () => {
  const data = buildData();
  const tree = vdom(ui('celebrating', { session: session('waist_1', 50_000), completedDomains: ['waist'] }), data);
  assert.equal(tree.props['data-view'], 'celebrating');
  const media = nodesWithClass(tree, 'vibefit-media')[0];
  assert.equal(media.props['data-phase'], 'practice', 'keeps the tall practice stage');
  const [overlay] = nodesWithClass(media, 'vibefit-celebrating');
  assert.ok(overlay, 'completion overlay covers the media area, not the whole card');
  assert.equal(nodesWithClass(overlay, 'vibefit-celebrate-icon').length, 1, 'teal check disc');
  assert.equal(textOf(nodesWithClass(overlay, 'vibefit-celebrate-text')[0]), '「腰酸」今日放松已完成');
  assert.equal(textOf(nodesWithClass(overlay, 'vibefit-celebrate-sub')[0]), '今日保养进度 1 / 5 · 即将自动关闭');
  assert.equal(textOf(nodesWithClass(tree, 'vibefit-domain-tag')[0]), '腰酸', 'card head still shows the finished exercise');
  assert.equal(textOf(nodesWithClass(tree, 'vibefit-countdown')[0]), '00');
  assert.equal(nodesWithClass(tree, 'vibefit-progress-fill')[0].props.style.width, '100.0%');
  assert.equal(nodesWithClass(tree, 'vibefit-help')[0].props['data-open'], 'false', 'the ? button stays (baseline proto-6), popover closed');
  assert.equal(nodesWithClass(tree, 'vibefit-peek').length, 0, 'no popover on the done card');
  const all = vdom(ui('celebrating', { session: session('waist_1', 50_000), completedDomains: ALL }), data);
  assert.equal(textOf(nodesWithClass(all, 'vibefit-celebrate-sub')[0]), '今日 5/5 全部达成 · 当天后续不再自动弹窗');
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

// Split a selector list on top-level commas only (`:where(h3, p)` is one).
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
  // Comments stripped: a class named in a comment is not a selector.
  const css = STYLE_TEXT.replace(/\/\*[\s\S]*?\*\//g, '');
  const missing = [];
  for (const token of classes) {
    if (!token.startsWith('vibefit-')) continue;
    // Whole-token match: `.vibefit-pill` must not be satisfied by `.vibefit-pill-badge`.
    const selector = new RegExp('\\.' + token + '(?![\\w-])');
    if (!selector.test(css)) missing.push(token);
  }
  assert.deepEqual(missing, [], 'every vibefit-* class has a selector in STYLE_TEXT');
});

test('style-text-has-no-host-global-selectors', () => {
  assert.equal(typeof STYLE_TEXT, 'string');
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