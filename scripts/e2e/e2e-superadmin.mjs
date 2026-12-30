// v1.52：超级管理员三项新功能的端到端测试（真实服务 + 真实数据库）
// 用法：E2E_SUPERADMIN_PASSWORD=... E2E_TENANT_ADMIN_PASSWORD=... TENANT_BACKUP_DIR=<服务端同一目录> UPLOAD_DIR=<服务端同一目录> \
//       node scripts/e2e/e2e-superadmin.mjs <前缀>
// 服务端需设置 TENANT_BACKUP_CHECK_INTERVAL_MS=30000（定时备份 30 秒检查一次）才能在合理时间内验证轮换。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BASE, check, db, session } from './lib.mjs';

const PREFIX = (process.argv[2] || `sa${Date.now().toString(36).slice(-5)}`).toLowerCase();
const SA_USER = process.env.E2E_SUPERADMIN_USERNAME || 'root';
const SA_PASS = process.env.E2E_SUPERADMIN_PASSWORD;
const ADMIN_PASS = process.env.E2E_TENANT_ADMIN_PASSWORD;
const BACKUP_DIR = process.env.TENANT_BACKUP_DIR;
const UPLOAD_DIR = process.env.UPLOAD_DIR;
if (!SA_PASS || !ADMIN_PASS || !BACKUP_DIR || !UPLOAD_DIR) {
  console.error('需要 E2E_SUPERADMIN_PASSWORD、E2E_TENANT_ADMIN_PASSWORD、TENANT_BACKUP_DIR、UPLOAD_DIR');
  process.exit(2);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function base32Decode(s) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const ch of s.replace(/=+$/, '').toUpperCase()) bits += alphabet.indexOf(ch).toString(2).padStart(5, '0');
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}
function totp(secret, offset = 0) {
  const counter = Math.floor(Date.now() / 30000) + offset;
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', base32Decode(secret)).update(buf).digest();
  const o = h[h.length - 1] & 0xf;
  return String(((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000)).padStart(6, '0');
}
const usedTotpCodes = new Set();
async function nextTotp(secret) {
  for (;;) {
    const pos = Date.now() % 30_000;
    const offsets = [0];
    if (pos >= 2000) offsets.push(1);
    if (pos <= 28_000) offsets.push(-1);
    for (const offset of offsets) {
      const code = totp(secret, offset);
      if (!usedTotpCodes.has(code)) {
        usedTotpCodes.add(code);
        return code;
      }
    }
    await sleep(30_000 - (Date.now() % 30_000) + 500);
  }
}

const pub = await db('public');
const q = async (c, s, p) => (await c.query(s, p)).rows;

// ---------- 超管登录并开启 2FA ----------
const sa = session();
// AuditLog.username is encrypted at rest; count by the unencrypted platform-admin entity ID.
const platformAdmin = (await q(pub, 'select id from platform_admins where username=$1', [SA_USER]))[0];
if (!platformAdmin?.id) throw new Error(`未找到平台管理员 ${SA_USER}`);
const loginAuditCount = async (action) => (await q(pub,
  'select count(*)::int n from audit_logs where action=$1 and entity_type=$2 and entity_id=$3',
  [action, 'PlatformAdmin', platformAdmin.id],
))[0].n;
const auditsBeforeLogin = await loginAuditCount('SUPERADMIN_LOGIN');
let totpSecretEnv = process.env.E2E_SUPERADMIN_TOTP_SECRET || null;
let r = await sa.call('POST', '/api/auth/login', {
  loginType: 'superadmin', username: SA_USER, password: SA_PASS,
  ...(totpSecretEnv ? { totpCode: totp(totpSecretEnv) } : {}),
});
check('超管登录', r.status === 200 && !r.body?.requireTotp, `${r.status} ${r.body?.error || ''}`);
if (r.body?.requireTotp) {
  console.error('超管已强制启用 2FA：请设置 E2E_SUPERADMIN_TOTP_SECRET（首次初始化时由 /api/superadmin/setup action=init-totp 返回的 secret）');
  await pub.end();
  process.exit(1);
}
const auditsAfterLogin = await loginAuditCount('SUPERADMIN_LOGIN');
check('超管成功登录后 public 审计记录恰好新增一条', r.status === 200 && auditsAfterLogin === auditsBeforeLogin + 1, `${auditsBeforeLogin} -> ${auditsAfterLogin}`);
const failedAuditsBeforeLogin = await loginAuditCount('SUPERADMIN_LOGIN_FAILED');
const badLogin = await session().call('POST', '/api/auth/login', {
  loginType: 'superadmin', username: SA_USER, password: `${SA_PASS}-wrong`,
});
const failedAuditsAfterLogin = await loginAuditCount('SUPERADMIN_LOGIN_FAILED');
check('超管密码失败后 public 审计记录恰好新增一条', badLogin.status === 401 && failedAuditsAfterLogin === failedAuditsBeforeLogin + 1, `${failedAuditsBeforeLogin} -> ${failedAuditsAfterLogin}`);
let totpSecret = totpSecretEnv;
r = await sa.call('GET', '/api/superadmin/security');
if (!r.body?.admin?.totpEnabled) {
  totpSecret = r.body.totpSetup.secret;
  r = await sa.call('POST', '/api/superadmin/security', { action: 'enable', currentPassword: SA_PASS, secret: totpSecret, code: await nextTotp(totpSecret) });
  check('超管开启 2FA（用于验证删除/恢复的 2FA 校验）', r.status === 200, `${r.status} ${r.body?.error || ''}`);
  if (r.status !== 200) {
    console.error('E2E abort: failed to enable 2FA; destructive test sections skipped');
    await pub.end();
    process.exit(1);
  }
} else if (!totpSecret) {
  console.error('超管已开启 2FA，需要设置 E2E_SUPERADMIN_TOTP_SECRET 才能继续破坏性测试');
  await pub.end();
  process.exit(1);
} else {
  console.log('超管已开启 2FA（使用 E2E_SUPERADMIN_TOTP_SECRET）');
}
const reauth = async () => ({ password: SA_PASS, totpCode: await nextTotp(totpSecret) });

try {
  // ---------- 1. 注册邀请码 ----------
  r = await sa.call('GET', '/api/tenants/register');
  check('读取平台注册设置', r.status === 200 && r.body?.requireInviteCode === false, `${r.status} ${JSON.stringify(r.body)}`);

  r = await sa.call('PATCH', '/api/tenants', { action: 'platform_settings', allowPublicRegistration: true, requireInviteCode: true, ...(await reauth()) });
  check('超管开启注册并要求邀请码', r.status === 200, `${r.status}`);
  r = await sa.call('POST', '/api/superadmin/invites', { maxUses: 1, expiresAt: new Date(Date.now() + 86400000).toISOString(), note: '一次性', ...(await reauth()) });
  const once = r.body?.invite;
  check('新建 1 次、1 天有效的邀请码（自动生成）', r.status === 201 && /^[A-Z2-9]{8}$/.test(once?.code || '') && once.status === 'ACTIVE', JSON.stringify(r.body));
  r = await sa.call('POST', '/api/superadmin/invites', { code: 'PAST' + PREFIX.toUpperCase(), expiresAt: new Date(Date.now() - 60000).toISOString(), ...(await reauth()) });
  check('有效期早于现在的邀请码被拒绝创建', r.status === 400, `${r.status} ${r.body?.error}`);

  const reg = (code, suffix) =>
    session().call('POST', '/api/tenants/register', {
      accountCode: `${PREFIX}${suffix}`, shopName: `注册测试${suffix}`, adminUsername: 'admin', adminName: '老板', adminPassword: ADMIN_PASS, inviteCode: code,
    });
  r = await reg('', 'r0');
  check('必须邀请码时不填邀请码被拒绝', r.status === 403 && /邀请码/.test(r.body?.error || ''), `${r.status} ${r.body?.error}`);
  r = await reg('WRONG' + PREFIX.toUpperCase(), 'r0');
  check('错误邀请码被拒绝', r.status === 403 && r.body?.error === '注册邀请码不正确', `${r.status} ${r.body?.error}`);
  r = await reg(once.code, 'r1');
  check('有效邀请码注册成功', r.status === 201, `${r.status} ${r.body?.error}`);
  r = await reg(once.code, 'r2');
  check('次数用完后同一邀请码被拒绝', r.status === 403 && /次数已用完/.test(r.body?.error || ''), `${r.status} ${r.body?.error}`);
  const onceRow = (await q(pub, 'select used_count from registration_invites where id=$1', [once.id]))[0];
  check('邀请码已用次数 = 1', onceRow.used_count === 1, JSON.stringify(onceRow));

  r = await sa.call('POST', '/api/superadmin/invites', { code: 'EXP' + PREFIX.toUpperCase(), expiresAt: new Date(Date.now() + 3600000).toISOString(), ...(await reauth()) });
  const exp = r.body.invite;
  await sa.call('PATCH', '/api/superadmin/invites', { id: exp.id, expiresAt: new Date(Date.now() - 1000).toISOString(), ...(await reauth()) });
  r = await reg(exp.code, 'r3');
  check('过期邀请码被拒绝', r.status === 403 && /已过期/.test(r.body?.error || ''), `${r.status} ${r.body?.error}`);
  r = await sa.call('POST', '/api/superadmin/invites', { code: 'OFF' + PREFIX.toUpperCase(), ...(await reauth()) });
  await sa.call('PATCH', '/api/superadmin/invites', { id: r.body.invite.id, isActive: false, ...(await reauth()) });
  r = await reg('OFF' + PREFIX.toUpperCase(), 'r4');
  check('停用的邀请码被拒绝', r.status === 403 && /已停用/.test(r.body?.error || ''), `${r.status} ${r.body?.error}`);

  r = await sa.call('POST', '/api/superadmin/invites', { code: 'TWO' + PREFIX.toUpperCase(), maxUses: 2, ...(await reauth()) });
  const two = r.body.invite;
  const results = await Promise.all([1, 2, 3, 4].map((i) => reg(two.code, `c${i}`)));
  const ok = results.filter((x) => x.status === 201).length;
  const twoRow = (await q(pub, 'select used_count from registration_invites where id=$1', [two.id]))[0];
  check('并发 4 个注册抢 2 次的邀请码：恰好 2 个成功、计数 2', ok === 2 && twoRow.used_count === 2, `成功 ${ok}，计数 ${twoRow.used_count}，${results.map((x) => x.status).join(',')}`);

  r = await sa.call('GET', '/api/superadmin/invites');
  const st = Object.fromEntries((r.body.invites || []).map((i) => [i.code, i.status]));
  check('邀请码列表状态：用完 / 过期 / 停用', st[once.code] === 'USED_UP' && st[exp.code] === 'EXPIRED' && st['OFF' + PREFIX.toUpperCase()] === 'DISABLED', JSON.stringify(st));

  await sa.call('PATCH', '/api/tenants', { action: 'platform_settings', allowPublicRegistration: true, requireInviteCode: false, ...(await reauth()) });
  r = await reg('', 'r5');
  check('关闭「必须邀请码」后无需邀请码即可注册', r.status === 201, `${r.status} ${r.body?.error}`);
  await sa.call('PATCH', '/api/tenants', { action: 'platform_settings', allowPublicRegistration: false, requireInviteCode: false, ...(await reauth()) });

  // ---------- 2. 准备一个有数据的账套 ----------
  const ACC = `${PREFIX}b`;
  r = await sa.call('POST', '/api/tenants', { accountCode: ACC, shopName: '备份测试店', adminUsername: 'admin', adminName: '老板', adminPassword: ADMIN_PASS, ...(await reauth()) });
  const tenantB = r.body.tenant;
  check('创建备份测试账套', r.status === 201, `${r.status} ${r.body?.error}`);
  const S = tenantB.schemaName;
  r = await sa.call('PATCH', '/api/tenants', { action: 'remark', id: tenantB.id, remark: '  老客户，月结；联系人张三  ', ...(await reauth()) });
  const listed0 = (await sa.call('GET', '/api/tenants')).body.tenants.find((t) => t.id === tenantB.id);
  check('超管给账套写备注（去首尾空格）并在列表显示', r.status === 200 && listed0?.remark === '老客户，月结；联系人张三', JSON.stringify(listed0?.remark));
  const ta = session();
  r = await ta.call('POST', '/api/auth/login', { account: ACC, username: 'admin', password: ADMIN_PASS });
  check('账套管理员登录', r.status === 200, `${r.status} ${r.body?.error}`);
  for (let i = 1; i <= 3; i++) await ta.call('POST', '/api/products', { primaryUnit: '件', name: `备份商品${i}`, initialStock: i * 10, salePrice: 9.9 });
  for (let i = 1; i <= 2; i++) await ta.call('POST', '/api/customers', { name: `备份客户${i}`, phone: `1380000000${i}` });
  // 附件
  const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000' + '1f15c4890000000d49444154789c636001000000050001' + '0d0a2db40000000049454e44ae426082', 'hex');
  const fd = new FormData();
  fd.append('files', new Blob([png], { type: 'image/png' }), 'a.png');
  const up = await fetch(BASE + '/api/uploads', { method: 'POST', headers: { origin: BASE, cookie: [...ta.jar].map(([k, v]) => `${k}=${v}`).join('; ') }, body: fd });
  const upBody = await up.json();
  const attachment = upBody.files?.[0]?.filename;
  check('账套上传附件', up.status === 201 && Boolean(attachment), `${up.status} ${JSON.stringify(upBody)}`);
  const tdb = await db(S);
  const counts = async () => (await q(tdb, 'select (select count(*)::int from products) p, (select count(*)::int from customers) c, (select count(*)::int from users) u'))[0];
  const before = await counts();
  console.log('账套数据', JSON.stringify(before));

  // ---------- 3. 备份可见性与手动备份 ----------
  r = await ta.call('PATCH', '/api/tenants', { action: 'remark', id: tenantB.id, remark: 'x' });
  check('账套管理员不能改账套备注', r.status === 403, `${r.status}`);
  r = await ta.call('GET', '/api/superadmin/backups');
  check('账套管理员访问账套备份接口被拒绝', r.status === 403, `${r.status}`);
  r = await sa.call('POST', '/api/superadmin/backups', { action: 'run', tenantId: tenantB.id });
  const manual = r.body?.backup;
  check('超管手动备份成功（含附件）', r.status === 201 && manual.rowCount > 0 && manual.attachmentCount === 1, JSON.stringify(r.body).slice(0, 300));
  const bkRow = (await q(pub, 'select file_name from tenant_backups where id=$1', [manual.id]))[0];
  const bkFile = path.join(BACKUP_DIR, S, bkRow.file_name);
  const raw = fs.readFileSync(bkFile);
  check('备份文件已加密（JHTBAK01 头、看不到店名明文、权限 600）', raw.subarray(0, 8).toString() === 'JHTBAK01' && !raw.includes(Buffer.from('备份测试店')) && (fs.statSync(bkFile).mode & 0o777) === 0o600, `mode=${(fs.statSync(bkFile).mode & 0o777).toString(8)}`);
  check('附件进入备份目录的共享附件库', fs.existsSync(path.join(BACKUP_DIR, S, 'files', attachment)));

  // ---------- 4. 定时备份与轮换（保留 2 份） ----------
  r = await sa.call('PATCH', '/api/superadmin/backups', { tenantId: tenantB.id, enabled: true, intervalHours: 1, keepCount: 2 });
  check('设置每 1 小时、保留 2 份', r.status === 200, `${r.status} ${r.body?.error}`);
  const autoIds = [];
  for (let round = 1; round <= 3; round++) {
    await q(pub, "update tenant_backup_policies set last_run_at = (now() AT TIME ZONE 'UTC') - interval '2 hours' where tenant_id=$1", [tenantB.id]);
    const startCount = (await q(pub, "select count(*)::int n from tenant_backups where schema_name=$1 and kind='AUTO'", [S]))[0].n;
    let newest = null;
    for (let i = 0; i < 40; i++) {
      await sleep(2500);
      const rows = await q(pub, "select id from tenant_backups where schema_name=$1 and kind='AUTO' order by created_at desc", [S]);
      if (rows.length && !autoIds.includes(rows[0].id)) { newest = rows[0].id; break; }
      if (rows.length > startCount) { newest = rows[0].id; break; }
    }
    check(`定时备份第 ${round} 次自动执行`, Boolean(newest));
    if (newest) autoIds.push(newest);
  }
  await sleep(1500);
  const autos = await q(pub, "select id from tenant_backups where schema_name=$1 and kind='AUTO' order by created_at", [S]);
  check('保留 2 份：第 3 次后最早的一份被删除', autos.length === 2 && !autos.some((a) => a.id === autoIds[0]) && autos.every((a) => autoIds.includes(a.id)), JSON.stringify({ autos, autoIds }));
  const manualStill = (await q(pub, 'select count(*)::int n from tenant_backups where id=$1', [manual.id]))[0].n;
  check('手动备份不参与轮换', manualStill === 1);
  await sa.call('PATCH', '/api/superadmin/backups', { tenantId: tenantB.id, enabled: false, intervalHours: 1, keepCount: 2 });

  // ---------- 5. 账套初始化：先自动备份，初始化不删备份 ----------
  const backupsBeforeInit = (await q(pub, 'select count(*)::int n from tenant_backups where schema_name=$1', [S]))[0].n;
  r = await ta.call('POST', '/api/settings/system-init/access', { password: ADMIN_PASS });
  check('账套管理员通过系统初始化门禁', r.status === 200, `${r.status} ${r.body?.error}`);
  r = await ta.call('POST', '/api/settings/system-init', {});
  check('账套管理员执行系统初始化成功，并提示可找平台管理员找回', r.status === 200 && /平台管理员/.test(r.body?.message || ''), `${r.status} ${JSON.stringify(r.body)}`);
  const afterInit = await counts();
  const preInit = (await q(pub, "select id from tenant_backups where schema_name=$1 and kind='PRE_INIT' order by created_at desc limit 1", [S]))[0];
  const backupsAfterInit = (await q(pub, 'select count(*)::int n from tenant_backups where schema_name=$1', [S]))[0].n;
  check('初始化清空了商品（只剩默认散客）', afterInit.p === 0 && afterInit.c === 1, JSON.stringify(afterInit));
  check('初始化前自动生成 PRE_INIT 备份，原有备份一份不少', Boolean(preInit) && backupsAfterInit === backupsBeforeInit + 1, `${backupsBeforeInit} -> ${backupsAfterInit}`);

  // ---------- 6. 恢复：二次验证 + 数据回来 + 强制重新登录 ----------
  fs.rmSync(path.join(UPLOAD_DIR, S, attachment), { force: true });
  r = await sa.call('POST', '/api/superadmin/backups', { action: 'restore', backupId: preInit.id, targetTenantId: tenantB.id });
  check('恢复不带密码被拒绝', r.status === 400 && r.body?.requireReauth, `${r.status} ${r.body?.error}`);
  r = await sa.call('POST', '/api/superadmin/backups', { action: 'restore', backupId: preInit.id, targetTenantId: tenantB.id, password: 'wrong-password', totpCode: totp(totpSecret) });
  check('恢复密码错误被拒绝', r.status === 401 && /密码不正确/.test(r.body?.error || ''), `${r.status} ${r.body?.error}`);
  r = await sa.call('POST', '/api/superadmin/backups', { action: 'restore', backupId: preInit.id, targetTenantId: tenantB.id, password: SA_PASS, totpCode: '000000' });
  check('恢复 2FA 错误被拒绝', r.status === 401 && /动态口令不正确/.test(r.body?.error || ''), `${r.status} ${r.body?.error}`);
  check('密码/2FA 错误时数据未改动', JSON.stringify(await counts()) === JSON.stringify(afterInit));
  r = await sa.call('POST', '/api/superadmin/backups', { action: 'restore', backupId: preInit.id, targetTenantId: tenantB.id, ...(await reauth()) });
  check('密码 + 2FA 正确后恢复成功', r.status === 200 && r.body.attachmentsRestored === 1, `${r.status} ${JSON.stringify(r.body)}`);
  const afterRestore = await counts();
  check('恢复后商品、客户、员工数量与初始化前一致', JSON.stringify(afterRestore) === JSON.stringify(before), `${JSON.stringify(before)} vs ${JSON.stringify(afterRestore)}`);
  const names = (await q(tdb, "select count(*)::int n from products where name like 'enc:%'"))[0].n;
  check('恢复后商品名仍是加密存储', names === 3, `${names}`);
  check('附件被放回账套附件目录', fs.existsSync(path.join(UPLOAD_DIR, S, attachment)));
  r = await ta.call('GET', '/api/products?page=1&pageSize=10');
  check('恢复后原会话失效，需要重新登录', r.status === 401, `${r.status}`);
  const ta2 = session();
  r = await ta2.call('POST', '/api/auth/login', { account: ACC, username: 'admin', password: ADMIN_PASS });
  check('恢复后账套管理员可重新登录', r.status === 200, `${r.status} ${r.body?.error}`);
  r = await ta2.call('GET', '/api/products?page=1&pageSize=10');
  const listed = (r.body?.products || r.body?.items || []).map((p) => p.name).filter((n) => /^备份商品/.test(n));
  check('恢复后商品可正常解密显示', listed.length === 3, JSON.stringify(listed));
  const preRestore = (await q(pub, "select count(*)::int n from tenant_backups where schema_name=$1 and kind='PRE_RESTORE'", [S]))[0].n;
  check('恢复前自动另存 PRE_RESTORE 备份', preRestore === 1);
  const auditKept = (await q(tdb, "select count(*)::int n from audit_logs where action='SYSTEM_RESET'"))[0].n;
  check('恢复不抹掉账套审计日志（初始化记录仍在）', auditKept === 1, `${auditKept}`);

  // ---------- 7. 删除备份需二次验证 ----------
  r = await sa.call('POST', '/api/superadmin/backups', { action: 'delete', backupId: manual.id, password: SA_PASS });
  check('删除备份缺 2FA 被拒绝', r.status === 400, `${r.status} ${r.body?.error}`);
  r = await sa.call('POST', '/api/superadmin/backups', { action: 'delete', backupId: manual.id, ...(await reauth()) });
  check('删除备份成功，记录与文件都删除', r.status === 200 && !fs.existsSync(bkFile) && (await q(pub, 'select count(*)::int n from tenant_backups where id=$1', [manual.id]))[0].n === 0, `${r.status}`);

  // ---------- 8. 删除账套需二次验证；保留最终备份 ----------
  r = await sa.call('DELETE', '/api/tenants', { id: tenantB.id, confirmAccountCode: ACC, password: 'wrong-password', totpCode: totp(totpSecret) });
  check('删除账套密码错误被拒绝', r.status === 401, `${r.status} ${r.body?.error}`);
  r = await sa.call('DELETE', '/api/tenants', { id: tenantB.id, confirmAccountCode: ACC, password: SA_PASS, totpCode: '123456' });
  check('删除账套 2FA 错误被拒绝', r.status === 401, `${r.status} ${r.body?.error}`);
  r = await sa.call('DELETE', `/api/tenants?id=${tenantB.id}`);
  check('旧方式（只带 id、不验证）删除账套被拒绝', r.status === 400, `${r.status} ${r.body?.error}`);
  const stillThere = (await q(pub, "select count(*)::int n from information_schema.schemata where schema_name=$1", [S]))[0].n;
  check('验证失败时账套数据库仍在', stillThere === 1);
  r = await sa.call('DELETE', '/api/tenants', { id: tenantB.id, confirmAccountCode: ACC, keepFinalBackup: true, ...(await reauth()) });
  check('密码 + 2FA 正确后删除账套成功并保留最终备份', r.status === 200 && Boolean(r.body.finalBackupId), `${r.status} ${JSON.stringify(r.body)}`);
  const gone = (await q(pub, "select count(*)::int n from information_schema.schemata where schema_name=$1", [S]))[0].n;
  check('账套数据库已删除', gone === 0);
  r = await sa.call('GET', '/api/superadmin/backups');
  const finalB = (r.body.backups || []).find((b) => b.id === r.body.backups.find((x) => x.kind === 'PRE_DELETE' && x.schemaName === S)?.id);
  check('已删除账套的备份仍在列表中并标记', finalB && finalB.tenantDeleted === true, JSON.stringify(finalB || {}).slice(0, 200));

  // ---------- 9. 把已删除账套的最终备份恢复到新账套 ----------
  const ACC_C = `${PREFIX}c`;
  r = await sa.call('POST', '/api/tenants', { accountCode: ACC_C, shopName: '新账套', adminUsername: 'boss', adminName: '新老板', adminPassword: ADMIN_PASS, ...(await reauth()) });
  const tenantC = r.body.tenant;
  r = await sa.call('POST', '/api/superadmin/backups', { action: 'restore', backupId: finalB.id, targetTenantId: tenantC.id, ...(await reauth()) });
  check('已删除账套的备份恢复到新账套成功', r.status === 200, `${r.status} ${r.body?.error}`);
  const tc = await db(tenantC.schemaName);
  const cCounts = (await q(tc, 'select (select count(*)::int from products) p, (select count(*)::int from customers) c, (select count(*)::int from users) u'))[0];
  check('新账套数据与原账套一致（员工换成原账套的）', JSON.stringify(cCounts) === JSON.stringify(before), JSON.stringify(cCounts));
  const tc2 = session();
  r = await tc2.call('POST', '/api/auth/login', { account: ACC_C, username: 'admin', password: ADMIN_PASS });
  check('用新账套标识 + 原账套管理员账号登录成功', r.status === 200, `${r.status} ${r.body?.error}`);
  r = await tc2.call('GET', '/api/products?page=1&pageSize=10');
  const cListed = (r.body?.products || r.body?.items || []).filter((p) => /^备份商品/.test(p.name)).length;
  check('新账套商品可正常解密显示', cListed === 3, `${cListed}`);
  await tc.end();
  await tdb.end();

  // ---------- 10. 审计 ----------
  const actions = (await q(pub, "select distinct action from audit_logs where action like 'TENANT_BACKUP_%' or action like 'INVITE_%' or action='SUPERADMIN_REAUTH_FAILED'")).map((x) => x.action).sort();
  check('审计日志记录了邀请码、备份、恢复、二次验证失败', ['INVITE_CREATE', 'SUPERADMIN_REAUTH_FAILED', 'TENANT_BACKUP_CREATE', 'TENANT_BACKUP_DELETE', 'TENANT_BACKUP_POLICY', 'TENANT_BACKUP_RESTORE'].every((a) => actions.includes(a)), actions.join(','));
} finally {
  // 关闭 2FA，保持其他 e2e 套件可用
  await sleep(1000);
  const off = await sa.call('POST', '/api/superadmin/security', { action: 'disable', currentPassword: SA_PASS, code: await nextTotp(totpSecret) });
  console.log('超管 2FA 已关闭', off.status);
  await pub.end();
}
