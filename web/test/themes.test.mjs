import test from 'node:test';
import assert from 'node:assert/strict';
import { parseThemes } from '../tools/themes.mjs';
import { RAW, theme, rgb, THEME_COUNT } from '../static/js/themes.js';

test('themes.js is the cart\'s theme table (src/theme.c)', () => {
  const cart = parseThemes();
  assert.equal(cart.length, 9);
  assert.deepEqual(RAW, cart);
});

test('colours and the palette contract', () => {
  assert.deepEqual(rgb(0x0E0), [0, 1, 0]);
  assert.deepEqual(rgb(0xE00), [0, 0, 1]);
  assert.equal(THEME_COUNT, 9);
  const classic = theme(0), stars = theme(1), pocket = theme(6);
  assert.equal(classic.name, 'CLASSIC'); assert.equal(classic.sweep, true);
  assert.deepEqual(classic.textMid, rgb(0xEE0));          // cyan
  assert.deepEqual(classic.glow[0], rgb(0x8E8));
  assert.equal(stars.leader, true);
  assert.deepEqual(stars.glow[0], stars.bg, 'no sweep: the glow slots take the background');
  assert.equal(pocket.light, true); assert.equal(classic.light, false);
  assert.equal(theme(9).name, 'CLASSIC', 'wraps');
});
