export type TestBatchRunner = (
  command: string,
  args: string[],
  options: { cwd: string; stdio: 'inherit' },
) => { status: number | null; error?: Error };

export function runUnitTestBatches(
  run?: TestBatchRunner,
  report?: (message: string) => void,
): number;
