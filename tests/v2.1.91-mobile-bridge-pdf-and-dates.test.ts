import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { currentBusinessMonth } from '../src/lib/business-date';

/**
 * v2.1.91 单测：移动端桥接层的图片 blob 缓存、服务端 PDF 导出放行 `?w=` 图片变体、默认月度区间走 UTC+8
 *
 *  1. `mobile/www/erp-mobile-bridge.js` 的 `imageBlobCache` 只增不减：退出登录 / 换账号 / 换服务器后，
 *     旧会话拉下来的图片与它们的 `blob:` URL 一直留在内存里；单次网络失败（401、断网）还会把 rejected
 *     Promise 永久留在缓存里，同一张图再也拉不出来。这里用 vm 跑真实的桥接脚本验证：
 *       · 同一 URL 命中缓存（只发一次请求、只建一个 blob URL）；
 *       · `clearAuthContext()` 释放全部 blob URL 并清空缓存，之后重新拉取；
 *       · 登录拿到新会话令牌时清空缓存（换账号不能复用旧身份拉到的图片）；
 *       · `saveServerUrl()` 换服务器后清空缓存；
 *       · 请求失败时把这一项从缓存里摘掉，下一次渲染能重新拉。
 *  2. `src/lib/pdf-html-sanitizer.mjs` 放行 `/api/uploads/<uuid>.(jpg|png|webp)?w=<白名单宽度>`：
 *     旧正则只认不带查询串的地址，打印页里的缩略图变体在 PDF 里整张消失；非白名单宽度、
 *     外链、data:text/html 仍必须被丢掉，`uploadRefs` 只交规范文件名给 `export/pdf` 内联原图。
 *  3. `currentBusinessMonth()`：按北京时间取当月区间，UTC 容器里月初凌晨不会错到上个月，
 *     截止日是「该月最后一天 23:59:59+08:00」而不是「此刻」。
 */

const read = (relativePath: string) => readFileSync(relativePath, 'utf8');
const bridgeSource = read('mobile/www/erp-mobile-bridge.js');

// ================================================================ 1. 移动端桥接层

interface BridgeEnv {
  bridge: Record<string, (...args: unknown[]) => Promise<unknown>>;
  window: Record<string, unknown> & { fetch: (input: string, init?: unknown) => Promise<unknown> };
  FakeImage: new () => { src: string | null; dataset: Record<string, string>; getAttribute(name: string): string | null };
  revoked: string[];
  created: string[];
  fetched: string[];
  flush: () => Promise<void>;
}

