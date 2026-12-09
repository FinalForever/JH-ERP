import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { classifyDevice, describeDevice, resolveDeviceName } from '../src/lib/device-sessions';

const iosAppUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 JHERPMobile/2.1.28 (iOS)';
const iphoneSafariUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.7 Mobile/15E148 Safari/604.1';
const iphonePwaUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';
const iphoneChromeUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0.6723.91 Mobile/15E148 Safari/604.1';
const iphoneFirefoxUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/133.0 Mobile/15E148 Safari/605.1.15';
const iphoneEdgeUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) EdgiOS/131.0 Mobile/15E148 Safari/605.1.15';
const macSafariUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const macChromeUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const androidChromeUa = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const androidWebViewUa = 'Mozilla/5.0 (Linux; Android 15; Pixel 9 Build/ABC; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36';
const androidAppUa = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Mobile JHERPMobile/2.1.28 (Android)';
const windowsEdgeUa = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0';
const windowsChromeUa = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const windowsElectronUa = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Electron/33.2.0 Safari/537.36';
const linuxFirefoxUa = 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0';
const chromeOsUa = 'Mozilla/5.0 (X11; CrOS x86_64 16093.59.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const ipadDesktopModeUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';

test('iOS and Android mobile browsers/apps count as mobile; desktop operating systems count as PC', () => {
  for (const ua of [iosAppUa, iphoneSafariUa, iphonePwaUa, iphoneChromeUa, iphoneFirefoxUa, iphoneEdgeUa, androidAppUa, androidChromeUa, androidWebViewUa]) {
    assert.equal(classifyDevice(ua), 'MOBILE', ua);
  }
  for (const ua of [macSafariUa, macChromeUa, windowsEdgeUa, windowsChromeUa, windowsElectronUa, linuxFirefoxUa, chromeOsUa]) {
    assert.equal(classifyDevice(ua), 'PC', ua);
  }
});

test('the native JH-ERP marker wins over iOS “like Mac OS X” and is shown as the app', () => {
  assert.equal(describeDevice(iosAppUa), 'iOS · 嘉恒 App');
  assert.equal(describeDevice(androidAppUa), 'Android · 嘉恒 App');
});

test('iPhone Safari, standalone WebKit/PWA and iOS Chromium-family browsers are identified correctly', () => {
  assert.equal(describeDevice(iphoneSafariUa), 'iOS · Safari');
  assert.equal(describeDevice(iphonePwaUa), 'iOS · WebKit');
  assert.equal(describeDevice(iphoneChromeUa), 'iOS · Chrome');
  assert.equal(describeDevice(iphoneFirefoxUa), 'iOS · Firefox');
  assert.equal(describeDevice(iphoneEdgeUa), 'iOS · Edge');
});

test('macOS Safari/Chrome and ChromeOS/Linux are kept distinct', () => {
  assert.equal(describeDevice(macSafariUa), 'macOS · Safari');
  assert.equal(describeDevice(macChromeUa), 'macOS · Chrome');
  assert.equal(describeDevice(chromeOsUa), 'ChromeOS · Chrome');
  assert.equal(describeDevice(linuxFirefoxUa), 'Linux · Firefox');
});

test('Android Chrome/WebView and Windows Edge/Electron are identified correctly', () => {
  assert.equal(describeDevice(androidChromeUa), 'Android · Chrome');
  assert.equal(describeDevice(androidWebViewUa), 'Android · WebView');
  assert.equal(describeDevice(windowsEdgeUa), 'Windows · Edge');
  assert.equal(describeDevice(windowsElectronUa), 'Windows · 桌面客户端');
});

test('only a complete versioned JH-ERP app marker can classify a generic UA as mobile', () => {
  assert.equal(classifyDevice('Mozilla/5.0 JHERPMobile/2.1.28 (Android)'), 'MOBILE');
  assert.equal(classifyDevice('Mozilla/5.0 (Windows NT 10.0) JHERPMobile/not-a-version'), 'PC');
  assert.equal(describeDevice('Mozilla/5.0 (Windows NT 10.0) JHERPMobile/not-a-version'), 'Windows · 浏览器');
});

test('old active sessions are relabeled from stored User-Agent, while missing UAs keep the saved name', () => {
  assert.equal(resolveDeviceName(iosAppUa, 'macOS · 浏览器'), 'iOS · 嘉恒 App');
  assert.equal(resolveDeviceName('', '旧设备名称'), '旧设备名称');
  assert.equal(resolveDeviceName(null, '旧设备名称'), '旧设备名称');
  const route = readFileSync('src/app/api/device-sessions/route.ts', 'utf8');
  assert.match(route, /deviceName:\s*resolveDeviceName\(session\.userAgent,\s*session\.deviceName\)/);
});

test('an iPad requesting desktop websites can be indistinguishable from a Mac by User-Agent alone', () => {
  assert.equal(classifyDevice(ipadDesktopModeUa), 'PC');
  assert.equal(describeDevice(ipadDesktopModeUa), 'macOS · Safari');
});
