import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_HTTP_ALLOWED_CIDRS,
  evaluateAccess,
} from '../src/lib/access-guard';
import {
  parsePlatformRuntimeSettingsPatch,
  resolvePlatformRuntimeSettings,
} from '../src/lib/platform-runtime-settings';
import type { PlatformRuntimeSettingsRow } from '../src/lib/platform-runtime-settings';
import { hashProxySharedSecret, isProxySharedSecretHash, verifyProxySharedSecret } from '../src/lib/proxy-shared-secret';
import { InMemoryPdfRenderScheduler } from '../src/lib/pdf-render-limiter';

const DEFAULTS = {
  httpAllowedCidrs: DEFAULT_HTTP_ALLOWED_CIDRS,
  proxySharedSecretConfigured: false,
  backup: { diskLowUsedPercent: 85 },
  pdf: {
    exportMaxBodyBytes: 5 * 1024 * 1024,
    renderConcurrency: 2,
    renderQueueMax: 8,
    renderQueueTimeoutMs: 20_000,
    renderTimeoutMs: 40_000,
    sanitizeTimeoutMs: 5_000,
  },
  uploadCleanup: { enabled: true, minAgeHours: 72, trashDays: 30, intervalMs: 6 * 60 * 60 * 1000 },
} as const;

test('v2.1.60 platform runtime settings use requested defaults when database values are unset', () => {
  assert.deepEqual(resolvePlatformRuntimeSettings(null, { NODE_ENV: 'test' }), DEFAULTS);
});

test('platform settings retain only the database-managed disk threshold and reject unsafe ranges', () => {
  assert.deepEqual(parsePlatformRuntimeSettingsPatch(DEFAULTS), { ok: true, data: DEFAULTS });
  assert.equal(parsePlatformRuntimeSettingsPatch({ ...DEFAULTS, httpAllowedCidrs: '192.168.1.0/24,fd00::/8' }).ok, true);
  assert.equal(parsePlatformRuntimeSettingsPatch({ ...DEFAULTS, httpAllowedCidrs: '192.168.1.0/33' }).ok, false);
  assert.equal(parsePlatformRuntimeSettingsPatch({ ...DEFAULTS, pdf: { ...DEFAULTS.pdf, exportMaxBodyBytes: 1024 } }).ok, false);
  assert.equal(parsePlatformRuntimeSettingsPatch({ ...DEFAULTS, backup: { diskLowUsedPercent: 0 } }).ok, false);
  const legacyPayload = parsePlatformRuntimeSettingsPatch({ ...DEFAULTS, backup: { diskLowUsedPercent: 75, retentionDays: 1, cron: '0 0 31 2 *', remote: 's3:root' } });
  assert.equal(legacyPayload.ok, false, 'retired backup strategy fields must not be silently ignored');
  if (!legacyPayload.ok) assert.match(legacyPayload.error, /不支持通过此 API 修改.*在部署 \.env 中设置 BACKUP_RETENTION_DAYS、BACKUP_CRON、RCLONE_REMOTE/);
  for (const retiredField of ['backupRetentionDays', 'backupCron', 'rcloneRemote']) {
    const retiredPayload = parsePlatformRuntimeSettingsPatch({ ...DEFAULTS, [retiredField]: 'legacy-value' });
    assert.equal(retiredPayload.ok, false, `${retiredField} must be explicitly rejected`);
  }
});

