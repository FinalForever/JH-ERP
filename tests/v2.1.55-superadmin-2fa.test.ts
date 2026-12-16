import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const route = readFileSync('src/app/api/superadmin/security/route.ts', 'utf8');
const ui = readFileSync('src/components/SuperAdminWorkspace.tsx', 'utf8');
const userRoute = readFileSync('src/app/api/auth/2fa/route.ts', 'utf8');

function postBody(): string {
  return route.slice(route.indexOf('export async function POST'));
}

test('v2.1.55 超管开关 2FA：先校验当前密码，再校验动态口令', () => {
  const post = postBody();
  assert.match(post, /currentPassword/);
  const lock = post.indexOf('checkSensitiveCredentialLock(');
  const pwd = post.indexOf('verifyPassword(currentPassword, sa.passwordHash)');
  const enable = post.indexOf("if (action === 'enable')");
  const totp = post.indexOf('verifyTotpCode(');
  assert.ok(lock > 0 && pwd > lock, '锁定检查在密码校验之前');
  assert.ok(enable > pwd && totp > pwd, '开启与关闭分支都在密码校验之后');
  // 密码错误计入敏感凭据锁定
  const pwdFail = post.slice(pwd, enable);
  assert.match(pwdFail, /recordSensitiveCredentialFailure\(ip, credentialSubject\)/);
  assert.match(pwdFail, /(?:status: 401|, 401\))/, 'v2.1.90：响应统一走 jsonNoStore(body, 401)，状态码仍是 401');
  // 缺少密码直接 400，不进入 TOTP 校验
  assert.ok(post.indexOf("'请输入当前登录密码'") < pwd);
});

test('v2.1.55 超管开关 2FA：全部校验通过后才清零失败计数，并写审计', () => {
  const post = postBody();
  const enableBlock = post.slice(post.indexOf("if (action === 'enable')"));
  const firstUpdate = enableBlock.indexOf('platformAdmin.update(');
  const firstClear = enableBlock.indexOf('clearSensitiveCredentialFailures(');
  assert.ok(firstUpdate > 0 && firstClear > firstUpdate);
  assert.equal((post.match(/clearSensitiveCredentialFailures\(/g) || []).length, 2);
  assert.equal((post.match(/SUPERADMIN_UPDATE_2FA/g) || []).length, 2);
});

test('v2.1.55 前端超管安全页把当前密码一起提交，且不落地保存', () => {
  assert.match(ui, /currentPassword: totpPassword/);
  assert.match(ui, /setTotpPassword\(''\)/);
  assert.doesNotMatch(ui, /localStorage[^;\n]*totpPassword/);
  assert.equal((ui.match(/value=\{totpPassword\}/g) || []).length, 2, '开启与关闭两处都有密码框');
});

test('v2.1.55 普通账套用户 /api/auth/2fa 同样要求密码 + 动态口令', () => {
  assert.match(userRoute, /password: z\.string\(\)\.min\(1\)/);
  assert.ok(userRoute.indexOf('verifyPassword(parsed.data.password') < userRoute.indexOf("if (action === 'enable')"));
});

test('安全中心 PATCH 改密：启用 2FA 时无验证码、非六位或错误验证码均失败并进入敏感凭据锁定', () => {
  const patch = route.slice(route.indexOf('export async function PATCH'), route.indexOf('export async function POST'));
  const passwordCheck = patch.indexOf('verifyPassword(currentPassword, sa.passwordHash)');
  const totpCheck = patch.indexOf('if (sa.totpEnabled &&');
  assert.ok(passwordCheck > 0 && totpCheck > passwordCheck, '密码检查后才处理启用中的 2FA');
  assert.match(patch, /const totpCode = typeof body\.totpCode === 'string' \? body\.totpCode\.trim\(\) : ''/);
  const totpFailure = patch.slice(totpCheck, patch.indexOf('clearSensitiveCredentialFailures(ip, credentialSubject)', totpCheck));
  assert.match(totpFailure, /!\/\^\\d\{6\}\$\/\.test\(totpCode\)/);
  assert.match(totpFailure, /recordSensitiveCredentialFailure\(ip, credentialSubject\)/);
  assert.match(totpFailure, /verifyTotpCode\(totpCode, sa\.totpSecret\)/);
});

test('安全中心 PATCH 改密：正确 TOTP 才清除失败计数；未启用 2FA 仍兼容旧请求', () => {
  const patch = route.slice(route.indexOf('export async function PATCH'), route.indexOf('export async function POST'));
  const totpCheck = patch.indexOf('if (sa.totpEnabled &&');
  const clear = patch.indexOf('clearSensitiveCredentialFailures(ip, credentialSubject)', totpCheck);
  const policy = patch.indexOf('isValidAccountPassword(newPassword)', clear);
  assert.ok(clear > totpCheck && policy > clear, '验证码通过（或未启用 2FA）后才清失败计数并继续改密');
  assert.match(patch.slice(totpCheck, clear), /!sa\.totpSecret/);
  assert.match(patch.slice(totpCheck, clear), /verifyTotpCode\(totpCode, sa\.totpSecret\)/);
  assert.match(patch.slice(totpCheck, clear), /recordSensitiveCredentialFailure\(ip, credentialSubject\)/);
  assert.match(ui, /\.\.\.\(totpEnabled \? \{ totpCode \} : \{\}\)/);
  // v2.1.96：finally 里先复位同步闩再收尾（superAdminBusyRef 见 v2.1.96-backend-web-locks.test.ts #19）
  assert.match(ui, /setTotpCode\(''\);\s*superAdminBusyRef\.current = false;\s*setSavingSelf\(false\)/);
});
