import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const { isSetupFileUrl, isTrustedSender } = require('../desktop/trusted-sender.js');
const { loadUrlWithSetupFallback } = require('../desktop/navigation.js');

function trustedEvent(url) {
  const frame = { url };
  return { senderFrame: frame, sender: { mainFrame: frame } };
}

test('Windows file URL with a drive letter, spaces, and Chinese characters trusts the packaged setup page', () => {
  const setupPath = String.raw`C:\Program Files\嘉恒进销存\resources\app.asar\desktop\setup.html`;
  const setupUrl = 'file:///C:/Program%20Files/%E5%98%89%E6%81%92%E8%BF%9B%E9%94%80%E5%AD%98/resources/app.asar/desktop/setup.html';

  assert.equal(isSetupFileUrl(setupUrl, setupPath, 'win32'), true);
  assert.equal(isTrustedSender(trustedEvent(setupUrl), null, setupPath, 'win32'), true);
});

test('Windows setup-page comparison is case-insensitive but still requires the exact file', () => {
  const expected = String.raw`C:\Program Files\嘉恒进销存\resources\app.asar\desktop\setup.html`;
  assert.equal(isSetupFileUrl('file:///c:/program%20files/%E5%98%89%E6%81%92%E8%BF%9B%E9%94%80%E5%AD%98/resources/app.asar/desktop/setup.html', expected, 'win32'), true);
  assert.equal(isSetupFileUrl('file:///C:/Program%20Files/%E5%98%89%E6%81%92%E8%BF%9B%E9%94%80%E5%AD%98/resources/app.asar/desktop/other.html', expected, 'win32'), false);
});

test('POSIX setup-page URL remains supported and malformed or non-file URLs are rejected', () => {
  const setupPath = path.join('/opt/jherp', 'desktop', 'setup page.html');
  assert.equal(isSetupFileUrl(pathToFileURL(setupPath), setupPath, 'linux'), true);
  assert.equal(isSetupFileUrl('https://erp.example/setup.html', setupPath, 'linux'), false);
  assert.equal(isSetupFileUrl('file://remote-host/opt/jherp/desktop/setup%20page.html', setupPath, 'linux'), false);
});

test('only the trusted main frame may call Electron IPC', () => {
  const setupPath = String.raw`C:\Program Files\嘉恒进销存\desktop\setup.html`;
  const url = 'file:///C:/Program%20Files/%E5%98%89%E6%81%92%E8%BF%9B%E9%94%80%E5%AD%98/desktop/setup.html';
  assert.equal(isTrustedSender(trustedEvent(url), null, setupPath, 'win32'), true);

  const mainFrame = { url };
  const childFrame = { url };
  assert.equal(isTrustedSender({ senderFrame: childFrame, sender: { mainFrame } }, null, setupPath, 'win32'), false);
});

test('trusted server origin is allowed but a different origin is rejected', () => {
  const setupPath = String.raw`C:\Program Files\嘉恒进销存\desktop\setup.html`;
  assert.equal(isTrustedSender(trustedEvent('https://erp.example/login'), 'https://erp.example', setupPath, 'win32'), true);
  assert.equal(isTrustedSender(trustedEvent('https://erp.example.attacker.invalid/'), 'https://erp.example', setupPath, 'win32'), false);
});

test('slow server navigation stops and returns to the local setup page after the timeout', async () => {
  const calls = [];
  const window = {
    loadURL: () => new Promise(() => {}),
    loadFile: async (filePath) => { calls.push(['loadFile', filePath]); },
    isDestroyed: () => false,
    webContents: { stop: () => calls.push(['stop']) },
  };

  await loadUrlWithSetupFallback(window, 'https://erp.example', '/app/desktop/setup.html', 10);
  assert.deepEqual(calls, [['stop'], ['loadFile', '/app/desktop/setup.html']]);
});

test('a fast server navigation clears its timeout without loading setup', async () => {
  const calls = [];
  const window = {
    loadURL: async (url) => { calls.push(['loadURL', url]); },
    loadFile: async (filePath) => { calls.push(['loadFile', filePath]); },
    isDestroyed: () => false,
    webContents: { stop: () => calls.push(['stop']) },
  };

  await loadUrlWithSetupFallback(window, 'https://erp.example', '/app/desktop/setup.html', 20);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(calls, [['loadURL', 'https://erp.example']]);
});

test('stale navigation attempts do not interrupt the current page', async () => {
  const calls = [];
  const window = {
    loadURL: () => new Promise(() => {}),
    loadFile: async (filePath) => { calls.push(['loadFile', filePath]); },
    isDestroyed: () => false,
    webContents: { stop: () => calls.push(['stop']) },
  };

  await loadUrlWithSetupFallback(window, 'https://erp.example', '/app/desktop/setup.html', 10, () => false);
  assert.deepEqual(calls, []);
});
