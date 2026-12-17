// v2.1.94 移动端与原生回归：19 项里的第 17–24 项（移动端 5 + Android/iOS 原生 3）与第 31–34 项
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const codeOnly = (source) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/^\s*\/\/.*$/gm, '');
const javaDir = '../android/app/src/main/java/com/jherp/mobile/';
const swiftDir = '../ios/App/App/';

// ================================================================ 17. 盘点入口

test('v2.1.94 #17 盘点入口可见性完全交给 requiresAny（库存查看或盘点任一）', () => {
  const functions = codeOnly(read('../app/src/pages/Functions.tsx'));
  assert.match(
    functions,
    /\{ label: '盘点', icon: 'layers', path: '\/stocktake', color: '#10b981', permission: '', requiresAny: \['inventory\.stocktake', 'inventory\.view'\] \}/,
    '主权限置空，由 requiresAny 判定',
  );
  assert.doesNotMatch(functions, /path: '\/stocktake'[^}]*permission: 'inventory\.stocktake'/, '旧的主权限写法已移除');
  // canSeeEntry 的语义：permission 为空时只看 requiresAny
  const entries = codeOnly(read('../app/src/lib/entries.ts'));
  assert.match(entries, /if \(item\.permission && !can\(item\.permission\)\) return false;/);
  assert.match(entries, /if \(item\.requiresAny && item\.requiresAny\.length > 0 && !item\.requiresAny\.some\(\(key\) => can\(key\)\)\) return false;/);
});

// ================================================================ 18 + 19. 经营分析

test('v2.1.94 #18 经营分析按 finance.view / purchases.view 门控，缺 supplierDebt 时进货金额脱敏', () => {
  const src = codeOnly(read('../app/src/pages/Analytics.tsx'));
  assert.match(src, /const canViewFinance = can\('finance\.view'\);/);
  assert.match(src, /const canViewPurchases = can\('purchases\.view'\);/);
  assert.match(src, /const canSeeSupplierDebt = can\('sensitive\.supplierDebt'\);/);
  // 两路请求都按权限短路，不再无条件发出（旧的写法会拿到 403）
  assert.match(src, /const finance = !canViewFinance \? Promise\.resolve\(\) : \(async \(\) => \{/);
  assert.match(src, /const purchases = !canViewPurchases \? Promise\.resolve\(\) : api\.get</);
  // 进货金额：无 sensitive.supplierDebt 时只显示笔数、金额 ***
  assert.match(src, /\{canSeeSupplierDebt \? <Amount value=\{purchase\.amount\} hide=\{hideAmounts\} \/> : <span className="muted">\*\*\*<\/span>\}/);
  assert.match(src, /\{canViewPurchases \? '暂无数据' : '没有「查看进货」权限，无法显示进货统计'\}/);
  // 依赖里带上权限，权限变化后重新加载
  assert.match(src, /\}, \[api, dates\.startDate, dates\.endDate, canViewAnalytics, canViewFinance, canViewPurchases\]\);/);
});