test('v2.1.60 proxy secret is stored as SHA-256 only, never returned, and missing/cleared secrets fail closed', () => {
  const secret = 'a'.repeat(48);
  const digest = hashProxySharedSecret(secret);
  assert.equal(isProxySharedSecretHash(digest), true);
  assert.equal(verifyProxySharedSecret(secret, digest), true);
  assert.equal(verifyProxySharedSecret('b'.repeat(48), digest), false);
  assert.equal(verifyProxySharedSecret(secret, null), false);

  const setResult = parsePlatformRuntimeSettingsPatch({ ...DEFAULTS, proxySharedSecret: secret });
  assert.equal(setResult.ok, true);
  if (setResult.ok) {
    assert.equal(setResult.proxySharedSecretHashUpdate, digest);
    assert.equal(JSON.stringify(setResult.data).includes(secret), false);
  }
  const blankResult = parsePlatformRuntimeSettingsPatch({ ...DEFAULTS, proxySharedSecret: '' });
  assert.equal(blankResult.ok && blankResult.proxySharedSecretHashUpdate, undefined, 'blank input keeps an existing digest unchanged');
  const clearResult = parsePlatformRuntimeSettingsPatch({ ...DEFAULTS, proxySharedSecret: '', clearProxySharedSecret: true });
  assert.equal(clearResult.ok && clearResult.proxySharedSecretHashUpdate, null);
  assert.equal(parsePlatformRuntimeSettingsPatch({ ...DEFAULTS, proxySharedSecret: 'short' }).ok, false);
  assert.equal(parsePlatformRuntimeSettingsPatch({ ...DEFAULTS, proxySharedSecret: secret, clearProxySharedSecret: true }).ok, false);

  const visible = resolvePlatformRuntimeSettings({ proxySharedSecretHash: digest } as unknown as PlatformRuntimeSettingsRow, { NODE_ENV: 'test' });
  assert.equal(visible.proxySharedSecretConfigured, true);
  assert.equal(JSON.stringify(visible).includes(digest), false, 'public settings expose status, not the hash');
  assert.equal(JSON.stringify(visible).includes(secret), false, 'public settings never expose plaintext');

  const headers = new Headers({
    'x-jh-peer': '203.0.113.10',
    'x-jh-proxy-secret': secret,
    'x-forwarded-for': '198.51.100.9',
  });
  const env = { NODE_ENV: 'production', HTTP_ALLOWED_CIDRS: '' };
  assert.equal(evaluateAccess(headers, env, verifyProxySharedSecret(headers.get('x-jh-proxy-secret'), null)).allowed, false);
  assert.equal(evaluateAccess(headers, env, verifyProxySharedSecret(headers.get('x-jh-proxy-secret'), digest)).https, true);

  const apiRoute = readFileSync('src/app/api/superadmin/runtime-settings/route.ts', 'utf8');
  assert.match(apiRoute, /resolvePlatformRuntimeSettings\(saved\)/);
  assert.doesNotMatch(apiRoute, /NextResponse\.json\(\{[^}]*proxySharedSecretHash/);
  for (const file of ['src/lib/platform-runtime-settings.ts', 'src/components/superadmin/PlatformBackupSettings.tsx']) {
    const source = readFileSync(file, 'utf8');
    assert.doesNotMatch(source, /PROVISIONER_MAX_CREATES_PER_HOUR|TENANT_BACKUP_CHECK_INTERVAL_MS/);
  }
});

test('v2.1.59 PDF scheduler applies concurrency and queue changes without restarting', async () => {
  const scheduler = new InMemoryPdfRenderScheduler({
    maxConcurrent: 1,
    maxQueue: 2,
    queueTimeoutMs: 1_000,
    maxActivePerUser: 1,
    maxQueuedPerUser: 1,
  });
  const first = await scheduler.acquire({ tenantId: 'tenant-a', userId: 'u1' });
  const waiting = scheduler.acquire({ tenantId: 'tenant-b', userId: 'u2' });
  scheduler.configure({ maxConcurrent: 2, maxQueue: 0, queueTimeoutMs: 5_000 });
  const second = await waiting;
  assert.deepEqual(scheduler.stats, { running: 2, queued: 0 });
  await assert.rejects(scheduler.acquire({ tenantId: 'tenant-c', userId: 'u3' }), (error: unknown) =>
    error instanceof Error && error.message.includes('queue_full'));
  second.release();
  first.release();
  assert.deepEqual(scheduler.stats, { running: 0, queued: 0 });
});

test('backup cron matcher rejects impossible dates and calculates future scheduled runs', () => {
  const root = process.cwd();
  const output = execFileSync('bash', ['-c', [
    `source "${root}/backup/cron-matcher.sh"`,
    'cron_expression_valid "0 3 * * *"',
    '! cron_expression_valid "60 3 * * *"',
    '! cron_expression_valid "0 0 31 2 *"',
    'cron_expression_valid "0 0 29 2 *"',
    'cron_matches_fields "0 3 * * *" 0 3 12 12 6',
    '! cron_matches_fields "0 3 * * *" 1 3 12 12 6',
    'next=$(cron_next_epoch "0 3 * * *" "$(date +%s)")',
    '[[ "$next" =~ ^[0-9]+$ ]]',
    'cron_matches_at "0 3 * * *" "@$next"',
  ].join('\n')], { encoding: 'utf8' });
  assert.equal(output, '');
});

test('backup runtime loads only the disk threshold while scheduling strategy remains fixed by environment', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jh-runtime-settings-'));
  try {
    const binDir = join(dir, 'bin');
    mkdirSync(binDir);
    const fakePsql = join(binDir, 'psql');
    const queryFile = join(dir, 'query.txt');
    writeFileSync(fakePsql, '#!/bin/sh\nprintf "%s\\n" "$*" >> "$JH_TEST_QUERY_FILE"\nprintf "%s\\n" "$JH_TEST_PSQL_OUTPUT"\n');
    execFileSync('chmod', ['+x', fakePsql]);
    const root = process.cwd();
    const script = [
      `source "${root}/backup/cron-matcher.sh"`,
      `source "${root}/backup/runtime-settings.sh"`,
      'validate_backup_strategy',
      'load_backup_runtime_settings',
      'printf "%s\\n%s\\n%s\\n%s\\n" "$BACKUP_RETENTION_DAYS" "$BACKUP_DISK_LOW_USED_PERCENT" "$BACKUP_CRON" "$RCLONE_REMOTE"',
    ].join('\n');
    const values = execFileSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, JH_TEST_PSQL_OUTPUT: '90', JH_TEST_QUERY_FILE: queryFile, BACKUP_RETENTION_DAYS: '45', BACKUP_CRON: '15 2 * * 1-5', RCLONE_REMOTE: '' },
    });
    assert.equal(values, '45\n90\n15 2 * * 1-5\n\n');
    const query = readFileSync(queryFile, 'utf8');
    assert.match(query, /backup_disk_low_used_percent/);
    assert.doesNotMatch(query, /backup_retention_days|backup_cron|backup_remote/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
