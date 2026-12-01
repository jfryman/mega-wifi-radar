// Parses src/theme.c (the cart's nine themes) into plain data. Used by test/themes.test.mjs to hold
// static/js/themes.js to the cart, and to print that file's table: node tools/themes.mjs
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function parseThemes(src = readFileSync(fileURLToPath(new URL('../../src/theme.c', import.meta.url)), 'utf8')) {
  const out = [];
  const body = src.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const m of body.matchAll(/\[THEME_(\w+)\]\s*=\s*\{([\s\S]*?)\n    \},/g)) {
    const t = m[2];
    const words = (s) => s.split(',').map((x) => x.trim()).filter(Boolean).map(Number);
    const pal = [...t.match(/\.pal\s*=\s*\{([\s\S]*?)\n        \},/)[1].matchAll(/\{([^{}]*)\}/g)].map((p) => words(p[1]));
    const glow = words(t.match(/\.glow\s*=\s*\{([^}]*)\}/)[1]);
    while (glow.length < 9) glow.push(0);
    const flag = (n) => new RegExp(`\\.${n}\\s*=\\s*TRUE`).test(t);
    out.push({ name: t.match(/\.name\s*=\s*"(\w+)"/)[1], pal, glow, sweep: flag('sweep'), blipFade: flag('blip_fade'),
      leader: flag('leader') });
  }
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const hx = (v) => '0x' + v.toString(16).toUpperCase().padStart(3, '0');
  for (const t of parseThemes()) {
    console.log(`  { name: '${t.name}', sweep: ${t.sweep}, blipFade: ${t.blipFade}, leader: ${t.leader},`);
    console.log(`    pal: [\n${t.pal.map((p) => `      [${p.map(hx).join(', ')}],`).join('\n')}\n    ],`);
    console.log(`    glow: [${t.glow.map(hx).join(', ')}] },`);
  }
}
