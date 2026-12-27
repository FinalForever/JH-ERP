#!/usr/bin/env node
// v2.1.25（N4/N5）：容器入口在同步数据库结构之前调用本脚本校验 JWT_SECRET；不合规时打印原因与升级指引并以 1 退出，
// 容器不会进入“进程在跑、所有请求 500”的状态。规则与 src/lib/jwt-secret-config.ts 完全一致
// （tests/jwt-secret-config.test.ts 用同一组样例对照两处实现）。只读环境变量，不输出密钥内容。

export const JWT_SECRET_MIN_LENGTH = 32;
export const DEVELOPMENT_JWT_SECRET = 'dev-only-insecure-secret-change-me';
const PLACEHOLDER_WORDS = [
  'change', 'replace', 'example', 'placeholder', 'yoursecret', 'default', 'sample', 'dummy',
  'secret', 'password', 'passwd', 'please', 'fixme', 'insecure', 'token', 'qwerty',
];

function longestSequentialRun(value) {
  let longest = 1;
  let ascending = 1;
  let descending = 1;
  for (let index = 1; index < value.length; index += 1) {
    const delta = value.charCodeAt(index) - value.charCodeAt(index - 1);
    ascending = delta === 1 ? ascending + 1 : 1;
    descending = delta === -1 ? descending + 1 : 1;
    longest = Math.max(longest, ascending, descending);
  }
  return longest;
}

function isShortPatternRepeat(value) {
  for (let size = 1; size <= 8; size += 1) {
    let periodic = true;
    for (let index = size; index < value.length; index += 1) {
      if (value[index] !== value[index - size]) {
        periodic = false;
        break;
      }
    }
    if (periodic) return true;
  }
  return false;
}

/** @param {string | undefined | null} secret @returns {'missing' | 'too_short' | 'placeholder' | 'low_entropy' | null} */
export function jwtSecretProblem(secret) {
  if (typeof secret !== 'string' || secret.trim() === '') return 'missing';
  const value = secret.trim();
  if (value.length < JWT_SECRET_MIN_LENGTH) return 'too_short';
  const letters = value.toLowerCase().replace(/[^a-z]/g, '');
  if (value === DEVELOPMENT_JWT_SECRET || PLACEHOLDER_WORDS.some((word) => letters.includes(word))) return 'placeholder';
  const counts = new Map();
  for (const char of value) counts.set(char, (counts.get(char) || 0) + 1);
  const maxShare = Math.max(...counts.values()) / value.length;
  if (counts.size < 8 || maxShare > 0.4) return 'low_entropy';
  if (isShortPatternRepeat(value)) return 'low_entropy';
  if (longestSequentialRun(value) * 2 >= value.length) return 'low_entropy';
  return null;
}

const REASONS = {
  missing: 'JWT_SECRET 未设置',
  too_short: `JWT_SECRET 少于 ${JWT_SECRET_MIN_LENGTH} 个字符`,
  placeholder: 'JWT_SECRET 含示例 / 占位词（如 change、replace、example、secret、please 等）',
  low_entropy: 'JWT_SECRET 熵太低（不同字符太少、单一字符占比过高、短片段重复或长串顺序字符）',
};

function main() {
  const problem = jwtSecretProblem(process.env.JWT_SECRET);
  const serviceMode = (process.env.ERP_SERVICE_MODE || '').trim();
  const dek = (process.env.DATA_ENCRYPTION_KEY || '').trim();
  const requireDek = /^(1|true|yes|on)$/i.test((process.env.REQUIRE_DATA_ENCRYPTION_KEY || '').trim());
  if (!problem) {
    console.log('[ERP] JWT_SECRET 校验通过。');
    if (serviceMode === 'provisioner') {
      return 0;
    }
    if (!dek) {
      if (requireDek) {
        console.error('[ERP][FATAL] 已启用 REQUIRE_DATA_ENCRYPTION_KEY，但未配置独立的 DATA_ENCRYPTION_KEY；拒绝启动。');
        console.error('[ERP][FATAL] 请生成独立密钥（openssl rand -hex 32）写入 .env 的 DATA_ENCRYPTION_KEY=… 后重新启动。');
        return 1;
      }
      console.warn('[ERP][WARN] 未配置独立的 DATA_ENCRYPTION_KEY，当前字段加密与备份密钥从 JWT_SECRET 派生；新部署强烈建议单独配置 DATA_ENCRYPTION_KEY（openssl rand -hex 32），老部署迁移前请先阅读 INSTALL.md。');
    } else {
      const dekProblem = jwtSecretProblem(dek);
      if (dekProblem) {
        const dekReason = REASONS[dekProblem].replace(/^JWT_SECRET/, 'DATA_ENCRYPTION_KEY');
        if (requireDek) {
          console.error(`[ERP][FATAL] 已启用 REQUIRE_DATA_ENCRYPTION_KEY，但 ${dekReason}；拒绝启动。`);
          console.error('[ERP][FATAL] 请生成至少 32 位、非占位、高熵的独立密钥（openssl rand -hex 32）写入 .env 的 DATA_ENCRYPTION_KEY=… 后重新启动。');
          return 1;
        }
        console.warn(`[ERP][WARN] ${dekReason}；新部署强烈建议生成强随机密钥（openssl rand -hex 32）写入 DATA_ENCRYPTION_KEY，老部署迁移前请先阅读 INSTALL.md。`);
      } else if (dek === (process.env.JWT_SECRET || '').trim()) {
        console.warn('[ERP][WARN] DATA_ENCRYPTION_KEY 与 JWT_SECRET 相同；若已完成旧密钥固化，建议尽快轮换为新的独立 JWT_SECRET。');
      }
    }
    return 0;
  }
  const dekConfigured = (process.env.DATA_ENCRYPTION_KEY || '').trim() !== '';
  const lines = [
    `[ERP][FATAL] ${REASONS[problem]}，拒绝启动（v2.1.25 起生产环境必须使用至少 32 位、非占位、足够随机的 JWT_SECRET）。`,
    '[ERP][FATAL] 生成新密钥：openssl rand -hex 32 ，写入 .env 的 JWT_SECRET=… 后重新启动（更换后所有用户需重新登录）。',
  ];
  if (!dekConfigured && problem !== 'missing') {
    lines.push(
      '[ERP][FATAL] 注意：当前 DATA_ENCRYPTION_KEY 为空，敏感字段（电话、地址、2FA 等）的加密密钥是从旧 JWT_SECRET 派生的。',
      '[ERP][FATAL] 更换 JWT_SECRET 之前，必须先把“旧 JWT_SECRET 的原值”原样写入 DATA_ENCRYPTION_KEY，否则已加密数据无法解密、启动会因密钥绑定不符被拒绝。',
      '[ERP][FATAL] 详见 INSTALL.md「v2.1.25 升级前必读」。',
    );
  } else {
    lines.push('[ERP][FATAL] 详见 INSTALL.md「v2.1.25 升级前必读」。');
  }
  for (const line of lines) console.error(line);
  return 1;
}

const invokedDirectly = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (invokedDirectly) process.exitCode = main();
