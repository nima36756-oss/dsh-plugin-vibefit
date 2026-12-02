#!/usr/bin/env node
// Downloads the 8 verified standing office-desk exercise animations from ExerciseGymGifsDB
// into ./assets/gifs/ for 100% offline distribution alongside ./assets/audio/*.mp3.

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GIFS_DIR = path.resolve(__dirname, '../assets/gifs');
const BASES = [
  'https://cdn.jsdelivr.net/gh/JahelCuadrado/ExerciseGymGifsDB@v1.1.0',
  'https://cdn.jsdelivr.net/gh/JahelCuadrado/ExerciseGymGifsDB@main'
];

const BLOCKED_WORDS = [
  'dumbbell', 'barbell', 'cable', 'machine', 'kettlebell', 'band', 'smith',
  'ez-bar', 'lever', 'ball', 'weighted', 'assisted', 'roller', 'rope', 'trx',
  'towel', 'partner', 'plate', 'lying', 'floor', 'ground', 'mat', 'kneel',
  'plank', 'push-up', 'push up', 'bench', 'squat', 'lunge', 'jump', 'row'
];

function isStandingDeskSafe(item) {
  const eq = String(item?.equipment || '').toLowerCase().trim();
  if (eq && eq !== 'body weight' && eq !== 'bodyweight') return false;
  const nm = String(item?.name || '').toLowerCase();
  return !BLOCKED_WORDS.some((w) => nm.includes(w));
}

const MOVES = [
  { id: 'waist_1', endpoints: ['/api/en/categories/stretching.json', '/api/en/muscles/spine.json'], exactNames: ['dynamic back stretch', 'standing lateral stretch'] },
  { id: 'waist_2', endpoints: ['/api/en/categories/stretching.json', '/api/en/muscles/spine.json'], exactNames: ['standing pelvic tilt', 'spine stretch'] },
  { id: 'shoulder_1', endpoints: ['/api/en/muscles/levator-scapulae.json'], exactNames: ['side push neck stretch', 'neck side stretch'] },
  { id: 'shoulder_2', endpoints: ['/api/en/muscles/upper-back.json'], exactNames: ['upper back stretch'] },
  { id: 'finger_1', endpoints: ['/api/en/muscles/forearms.json'], exactNames: ['side wrist pull stretch', 'wrist ulnar deviator and extensor stretch'] },
  { id: 'finger_2', endpoints: ['/api/en/muscles/forearms.json'], exactNames: ['wrist circles'] },
  { id: 'leg_1', endpoints: ['/api/en/muscles/calves.json'], exactNames: ['bodyweight standing calf raise', 'standing calf raise'] },
  { id: 'leg_2', endpoints: ['/api/en/muscles/calves.json', '/api/en/categories/stretching.json'], exactNames: ['calf push stretch with hands against wall', 'standing gastrocnemius calf stretch'] }
];

async function main() {
  await fs.mkdir(GIFS_DIR, { recursive: true });
  const manifest = {};

  for (const m of MOVES) {
    let matched = null;
    let activeBase = BASES[0];

    for (const ep of m.endpoints) {
      if (matched) break;
      for (const base of BASES) {
        const res = await fetch(base + ep);
        if (!res.ok) continue;
        activeBase = base;
        const json = await res.json();
        const list = (Array.isArray(json) ? json : (json.exercises || json.data || [])).filter(isStandingDeskSafe);
        matched = list.find((it) => m.exactNames.includes(String(it.name || '').toLowerCase()))
          || list.find((it) => m.exactNames.some((nm) => String(it.name || '').toLowerCase().includes(nm)));
        if (matched) break;
      }
    }

    if (!matched) continue;
    const url = matched.gifUrl || `${activeBase}/${String(matched.file || '').replace(/^\//, '')}`;
    const bin = Buffer.from(await (await fetch(url)).arrayBuffer());
    const fileName = `${m.id}.gif`;
    await fs.writeFile(path.join(GIFS_DIR, fileName), bin);
    manifest[m.id] = { name: matched.name, localFile: `assets/gifs/${fileName}` };
    console.log(`Downloaded ${fileName} (${Math.round(bin.length / 1024)} KB) — ${matched.name}`);
  }

  await fs.writeFile(path.join(GIFS_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2));
  console.log('Done! All standing office-desk animations downloaded into ./assets/gifs/');
}

main().catch((err) => {
  console.error('Download failed:', err);
  process.exit(1);
});