function loadBridge(fetchImpl: (url: string) => Promise<unknown>): BridgeEnv {
  const created: string[] = [];
  const revoked: string[] = [];
  const fetched: string[] = [];
  let seq = 0;

  class FakeElement {
    attrs: Record<string, string> = {};
    setAttribute(name: string, value: string) { this.attrs[name] = value; }
    getAttribute(name: string) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name]! : null; }
    removeAttribute(name: string) { delete this.attrs[name]; }
    querySelectorAll() { return []; }
  }
  class FakeImage extends FakeElement {
    dataset: Record<string, string> = {};
    _src: string | null = null;
  }
  Object.defineProperty(FakeImage.prototype, 'src', {
    configurable: true,
    enumerable: true,
    get(this: { _src: string | null }) { return this._src; },
    set(this: { _src: string | null }, value: string) { this._src = value; },
  });

  class FakeHeaders {
    private map = new Map<string, string>();
    constructor(init?: Record<string, string>) { if (init) for (const [key, value] of Object.entries(init)) this.map.set(key.toLowerCase(), String(value)); }
    set(name: string, value: string) { this.map.set(name.toLowerCase(), String(value)); }
    get(name: string) { return this.map.get(name.toLowerCase()) ?? null; }
  }

  const RealURL = URL;
  class FakeURL extends RealURL {}
  (FakeURL as unknown as { createObjectURL: () => string }).createObjectURL = () => {
    const url = `blob:fake/${++seq}`;
    created.push(url);
    return url;
  };
  (FakeURL as unknown as { revokeObjectURL: (url: string) => void }).revokeObjectURL = (url: string) => { revoked.push(url); };

  const windowObj: Record<string, unknown> = {
    location: { href: 'https://erp.example/erp/index.html', pathname: '/erp/index.html', origin: 'https://erp.example' },
    Capacitor: {
      getPlatform: () => 'ios',
      nativePromise: (plugin: string, method: string) => {
        if (method === 'getServerUrl') return Promise.resolve({ url: 'https://erp.example' });
        if (method === 'getAuthContext') return Promise.resolve({ sessionToken: null, elevatedToken: null, systemInitToken: null });
        return Promise.resolve({ ok: true });
      },
    },
    fetch: (url: string) => { fetched.push(url); return fetchImpl(url); },
    addEventListener() {},
    dispatchEvent() {},
    alert() {},
  };
  const documentObj = {
    documentElement: { classList: { add() {} } },
    querySelector: () => null,
    addEventListener() {},
  };
  const context = {
    window: windowObj,
    document: documentObj,
    URL: FakeURL,
    Element: FakeElement,
    HTMLImageElement: FakeImage,
    MutationObserver: undefined,
    Headers: FakeHeaders,
    Request: class {},
    FileReader: class {},
    CustomEvent: class {},
    Promise, Map, Set, WeakMap, Object, String, Number, Error, Array, JSON, Math, Date, RegExp, Boolean, Symbol,
    setTimeout, clearTimeout, console,
  };
  vm.createContext(context);
  vm.runInContext(bridgeSource, context);
  const bridge = (windowObj as { erpMobile?: Record<string, (...args: unknown[]) => Promise<unknown>> }).erpMobile;
  assert.ok(bridge, '桥接脚本应当在 window.erpMobile 暴露 bridge');
  return {
    bridge: bridge!,
    window: windowObj as BridgeEnv['window'],
    FakeImage: FakeImage as unknown as BridgeEnv['FakeImage'],
    revoked,
    created,
    fetched,
    flush: async () => { await new Promise((r) => setTimeout(r, 0)); await new Promise((r) => setTimeout(r, 0)); },
  };
}

const imageUrl = 'https://erp.example/api/uploads/11111111-2222-3333-4444-555555555555.png?w=320';
const okImageResponse = () => Promise.resolve({
  ok: true,
  status: 200,
  blob: async () => ({ size: 3, type: 'image/png' }),
  json: async () => ({}),
  headers: { get: () => null },
});

test('v2.1.91 移动端图片缓存：同一 URL 复用，退出登录释放 blob 并清空缓存', async () => {
  const env = loadBridge(okImageResponse);
  const first = new env.FakeImage();
  first.src = imageUrl;
  await env.flush();
  assert.equal(env.fetched.length, 1, '第一次渲染拉一次');
  assert.equal(env.created.length, 1, '只建一个 blob URL');
  assert.equal(first.src, env.created[0], '图片显示为本地 blob URL');

  const second = new env.FakeImage();
  second.src = imageUrl;
  await env.flush();
  assert.equal(env.fetched.length, 1, '同一 URL 命中缓存，不再发请求');
  assert.equal(second.src, env.created[0], '缓存命中直接复用 blob URL');

  const cleared = await env.bridge.clearAuthContext();
  assert.equal(cleared, true, 'clearAuthContext 仍返回原生调用结果');
  assert.deepEqual(env.revoked, env.created, '退出登录必须释放全部 blob URL');

  const third = new env.FakeImage();
  third.src = imageUrl;
  await env.flush();
  assert.equal(env.fetched.length, 2, '缓存清空后重新拉取');
  assert.equal(env.created.length, 2, '重新建一个 blob URL');
});

