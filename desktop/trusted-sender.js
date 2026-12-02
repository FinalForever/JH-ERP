const path = require('node:path');
const { fileURLToPath } = require('node:url');

function isSetupFileUrl(value, setupFilePath, platform = process.platform) {
  try {
    const url = value instanceof URL ? value : new URL(value);
    if (url.protocol !== 'file:') return false;

    const pathApi = platform === 'win32' ? path.win32 : path;
    const actualPath = pathApi.resolve(fileURLToPath(
      url,
      platform === 'win32' ? { windows: true } : undefined,
    ));
    const expectedPath = pathApi.resolve(setupFilePath);
    return platform === 'win32'
      ? actualPath.toLowerCase() === expectedPath.toLowerCase()
      : actualPath === expectedPath;
  } catch {
    return false;
  }
}

function isTrustedSender(event, trustedOrigin, setupFilePath, platform = process.platform) {
  try {
    if (!event?.senderFrame || event.senderFrame !== event.sender?.mainFrame) return false;
    const url = new URL(event.senderFrame.url);
    if (url.protocol === 'file:') return isSetupFileUrl(url, setupFilePath, platform);
    return Boolean(trustedOrigin) && url.origin === trustedOrigin;
  } catch {
    return false;
  }
}

module.exports = { isSetupFileUrl, isTrustedSender };
