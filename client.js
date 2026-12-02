// VibeFit v1.0.0 — Production Browser Client for DeepSeek Harness (shell.overlay)
// - Default-muted single speaker icon with continuous `audio.muted` timeline (never cancels audio)
// - Two-stage UI: 3-Step Auto-Onboarding -> Pure Immersive Action + Countdown Stage
// - 5 Pain Points x 2 Office-Authentic Moves (Daily random unfinished pool, interrupt rollback, 5/5 hibernate)

const GRACE_SECONDS = 8;
const JSDELIVR_BASES = [
  'https://cdn.jsdelivr.net/gh/JahelCuadrado/ExerciseGymGifsDB@v1.1.0',
  'https://cdn.jsdelivr.net/gh/JahelCuadrado/ExerciseGymGifsDB@main'
];

const BLOCKED_WORDS = [
  'dumbbell', 'barbell', 'cable', 'machine', 'kettlebell', 'band', 'smith',
  'ez-bar', 'ez barbell', 'lever', 'leverage', 'ball', 'bosu', 'weighted',
  'assisted', 'roller', 'rope', 'trx', 'suspension', 'towel', 'partner', 'plate',
  'lying', 'lie on', 'floor', 'ground', 'mat', 'kneel', 'all fours', 'plank',
  'push-up', 'push up', 'bench', 'incline', 'decline', 'hang', 'jump', 'hop',
  'burpee', 'lunge', 'squat', 'sit-up', 'crunch', 'deadlift', 'row', 'pole', 'rack'
];

function isStrictlyStandingDeskSafe(item) {
  if (!item) return false;
  const eq = String(item.equipment || '').toLowerCase().trim();
  if (eq && eq !== 'body weight' && eq !== 'bodyweight') return false;
  const nm = String(item.name || '').toLowerCase();
  return !BLOCKED_WORDS.some((w) => nm.includes(w));
}

const PAIN_DOMAINS = [
  { id: 'waist', name: '腰酸', sub: '腰椎与侧腰减压', moves: ['waist_1', 'waist_2'] },
  { id: 'shoulder', name: '肩周疼', sub: '颈侧与肩胛松解', moves: ['shoulder_1', 'shoulder_2'] },
  { id: 'finger', name: '手指僵硬', sub: '指屈肌与腕管滑润', moves: ['finger_1', 'finger_2'] },
  { id: 'leg', name: '腿僵硬', sub: '小腿静脉回流泵血', moves: ['leg_1', 'leg_2'] },
  { id: 'eye', name: '眼睛干涩', sub: '远眺与掌心温敷', moves: ['eye_1', 'eye_2'] }
];

