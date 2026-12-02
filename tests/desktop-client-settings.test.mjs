import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const setupHtml = readFileSync(new URL('../desktop/setup.html', import.meta.url), 'utf8');
const mainJs = readFileSync(new URL('../desktop/main.js', import.meta.url), 'utf8');
const preloadJs = readFileSync(new URL('../desktop/preload.js', import.meta.url), 'utf8');
const desktopPackage = JSON.parse(readFileSync(new URL('../desktop/package.json', import.meta.url), 'utf8'));

test('server setup page exposes return-to-system when an existing server address is available', () => {
  assert.match(setupHtml, /请输入您的服务器访问地址/);
  assert.match(setupHtml, /返回系统继续开单/);
  assert.match(setupHtml, /returnBtn\.hidden = false/);
  assert.match(setupHtml, /window\.erpDesktop\.returnToServer\(\)/);
  assert.match(setupHtml, /退出客户端/);
  assert.match(setupHtml, /window\.erpDesktop\.quitApp\(\)/);
  assert.doesNotMatch(setupHtml, /绿联|NAS/);
});

test('quit and printer mapping IPC are trusted and exposed only through narrow preload methods', () => {
  assert.match(mainJs, /ipcMain\.handle\('return-to-server',[\s\S]*?assertTrusted\(event\)[\s\S]*?store\.get\('serverUrl'\)[\s\S]*?loadServerPage\(parsed\.origin\)/);
  assert.match(mainJs, /ipcMain\.handle\('quit-app',[\s\S]*?assertTrusted\(event\)[\s\S]*?app\.quit\(\)/);
  assert.match(mainJs, /ipcMain\.handle\('save-printer-mappings',[\s\S]*?assertTrusted\(event\)[\s\S]*?validatePrinterMappings/);
  assert.match(preloadJs, /returnToServer: \(\) => ipcRenderer\.invoke\('return-to-server'\)/);
  assert.match(preloadJs, /quitApp: \(\) => ipcRenderer\.invoke\('quit-app'\)/);
  assert.match(preloadJs, /savePrinterMappings: \(mappings\) => ipcRenderer\.invoke\('save-printer-mappings', mappings\)/);
  assert.ok(desktopPackage.build.files.includes('printer-profiles.js'));
});
