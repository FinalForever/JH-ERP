import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const renderer = readFileSync('src/components/print/PrintRenderer.tsx', 'utf8');

test('dynamic print measurements run after CSP styles and font readiness, not in an early layout effect', () => {
  assert.match(renderer, /useEffect\(\(\) => \{/);
  assert.doesNotMatch(renderer, /useLayoutEffect/);
  assert.match(renderer, /document\.fonts\?\.ready/);
  assert.match(renderer, /window\.requestAnimationFrame/);
  assert.match(renderer, /data-print-measurement-ready=\{rowMeasurementReady \? 'true' : 'false'\}/);
});

test('dynamic print measurements refresh on image/size changes, compare before setting state, and clean up observers', () => {
  assert.match(renderer, /new ResizeObserver\(schedule\)/);
  assert.match(renderer, /image\.addEventListener\('load', schedule, \{ once: true \}\)/);
  assert.match(renderer, /previous\.every\(\(v, i\) => Math\.abs\(v - next\[i\]\) < 0\.01\)/);
  assert.match(renderer, /observer\?\.disconnect\(\)/);
  assert.match(renderer, /window\.cancelAnimationFrame\(frame\)/);
  assert.match(renderer, /cancelled = true/);
  assert.match(renderer, /\[measureRowHeights, measureTableHeights, context\.items, rawTemplate, sheetsSignature, template\.widthMm, template\.heightMm, scale, fontFamilyOverride, boldOverride\]/);
});
