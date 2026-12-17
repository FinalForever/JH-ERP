// v2.2.10 移动端回归：本批第 5、6、10 项
//
// 5. `WebEntry.byBarcode()`：入口清挂起的防抖 / 回车待办 / 「搜索中」，取新序号；条码结果回来先校验序号，
//    多规格分支顺带清掉上一次的搜索错误态。
// 6. Android 返回键：锁屏遮罩拦截时 stopImmediatePropagation，栈监听器再认一次 defaultPrevented。
// 10. 原生桥 getServerUrl()：空结果 / 异常不再永久负缓存（用户填好地址后不用重启 App）。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const codeOnly = (source) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/^\s*\/\/.*$/gm, '');

function sliceBetween(source, start, end) {
  const from = source.indexOf(start);
  assert.ok(from >= 0, `源码里找不到起点：${start}`);
  if (!end) return source.slice(from);
  const to = source.indexOf(end, from + start.length);
  assert.ok(to > from, `源码里找不到终点：${end}`);
  return source.slice(from, to);
}

const webEntry = '../app/src/components/WebEntry.tsx';

// ================================================================ 5. 条码查询与防抖搜索的竞态

test('v2.2.10 #5 byBarcode 入口先取消挂起的防抖/回车待办与搜索态，并以新序号占用搜索通道', () => {
  const raw = read(webEntry);
  const body = sliceBetween(raw, 'async function byBarcode(key: string, code: string) {', '// v2.1.91：采购单价按 sensitive.purchasePrice');

  const clearTimerAt = body.indexOf('if (timer.current) { window.clearTimeout(timer.current); timer.current = null; }');
  const clearPendingAt = body.indexOf('pendingPick.current = null;');
  const clearSearchingAt = body.indexOf('setSearching(false);');
  const newSeqAt = body.indexOf('const id = ++seq.current;');
  const awaitAt = body.indexOf('await resolveBarcode');
  assert.ok(clearTimerAt > 0, '入口要清掉挂起的防抖定时器');
  assert.ok(clearPendingAt > clearTimerAt, '入口要清掉回车待办');
  assert.ok(clearSearchingAt > clearPendingAt, '入口要把「搜索中」结束掉');
  assert.ok(newSeqAt > clearSearchingAt, '入口要取新序号');
  assert.ok(awaitAt > newSeqAt, '取序号后才能发条码请求');

  // 条码结果回来先校验序号，再更新任何状态
  const afterAwait = body.slice(body.indexOf('await resolveBarcode'));
  const guardAt = afterAwait.indexOf('if (id !== seq.current) return;');
  const firstWriteAt = afterAwait.indexOf("if (result.kind === 'variant')");
  assert.ok(guardAt > 0, '结果回来要校验序号');
  assert.ok(guardAt < firstWriteAt, '校验要排在所有状态写入之前');

  // catch 分支同样不能给已作废的请求弹错误
  const catchBlock = sliceBetween(body, '} catch (err) {', '}');
  assert.match(catchBlock, /if \(id !== seq\.current\) return;/, '失败分支也要校验序号');

  // 多规格分支顺带清掉上一轮的搜索错误（旧代码只在 search/runSearch 里清）
  const multiSpec = sliceBetween(body, "else if (result.kind === 'multi-spec-parent')", 'else if (result.kind ===');
  assert.match(multiSpec, /setSuggestError\(null\);/, '展开规格面板时要清掉旧错误态');
});

// ================================================================ 6. 锁屏期间的 Android 返回键

test('v2.2.10 #6 返回键栈监听器跳过已处理事件，锁屏遮罩 stopImmediatePropagation', () => {
  const backButton = codeOnly(read('../app/src/lib/back-button.ts'));
  const listener = sliceBetween(backButton, "window.addEventListener('jh-mobile-back', (event) => {");
  const guardAt = listener.indexOf('if (event.defaultPrevented) return;');
  const topAt = listener.indexOf('const top = stack[stack.length - 1];');
  assert.ok(guardAt > 0, '栈监听器要认 defaultPrevented');
  assert.ok(topAt > guardAt, '默认被阻止时不能再关下层弹层');

  const gate = codeOnly(read('../app/src/components/BiometricGate.tsx'));
  const onBack = sliceBetween(gate, 'const onBack = (event: Event) => {', '};');
  assert.match(onBack, /if \(!checkingRef\.current && !controllerRef\.current\.locked\) return;/);
  assert.match(onBack, /event\.preventDefault\(\);/, '仍要阻止桥做页面后退/退出 App');
  assert.match(onBack, /event\.stopImmediatePropagation\(\);/, '还要阻止后注册的弹层监听器把遮罩下层关掉');
  // 锁屏监听必须早于弹层栈监听生效：v2.2.11 起改用捕获阶段（window 上的捕获监听先于同一目标上的
  // 所有冒泡监听执行，与注册先后无关；旧写法只认冒泡阶段的注册）。
  assert.match(gate, /window\.addEventListener\('jh-mobile-back', onBack, true\);/);
});

// ================================================================ 10. 原生桥服务器地址负缓存

