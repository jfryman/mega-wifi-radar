import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { render, parseAirports } from '../tools/airports.mjs';

test('airports.json is the cart\'s airport table (run: node tools/airports.mjs)', () => {
  const have = readFileSync(fileURLToPath(new URL('../static/airports.json', import.meta.url)), 'utf8');
  assert.equal(have, render());
  const list = parseAirports();
  assert.ok(list.length > 1000);
  assert.deepEqual(list.find((a) => a[0] === 'KBNA').slice(1, 3), [36.1245, -86.6782]);
});
