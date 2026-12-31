// v2.2.77：全量安全与边界审查专项回归测试。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { jwtSecretProblem } from '../scripts/check-jwt-secret.mjs';

const read = (p) => readFileSync(p, 'utf8');

function loadEnvHtmlScript() {
  const html = read('jh_erp_env.html');
  const match = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match, 'jh_erp_env.html 应包含内联脚本');
  return match[1];
}

function createEnvGeneratorHarness({ withCrypto = true } = {}) {
  const elements = new Map();
  const selectOptionMap = {
    APP_BIND_ADDR: ['0.0.0.0', '127.0.0.1'],
    REQUIRE_DATA_ENCRYPTION_KEY: ['1', '0'],
    COOKIE_SECURE: ['auto', 'true', 'false'],
    HTTP_ACCESS_GUARD: ['on', 'off'],
  };
  const makeEl = (id, value = '') => {
    const isSelect = Object.prototype.hasOwnProperty.call(selectOptionMap, id);
    const options = isSelect ? selectOptionMap[id].map((v) => ({ value: v, textContent: v })) : [];
    const el = {
      id,
      tagName: isSelect ? 'SELECT' : 'INPUT',
      options,
      _value: value,
      get value() {
        return this._value;
      },
      set value(next) {
        if (this.tagName === 'SELECT') {
          this._value = this.options.some((o) => o.value === next) ? next : '';
        } else {
          this._value = next;
        }
      },
      type: 'text',
      textContent: '',
      innerHTML: '',
      className: '',
      classList: { add() {}, remove() {}, toggle() {} },
      addEventListener() {},
      querySelectorAll: () => [],
      appendChild(child) {
        if (this.tagName === 'SELECT' && child) this.options.push(child);
      },
      getAttribute: () => '',
    };
    elements.set(id, el);
    return el;
  };
  const defaults = {
    APP_PORT: '3000',
    APP_BIND_ADDR: '0.0.0.0',
    JH_ERP_IMAGE_TAG: 'latest',
    POSTGRES_USER: 'erp_user',
    POSTGRES_DB: 'jh_erp',
    DATABASE_URL: '',
    ERP_RUNTIME_USER: 'erp_runtime',
    ERP_MIGRATOR_USER: 'erp_migrator',
    PROVISIONER_MAX_CREATES_PER_HOUR: '20',
    PG_CONNECTION_BUDGET: '40',
    PG_CONNECTION_WAIT_TIMEOUT_MS: '15000',
    REQUIRE_DATA_ENCRYPTION_KEY: '1',
    COOKIE_SECURE: 'auto',
    HTTP_ACCESS_GUARD: 'on',
    HTTP_ALLOWED_CIDRS: '',
    IP2REGION_DB_DIR: '/app/geoip',
    GEOLITE2_CITY_DB: '',
    TENANT_BACKUP_CHECK_INTERVAL_MS: '',
    BACKUP_UID: '1011',
    BACKUP_GID: '1011',
    BACKUP_RETENTION_DAYS: '30',
    BACKUP_CRON: '0 3 * * *',
    RCLONE_REMOTE: '',
    statusBanner: '',
    envPreview: '',
    toast: '',
    secretList: '',
    proxySecretInput: '',
    nginxHeaderSnippet: '',
  };
  for (const [k, v] of Object.entries(defaults)) makeEl(k, v);

  let rngCounter = 1;
  const sandbox = {
    Map,
    Set,
    Uint8Array,
    Number,
    String,
    Object,
    Array,
    Error,
    RegExp,
    Math,
    setTimeout: () => 1,
    clearTimeout() {},
    navigator: {},
    URL: { createObjectURL: () => '', revokeObjectURL() {} },
    Blob: class {},
    window: withCrypto
      ? {
          crypto: {
            getRandomValues(arr) {
              for (let i = 0; i < arr.length; i += 1) {
                arr[i] = ((rngCounter * 73 + i * 29) & 0xff);
                rngCounter += 1;
              }
              return arr;
            },
          },
        }
      : {},
    document: {
      addEventListener() {},
      getElementById(id) {
        if (!elements.has(id)) makeEl(id, '');
        return elements.get(id);
      },
      querySelectorAll: () => [],
      createElement: (tag) => ({ tagName: String(tag || '').toUpperCase(), value: '', textContent: '' }),
      body: { appendChild() {}, removeChild() {} },
    },
  };

  // Expose internal functions from IIFE for direct verification
  const script = loadEnvHtmlScript().replace(
    /(\s*\}\)\(\);\s*)$/,
    '\nwindow.__testExports = { state, randomHex, hasSecureCrypto, quoteIfNeeded, formatCron, isPlaceholder, secretStrengthProblem, validateConfig, buildEnvText, parseAndApplyExistingEnv, getVal, setVal };\n$1',
  );
  vm.runInNewContext(script, sandbox);
  return { api: sandbox.window.__testExports, elements };
}

