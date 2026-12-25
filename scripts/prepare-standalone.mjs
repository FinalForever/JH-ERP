import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

const projectRoot = process.cwd();
const standaloneRoot = join(projectRoot, '.next', 'standalone');
const serverPath = join(standaloneRoot, 'server.js');

if (!existsSync(serverPath)) {
  throw new Error(`Next.js standalone server was not found: ${serverPath}`);
}

const publicSource = join(projectRoot, 'public');
if (existsSync(publicSource)) {
  cpSync(publicSource, join(standaloneRoot, 'public'), { recursive: true, force: true });
}

const staticSource = join(projectRoot, '.next', 'static');
if (existsSync(staticSource)) {
  const staticDestination = join(standaloneRoot, '.next', 'static');
  mkdirSync(dirname(staticDestination), { recursive: true });
  cpSync(staticSource, staticDestination, { recursive: true, force: true });
}

const runtimeLibFiles = [
  'pdf-sanitize-worker.mjs',
  'pdf-html-sanitizer.mjs',
  'upload-reference.mjs',
];
const standaloneLibDir = join(standaloneRoot, 'src', 'lib');
mkdirSync(standaloneLibDir, { recursive: true });
for (const fileName of runtimeLibFiles) {
  const sourceFile = join(projectRoot, 'src', 'lib', fileName);
  if (existsSync(sourceFile)) {
    cpSync(sourceFile, join(standaloneLibDir, fileName), { force: true });
  }
}

console.log('[ERP] Standalone server assets are ready');