test('v2.1.94 #19 load() 开头同步清空其他收支/进货统计，三路并行且都受最新序号约束', () => {
  const src = codeOnly(read('../app/src/pages/Analytics.tsx'));
  const loadStart = src.indexOf('const load = useCallback(async () => {');
  const loadEnd = src.indexOf('}, [api, dates.startDate, dates.endDate, canViewAnalytics, canViewFinance, canViewPurchases]);');
  assert.ok(loadStart > 0 && loadEnd > loadStart);
  const body = src.slice(loadStart, loadEnd);
  const clearOther = body.indexOf('setOther(null);');
  const clearPurchase = body.indexOf('setPurchase(null);');
  const firstAwait = body.indexOf('await ');
  assert.ok(clearOther > 0 && clearPurchase > 0, '两路附加统计都清空');
  assert.ok(clearOther < firstAwait && clearPurchase < firstAwait, '清空在第一个 await 之前（同步执行）');
  // 三路并行：先建三个 promise 再 Promise.all
  assert.match(body, /const analytics = \(async \(\) => \{/);
  assert.match(body, /const finance = !canViewFinance/);
  assert.match(body, /const purchases = !canViewPurchases/);
  assert.match(body, /await Promise\.all\(\[analytics, finance, purchases\]\);/);
  // 每路落状态前都判最新序号
  assert.match(body, /if \(id === loadSeq\.current\) setData\(next\);/);
  assert.match(body, /if \(id === loadSeq\.current\) setOther\(\{/);
  assert.match(body, /if \(id === loadSeq\.current\) setPurchase\(\{/);
  // 其他收支改并行（旧代码 OTHER_OUT → OTHER_IN 串行）
  assert.match(body, /const \[out, inc\] = await Promise\.all\(\[/);
});

// ================================================================ 20. 会话失效清原生上下文

test('v2.1.94 #20 401 与超管退出都清原生令牌与图片缓存', () => {
  const context = codeOnly(read('../app/src/lib/app-context.tsx'));
  const unauthorized = context.slice(context.indexOf('onUnauthorized: () => {'), context.indexOf('}), [toast]);'));
  assert.match(unauthorized, /resetSessionCaches\(\);/);
  assert.match(unauthorized, /try \{ void bridge\(\)\?\.clearAuthContext\?\.\(\); \} catch/, '401 分支必须清原生会话上下文');
  assert.match(context, /import \{ bridge \} from '\.\/bridge\.ts';/);

  const app = codeOnly(read('../app/src/App.tsx'));
  assert.match(app, /import \{ bridge, isNativeApp, openServerSettings \} from '\.\/lib\/bridge\.ts';/);
  assert.match(app, /void fetch\('\/api\/auth\/logout', \{ method: 'POST' \}\)\.finally\(async \(\) => \{/);
  assert.match(app, /try \{ await bridge\(\)\?\.clearAuthContext\?\.\(\); \} catch \{/, '超管退出也清原生会话上下文');
  assert.match(app, /window\.location\.reload\(\);/);
});

// ================================================================ 21. 供应商编辑页

test('v2.1.94 #21 SupplierEditorPage 加载失败/记录不存在时阻断表单，save() 拦只读', () => {
  const src = codeOnly(read('../app/src/pages/Parties.tsx'));
  const editor = src.slice(src.indexOf('export function SupplierEditorPage'), src.indexOf('function CategorySheet'));
  assert.match(editor, /const \[loadError, setLoadError\] = useState<unknown>\(null\);/);
  assert.match(editor, /if \(!found\) setLoadError\(new Error\('该供应商不存在或已被删除'\)\);/, '记录不存在要有明确错误');
  // v2.1.95：catch 里先判 alive（卸载后不再 setState），再记错误
  assert.match(editor, /catch \(err\) \{\s*\n\s*if \(!alive\) return;\s*\n\s*setLoadError\(err\);/, '加载失败记错误而不是只 toast');
  assert.match(editor, /if \(loadError\) return <Page title=\{id \? '供应商资料' : '新增供应商'\} backFallback=\{supplierBackFallback\}><ErrorBox error=\{loadError\} \/><\/Page>;/);
  // v2.1.96：state 判定换成同步 ref（`if (saving) return` 挡不住同一 tick 的连点）
  assert.match(editor, /if \(savingRef\.current\) return;\s*\n\s*const readOnly = !can\('suppliers\.manage'\);\s*\n\s*if \(readOnly\) return;/, 'save() 首个判断后立刻拦只读');
  // 供应商列表没有单条接口，检索也必须把「找不到」当错误
  assert.match(editor, /let found = false;/);
});

// ================================================================ 22. Android SSL

test('v2.1.94 #22 Android onReceivedSslError 只放行单纯 UNTRUSTED，并对 URL 判空', () => {
  const main = codeOnly(read(javaDir + 'MainActivity.java'));
  const start = main.indexOf('onReceivedSslError(');
  const body = main.slice(start, main.indexOf('private static WebResourceResponse blockedCleartext', start));
  assert.match(body, /if \(error == null\) \{\s*\n\s*handler\.cancel\(\);\s*\n\s*return;/, 'error 为空直接取消');
  assert.match(body, /boolean onlyUntrusted = error\.hasError\(SslError\.SSL_UNTRUSTED\)/);
  for (const flag of ['SSL_EXPIRED', 'SSL_IDMISMATCH', 'SSL_NOTYETVALID', 'SSL_DATE_INVALID', 'SSL_INVALID']) {
    assert.match(body, new RegExp(`!error\\.hasError\\(SslError\\.${flag}\\)`), `必须排除 ${flag}`);
  }
  assert.doesNotMatch(body, /error\.getPrimaryError\(\)/, '只看 primaryError 的旧判定已移除');
  assert.match(body, /String rawUrl = error\.getUrl\(\);/);
  assert.match(body, /if \(rawUrl != null && !rawUrl\.isEmpty\(\)\) \{/, 'getUrl() 判空');
  assert.match(body, /if \(onlyUntrusted && host != null && !host\.isEmpty\(\) && ServerStore\.isLocalNetworkHost\(host\)\) \{\s*\n\s*handler\.proceed\(\);/, '只有局域网地址的自签名证书放行');
  assert.match(body, /handler\.cancel\(\);\s*\n\s*\}/, '其余一律取消');
});

// ================================================================ 23. 数字主机名

test('v2.1.94 #23 双端 isLocalNetworkHost 排除纯十进制与十六进制主机名', () => {
  const java = codeOnly(read(javaDir + 'ServerStore.java'));
  assert.match(java, /private static final Pattern DECIMAL_HOST = Pattern\.compile\("\^\\\\d\+\$"\);/);
  assert.match(java, /private static final Pattern HEX_HOST = Pattern\.compile\("\^0x\[0-9a-f\]\+\$"\);/);
  assert.match(
    java,
    /if \(!host\.contains\("\."\) && !host\.contains\(":"\)\) \{[\s\S]{0,600}?return !DECIMAL_HOST\.matcher\(host\)\.matches\(\) && !HEX_HOST\.matcher\(host\)\.matches\(\);/,
    '无点主机名分支排除数字写法',
  );
  assert.doesNotMatch(java, /if \(!host\.contains\("\."\) && !host\.contains\(":"\)\) return true;/, '旧的无条件放行已移除');

  const swift = codeOnly(read(swiftDir + 'ServerStore.swift'));
  assert.match(swift, /private static func isNumericIPv4Host\(_ host: String\) -> Bool \{/);
  assert.match(swift, /if !host\.isEmpty && host\.allSatisfy\(\{ \$0 >= "0" && \$0 <= "9" \}\) \{ return true \}/, '纯十进制');
  assert.match(swift, /guard host\.hasPrefix\("0x"\) else \{ return false \}/, '0x 前缀');
  assert.match(swift, /return !isNumericIPv4Host\(host\)/, '无点主机名分支复用同一判定');
  assert.doesNotMatch(swift, /if !host\.contains\("\."\) && !host\.contains\(":"\) \{ return true \}/, '旧的无条件放行已移除');
});

// ================================================================ 24. shareFile 与 ZIP 会话

test('v2.1.94 #24 shareFile 的清理与写盘迁入 io 线程，zipShareTransfers 并发安全', () => {
  const java = codeOnly(read(javaDir + 'JHNativePlugin.java'));
  assert.match(java, /private final Map<String, ZipShareTransfer> zipShareTransfers = new ConcurrentHashMap<>\(\);/);
  assert.match(java, /import java\.util\.concurrent\.ConcurrentHashMap;/);
  assert.doesNotMatch(java, /new HashMap<>\(\)/, '旧的 HashMap 已移除');

  const shareStart = java.indexOf('public void shareFile(PluginCall call) {');
  const shareBody = java.slice(shareStart, java.indexOf('public void beginShareZipTransfer', shareStart));
  // v2.2.08：io 提交统一走 runIo(call, ...)（插件销毁后 io.shutdown 的 RejectedExecutionException 兜底）
  assert.match(shareBody, /runIo\(call, \(\) -> \{/, '写盘与清理都进单线程队列');
  const ioAt = shareBody.indexOf('runIo(call, () -> {');
  const cleanupAt = shareBody.indexOf('cleanupOldShares();');
  const writeAt = shareBody.indexOf('new FileOutputStream(file)');
  assert.ok(cleanupAt > ioAt, 'cleanupOldShares 在 io 线程里调用（旧代码在调用线程）');
  assert.ok(writeAt > ioAt, '文件写盘在 io 线程里');
  assert.match(shareBody, /deleteShareDirectory\(directory\);\s*\n\s*resolveError\(call, "写入临时文件失败："/, '写失败要清掉半成品目录');
});

// ================================================================ 31. 商品编辑页

test('v2.1.94 #31 ProductEditor 先判权限再请求，无 products.view 不跳详情/列表', () => {
  const src = codeOnly(read('../app/src/pages/ProductEditor.tsx'));
  assert.match(src, /const canViewProducts = can\('products\.view'\);/);
  assert.match(src, /if \(!id \|\| !canViewProducts\) return;/, 'useEffect 发起详情请求前先判权限');
  assert.match(src, /\}, \[api, id, canViewProducts\]\);/);
  // 保存后：有权限才跳，没权限留在原地
  assert.match(src, /if \(canViewProducts\) navigate\(`\/products\/\$\{id\}`, undefined, \{ replace:/);
  assert.match(src, /if \(canViewProducts\) navigate\(`\/products\/\$\{data\.product\.id\}`, undefined, \{ replace: true \}\);\s*\n\s*else back\('\/'\);/);
  // 查重（读 /api/products）同样按权限短路
  assert.match(src, /const existing = canViewProducts \? await findProductByBarcode\(api, code, id\) : null;/);
  // 条码重复的确认框：无权限时只提示，不跳详情
  assert.match(src, /if \(canViewProducts\) navigate\(`\/products\/\$\{target\}`, undefined, \{ replace: !dirty \}\);/);
  // 权限判断挪到最前面（旧代码在 !loaded 之后）；v2.1.94 起编辑还要求 products.view，且未加载完一律 Loading
  const permAt = src.indexOf("if (id ? (!can('products.edit') || !canViewProducts) : !can('products.create')) {");
  const loadedAt = src.indexOf('if (!loaded) return');
  assert.ok(permAt > 0 && loadedAt > permAt, '权限判断先于 loading 分支');
  assert.doesNotMatch(src, /if \(!loaded && canViewProducts\) return/, '旧的条件式 Loading 已移除（否则无 view 权限时渲染空表单）');
});

// ================================================================ 32. 存并打印

test('v2.1.94 #32 紧凑模式「存并打印」要求 sales.print 且 sales.view', () => {
  const src = codeOnly(read('../app/src/pages/SalesEditor.tsx'));
  assert.match(src, /\{can\('sales\.print'\) && canViewSales \? <button type="button" className="we-btn outline" disabled=\{saving\} onClick=\{\(\) => save\('COMPLETED', true\)\}>存并打印<\/button> : null\}/);
  assert.doesNotMatch(src, /\{can\('sales\.print'\) \? <button type="button" className="we-btn outline"/, '旧的只看 sales.print 已移除');
});

// ================================================================ 33. ConfirmSheet 与设备下线

test('v2.1.94 #33 ConfirmSheet 提交中拦遮罩/取消/返回键，设备下线防重入', () => {
  const ui = codeOnly(read('../app/src/components/ui.tsx'));
  const sheet = ui.slice(ui.indexOf('export function ConfirmSheet'), ui.indexOf('/**\n * 吸顶工具条'));
  // v2.1.95：关闭判定同时看同步 ref（同一 tick 内 busy state 还没生效）
  assert.match(sheet, /const close = \(\) => \{ if \(busyRef\.current \|\| busy\) return; onClose\(\); \};/);
  assert.match(sheet, /<Sheet title=\{title\} onClose=\{close\} footer=\{\(/, '遮罩/✕/返回键都走同一个 close');
  assert.match(sheet, /<button type="button" className="btn gray" onClick=\{close\} disabled=\{busy\}>取消<\/button>/);

  const mine = codeOnly(read('../app/src/pages/Mine.tsx'));
  assert.match(mine, /const kickBusyRef = useRef\(false\);/);
  assert.match(mine, /if \(kickBusyRef\.current\) return;\s*\n\s*kickBusyRef\.current = true;\s*\n\s*try \{ await api\.del\(`\/api\/device-sessions\/\$\{kick\.id\}`\)/);
  assert.match(mine, /finally \{ kickBusyRef\.current = false; \}/);
});

// ================================================================ 34. 核销超额提示

test('v2.1.94 #34 hideAmounts 打开时核销超额提示不带具体金额', () => {
  const src = codeOnly(read('../app/src/pages/Finance.tsx'));
  assert.match(src, /toast\(hideAmounts\s*\n\s*\? `按单核销时，勾选单据的未结金额需不少于\$\{label\}\+优惠合计`/);
  assert.match(src, /: `按单核销时，勾选单据的未结金额（¥\$\{money\(selectedUnpaid\)\}）需不少于\$\{label\}\+优惠合计`\);/);
  assert.doesNotMatch(src, /if \(selected\.size > 0 && allocatedTotal !== settled\) \{ toast\(`按单核销时，勾选单据的未结金额（¥/, '旧的直拼金额已移除');
});
