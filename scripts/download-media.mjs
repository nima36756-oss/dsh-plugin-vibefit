#!/usr/bin/env node
// Downloads the 5 verified ExerciseGymGifsDB GIFs reused in VibeFit v2 (H1-H5) into ../visuals/gifs/
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(__dirname, '../visuals/gifs');
const BASES = [
  'https://cdn.jsdelivr.net/gh/JahelCuadrado/ExerciseGymGifsDB@v1.1.0',
  'https://cdn.jsdelivr.net/gh/JahelCuadrado/ExerciseGymGifsDB@main'
];

const TARGETS = [
  { file: 'shoulder_1.gif', id: 'neck_side_stretch', ep: '/api/en/muscles/levator-scapulae.json', match: 'side push neck stretch' },
  { file: 'waist_1.gif', id: 'side_stretch', ep: '/api/en/categories/stretching.json', match: 'standing lateral stretch' },
  { file: 'shoulder_2.gif', id: 'upper_back_stretch', ep: '/api/en/muscles/upper-back.json', match: 'upper back stretch' },
  { file: 'finger_1.gif', id: 'wrist_flexor_stretch', ep: '/api/en/muscles/forearms.json', match: 'side wrist pull stretch' },
  { file: 'leg_1.gif', id: 'calf_raise', ep: '/api/en/muscles/calves.json', match: 'bodyweight standing calf raise' }
];

async function main() {
  await fs.mkdir(OUT, { recursive: true });
  for (const t of TARGETS) {
    for (const base of BASES) {
      const r = await fetch(base + t.ep);
      if (!r.ok) continue;
      const d = await r.json();
      const list = Array.isArray(d) ? d : (d.exercises || d.data || []);
      const hit = list.find((x) => String(x.name || '').toLowerCase().includes(t.match));
      if (!hit) continue;
      const url = hit.gifUrl || `${base}/${String(hit.file || '').replace(/^\//, '')}`;
      const bin = Buffer.from(await (await fetch(url)).arrayBuffer());
      await fs.writeFile(path.join(OUT, t.file), bin);
      console.log(`Saved ${t.file} (${t.id}) <- ${hit.name}`);
      break;
    }
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
