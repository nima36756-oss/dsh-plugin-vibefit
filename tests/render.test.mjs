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

function render(state, data) {
  return renderToStaticMarkup(renderVibeFit(h, state, data, undefined, {}));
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