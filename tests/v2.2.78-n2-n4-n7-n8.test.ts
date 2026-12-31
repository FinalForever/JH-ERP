// v2.2.78 深挖补充 N2/N4/N7/N8 回归测试
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (p: string) => readFileSync(p, 'utf8');

test('N2 同账套与跨账套恢复后均以 public.tenant 校正 system_settings.orgAccount/orgEmail', () => {
  const src = read('src/lib/tenant-backup.ts');
  assert.doesNotMatch(src, /if \(backup\.schemaName !== targetSchema\)/);
  const restoreSection = src.slice(src.indexOf('restoreTenantBackup'), src.indexOf('invalidateSearchCache(targetSchema)', src.indexOf('restoreTenantBackup')));
  assert.match(restoreSection, /const target = await publicPrisma\.tenant\.findFirst\(\{ where: \{ schemaName: targetSchema \} \}\);/);
  assert.match(restoreSection, /systemSetting\.updateMany\(\{ data: \{ orgAccount: target\.accountCode, orgEmail: target\.email \|\| '' \} \}\)/);
  // 校正发生在数据库恢复事务提交之后、缓存失效之前
  const txEnd = restoreSection.indexOf('TX_TIMEOUT_MS');
  const correctAt = restoreSection.indexOf('publicPrisma.tenant.findFirst');
  assert.ok(txEnd > 0 && correctAt > txEnd, '标识校正应在恢复事务之后执行');
});

test('N4 超管备份 PATCH 与 POST action=run 补二次验证，前端 TenAntBackupPanel 弹窗同步', () => {
  const route = read('src/app/api/superadmin/backups/route.ts');
  const patchSection = route.slice(route.indexOf('export async function PATCH'), route.indexOf('export async function POST'));
  assert.match(patchSection, /verifySuperAdminReauth\(/);
  assert.match(patchSection, /actionLabel: '修改账套定时备份策略'/);
  assert.ok(patchSection.indexOf('verifySuperAdminReauth(') < patchSection.indexOf('tenantBackupPolicy.upsert('), 'PATCH 二次验证必须在写库前');
  assert.match(patchSection, /password: body\.password/);
  assert.match(patchSection, /totpCode: body\.totpCode/);
  const postSection = route.slice(route.indexOf('export async function POST'));
  const runSection = postSection.slice(0, postSection.indexOf("if (action === 'restore'"));
  assert.match(runSection, /verifySuperAdminReauth\(/);
  assert.match(runSection, /actionLabel: '手动创建账套备份'/);
  assert.ok(runSection.indexOf('verifySuperAdminReauth(') < runSection.indexOf('createTenantBackup('), '立即备份二次验证必须在创建备份前');

  const panel = read('src/components/superadmin/TenantBackupPanel.tsx');
  assert.match(panel, /const \[policyTarget, setPolicyTarget\] = useState<PolicyRow \| null>\(null\);/);
  assert.match(panel, /const \[runTarget, setRunTarget\] = useState<PolicyRow \| null>\(null\);/);
  assert.match(panel, /async function submitPolicy\(/);
  assert.match(panel, /async function submitRun\(/);
  const patchPanel = panel.slice(panel.indexOf('async function submitPolicy('), panel.indexOf('async function runNow('));
  assert.match(patchPanel, /method: 'PATCH'/);
  assert.match(patchPanel, /password, totpCode/);
  const runPanel = panel.slice(panel.indexOf('async function submitRun('), panel.indexOf('async function submitRestore('));
  assert.match(runPanel, /action: 'run'/);
  assert.match(runPanel, /password, totpCode/);
  assert.match(panel, /title="保存账套定时备份策略"/);
  assert.match(panel, /title="立即备份账套"/);
  assert.ok((panel.match(/<SuperAdminReauthDialog/g) || []).length >= 4, '恢复/删除/保存策略/立即备份四个弹窗');
  // 旧同步闩断言保持
  const savePolicy = panel.slice(panel.indexOf('async function savePolicy('), panel.indexOf('async function runNow('));
  assert.match(savePolicy, /if \(busyTenantRef\.current\) return;/);
  assert.ok(savePolicy.indexOf('busyTenantRef.current = true;') < savePolicy.indexOf('await appConfirm('));
});

test('N8 销售导入命中已有商品/规格时用 resolveItemSnapshot 库内真值覆盖快照', () => {
  const src = read('src/app/api/sales/import/route.ts');
  assert.match(src, /import \{ resolveItemSnapshot \} from '@\/lib\/order-snapshot';/);
  assert.match(src, /snapshot: resolveItemSnapshot\(\s*\{ name: p\.name, spec: p\.spec \?\? null, skuCode: p\.skuCode, barcode: p\.barcode \},\s*\{ specName: variant\.specName, skuCode: variant\.skuCode, barcode: variant\.barcode \},?\s*\)/);
  assert.match(src, /snapshot: resolveItemSnapshot\(\{ name: p\.name, spec: p\.spec \?\? null, skuCode: p\.skuCode, barcode: p\.barcode \}\)/);
  assert.match(src, /productName: prodInfo\.snapshot\.productName/);
  assert.match(src, /spec: prodInfo\.snapshot\.spec/);
  assert.match(src, /skuCode: prodInfo\.snapshot\.skuCode/);
  assert.match(src, /barcode: prodInfo\.snapshot\.barcode/);
  // 自动新建商品仍沿用导入行输入作为快照
  assert.match(src, /snapshot: \{ productName: it\.productName, spec: it\.spec, skuCode: it\.skuCode, barcode: it\.barcode \}/);
});

test('N7 多规格父库存汇总 10 处统一使用 sumMoney，不再 round2(variants.reduce)', () => {
  const files = [
    'src/app/api/sales/import/route.ts',
    'src/app/api/purchases/returns/route.ts',
    'src/app/api/purchases/returns/[id]/route.ts',
    'src/app/api/sales/[id]/route.ts',
    'src/app/api/purchases/[id]/route.ts',
  ];
  const expected = new Map<string, number>([
    ['src/app/api/sales/import/route.ts', 1],
    ['src/app/api/purchases/returns/route.ts', 1],
    ['src/app/api/purchases/returns/[id]/route.ts', 1],
    ['src/app/api/sales/[id]/route.ts', 2],
    ['src/app/api/purchases/[id]/route.ts', 5],
  ]);
  let total = 0;
  for (const file of files) {
    const src = read(file);
    assert.doesNotMatch(src, /round2\(\s*variants\.reduce\(/, `${file} 仍有 round2(variants.reduce)`);
    const matches = src.match(/sumMoney\(variants\.map\(/g) || [];
    assert.equal(matches.length, expected.get(file), `${file} sumMoney(variants.map) 数量`);
    assert.match(src, /sumMoney/, `${file} 需要引入 sumMoney`);
    total += matches.length;
  }
  assert.equal(total, 10);
});
