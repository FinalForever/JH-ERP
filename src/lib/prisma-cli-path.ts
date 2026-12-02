import { dirname, join, resolve } from 'node:path';

export interface PrismaRuntimePaths {
  cliPath: string;
  schemaPath: string;
  /** v2.0：Prisma 7 的 CLI 配置文件（db push 从这里读连接地址） */
  configPath: string;
}

/**
 * Next.js standalone server changes process.cwd() to its standalone directory,
 * which may not contain either the Prisma CLI or schema. Walk upward so tenant
 * provisioning can find both at the application root (as in Docker and local
 * production builds).
 */
export function resolvePrismaRuntimePaths(
  startDirectory: string,
  fileExists: (candidate: string) => boolean
): PrismaRuntimePaths | null {
  let current = resolve(startDirectory);

  for (let depth = 0; depth < 8; depth += 1) {
    const cliPath = join(current, 'node_modules', 'prisma', 'build', 'index.js');
    const schemaPath = join(current, 'prisma', 'schema.prisma');
    const configPath = join(current, 'prisma.config.ts');
    if (fileExists(cliPath) && fileExists(schemaPath) && fileExists(configPath)) return { cliPath, schemaPath, configPath };

    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }

  return null;
}
