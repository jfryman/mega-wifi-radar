// Writes static/airports.json from the cart's airport table (src/airports.c, OurAirports, public domain):
// [[icao, lat, lon, name], ...]. test/airports.test.mjs fails when the two drift. Run: node tools/airports.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function parseAirports() {
  const src = readFileSync(fileURLToPath(new URL('../../src/airports.c', import.meta.url)), 'utf8');
  return [...src.matchAll(/\{\s*"(\w{4})",\s*(-?\d+),\s*(-?\d+),\s*"([^"]*)"\s*\}/g)]
    .map((m) => [m[1], Number(m[2]) / 1e4, Number(m[3]) / 1e4, m[4].trim()]);
}
export const render = () => `[\n${parseAirports().map((a) => JSON.stringify(a)).join(',\n')}\n]\n`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(fileURLToPath(new URL('../static/airports.json', import.meta.url)), render());
}