const EXERCISES = {
  waist_1: {
    id: 'waist_1', domainId: 'waist', domainName: '腰酸', zhName: '站立交扣上举侧腰拉伸', postureTag: '推椅站立',
    endpoints: ['/api/en/categories/stretching.json', '/api/en/muscles/spine.json'], exactNames: ['dynamic back stretch', 'standing lateral stretch'],
    step2At: 7.55, step3At: 14.37, onboardingSec: 19.65, practiceEndSec: 50.05, totalSec: 53.84,
    mode: 'hold', unilateral: true, reps: 2, moveSec: 4.0, holdSec: 8.0, relaxSec: 3.2,
    steps: [
      { tag: '1 / 3 · 起立准备', title: '推开椅子站直，双手十指交扣举过头顶', detail: '双脚与肩同宽踩稳工位旁地面，先把久坐塌陷的脊柱向上拔长。' },
      { tag: '2 / 3 · 发力与感受', title: '呼气向一侧慢慢弯腰，拉开对侧肋骨与腰眼', detail: '侧面肋骨下方至腰际出现温和酸胀感后定格保持 8 秒。' },
      { tag: '3 / 3 · 避坑红线', title: '骨盆稳在正中别扭胯，双肩放松别耸起', detail: '纯侧向弯曲不前倾塌腰，左右两侧各做 1 组。' }
    ]
  },
  waist_2: {
    id: 'waist_2', domainId: 'waist', domainName: '腰酸', zhName: '站立骨盆后倾松解下腰', postureTag: '推椅站立',
    endpoints: ['/api/en/categories/stretching.json', '/api/en/muscles/spine.json'], exactNames: ['standing pelvic tilt', 'spine stretch'],
    step2At: 6.55, step3At: 13.45, onboardingSec: 22.24, practiceEndSec: 52.64, totalSec: 56.43,
    mode: 'hold', unilateral: false, reps: 2, moveSec: 4.0, holdSec: 8.0, relaxSec: 3.2,
    steps: [
      { tag: '1 / 3 · 起立准备', title: '推开椅子站到桌旁，双脚分开膝盖微弯', detail: '双手轻叉腰胯两侧，卸掉久坐腰椎间盘垂直挤压。' },
      { tag: '2 / 3 · 发力与感受', title: '呼气轻收小腹，把尾骨往前卷平下腰', detail: '感受原本反弓僵硬的下腰背被温柔推平拉长。' },
      { tag: '3 / 3 · 避坑红线', title: '动作轻柔受控，切忌憋气或猛顶胯部', detail: '胸口肩膀放松不动，定格期间顺畅呼吸。' }
    ]
  },
  shoulder_1: {
    id: 'shoulder_1', domainId: 'shoulder', domainName: '肩周疼', zhName: '站立扶头颈侧斜方肌拉伸', postureTag: '推椅站立',
    endpoints: ['/api/en/muscles/levator-scapulae.json'], exactNames: ['side push neck stretch', 'neck side stretch'],
    step2At: 7.85, step3At: 17.09, onboardingSec: 23.14, practiceEndSec: 53.54, totalSec: 57.33,
    mode: 'hold', unilateral: true, reps: 2, moveSec: 4.0, holdSec: 8.0, relaxSec: 3.2,
    steps: [
      { tag: '1 / 3 · 起立准备', title: '推开椅子站直，一手越过头顶轻搭对侧耳上方', detail: '另一只手自然下垂并主动沉肩，下巴微收。' },
      { tag: '2 / 3 · 发力与感受', title: '呼气手掌轻带头偏向肩膀，拉通脖根至肩头', detail: '感受对侧颈根到肩峰温和酸胀，定格保持 8 秒。' },
      { tag: '3 / 3 · 避坑红线', title: '对侧肩膀主动下沉，严禁用力硬拽脖子', detail: '舒适微酸即可，左右两侧各做 1 次。' }
    ]
  },
  shoulder_2: {
    id: 'shoulder_2', domainId: 'shoulder', domainName: '肩周疼', zhName: '站立前推展背松解肩胛缝', postureTag: '推椅站立',
    endpoints: ['/api/en/muscles/upper-back.json'], exactNames: ['upper back stretch'],
    step2At: 6.06, step3At: 12.99, onboardingSec: 20.72, practiceEndSec: 51.12, totalSec: 54.91,
    mode: 'hold', unilateral: false, reps: 2, moveSec: 4.0, holdSec: 8.0, relaxSec: 3.2,
    steps: [
      { tag: '1 / 3 · 起立准备', title: '站到工位旁，双手在胸前十指交扣', detail: '双膝微松，准备向前推出拉开紧缩肩背。' },
      { tag: '2 / 3 · 发力与感受', title: '呼气双臂推远并微拱上背，拉开肩胛骨缝', detail: '把两片肩胛骨向两侧推开，释放膏肓与肩周酸胀。' },
      { tag: '3 / 3 · 避坑红线', title: '沉肩远离耳朵，靠胸椎后拱而非弯下腰', detail: '定格时把气深深吸进后背肩胛之间。' }
    ]
  },
  finger_1: {
    id: 'finger_1', domainId: 'finger', domainName: '手指僵硬', zhName: '站立伸臂扳五指屈肌牵伸', postureTag: '推椅站立',
    endpoints: ['/api/en/muscles/forearms.json'], exactNames: ['side wrist pull stretch', 'wrist ulnar deviator and extensor stretch'],
    step2At: 8.39, step3At: 16.21, onboardingSec: 24.50, practiceEndSec: 54.90, totalSec: 58.69,
    mode: 'hold', unilateral: true, reps: 2, moveSec: 4.0, holdSec: 8.0, relaxSec: 3.2,
    steps: [
      { tag: '1 / 3 · 起立准备', title: '站立平举伸直一侧手臂，另一手包住五指', detail: '离开键鼠，前伸手臂手肘完全打直。' },
      { tag: '2 / 3 · 发力与感受', title: '呼气把五指缓慢往回轻扳，拉通掌心与小臂', detail: '舒展蜷缩的指屈肌腱与腕管筋膜，定格 8 秒。' },
      { tag: '3 / 3 · 避坑红线', title: '手肘必须保持伸直，微酸即可勿暴力猛掰', detail: '左右手各牵伸 1 组。' }
    ]
  },
  finger_2: {
    id: 'finger_2', domainId: 'finger', domainName: '手指僵硬', zhName: '站立五指张握与双腕环绕', postureTag: '推椅站立',
    endpoints: ['/api/en/muscles/forearms.json'], exactNames: ['wrist circles'],
    step2At: 8.11, step3At: 16.68, onboardingSec: 23.46, practiceEndSec: 49.86, totalSec: 53.65,
    mode: 'rhythmic', unilateral: false, reps: 6, moveSec: 2.2, holdSec: 0, relaxSec: 2.2,
    steps: [
      { tag: '1 / 3 · 起立准备', title: '站到工位旁，双手前伸先张开五指再轻握', detail: '双肩自然下沉，唤醒僵硬指间关节。' },
      { tag: '2 / 3 · 发力与感受', title: '慢速转动手腕画最大圆圈，滑润腱鞘关节液', detail: '顺时针 3 圈、逆时针 3 圈，消除干涩紧绷感。' },
      { tag: '3 / 3 · 避坑红线', title: '稳住小臂不乱晃，画圈越慢越圆越好', detail: '避免快速乱甩手腕。' }
    ]
  },
  leg_1: {
    id: 'leg_1', domainId: 'leg', domainName: '腿僵硬', zhName: '站立扶桌双脚慢速提踵', postureTag: '扶桌站立',
    endpoints: ['/api/en/muscles/calves.json'], exactNames: ['bodyweight standing calf raise', 'standing calf raise'],
    step2At: 6.57, step3At: 15.68, onboardingSec: 22.36, practiceEndSec: 48.76, totalSec: 52.55,
    mode: 'rhythmic', unilateral: false, reps: 6, moveSec: 2.2, holdSec: 0, relaxSec: 2.2,
    steps: [
      { tag: '1 / 3 · 起立准备', title: '起身站椅旁，指尖轻扶桌沿稳住重心', detail: '双脚与髋同宽平行踩实地面。' },
      { tag: '2 / 3 · 发力与感受', title: '前脚掌发力推高脚跟，挤压小腿静脉回流', detail: '激活比目鱼肌静脉泵，消除久坐下肢淤血发胀。' },
      { tag: '3 / 3 · 避坑红线', title: '落跟必须有控制地慢放，严禁快速弹跳砸地', detail: '匀速慢抬慢落完成 6 次。' }
    ]
  },
  leg_2: {
    id: 'leg_2', domainId: 'leg', domainName: '腿僵硬', zhName: '站立扶桌弓步小腿牵伸', postureTag: '扶桌站立',
    endpoints: ['/api/en/muscles/calves.json', '/api/en/categories/stretching.json'], exactNames: ['calf push stretch with hands against wall', 'standing gastrocnemius calf stretch'],
    step2At: 7.67, step3At: 14.80, onboardingSec: 23.22, practiceEndSec: 53.62, totalSec: 57.41,
    mode: 'hold', unilateral: true, reps: 2, moveSec: 4.0, holdSec: 8.0, relaxSec: 3.2,
    steps: [
      { tag: '1 / 3 · 起立准备', title: '双手扶稳桌沿，一脚向后迈开呈前后弓步', detail: '前腿屈膝，后腿伸直，两脚尖朝正前方。' },
      { tag: '2 / 3 · 发力与感受', title: '重心前移，后脚跟踩实地面拉开小腿肚', detail: '深层拉伸紧缩的腓肠肌与跟腱。' },
      { tag: '3 / 3 · 避坑红线', title: '后脚跟紧贴地面不抬起，脚尖勿外撇', detail: '左右腿各定格保持 8 秒。' }
    ]
  },
  eye_1: {
    id: 'eye_1', domainId: 'eye', domainName: '眼睛干涩', zhName: '坐姿六米远眺与完全眨眼', postureTag: '原位坐姿',
    eyePrompt: '请把视线移向 6 米外窗外或最远处 · 每隔几秒慢速完全闭眼一次',
    step2At: 11.78, step3At: 18.24, onboardingSec: 26.94, practiceEndSec: 48.94, totalSec: 52.78,
    mode: 'eye', unilateral: false, reps: 1, moveSec: 22.0, holdSec: 0, relaxSec: 0,
    steps: [
      { tag: '1 / 3 · 坐姿准备', title: '无需起身，靠稳椅背准备把视线移开屏幕', detail: '找一个窗外或房间最远处（6 米以外）的目标。' },
      { tag: '2 / 3 · 放松要点', title: '凝视远处松开睫状肌，配合慢速完全闭眼', detail: '每隔几秒把眼皮完全合拢再睁开，均匀刷新泪膜。' },
      { tag: '3 / 3 · 贴心提示', title: '接下来 22 秒别盯屏幕，建议开小喇叭听结束铃', detail: '保持静音时用余光看到打勾提示再收回视线即可。' }
    ]
  },
  eye_2: {
    id: 'eye_2', domainId: 'eye', domainName: '眼睛干涩', zhName: '坐姿搓热掌心闭眼温敷', postureTag: '原位坐姿',
    eyePrompt: '请闭上双眼 · 将搓热的掌心呈碗状虚扣在眼眶上静享温敷',
    step2At: 8.51, step3At: 15.32, onboardingSec: 23.72, practiceEndSec: 45.72, totalSec: 49.56,
    mode: 'eye', unilateral: false, reps: 1, moveSec: 22.0, holdSec: 0, relaxSec: 0,
    steps: [
      { tag: '1 / 3 · 搓热双掌', title: '无需起身，双手掌心快速对搓直到明显发热', detail: '手肘可轻支桌面省力。' },
      { tag: '2 / 3 · 闭眼温敷', title: '闭上双眼，双掌拢成小碗虚扣眼眶隔绝光线', detail: '让干涩双眼浸在温暖与黑暗中深呼吸放松。' },
      { tag: '3 / 3 · 避坑红线', title: '掌心虚扣在眉弓与颧骨上，切勿按压眼球', detail: '建议点开小喇叭，听到柔和结束提示音再睁眼。' }
    ]
  }
};

