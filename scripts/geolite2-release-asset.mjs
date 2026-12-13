#!/usr/bin/env node
import { readFileSync } from 'node:fs';

const inputPath = process.argv[2];
if (!inputPath) {
  console.error('用法：node scripts/geolite2-release-asset.mjs <GitHub Release JSON>');
  process.exit(2);
}

try {
  const release = JSON.parse(readFileSync(inputPath, 'utf8'));
  const asset = Array.isArray(release.assets)
    ? release.assets.find((item) => item?.name === 'GeoLite2-City.mmdb')
    : null;
  if (!asset || asset.state !== 'uploaded') throw new Error('缺少已上传的 GeoLite2-City.mmdb 资产');

  const digest = /^sha256:([a-f0-9]{64})$/i.exec(String(asset.digest || ''));
  if (!digest) throw new Error('资产未提供有效的 SHA-256 摘要');

  const url = new URL(String(asset.browser_download_url || ''));
  if (url.protocol !== 'https:' || url.hostname !== 'github.com' || !url.pathname.startsWith('/P3TERX/GeoLite.mmdb/releases/download/')) {
    throw new Error('资产下载地址不是预期的 P3TERX GitHub Release HTTPS 地址');
  }
  if (!url.pathname.endsWith('/GeoLite2-City.mmdb')) throw new Error('资产下载地址与 GeoLite2-City.mmdb 文件名不一致');

  const size = Number(asset.size);
  if (!Number.isSafeInteger(size) || size < 1_000_000 || size > 200_000_000) {
    throw new Error(`资产大小不在 1–200 MB 范围内：${asset.size}`);
  }

  process.stdout.write(`${url.href}\n${digest[1].toLowerCase()}\n${size}\n`);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`GitHub Release 元数据校验失败：${message}`);
  process.exitCode = 1;
}
