import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('..', import.meta.url));
const route = readFileSync(join(root, 'src/app/api/superadmin/runtime-settings/route.ts'), 'utf8');

test('保存不含当前来源的明文 HTTP 白名单返回 400（防止管理员自锁）', () => {
  assert.match(route, /INTERNAL_CLIENT_IP_HEADER/);
  assert.match(route, /ipInCidrs\(requesterIp, parseCidrList\(parsed\.data\.httpAllowedCidrs\)\)/);
  assert.match(route, /status: 400/);
  assert.ok(route.indexOf('ipInCidrs(requesterIp') < route.indexOf('platformSetting.upsert({\n    where'), 'check runs before the write');
});

test('审计摘要写明变更项，不写密钥', () => {
  for (const label of ['HTTP 白名单', '低磁盘阈值', 'PDF 导出限制', '孤儿上传清理', '代理共享密钥已清除', '代理共享密钥已设置/轮换']) {
    assert.ok(route.includes(label), label);
  }
  assert.doesNotMatch(route, /summary:[^\n]*proxySharedSecretHashUpdate\}/);
});