test('V277-H01: 导入旧 .env 时保留留空的 DATA_ENCRYPTION_KEY 与非空短口令，不静默覆写且不删单引号', () => {
  const { api } = createEnvGeneratorHarness({ withCrypto: true });

  // 1) 单引号口令不静默删字符，且可无损往返
  const rawWithSingleQuote = "p'a$s\"w\\`d1234567890abcdefXYZ!@#99";
  const quoted = api.quoteIfNeeded(rawWithSingleQuote);
  assert.ok(quoted.startsWith('"') && quoted.endsWith('"'), '含单引号的值改用双引号包裹');
  assert.ok(quoted.includes("'"), '单引号必须保留而非被静默删除');

  // 2) 老部署导入：DATA_ENCRYPTION_KEY 留空且未显式开启严格模式 -> 保持留空、切兼容模式 0、不生成新值
  //    POSTGRES_PASSWORD / BACKUP_ENCRYPTION_KEY 少于 32 位 -> 原样保留并触发红色校验告警
  const legacyEnv = [
    'APP_PORT=3000',
    'POSTGRES_PASSWORD=short_pg_pwd_123',
    'BACKUP_ENCRYPTION_KEY=short_bak_key_456',
    'DATA_ENCRYPTION_KEY=',
    `JWT_SECRET=${quoted}`,
  ].join('\n');

  api.parseAndApplyExistingEnv(legacyEnv);
  assert.equal(api.state.secrets.DATA_ENCRYPTION_KEY, '', '旧部署空 DATA_ENCRYPTION_KEY 绝不静默生成新密钥');
  assert.equal(api.getVal('REQUIRE_DATA_ENCRYPTION_KEY'), '0', '原文件未开启严格模式时自动切为兼容模式 0');
  assert.equal(api.state.secrets.POSTGRES_PASSWORD, 'short_pg_pwd_123', '短 POSTGRES_PASSWORD 必须原样保留');
  assert.equal(api.state.secrets.BACKUP_ENCRYPTION_KEY, 'short_bak_key_456', '短 BACKUP_ENCRYPTION_KEY 必须原样保留');
  assert.equal(api.state.secrets.JWT_SECRET, rawWithSingleQuote, '含单引号及转义字符的密钥应无损解析回原值');

  const errors = api.validateConfig();
  assert.ok(errors.some((e) => e.includes('POSTGRES_PASSWORD') && e.includes('32')), '短 POSTGRES_PASSWORD 应标红告警');
  assert.ok(errors.some((e) => e.includes('BACKUP_ENCRYPTION_KEY') && e.includes('32')), '短 BACKUP_ENCRYPTION_KEY 应标红告警');
  assert.ok(api.state.importNotices.length >= 2, '应展示迁移/原样保留告警提示');

  // 3) 下拉框非标值导入：REQUIRE_DATA_ENCRYPTION_KEY=false 归一化为 '0'，指定网卡 IP 动态追加选项不回落默认
  api.parseAndApplyExistingEnv([
    'REQUIRE_DATA_ENCRYPTION_KEY=false',
    'APP_BIND_ADDR=192.168.1.10',
    'COOKIE_SECURE=FALSE',
    'HTTP_ACCESS_GUARD=OFF',
    'DATA_ENCRYPTION_KEY=',
  ].join('\n'));
  assert.equal(api.getVal('REQUIRE_DATA_ENCRYPTION_KEY'), '0', 'false 必须归一化为 0，不能回落为 1');
  assert.equal(api.getVal('APP_BIND_ADDR'), '192.168.1.10', '指定网卡 IP 必须动态保留，不能回落为 0.0.0.0');
  assert.equal(api.getVal('COOKIE_SECURE'), 'false');
  assert.equal(api.getVal('HTTP_ACCESS_GUARD'), 'off');
  const exported = api.buildEnvText();
  assert.match(exported, /^APP_BIND_ADDR=192\.168\.1\.10$/m);
  assert.match(exported, /^REQUIRE_DATA_ENCRYPTION_KEY=0$/m);

  // 4) 手工编辑 .env 中显式留空 REQUIRE_DATA_ENCRYPTION_KEY= 且 DATA_ENCRYPTION_KEY= 也自动切为 '0'
  api.setVal('REQUIRE_DATA_ENCRYPTION_KEY', '1');
  api.parseAndApplyExistingEnv([
    'REQUIRE_DATA_ENCRYPTION_KEY=',
    'DATA_ENCRYPTION_KEY=',
  ].join('\n'));
  assert.equal(api.getVal('REQUIRE_DATA_ENCRYPTION_KEY'), '0', '显式空值 REQUIRE_DATA_ENCRYPTION_KEY= 应切为兼容模式 0');
  assert.equal(api.state.secrets.DATA_ENCRYPTION_KEY, '', 'DATA_ENCRYPTION_KEY 应保持留空');
});

