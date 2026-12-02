#!/usr/bin/env node
/**
 * 宿主机紧急重置超级管理员脚本（仅限 NAS 管理员通过 SSH 执行，外部网络无法触及）：
 * 用法：docker exec -it jh-erp-app node prisma/reset-superadmin.mjs
 * 执行后将清空 platform_admins 表，随后刷新浏览器登录页即可重新完成一次性超级管理员初始化。
 */
import { createPgClient } from './pg-client.mjs';

const client = createPgClient();
await client.connect();
try {
  const res = await client.query('DELETE FROM public.platform_admins');
  console.log(`[JH-ERP] 已清空 ${res.rowCount} 个超级管理员记录。请刷新登录页重新执行「首次初始化超级管理员」。`);
} finally {
  await client.end();
}
