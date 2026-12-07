import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CspNonceProvider, CspStyled } from '../src/lib/csp-nonce';

test('duplicate CSP styles retain one rule and do not rebuild the sheet each time', () => {
  const source = readFileSync('src/lib/csp-nonce.tsx', 'utf8');
  assert.match(source, /if \(className && !this\.registeredClasses\.has\(className\)\)/);
  const html = renderToStaticMarkup(
    React.createElement(
      CspNonceProvider,
      { nonce: 'abcdefghijklmnopqrstuv' } as React.ComponentProps<typeof CspNonceProvider>,
      React.createElement('div', null, ...Array.from({ length: 100 }, (_, index) =>
        React.createElement(CspStyled, { as: 'span', key: index, cssStyle: { color: 'red' } }, String(index)),
      )),
    ),
  );
  const classes = [...html.matchAll(/class="(jh-csp-[0-9a-f]+)"/g)].map((match) => match[1]);
  assert.equal(classes.length, 100);
  assert.equal(new Set(classes).size, 1);
  assert.equal(html.split(`.${classes[0]}{`).length - 1, 1);
  assert.match(html, /color:red!important/);
});
