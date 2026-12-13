#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { Reader } from 'mmdb-lib';

const filePath = process.argv[2];
if (!filePath) {
  console.error('用法：node scripts/validate-geolite2.mjs <GeoLite2-City.mmdb>');
  process.exitCode = 2;
} else {
  try {
    const buffer = await readFile(filePath);
    if (buffer.length < 1_000_000 || buffer.length > 200 * 1024 * 1024) {
      throw new Error(`MMDB 文件大小超出允许范围（${buffer.length} 字节）`);
    }
    let reader;
    try {
      reader = new Reader(buffer);
    } catch {
      throw new Error('下载文件不是可读取的 MMDB 数据库');
    }
    const databaseType = String(reader.metadata?.databaseType || '').trim();
    if (databaseType !== 'GeoLite2-City') {
      throw new Error(`数据库类型不正确：期望 GeoLite2-City，实际为 ${databaseType || '未知'}`);
    }
    reader.get('1.1.1.1');
    console.log(`MMDB 校验通过：${databaseType}，${buffer.length} 字节`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'MMDB 文件校验失败');
    process.exitCode = 1;
  }
}