function getTodayKey() {
  const d = new Date();
  return `vibefit_v1_daily_${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function resolveSessionStatus(ctx) {
  try {
    const info = ctx?.sessions?.currentProvideInfo?.get?.() || ctx?.sessions?.active || null;
    if (!info) return 'idle';
    if (info.pendingApproval || info.status === 'approval' || info.waitingForApproval) return 'approval';
    if (info.running || info.status === 'running' || info.status === 'thinking' || info.status === 'working') return 'running';
  } catch (_e) {}
  return 'idle';
}

function resolveBundledAudioUrl(exId) {
  try {
    return new URL(`./assets/audio/${exId}.mp3`, import.meta.url).href;
  } catch (_e) {
    return `./assets/audio/${exId}.mp3`;
  }
}

export const name = 'dsh-plugin-vibefit-client';
export const inject = ['slots'];

export function createVibeFitOverlay(React, ctx) {
  const { createElement: h, useState, useEffect, useRef } = React;

  return function VibeFitOverlay() {
    const [viewMode, setViewMode] = useState('pill'); // 'pill' | 'hub' | 'practice'
    const [isMuted, setIsMuted] = useState(() => {
      try {
        const saved = JSON.parse(localStorage.getItem(getTodayKey()) || '{}');
        return typeof saved.isMuted === 'boolean' ? saved.isMuted : true;
      } catch (_e) { return true; }
    });
    const [completedDomains, setCompletedDomains] = useState(() => {
      try {
        const saved = JSON.parse(localStorage.getItem(getTodayKey()) || '{}');
        return Array.isArray(saved.completedDomains) ? saved.completedDomains : [];
      } catch (_e) { return []; }
    });
    const [currentExId, setCurrentExId] = useState('shoulder_1');
    const [gifMap, setGifMap] = useState({});
    const [celebrating, setCelebrating] = useState(false);
    const [, tickRender] = useState(0);

    const audioRef = useRef(null);
    const elapsedRef = useRef(0);
    const runningRef = useRef(false);
    const abortedTurnRef = useRef(false);
    const triggeredTurnRef = useRef(false);
    const waitSecRef = useRef(0);
    const lastInputRef = useRef(0);

    useEffect(() => {
      try {
        localStorage.setItem(getTodayKey(), JSON.stringify({ completedDomains, isMuted }));
      } catch (_e) {}
      if (audioRef.current) {
        audioRef.current.muted = isMuted;
        if (!isMuted && viewMode === 'practice' && runningRef.current) {
          if (Math.abs(audioRef.current.currentTime - elapsedRef.current) > 0.25) {
            try { audioRef.current.currentTime = elapsedRef.current; } catch (_e) {}
          }
          audioRef.current.play().catch(() => {});
        }
      }
    }, [completedDomains, isMuted, viewMode]);

    useEffect(() => {
      let alive = true;
      (async () => {
        const next = {};
        for (const id of Object.keys(EXERCISES)) {
          const ex = EXERCISES[id];
          if (ex.mode === 'eye') continue;
          for (const ep of ex.endpoints) {
            if (next[id]) break;
            for (const base of JSDELIVR_BASES) {
              try {
                const r = await fetch(base + ep);
                if (!r.ok) continue;
                const d = await r.json();
                const list = (Array.isArray(d) ? d : (d.exercises || d.data || [])).filter(isStrictlyStandingDeskSafe);
                const hit = list.find((it) => ex.exactNames.includes(String(it.name || '').toLowerCase()))
                  || list.find((it) => ex.exactNames.some((nm) => String(it.name || '').toLowerCase().includes(nm)));
                if (hit) {
                  next[id] = hit.gifUrl || `${base}/${String(hit.file || '').replace(/^\//, '')}`;
                  break;
                }
              } catch (_e) {}
            }
          }
        }
        if (alive) setGifMap(next);
      })();
      return () => { alive = false; };
    }, []);

    function startEx(exId) {
      triggeredTurnRef.current = true;
      setCurrentExId(exId);
      setCelebrating(false);
      elapsedRef.current = 0;
      runningRef.current = true;
      setViewMode('practice');
      if (audioRef.current) {
        audioRef.current.loop = false;
        audioRef.current.src = resolveBundledAudioUrl(exId);
        audioRef.current.muted = isMuted;
        audioRef.current.currentTime = 0;
        audioRef.current.play().catch(() => {});
      }
    }

    function pickRandomUnfinished(allowAll) {
      let pool = PAIN_DOMAINS.filter((d) => !completedDomains.includes(d.id));
      if (pool.length === 0) {
        if (!allowAll) return null;
        pool = PAIN_DOMAINS;
      }
      const dom = pool[Math.floor(Math.random() * pool.length)];
      return dom.moves[Math.floor(Math.random() * dom.moves.length)];
    }

    useEffect(() => {
      const onKey = () => { lastInputRef.current = Date.now(); };
      globalThis.addEventListener?.('keydown', onKey, { passive: true });

      const timer = setInterval(() => {
        const st = resolveSessionStatus(ctx);
        if (st === 'idle') {
          waitSecRef.current = 0;
          abortedTurnRef.current = false;
          triggeredTurnRef.current = false;
        } else if (st === 'running') {
          waitSecRef.current += 0.25;
          const idleInput = (Date.now() - lastInputRef.current) > 3500;
          if (waitSecRef.current >= GRACE_SECONDS && viewMode === 'pill' && !abortedTurnRef.current && !triggeredTurnRef.current && idleInput) {
            const nextId = pickRandomUnfinished(false);
            if (nextId) startEx(nextId);
          }
        }

        if (viewMode === 'practice' && runningRef.current && st !== 'approval') {
          const ex = EXERCISES[currentExId];
          const a = audioRef.current;
          if (a && !isMuted && !a.paused && !a.ended && Math.abs(a.currentTime - elapsedRef.current) < 1.2) {
            elapsedRef.current = a.currentTime;
          } else {
            elapsedRef.current += 0.25;
          }

          if (elapsedRef.current >= ex.practiceEndSec && !celebrating) {
            runningRef.current = false;
            triggeredTurnRef.current = true;
            setCelebrating(true);
            setCompletedDomains((prev) => prev.includes(ex.domainId) ? prev : [...prev, ex.domainId]);
            setTimeout(() => {
              setCelebrating(false);
              setViewMode('pill');
              if (audioRef.current && isMuted) audioRef.current.pause();
            }, 850);
          }
          tickRender((n) => n + 1);
        }
      }, 250);

      return () => {
        clearInterval(timer);
        globalThis.removeEventListener?.('keydown', onKey);
      };
    }, [viewMode, currentExId, isMuted, completedDomains, celebrating]);

    const ex = EXERCISES[currentExId];
    const t = elapsedRef.current;

    return h('div', { style: { position: 'fixed', right: '24px', bottom: '80px', zIndex: 9999, fontFamily: 'Inter, system-ui, sans-serif' } },
      h('audio', { ref: audioRef, preload: 'auto', muted: isMuted }),

      viewMode === 'pill' ? h('div', {
        onClick: () => setViewMode('hub'),
        style: {
          background: 'rgba(255,255,255,0.96)', color: '#0F172A', borderRadius: '9999px',
          padding: '8px 14px', fontSize: '12px', fontWeight: 500, cursor: 'pointer',
          boxShadow: '0 12px 30px -6px rgba(15,23,42,0.14), 0 0 0 1px rgba(15,23,42,0.08)',
          display: 'flex', alignItems: 'center', gap: '8px'
        }
      },
        h('span', { style: { width: '7px', height: '7px', borderRadius: '50%', background: '#0D9488' } }),
        h('span', null, completedDomains.length >= 5 ? '今日已放松' : '工位放松'),
        h('span', { style: { padding: '2px 6px', borderRadius: '999px', background: '#F1F5F9', fontSize: '11px', color: '#475569' } }, `${completedDomains.length}/5`)
      ) : null,

      viewMode === 'hub' ? h('div', {
        style: {
          width: '384px', background: '#FFFFFF', color: '#0F172A', borderRadius: '24px', overflow: 'hidden',
          boxShadow: '0 28px 70px -14px rgba(15,23,42,0.18), 0 0 0 1px rgba(15,23,42,0.08)'
        }
      },
        h('div', { style: { padding: '16px 20px 12px', borderBottom: '1px solid #F1F5F9', display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
          h('div', null,
            h('div', { style: { fontSize: '15px', fontWeight: 600 } }, `五大久坐痛点放松 (${completedDomains.length}/5)`),
            h('div', { style: { fontSize: '11px', color: '#94A3B8', marginTop: '2px' } }, '每日每项完成 1 次即止 · 中途退出不计完成')
          ),
          h('button', { onClick: () => setViewMode('pill'), style: { border: 'none', background: 'transparent', cursor: 'pointer', fontSize: '16px', color: '#94A3B8' } }, '×')
        ),
        h('div', { style: { padding: '12px 16px', maxHeight: '340px', overflowY: 'auto' } },
          PAIN_DOMAINS.map((d) => h('div', {
            key: d.id,
            style: { padding: '10px 12px', borderRadius: '14px', border: '1px solid #E2E8F0', marginBottom: '8px', background: completedDomains.includes(d.id) ? '#F0FDFA' : '#FFFFFF' }
          },
            h('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: '13px', fontWeight: 600, marginBottom: '6px' } },
              h('span', null, `${d.name} · ${d.sub}`),
              h('span', { style: { fontSize: '11px', color: completedDomains.includes(d.id) ? '#0D9488' : '#94A3B8' } }, completedDomains.includes(d.id) ? '✓ 已完成' : '待放松')
            ),
            h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '6px' } },
              d.moves.map((mId) => h('button', {
                key: mId,
                onClick: () => startEx(mId),
                style: { textAlign: 'left', padding: '6px 8px', borderRadius: '10px', border: '1px solid #E2E8F0', background: '#F8FAFC', cursor: 'pointer', fontSize: '11px', color: '#1E293B' }
              }, EXERCISES[mId].zhName))
            )
          ))
        )
      ) : null,

      viewMode === 'practice' ? h('div', {
        style: {
          width: '404px', background: '#FFFFFF', color: '#0F172A', borderRadius: '24px', overflow: 'hidden',
          boxShadow: '0 28px 70px -14px rgba(15,23,42,0.18), 0 0 0 1px rgba(15,23,42,0.08)'
        }
      },
        h('div', { style: { padding: '14px 18px 10px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
            h('span', { style: { fontSize: '11px', padding: '2px 8px', borderRadius: '999px', background: '#F1F5F9', color: '#475569' } }, ex.domainName),
            h('span', { style: { fontSize: '14px', fontWeight: 600 } }, ex.zhName)
          ),
          h('div', { style: { display: 'flex', gap: '4px', alignItems: 'center' } },
            h('button', {
              onClick: () => setIsMuted(!isMuted),
              title: isMuted ? '取消静音' : '静音',
              style: { width: '32px', height: '32px', borderRadius: '999px', border: 'none', cursor: 'pointer', background: isMuted ? 'transparent' : '#F0FDFA', color: isMuted ? '#94A3B8' : '#0D9488', fontSize: '14px' }
            }, isMuted ? '🔇' : '🔊'),
            h('button', {
              onClick: () => { abortedTurnRef.current = true; runningRef.current = false; if (audioRef.current) audioRef.current.pause(); setViewMode('pill'); },
              title: '关闭（未做完不计完成）',
              style: { width: '32px', height: '32px', borderRadius: '999px', border: 'none', cursor: 'pointer', background: 'transparent', color: '#94A3B8', fontSize: '16px' }
            }, '×')
          )
        ),
        h('div', { style: { width: '100%', height: t < ex.onboardingSec ? '156px' : '248px', background: '#FFFFFF', display: 'flex', alignItems: 'center', justifyContent: 'center', transition: 'height 0.3s ease' } },
          celebrating
            ? h('div', { style: { textAlign: 'center' } },
                h('div', { style: { fontSize: '16px', fontWeight: 600, color: '#0D9488' } }, `✓「${ex.domainName}」放松已完成`),
                h('div', { style: { fontSize: '12px', color: '#64748B', marginTop: '4px' } }, `今日保养进度 ${completedDomains.length}/5`)
              )
            : ex.mode === 'eye'
              ? h('div', { style: { padding: '0 24px', textAlign: 'center', color: '#0F766E', fontSize: '13px', fontWeight: 500 } }, ex.eyePrompt)
              : gifMap[ex.id]
                ? h('img', { src: gifMap[ex.id], alt: ex.zhName, style: { height: '100%', width: 'auto', maxWidth: '100%', objectFit: 'contain' } })
                : h('span', { style: { fontSize: '12px', color: '#94A3B8' } }, '正在加载动作示范...')
        ),
        t < ex.onboardingSec
          ? (() => {
              const sIdx = t < ex.step2At ? 0 : (t < ex.step3At ? 1 : 2);
              const curS = ex.steps[sIdx];
              return h('div', { style: { padding: '8px 18px 16px' } },
                h('div', { style: { padding: '12px 14px', borderRadius: '16px', background: '#F8FAFC', border: '1px solid #F1F5F9', marginBottom: '10px' } },
                  h('div', { style: { fontSize: '11px', fontWeight: 600, color: '#0D9488', marginBottom: '4px' } }, curS.tag),
                  h('div', { style: { fontSize: '14px', fontWeight: 600, marginBottom: '4px' } }, curS.title),
                  h('div', { style: { fontSize: '12px', color: '#64748B', lineHeight: 1.5 } }, curS.detail)
                ),
                h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
                  h('span', { style: { fontSize: '11px', color: '#94A3B8' } }, `${Math.max(1, Math.ceil(ex.onboardingSec - t))}s 后进入纯净跟练`),
                  h('button', {
                    onClick: () => {
                      elapsedRef.current = ex.onboardingSec;
                      if (audioRef.current) { try { audioRef.current.currentTime = ex.onboardingSec; } catch (_e) {} }
                      tickRender((n) => n + 1);
                    },
                    style: { padding: '6px 12px', borderRadius: '10px', background: '#0F172A', color: '#FFFFFF', border: 'none', fontSize: '12px', cursor: 'pointer' }
                  }, '跳过要点 →')
                )
              );
            })()
          : h('div', { style: { padding: '12px 20px 14px', borderTop: '1px solid #F1F5F9', display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
              h('div', { style: { fontSize: '28px', fontWeight: 600, fontVariantNumeric: 'tabular-nums' } },
                `${String(Math.max(0, Math.ceil(ex.practiceEndSec - t))).padStart(2, '0')}s`
              ),
              h('span', { style: { fontSize: '12px', padding: '4px 10px', borderRadius: '8px', background: '#0D9488', color: '#FFFFFF', fontWeight: 600 } }, '沉浸跟练中')
            )
      ) : null
    );
  };
}

export function apply(ctx) {
  if (!ctx?.slots?.register) return;
  const React = globalThis.React;
  if (!React) return;
  const Comp = createVibeFitOverlay(React, ctx);
  ctx.slots.register('shell.overlay', {
    id: 'vibefit-rehab-island',
    order: 90,
    render: () => React.createElement(Comp)
  });
}

if (globalThis.__ModuleLoader__?.load) {
  globalThis.__ModuleLoader__.load('dsh-plugin-vibefit', (require) => {
    let React = globalThis.React;
    try { if (!React) React = require('react'); } catch (_e) {}
    return {
      name: 'dsh-plugin-vibefit-client',
      inject: ['slots'],
      apply(ctx) {
        if (!React || !ctx?.slots?.register) return;
        const Comp = createVibeFitOverlay(React, ctx);
        ctx.slots.register('shell.overlay', {
          id: 'vibefit-rehab-island',
          order: 90,
          render: () => React.createElement(Comp)
        });
      }
    };
  });
}