test('v2.1.91 移动端图片缓存：登录换新令牌、保存服务器地址都会清空缓存', async () => {
  const env = loadBridge((url) => {
    if (url.includes('/api/auth/login')) {
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: { get: () => null },
        clone() { return { json: async () => ({ mobileToken: 'new-token' }) }; },
      });
    }
    return okImageResponse();
  });

  const first = new env.FakeImage();
  first.src = imageUrl;
  await env.flush();
  assert.equal(env.created.length, 1);

  // 走桥接层包装过的 window.fetch 登录：captureTokens 拿到新令牌后必须清空图片缓存（换账号不复用旧图片）
  const loginResponse = await env.window.fetch('/api/auth/login', { method: 'POST' }) as { ok: boolean };
  assert.equal(loginResponse.ok, true);
  assert.deepEqual(env.revoked, env.created, '登录换新会话要释放旧 blob URL');
  const afterLogin = new env.FakeImage();
  afterLogin.src = imageUrl;
  await env.flush();
  assert.equal(env.fetched.filter((url) => url.includes('/api/uploads')).length, 2, '登录后重新拉取图片');

  // 换服务器：旧服务器地址下的图片缓存必须失效
  await env.bridge.saveServerUrl('https://other.example');
  assert.equal(env.revoked.length, env.created.length, '换服务器要释放全部现存 blob URL');
  const afterServer = new env.FakeImage();
  afterServer.src = imageUrl;
  await env.flush();
  assert.equal(env.fetched.filter((url) => url.includes('/api/uploads')).length, 3, '换服务器后重新拉取');
});

test('v2.1.91 移动端图片缓存：单次请求失败不会把这张图永久卡死', async () => {
  let attempt = 0;
  const env = loadBridge(() => {
    attempt += 1;
    if (attempt === 1) return Promise.reject(new Error('401'));
    return okImageResponse();
  });

  const failed = new env.FakeImage();
  failed.src = imageUrl;
  await env.flush();
  assert.equal(failed.getAttribute('src'), null, '失败时移除 src（占位图也不留）');
  assert.equal(failed.dataset.jhMobileImageSource, undefined, 'v2.1.93：失败后要清掉来源标记，否则同一 img 再设置同一 src 会被直接跳过');
  assert.equal(env.created.length, 0);

  const retried = new env.FakeImage();
  retried.src = imageUrl;
  await env.flush();
  assert.equal(env.fetched.length, 2, '失败的缓存项必须摘掉，下一次渲染重新请求');
  assert.equal(retried.src, env.created[0], '重试成功后正常显示');


});

test('v2.1.93 移动端图片缓存：同一个 img 失败后重新设置同一 src 也会重新请求（清掉 dataset 标记）', async () => {
  let attempt = 0;
  const env = loadBridge(() => {
    attempt += 1;
    if (attempt === 1) return Promise.reject(new Error('401'));
    return okImageResponse();
  });
  const image = new env.FakeImage();
  image.src = imageUrl;
  await env.flush();
  assert.equal(image.getAttribute('src'), null, '首次失败移除 src');
  assert.equal(image.dataset.jhMobileImageSource, undefined, '失败后必须清掉来源标记');
  assert.equal(env.fetched.length, 1);

  image.src = imageUrl;
  await env.flush();
  assert.equal(env.fetched.length, 2, '同一 img 再设置同一 src 应重新拉取（旧代码因 dataset 未清直接 return true）');
  assert.equal(image.src, env.created[0], '重试成功后显示 blob');
});

// ================================================================ 2. PDF 导出净化器

