import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * v2.1.94（第二批）回归单测：31 项清单第一批里的桌面部分（第 13、14 项）
 *
 *  13. 原生打印用系统目录的绝对路径调 PowerShell（不再按 PATH 查 powershell.exe）
 *  14. 只有子进程 code === 0 且打印结果成功时才记住新编译的 DLL 哈希；同目录的原生打印/编译串行执行
 */

const read = (relativePath: string) => fs.readFileSync(relativePath, 'utf8');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const nativePrint = require('../desktop/native-print.js') as {
  runNativePrint: (job: Record<string, unknown>, deps: Record<string, unknown>) => Promise<Record<string, unknown>>;
  nativeSourceHash: (fsModule: typeof fs) => string;
};

type SpawnRecord = { cmd: string; args: string[] };

/** 一次「成功编译 + 打印」的假子进程：写结果文件、DLL 与 HashOut */
function fakeChild(options: {
  spawns: SpawnRecord[];
  result: Record<string, unknown>;
  code?: number;
  delayMs?: number;
  onSpawn?: () => void;
  onClose?: () => void;
}) {
  return {
    spawn(cmd: string, args: string[]) {
      options.spawns.push({ cmd, args });
      options.onSpawn?.();
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => void };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => undefined;
      const job = JSON.parse(fs.readFileSync(args[args.indexOf('-Job') + 1], 'utf8')) as Record<string, unknown> & { resultPath: string };
      const dllPath = args[args.indexOf('-Cache') + 1];
      const hashOut = args[args.indexOf('-HashOut') + 1];
      const dllContent = `dll-${Date.now()}-${Math.random()}`;
      fs.writeFileSync(dllPath, dllContent);
      fs.writeFileSync(hashOut, crypto.createHash('sha256').update(dllContent).digest('hex'));
      fs.writeFileSync(job.resultPath, JSON.stringify(options.result));
      setTimeout(() => {
        options.onClose?.();
        child.emit('close', options.code ?? 0);
      }, options.delayMs ?? 0);
      return child;
    },
  };
}

test('v2.1.94-b2 #13 原生打印用系统目录的结对路径调用 PowerShell', () => {
  const source = read('desktop/native-print.js');
  assert.match(
    source,
    /const powershellExe = path\.join\(process\.env\.SystemRoot \|\| 'C:\\\\Windows', 'System32', 'WindowsPowerShell', 'v1\.0', 'powershell\.exe'\);/,
  );
  assert.match(source, /childProcess\.spawn\(powershellExe, args, \{ windowsHide: true \}\)/);
  assert.doesNotMatch(source, /spawn\('powershell\.exe'/, '不再按 PATH 解析可执行文件');

  // 实际传给 spawn 的第一个参数是绝对路径（path.join 在 win32 口径下拼出 System32 目录）
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jh-native-abs-'));
  const spawns: SpawnRecord[] = [];
  const childProcess = fakeChild({ spawns, result: { ok: true, engine: 'gdi', pages: 1 } });
  return nativePrint
    .runNativePrint({ printer: 'P1' }, { fs, childProcess, workDir, platform: 'win32' })
    .then(() => {
      assert.equal(spawns.length, 1);
      assert.match(spawns[0].cmd, /System32[\\/]WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/);
      fs.rmSync(workDir, { recursive: true, force: true });
    });
});

test('v2.1.94-b2 #14 只有 code === 0 且打印成功才记住新编译的 DLL 哈希', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jh-native-trust-'));
  const anchors = new Map<string, string>();
  const nativeTrust = {
    get: (key: string) => anchors.get(key) ?? null,
    set: (key: string, value: string) => { anchors.set(key, value); },
  };
  const sourceHash = nativePrint.nativeSourceHash(fs);
  const spawns: SpawnRecord[] = [];
  try {
    // ① ps1 报失败（code 0）：不记住哈希，锚点保持为空
    const failed = await nativePrint.runNativePrint({ printer: 'P1' }, {
      fs, childProcess: fakeChild({ spawns, result: { ok: false, error: '打印机未响应' } }), workDir, platform: 'win32', nativeTrust,
    });
    assert.equal(failed.ok, false);
    assert.equal(anchors.size, 0, '打印失败不得写入可信锚点');

    // ② 退出码非 0（即使 result 报 ok）：同样不记住
    const nonZero = await nativePrint.runNativePrint({ printer: 'P1' }, {
      fs, childProcess: fakeChild({ spawns, result: { ok: true, engine: 'gdi' }, code: 1 }), workDir, platform: 'win32', nativeTrust,
    });
    assert.equal(nonZero.ok, false);
    assert.equal(anchors.size, 0, '退出码非 0 不得写入可信锚点');

    // ③ 正常成功：记住哈希，且与磁盘上的 DLL 一致
    const ok = await nativePrint.runNativePrint({ printer: 'P1' }, {
      fs, childProcess: fakeChild({ spawns, result: { ok: true, engine: 'gdi', pages: 1 } }), workDir, platform: 'win32', nativeTrust,
    });
    assert.equal(ok.ok, true);
    const anchor = anchors.get(sourceHash);
    assert.match(String(anchor), /^[0-9a-f]{64}$/);
    const dir = fs.readdirSync(workDir).find((name) => name.startsWith('gdi-'))!;
    const dll = path.join(workDir, dir, 'JhGdiPrint.dll');
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(dll)).digest('hex'), anchor);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('v2.1.94-b2 #14 同一缓存目录下的原生打印串行执行（并发打印不会同时编译同一个 DLL）', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jh-native-serial-'));
  const spawns: SpawnRecord[] = [];
  let active = 0;
  let maxActive = 0;
  const childProcess = fakeChild({
    spawns,
    result: { ok: true, engine: 'gdi', pages: 1 },
    delayMs: 40,
    onSpawn: () => { active += 1; maxActive = Math.max(maxActive, active); },
    onClose: () => { active -= 1; },
  });
  try {
    const run = (printer: string) => nativePrint.runNativePrint({ printer }, { fs, childProcess, workDir, platform: 'win32' });
    const results = await Promise.all([run('P1'), run('P2'), run('P3')]);
    assert.equal(results.length, 3);
    assert.ok(results.every((r) => r.ok === true));
    assert.equal(spawns.length, 3);
    assert.equal(maxActive, 1, '同一目录同时只能有一个子进程在跑');

    // 任务文件用完即删，没有残留
    const dir = fs.readdirSync(workDir).find((name) => name.startsWith('gdi-'))!;
    assert.equal(fs.readdirSync(path.join(workDir, dir)).filter((f) => f.startsWith('job-')).length, 0);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('v2.1.94-b2 #14 前一次失败不会卡住后续打印（队列出错也继续）', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jh-native-serial2-'));
  const spawns: SpawnRecord[] = [];
  const failing = fakeChild({ spawns, result: { ok: false, error: '打印失败' } });
  let calls = 0;
  const childProcess = {
    spawn(cmd: string, args: string[]) {
      calls += 1;
      return failing.spawn(cmd, args);
    },
  };
  try {
    const first = nativePrint.runNativePrint({ printer: 'P1' }, { fs, childProcess, workDir, platform: 'win32' });
    const second = nativePrint.runNativePrint({ printer: 'P2' }, { fs, childProcess, workDir, platform: 'win32' });
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.ok, false);
    assert.equal(b.ok, false);
    assert.equal(calls, 2, '第二次仍然照常发起（队列没被第一次的失败堵住）');
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