function createBridgeHarness(serverUrls) {
  let readCount = 0;
  const calls = [];
  const responses = [];
  class HeadersMock {
    constructor(init) {
      this.values = new Map(Object.entries(init || {}).map(([key, value]) => [key.toLowerCase(), value]));
    }
    get(key) { return this.values.get(key.toLowerCase()) ?? null; }
    set(key, value) { this.values.set(key.toLowerCase(), value); }
  }
  const window = {
    location: { href: 'https://localhost/erp/index.html', origin: 'https://localhost', pathname: '/erp/index.html' },
    fetch: async (input, init) => {
      calls.push({ input, init });
      response.ok = true;
      return response;
    },
    Capacitor: {
      getPlatform: () => 'android',
      nativePromise: (plugin, method) => {
        if (method === 'getServerUrl') {
          const value = serverUrls[Math.min(readCount, serverUrls.length - 1)];
          readCount += 1;
          return Promise.resolve({ url: value });
        }
        if (method === 'getAuthContext') return Promise.resolve({ sessionToken: null });
        return Promise.resolve({ ok: true });
      },
    },
    addEventListener() {},
  };
  const response = {
    ok: true,
    status: 200,
    headers: { get: () => null },
    clone() { return this; },
    json: async () => ({}),
    text: async () => '{}',
  };
  const document = {
    documentElement: { classList: { add() {} } },
    querySelector: () => null,
    addEventListener() {},
  };
  const context = { window, document, Headers: HeadersMock, Request: class {}, URL, Promise, Map, Object, String, Error, setTimeout, Element: class {}, HTMLImageElement: undefined, MutationObserver: undefined };
  vm.createContext(context);
  vm.runInContext(read('../www/erp-mobile-bridge.js'), context);
  return {
    fetch: (path) => window.fetch(path),
    readCount: () => readCount,
    calls,
  };
}

test('v2.2.10 #10 getServerUrl 空结果不做会话缓存：用户在设置里填好地址后下一次请求即生效', async () => {
  const harness = createBridgeHarness(['', 'https://erp.example']);
  await assert.rejects(harness.fetch('/api/products/quick-price'), /请先在 App 中设置并测试服务器地址/, '空地址仍要明确报错');
  assert.equal(harness.readCount(), 1);

  // 用户去设置页保存并测试服务器地址（原生侧已有值），下一个请求必须重新读取并走远程
  await harness.fetch('/api/products/quick-price');
  assert.equal(harness.readCount(), 2, '空结果不能缓存一辈子，要重新向原生侧读');
  assert.equal(harness.calls.length, 1, '第二次请求已转发到原生 fetch');
  assert.equal(String(harness.calls[0].input), 'https://erp.example/api/products/quick-price');

  // 拿到有效地址后才做会话内缓存：第三次请求不再读原生侧
  await harness.fetch('/api/products/quick-price');
  assert.equal(harness.readCount(), 2, '有效地址命中缓存');
  assert.equal(harness.calls.length, 2);
});

test('v2.2.10 #10 getServerUrl 原生侧异常同样不缓存，恢复后自动重试', async () => {
  const original = read('../www/erp-mobile-bridge.js');
  assert.match(original, /\.catch\(function \(\) \{\s*serverUrlPromise = null;\s*return null;\s*\}\);/s, '异常分支要清空 promise');
  assert.match(original, /if \(!url\) serverUrlPromise = null;/, '空结果要清空 promise');
  assert.match(original, /return url;/, '返回值仍是地址或 null');

  // 行为验证：先抛异常再恢复
  let attempt = 0;
  class HeadersMock {
    constructor() { this.values = new Map(); }
    get() { return null; }
    set(key, value) { this.values.set(key, value); }
  }
  const window = {
    location: { href: 'https://localhost/erp/index.html', origin: 'https://localhost', pathname: '/erp/index.html' },
    fetch: async (input) => ({ ok: true, status: 200, headers: { get: () => null }, clone() { return { json: async () => ({}) }; }, json: async () => ({}) }),
    Capacitor: {
      getPlatform: () => 'android',
      nativePromise: (plugin, method) => {
        if (method === 'getServerUrl') {
          attempt += 1;
          return attempt === 1 ? Promise.reject(new Error('bridge not ready')) : Promise.resolve({ url: 'https://erp.example' });
        }
        if (method === 'getAuthContext') return Promise.resolve({ sessionToken: null });
        return Promise.resolve({ ok: true });
      },
    },
    addEventListener() {},
  };
  const document = { documentElement: { classList: { add() {} } }, querySelector: () => null, addEventListener() {} };
  const context = { window, document, Headers: HeadersMock, Request: class {}, URL, Promise, Map, Object, String, Error, setTimeout, Element: class {}, HTMLImageElement: undefined, MutationObserver: undefined };
  vm.createContext(context);
  vm.runInContext(original, context);

  await assert.rejects(window.fetch('/api/orders'), /请先在 App 中设置并测试服务器地址/);
  await window.fetch('/api/orders');
  assert.equal(attempt, 2, '第一次读失败后要重新读，不能把 null 缓存住');
});
