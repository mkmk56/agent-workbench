/**
 * Contract checks for the glass surfaces + loading modes (2026-11-26).
 *
 * These lock the values the design brief pins down, so a later refactor cannot
 * quietly drop the recipe or break an animation red line:
 *  - glass: blur(28px) saturate(170%), the exact tint, inset 1px highlight;
 *    bubbles and the HUD must not opt in;
 *  - skeleton sweep: 1500ms, transform-only, reduced-motion off switch;
 *  - progress: 600ms cubic-bezier(0.33, 1, 0.68, 1), no width animation;
 *  - blur-up: 300ms cubic-bezier(0.16, 1, 0.3, 1);
 *  - no `transition: all` anywhere in the styles that carry these changes.
 *
 * Run with: npm run test:chat   (node --test, no new dependencies)
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const brand = readFileSync(new URL('../src/styles/brand.css', import.meta.url), 'utf8');
const chat = readFileSync(new URL('../src/styles/chat.css', import.meta.url), 'utf8');
const css = `${brand}\n${chat}`;

test('glass recipe is the approved five-step filter + tint + highlight', () => {
  assert.match(brand, /--glass-filter: blur\(28px\) saturate\(170%\);/);
  assert.match(brand, /--glass-fill: rgb\(255 255 255 \/ 10%\);/);
  assert.match(brand, /--glass-ring: inset 1px 1px 0 #fff8;/);
});

test('glass is applied to cards and the sidebar columns', () => {
  for (const selector of [
    '.nav-rail',
    '.chat-sidebar',
    '.section',
    '.panel',
    '.rail-card',
    '.chat-recent__card',
    '.file-card',
  ]) {
    const block = new RegExp(
      `${selector.replace('.', '\\.')}[^{]*\\{[^}]*background: var\\(--glass-fill\\)`,
    );
    assert.match(css, block, `${selector} should use the glass fill`);
  }
});

test('bubbles and the HUD never take glass', () => {
  const bubbleBlocks = css.match(/\.(chat-bubble|hud)[^{]*\{[^}]*\}/g) ?? [];
  for (const block of bubbleBlocks) {
    assert.doesNotMatch(block, /backdrop-filter/, 'identity bubbles / HUD stay solid');
  }
});

test('skeleton sweep is 1500ms, transform-only and disabled by reduced motion', () => {
  assert.match(brand, /animation: skeleton-sweep 1500ms linear infinite;/);
  assert.match(brand, /@keyframes skeleton-sweep \{/);
  const sweep = brand.match(/@keyframes skeleton-sweep \{[^}]*\}[^}]*\}[^}]*\}/)?.[0] ?? '';
  assert.match(sweep, /transform: translateX/);
  assert.doesNotMatch(sweep, /(width|left|top|margin|padding):/);
  assert.match(brand, /\.skeleton__sweep \{\s*animation: none;/);
});

test('progress bar uses the 600ms curve and never animates width', () => {
  assert.match(brand, /transition: transform 600ms cubic-bezier\(0\.33, 1, 0\.68, 1\);/);
  assert.doesNotMatch(brand, /transition: width/);
  assert.doesNotMatch(css, /\.attach-item__progress/);
});

test('blur-up runs 300ms with the image curve', () => {
  assert.match(brand, /filter 300ms cubic-bezier\(0\.16, 1, 0\.3, 1\)/);
  assert.match(brand, /\.blur-up\.is-loaded \{/);
});

test('no transition: all declaration in the touched styles', () => {
  assert.doesNotMatch(css, /^\s*transition:\s*all\b/m);
});

test('the light recipe keeps the tint visible on the paper page', () => {
  // 10% white over a #F2F3F4 page is invisible, so the light block uses a
  // stronger tint; this pins the decision so it cannot drift back silently.
  const lightBlock = brand.slice(0, brand.indexOf('html[data-theme="dark"]'));
  assert.match(lightBlock, /--glass-fill: rgb\(255 255 255 \/ 62%\);/);
  assert.match(lightBlock, /--glass-ring: inset 1px 1px 0 rgb\(255 255 255 \/ 95%\);/);
});

test('the locked overlay uses the recipe plus the SVG refraction filter', () => {
  assert.match(brand, /\.glass-lock \{\s*background: var\(--glass-fill\);/);
  assert.match(brand, /\.glass-lock \{[^}]*filter: url\(#workbench-glass-refract\)/);
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(html, /filter id="workbench-glass-refract"/);
  assert.match(html, /type="fractalNoise"/);
  assert.match(html, /baseFrequency="0\.015 0\.03"/);
  assert.match(html, /scale="8"/);
});

test('reduced motion keeps the skeleton still and drops the blur filter', () => {
  const reduced = brand.slice(brand.indexOf('@media (prefers-reduced-motion: reduce)'));
  assert.match(reduced, /\.skeleton__sweep \{\s*animation: none;/);
  assert.match(reduced, /\.progress__fill \{\s*transition: none;/);
  assert.match(reduced, /\.blur-up \{\s*filter: none;/);
});

test('glass never leaks onto the HUD stylesheet', () => {
  const hud = readFileSync(new URL('../src/styles/hud.css', import.meta.url), 'utf8');
  assert.doesNotMatch(hud, /backdrop-filter|--glass-/);
});

test('a frosted card keeps a stronger hover tint in both themes', () => {
  // Dark must go brighter than the resting frost; light keeps the app's
  // "hover is the warmer tint" language. Both are pinned so neither drifts.
  const lightBlock = brand.slice(0, brand.indexOf('html[data-theme="dark"]'));
  assert.match(lightBlock, /--glass-fill-hover: #e7e3d9;/);
  assert.match(brand, /--glass-fill-hover: rgb\(255 255 255 \/ 16%\);/);
  assert.match(chat, /\.chat-recent__card:hover \{[^}]*background: var\(--glass-fill-hover\)/);
});