test('V277-M03 (jh_erp_env.html): 移除 Math.random 回退、强度校验对齐 check-jwt-secret.mjs、防换行注入', () => {
  const script = loadEnvHtmlScript();
  assert.equal(/Math\.random\s*\(/.test(script), false, '不得保留 Math.random() 弱随机回退');

  const { api: noCryptoApi } = createEnvGeneratorHarness({ withCrypto: false });
  assert.equal(noCryptoApi.hasSecureCrypto(), false);
  assert.throws(() => noCryptoApi.randomHex(32), /WebCrypto/);

  const { api, elements } = createEnvGeneratorHarness({ withCrypto: true });
  const samples = [
    'change_this_to_something_random_1234567890',
    'replace_with_a_very_long_string_9876543210',
    'qwerty_1234567890_abcdefghijklmnopqrstuvwx',
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    'abcd1234abcd1234abcd1234abcd1234abcd1234',
    '0123456789abcdefghijklmnopqrstuvwxyzABCD',
    '9f8e7d6c5b4a39281726354453627180a1b2c3d4e5f60718293a4b5c6d7e8f90',
  ];
  for (const sample of samples) {
    assert.equal(
      api.secretStrengthProblem(sample),
      jwtSecretProblem(sample),
      `前端与后端密钥强度校验结果必须一致：${sample}`,
    );
  }

  // 单行字段换行注入检测 & formatCron 过滤单引号与换行
  elements.get('RCLONE_REMOTE').value = 'gdrive:erp\nJWT_SECRET=injected';
  elements.get('BACKUP_CRON').value = "0 3 * * *' # inject";
  const errors = api.validateConfig();
  assert.ok(errors.some((e) => e.includes('RCLONE_REMOTE') && e.includes('换行符')), '应拒绝普通文本字段换行注入');
  assert.ok(errors.some((e) => e.includes('BACKUP_CRON') && e.includes('单引号')), '应拒绝 Cron 中的单引号');
  assert.equal(api.formatCron("0 3 * * *'\nINJECT=1"), "'0 3 * * *INJECT=1'");
});

test('V277-M01 / V277-M03 / V277-L01: DashboardView 日期/单据类型/实收权限门控、Firefox 拖拽、空态权限与 .dockerignore', () => {
  const dash = read('src/components/modules/DashboardView.tsx');

  // V277-M01: formatBusinessDate、退货/报价区分、today/month receivedAmount 可选门控
  assert.match(dash, /import \{ formatBusinessDate \} from '@\/lib\/business-date';/);
  assert.match(dash, /formatBusinessDate\(order\.orderDate\)/);
  assert.match(dash, /orderType\?: string;/);
  assert.match(dash, /const isReturn = order\.orderType === 'RETURN';/);
  assert.match(dash, /const isQuote = order\.orderType === 'QUOTE';/);
  assert.match(dash, /today: \{ orderCount: number; salesAmount: number; receivedAmount\?: number; unpaidAmount\?: number; grossProfit\?: number \};/);
  assert.match(dash, /month: \{ orderCount: number; salesAmount: number; receivedAmount\?: number; unpaidAmount\?: number; grossProfit\?: number \};/);
  assert.match(dash, /data\.today\.receivedAmount !== undefined && data\.today\.receivedAmount !== null/);
  assert.match(dash, /data\.month\.receivedAmount !== undefined && data\.month\.receivedAmount !== null/);

  // V277-M03: Firefox 拖拽必需 dataTransfer.setData
  assert.match(dash, /e\.dataTransfer\.effectAllowed = 'move';/);
  assert.match(dash, /e\.dataTransfer\.setData\('text\/plain', item\.id\);/);

  // V277-L01: 无看板权限或无任何可用卡片时隐藏自定义按钮与空态，三张卡片权限一致化，且 jh_erp_env.html 不进入生产运行镜像
  assert.match(dash, /const hasAnyPermittedCard = DASHBOARD_CARDS\.some\(\(card\) => hasCardDataAccess\(card\.id\)\);/);
  assert.match(dash, /\{canLoadDashboard && hasAnyPermittedCard && \(\s*<button[\s\S]*?自定义卡片/);
  assert.match(dash, /case 'profit_or_stock':\s*return \(canSeeProfit && canSeeSalesData\) \|\| canSeeInventoryData;/);
  assert.match(dash, /case 'top_debtors':\s*return canSeeCustomerDebt;/);
  assert.match(dash, /case 'low_stock':\s*return canSeeInventoryData;/);

  // v2.2.78（F2）：单测容器（Dockerfile.test）需要读取 jh_erp_env.html，故 .dockerignore 不再排除它；
  // 生产镜像是多阶段构建，runner 阶段只按白名单 COPY --from=builder，不会把该文件打进运行镜像。
  const dockerignore = read('.dockerignore');
  assert.doesNotMatch(dockerignore, /^jh_erp_env\.html$/m, '.dockerignore 不应再排除 jh_erp_env.html（单测容器需要读取）');
  const dockerfile = read('Dockerfile');
  const runnerStart = dockerfile.indexOf(' AS runner');
  assert.ok(runnerStart > 0, 'Dockerfile 应为多阶段构建');
  const runner = dockerfile.slice(runnerStart);
  assert.doesNotMatch(runner, /COPY\s+\.\s+\./, 'runner 阶段不得整目录 COPY 构建上下文');
  assert.doesNotMatch(runner, /jh_erp_env\.html/, 'runner 阶段不应复制 jh_erp_env.html');
});

test('V277-M02: SMTP 多 IP 重试上限、IPv4/IPv6 交错、总超时预算及 FQDN 尾点剥离', () => {
  const mail = read('src/lib/notification-mail.ts');
  assert.match(mail, /const SMTP_MAX_ADDRESS_ATTEMPTS = 4;/);
  assert.match(mail, /const SMTP_TOTAL_RETRY_BUDGET_MS = 20_000;/);
  assert.match(mail, /export function selectSmtpCandidateAddresses\(/);
  assert.match(mail, /const canonicalHost = ready\.host\.toLowerCase\(\)\.replace\(\/\\\.\$\/, ''\);/);
  assert.match(mail, /const servername = isIP\(canonicalHost\) \? undefined : canonicalHost;/);
  assert.match(mail, /budgetExhausted/);
  assert.match(mail, /connectionTimeout: attemptTimeout,/);
  assert.match(mail, /greetingTimeout: attemptTimeout,/);
  assert.match(mail, /socketTimeout: SMTP_TIMEOUT_MS,/);
});
