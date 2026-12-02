import assert from 'node:assert/strict';
import test from 'node:test';
import { runUnitTestBatches } from '../scripts/test-unit.mjs';

test('unit test runner always runs both batches and aggregates failures', () => {
  const invocations: string[][] = [];
  const exitCode = runUnitTestBatches(
    (_command, args) => {
      invocations.push(args as string[]);
      return { status: invocations.length === 1 ? 1 : 0, error: undefined } as never;
    },
    () => {},
  );

  assert.equal(invocations.length, 2);
  assert.ok(invocations[0].some((arg) => arg.endsWith('.test.ts')));
  assert.ok(invocations[1].some((arg) => arg.endsWith('.test.mjs')));
  assert.equal(exitCode, 1);
});
