import assert from 'node:assert/strict';
import test from 'node:test';
import type { CSSProperties } from 'react';
import { CspStyleSheetBuilder, sanitizeCspStyleSheet } from '../src/lib/csp-style-sheet';

test('controlled style builder emits stable hashed classes and nonce stylesheet rules', () => {
  const builder = new CspStyleSheetBuilder();
  const first = builder.className({ position: 'absolute', left: '3.5mm', top: '2mm', width: '40mm', zIndex: 12 });
  const same = builder.className({ position: 'absolute', left: '3.5mm', top: '2mm', width: '40mm', zIndex: 12 });
  const grid = builder.className({ backgroundImage: 'radial-gradient(#cbd5e1 1px, transparent 1px)', backgroundSize: '7.56px 7.56px' });
  assert.equal(first, same);
  assert.match(first, /^jh-csp-[a-f0-9]{16}$/);
  assert.match(grid, /^jh-csp-[a-f0-9]{16}$/);
  assert.equal(builder.toCss().split(`.${first}{`).length - 1, 1);
  assert.equal(sanitizeCspStyleSheet(builder.toCss()), builder.toCss());
});

test('controlled styles reject arbitrary properties, network URLs, and forged hashed rules', () => {
  const builder = new CspStyleSheetBuilder();
  assert.throws(() => builder.className({ color: 'red; position:fixed' } as CSSProperties));
  assert.throws(() => builder.className({ backgroundImage: 'url(https://example.test/track)' }));
  assert.equal(sanitizeCspStyleSheet('.jh-csp-0000000000000000{background-image:url(https://example.test/x)!important}'), '');
});