test('v2.1.91 PDF 净化器：放行白名单 ?w= 图片变体，仍拒绝非法宽度与外链', async () => {
  const { sanitizePdfHtmlDetailed, replaceImgUploadSources } = await import('../src/lib/pdf-html-sanitizer.mjs') as unknown as {
    sanitizePdfHtmlDetailed: (html: string) => { html: string; uploadRefs: string[] };
    replaceImgUploadSources: (html: string, map: Record<string, string>) => string;
  };
  const uuid = '11111111-2222-3333-4444-555555555555';
  const html = [
    '<div id="erp-print-area">',
    `<img src="/api/uploads/${uuid}.png?w=320" width="100">`,
    `<img src="/api/uploads/${uuid}.png">`,
    `<img src="/api/uploads/${uuid}.png?w=999">`,
    `<img src="/api/uploads/${uuid}.png?w=320&x=1">`,
    '<img src="https://tracker.example/pixel.png">',
    `<img src="file:///etc/passwd">`,
    '<img src="data:text/html;base64,PHNjcmlwdD4=">',
    '</div>',
  ].join('');

  const sanitized = sanitizePdfHtmlDetailed(html);
  assert.ok(sanitized.html.includes(`/api/uploads/${uuid}.png?w=320"`), '白名单宽度的变体必须保留');
  assert.ok(sanitized.html.includes(`<img src="/api/uploads/${uuid}.png">`), '规范地址照旧保留');
  assert.equal(sanitized.html.includes('w=999'), false, '非白名单宽度一律丢弃');
  assert.equal(sanitized.html.includes('w=320&x=1'), false, '多余查询参数一律丢弃');
  assert.equal(sanitized.html.includes('tracker.example'), false, '外链图片丢弃');
  assert.equal(sanitized.html.includes('/etc/passwd'), false, '本地文件丢弃');
  assert.equal(sanitized.html.includes('text/html'), false, 'data:text/html 丢弃');
  assert.deepEqual(sanitized.uploadRefs, [`${uuid}.png`], 'uploadRefs 只交规范文件名（去重）');

  const inlined = replaceImgUploadSources(sanitized.html, { [`${uuid}.png`]: 'data:image/png;base64,AAAA' });
  assert.equal((inlined.match(/data:image\/png;base64,AAAA/g) || []).length, 2, '规范地址与 ?w= 变体都内联原图');
  assert.equal(inlined.includes('/api/uploads/'), false);
});

// ================================================================ 3. 默认月度区间（UTC+8）

test('v2.1.91 currentBusinessMonth：按北京时间取当月，月初凌晨不错到上个月', () => {
  // 北京时间 2026-12-01 00:30 = UTC 2026-11-30 16:30（UTC 容器里「本地月份」还是 11 月）
  const earlyMonth = currentBusinessMonth(new Date('2026-11-30T16:30:00Z'));
  assert.equal(earlyMonth.from, '2026-12-01');
  assert.equal(earlyMonth.to, '2026-12-31');
  assert.equal(earlyMonth.year, 2026);
  assert.equal(earlyMonth.month, 12);
  assert.equal(earlyMonth.startDate.toISOString(), '2026-11-30T16:00:00.000Z', '当月 1 日 00:00+08:00');
  assert.equal(earlyMonth.endDate.toISOString(), '2026-12-31T15:59:59.999Z', '该月最后一天 23:59:59.999+08:00');

  // UTC 2026-12-31 16:30 = 北京时间 2027-01-01 00:30：跨年也要算到 1 月
  const newYear = currentBusinessMonth(new Date('2026-12-31T16:30:00Z'));
  assert.equal(newYear.from, '2027-01-01');
  assert.equal(newYear.to, '2027-01-31');

  // 闰年 2 月与普通 2 月
  assert.equal(currentBusinessMonth(new Date('2028-02-10T03:00:00Z')).to, '2028-02-29');
  assert.equal(currentBusinessMonth(new Date('2026-02-10T03:00:00Z')).to, '2026-02-28');
  // 12 月不越界到次年 1 月
  assert.equal(currentBusinessMonth(new Date('2026-12-15T03:00:00Z')).to, '2026-12-31');

  // 两条路由都改用共享函数（旧写法 `new Date().getFullYear()/getMonth()` 在 UTC 容器里会错月）
  const reconciliation = read('src/app/api/finance/reconciliation/route.ts');
  assert.match(reconciliation, /const \{ from, to \} = currentBusinessMonth\(\);/);
  assert.doesNotMatch(reconciliation, /new Date\(\)\.getMonth\(\)/);
  const statement = read('src/app/api/customers/[id]/statement/route.ts');
  assert.match(statement, /const defaultRange = currentBusinessMonth\(\);/);
  assert.match(statement, /: defaultRange\.startDate;/);
  assert.match(statement, /: defaultRange\.endDate;/);
  assert.doesNotMatch(statement, /new Date\(new Date\(\)\.getFullYear\(\), new Date\(\)\.getMonth\(\), 1\)/);
});
