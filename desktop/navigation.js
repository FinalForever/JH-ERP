function loadUrlWithSetupFallback(window, url, setupFilePath, timeoutMs, isCurrentAttempt = () => true) {
  let timeoutId;
  const fallback = new Promise((resolve) => {
    timeoutId = setTimeout(() => {
      if (!isCurrentAttempt() || (typeof window.isDestroyed === 'function' && window.isDestroyed())) {
        resolve();
        return;
      }

      try { window.webContents.stop(); } catch {}
      Promise.resolve()
        .then(() => window.loadFile(setupFilePath))
        .catch(() => {})
        .finally(resolve);
    }, timeoutMs);
  });

  const navigation = Promise.resolve().then(() => window.loadURL(url));
  return Promise.race([navigation, fallback]).finally(() => clearTimeout(timeoutId));
}

module.exports = { loadUrlWithSetupFallback };
