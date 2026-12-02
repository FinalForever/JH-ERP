import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const testsDir = path.join(repoRoot, 'tests');
const tsxCli = require.resolve('tsx/cli');

function testFiles(extension) {
  return readdirSync(testsDir)
    .filter((name) => name.endsWith(`.test.${extension}`))
    .sort()
    .map((name) => path.join(testsDir, name));
}

export function runUnitTestBatches(run = spawnSync, report = console.log) {
  const batches = [
    // React test-renderer suites intermittently lose act() under parallel worker fan-out.
    { label: 'TypeScript', args: [tsxCli, '--test', '--test-concurrency=1', ...testFiles('ts')] },
    { label: 'Node.js', args: ['--test', ...testFiles('mjs')] },
  ];
  let failed = false;

  for (const batch of batches) {
    report(`\n=== ${batch.label} unit tests ===`);
    const result = run(process.execPath, batch.args, { cwd: repoRoot, stdio: 'inherit' });
    const status = result.error ? 1 : (typeof result.status === 'number' ? result.status : 1);
    if (result.error) report(`${batch.label} tests could not start: ${result.error.message}`);
    report(`=== ${batch.label} unit tests exit: ${status} ===`);
    if (status !== 0) failed = true;
  }

  return failed ? 1 : 0;
}

const thisFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === thisFile) {
  process.exitCode = runUnitTestBatches();
}
