/*
 * 嘉恒进销存 Capacitor 原生桥（iOS / Android 共用）。
 * UI 静态资源均内置于 App；只把 /api 请求发往用户保存的自建服务器。
 * 移动会话令牌由 iOS Keychain / Android Keystore 加密存储保存，普通浏览器 / PWA / Windows 不加载此桥。
 * iOS 由原生 WKUserScript 在文档开始时注入；Android 由页面 <script src="/erp-mobile-bridge.js"> 加载（在 Capacitor 原生桥之后）。
 */
(function () {
  'use strict';
  if (window.erpMobile) return;
  var cap = window.Capacitor;
  if (!cap || typeof cap.nativePromise !== 'function') return;
  var APP_VERSION = '2.2.73';
  var platform = typeof cap.getPlatform === 'function' ? cap.getPlatform() : 'ios';
  if (platform !== 'ios' && platform !== 'android') return;
  var CLIENT_ID = 'jh-mobile-' + platform + '/' + APP_VERSION;
  var NATIVE = 'JHNative';
  var SCANNER = 'CapacitorBarcodeScanner';
  var authContext = null;
  var authContextPromise = null;
  var serverUrlPromise = null;

  var html = document.documentElement;
  if (html) {
    html.classList.add('jh-native-app', 'jh-native-' + platform);
    var viewport = document.querySelector('meta[name="viewport"]');
    if (viewport) {
      var viewportContent = viewport.getAttribute('content') || '';
      if (!/viewport-fit\s*=/.test(viewportContent)) viewport.setAttribute('content', viewportContent + (viewportContent ? ', ' : '') + 'viewport-fit=cover');
    }
  }
  try {
    var statusStyle = window.location.pathname.indexOf('/erp/') === 0 ? 'LIGHT' : 'DARK';
    var pendingStyle = cap.nativePromise('StatusBar', 'setStyle', { style: statusStyle });
    if (pendingStyle && typeof pendingStyle.catch === 'function') pendingStyle.catch(function () {});
  } catch (e) {}

  function call(plugin, method, options) {
    return cap.nativePromise(plugin, method, options || {});
  }
  function getServerUrl() {
    if (!serverUrlPromise) {
      serverUrlPromise = call(NATIVE, 'getServerUrl').then(function (result) {
        var value = result && result.url;
        var url = value ? String(value).replace(/\/$/, '') : null;
        // v2.2.10：只对「非空的有效服务器地址」做会话内缓存。旧代码把 null（尚未设置 / 原生侧读失败）
        // 也永久缓存，用户在设置页填好并测试通过后，本页所有 /api 仍旧报「请先在 App 中设置服务器地址」，
        // 只能强制关闭 App。现在空结果把 promise 清空，下一次请求会重新向原生侧读。
        if (!url) serverUrlPromise = null;
        return url;
      }).catch(function () {
        serverUrlPromise = null;
        return null;
      });
    }
    return serverUrlPromise;
  }
  var authContextEpoch = 0;
  function getAuthContext() {
    if (authContext) return Promise.resolve(authContext);
    if (!authContextPromise) {
      var epoch = authContextEpoch;
      authContextPromise = call(NATIVE, 'getAuthContext').then(function (result) {
        if (epoch !== authContextEpoch) {
          return authContext || { sessionToken: null, elevatedToken: null, systemInitToken: null };
        }
        authContext = {
          sessionToken: result && result.sessionToken || null,
          elevatedToken: result && result.elevatedToken || null,
          systemInitToken: result && result.systemInitToken || null
        };
        return authContext;
      }).catch(function () {
        // v2.2.11：读取原生侧失败时不能把「全空凭证」写进会话缓存。旧代码在 catch 里
        // 把三个令牌都置 null 并保留 authContextPromise，之后本页每一次 /api 请求都带着
        // 空令牌发出（登录态像是丢了，只能重启 App 才好），而 saveAuthContext 又会拿这份
        // 空基线回写、把原生侧保存的真实 Token 覆盖成 null。现在只清掉在途 promise，
        // 下一次请求重新向原生侧读；本次调用给出一份临时空对象，仅供这一次请求使用。
        authContextPromise = null;
        return { sessionToken: null, elevatedToken: null, systemInitToken: null };
      });
    }
    return authContextPromise;
  }
  function saveAuthContext(patch) {
    // v2.2.15：锁定代次，避免在途登录/续期回写把 clearAuthContext() 清空后的令牌复活
    var epoch = arguments.length > 1 && arguments[1] !== undefined ? arguments[1] : authContextEpoch;
    return getAuthContext().then(function () {
      if (epoch !== authContextEpoch) return { ok: false };
      var changes = patch || {};
      // v2.2.11：只有成功读到的上下文才能当合并基线。读取失败时 `authContext` 仍是 null
      // （上面已经不再缓存全空凭证），此时绝不能拿空基线回写——那会把原生侧持久化的
      // sessionToken / elevatedToken 一次性清成 null。原生侧 saveAuthContext 是按字段部分
      // 更新，所以这里退化成「只提交本次真正要改的字段」，登录 / 重新验证等直接带新值的
      // 调用依旧完整落盘。
      var base = authContext;
      var next = base ? Object.assign({}, base, changes) : changes;
      if (base) {
        authContext = next;
        authContextPromise = Promise.resolve(authContext);
      }
      return call(NATIVE, 'saveAuthContext', next);
    }).then(function (result) {
      return result && result.ok !== false;
    }).catch(function () { return false; });
  }
  function clearAuthContext() {
    authContextEpoch += 1;
    clearImageBlobCache();
    authContext = { sessionToken: null, elevatedToken: null, systemInitToken: null };
    authContextPromise = Promise.resolve(authContext);
    return call(NATIVE, 'clearAuthContext').then(function () { return true; }).catch(function () { return false; });
  }
  function normalizeResult(result) {
    if (result && typeof result === 'object' && 'ok' in result) return result;
    return { ok: true };
  }
  function isCancel(error) {
    var code = error && error.code || '';
    var message = String(error && error.message || error || '');
    return code === 'OS-PLUG-BARC-0006' || /cancel/i.test(code) || /cancel|取消/i.test(message);
  }
  function fail(error) {
    if (isCancel(error)) return { ok: false, error: 'cancelled' };
    return { ok: false, error: String(error && error.message || error || '未知错误') };
  }
  function routeApiUrl(inputUrl, serverUrl) {
    var target;
    try { target = new URL(inputUrl, window.location.href); } catch (e) { return null; }
    if (target.origin !== window.location.origin || !/^\/api(?:\/|$)/.test(target.pathname)) return null;
    try {
      // 不能直接改 target.protocol：URL 规范禁止把非特殊协议 capacitor: 改成 http(s):，WebKit 会静默忽略，
      // 请求就会发往 capacitor://<服务器域名>/api/... 并以 Load failed 失败。必须以服务器地址为基准重建 URL。
      var base = new URL(serverUrl + '/');
      return new URL(target.pathname + target.search, base.origin + '/');
    } catch (e) { return null; }
  }
  function shouldCaptureTokens(pathname) {
    return pathname === '/api/auth/login' || pathname === '/api/superadmin/login' ||
      pathname === '/api/auth/reauth' || pathname === '/api/settings/system-init/access';
  }
  function captureTokens(pathname, response, requestEpoch) {
    var epoch = requestEpoch !== undefined ? requestEpoch : authContextEpoch;
    if (epoch !== authContextEpoch) return Promise.resolve();
    if (pathname === '/api/auth/logout' && response.ok) return clearAuthContext();
    var patch = {};
    var renewedSystemInitToken = response.headers.get('X-JH-System-Init-Token');
    if (!response.ok || !shouldCaptureTokens(pathname)) {
      if (renewedSystemInitToken) patch.systemInitToken = renewedSystemInitToken;
      return Object.keys(patch).length ? saveAuthContext(patch, epoch) : Promise.resolve();
    }
    return response.clone().json().then(function (data) {
      if (epoch !== authContextEpoch) return;
      if ((pathname === '/api/auth/login' || pathname === '/api/superadmin/login') && data && data.mobileToken) {
        // 换新会话（含换账号）后，递增代次使旧会话在途响应失效，并作废旧图片 blob。
        authContextEpoch += 1;
        epoch = authContextEpoch;
        clearImageBlobCache();
        patch.sessionToken = data.mobileToken;
        patch.elevatedToken = data.mobileElevatedToken || null;
        patch.systemInitToken = null;
      }
      if (pathname === '/api/auth/reauth' && data && data.mobileElevatedToken) patch.elevatedToken = data.mobileElevatedToken;
      if (pathname === '/api/settings/system-init/access' && data) {
        if (data.mobileSystemInitToken) patch.systemInitToken = data.mobileSystemInitToken;
        else if (data.authorized === false && !renewedSystemInitToken) patch.systemInitToken = null;
      }
      if (renewedSystemInitToken) patch.systemInitToken = renewedSystemInitToken;
      if (Object.keys(patch).length) return saveAuthContext(patch, epoch);
    }, function () {
      if (epoch !== authContextEpoch) return;
      if (renewedSystemInitToken) return saveAuthContext({ systemInitToken: renewedSystemInitToken }, epoch);
    });
  }

  var originalFetch = window.fetch;
  if (typeof originalFetch === 'function') {
    window.fetch = function (input, init) {
      var inputUrl = typeof input === 'string' ? input : (input && input.url) || String(input);
      var localTarget;
      try { localTarget = new URL(inputUrl, window.location.href); } catch (e) { return originalFetch.call(this, input, init); }
      if (localTarget.origin !== window.location.origin || !/^\/api(?:\/|$)/.test(localTarget.pathname)) {
        return originalFetch.call(this, input, init);
      }
      return getServerUrl().then(function (serverUrl) {
        var remoteUrl = serverUrl && routeApiUrl(inputUrl, serverUrl);
        if (!remoteUrl) throw new Error('请先在 App 中设置并测试服务器地址');
        return getAuthContext().then(function (tokens) {
          var headers = new Headers((init && init.headers) || (input instanceof Request ? input.headers : undefined));
          headers.set('X-JH-Client', CLIENT_ID);
          if (tokens.sessionToken) headers.set('Authorization', 'Bearer ' + tokens.sessionToken);
          if (tokens.elevatedToken) headers.set('X-JH-Elevated-Token', tokens.elevatedToken);
          if (tokens.systemInitToken) headers.set('X-JH-System-Init-Token', tokens.systemInitToken);
          var requestEpoch = authContextEpoch;
          var requestInput = input instanceof Request ? new Request(remoteUrl.href, input) : remoteUrl.href;
          var requestInit = Object.assign({}, init || {}, { headers: headers, credentials: 'omit', mode: 'cors' });
          return originalFetch.call(window, requestInput, requestInit).then(function (response) {
            return captureTokens(remoteUrl.pathname, response, requestEpoch).then(function () { return response; });
          });
        });
      });
    };
  }

  // 通过 Authorization 拉取受保护图片，再以本地 blob URL 显示；不把会话令牌放进 URL/Referer。
  var MAX_IMAGE_BLOB_CACHE = 100;
  var imageBlobCache = new Map();
  // v2.2.73：记录被 LRU 淘汰但当时仍挂在 DOM 中的 blob URL，后续加载图片或清缓存时延迟回收，避免永久泄漏。
  var pendingRevokeBlobUrls = new Set();
  function isBlobUrlReferencedInDom(url) {
    if (!url || typeof document === 'undefined' || !document.querySelectorAll) return false;
    try {
      var imgs = document.querySelectorAll('img[src]');
      for (var i = 0; i < imgs.length; i += 1) {
        if (imgs[i].getAttribute('src') === url || imgs[i].src === url) return true;
      }
    } catch (_e) {}
    return false;
  }
  function sweepPendingRevokeBlobUrls() {
    if (!pendingRevokeBlobUrls.size) return;
    pendingRevokeBlobUrls.forEach(function (url) {
      if (!isBlobUrlReferencedInDom(url)) {
        pendingRevokeBlobUrls.delete(url);
        try { URL.revokeObjectURL(url); } catch (_e) {}
      }
    });
  }
  /**
   * 清空图片缓存并释放所有已解析的 blob URL。
   * 旧实现只增不减：退出登录 / 换账号 / 换服务器后，旧会话拉下来的图片与它们的 blob URL
   * 会一直留在内存里（既泄内存，也可能让新会话复用旧身份拉到的图片）。
   * 还在飞行的 Promise 解析后立即释放，不会变成没人回收的 blob URL。
   */
  function clearImageBlobCache() {
    if (!imageBlobCache) return;
    imageBlobCache.forEach(function (pending) {
      if (!pending || typeof pending.then !== 'function') return;
      pending.then(function (blobUrl) {
        try { if (blobUrl) URL.revokeObjectURL(blobUrl); } catch (e) {}
      }, function () {});
    });
    imageBlobCache.clear();
    pendingRevokeBlobUrls.forEach(function (url) {
      try { if (url) URL.revokeObjectURL(url); } catch (e) {}
    });
    pendingRevokeBlobUrls.clear();
  }
  var imageSrcDescriptor = typeof HTMLImageElement !== 'undefined' ? Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src') : null;
  // v2.2.03：记录桥接内部写入的 src 值（透明占位图与 blobUrl）。这些写入会触发 src 属性的
  // MutationObserver 再进 processImage；v2.2.02 把它们当外部非 uploads 地址清掉了来源标记，
  // 导致 blob 加载完成时 `dataset.jhMobileImageSource === key` 不成立、图片永远停在占位图上。
  var internalImageSrc = new WeakMap();
  function setImageSrcNative(image, value) {
    internalImageSrc.set(image, String(value || ''));
    if (imageSrcDescriptor && imageSrcDescriptor.set) imageSrcDescriptor.set.call(image, value);
    else image.setAttribute('src', value);
  }
  function processImage(image, value) {
    var raw = String(value || '');
    // 桥接自己写入的占位图 / blob 地址：直接放行，不清理来源标记与内部分录
    if (internalImageSrc.get(image) === raw) return false;
    var target;
    try { target = new URL(raw, window.location.href); } catch (e) { delete image.dataset.jhMobileImageSource; internalImageSrc.delete(image); return false; }
    if (target.origin !== window.location.origin || !/^\/api\/uploads(?:\/|$)/.test(target.pathname)) {
      // v2.2.02：不归本桥接管的图片（外部地址 / 非 uploads）也必须清掉来源标记。
      // 旧写法直接 return false，标记还停在上一张 uploads 图的 URL 上；同一张图后来又设回同一个
      // src 时命中 `jhMobileImageSource === target.href` 直接 return true，图片再也不重新拉取。
      delete image.dataset.jhMobileImageSource;
      internalImageSrc.delete(image);
      return false;
    }
    if (image.dataset.jhMobileImageSource === target.href) return true;
    image.dataset.jhMobileImageSource = target.href;
    setImageSrcNative(image, 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=');
    sweepPendingRevokeBlobUrls();
    var key = target.href;
    var blobPromise = imageBlobCache.get(key);
    if (blobPromise) {
      // v2.2.66：命中缓存时刷新 LRU 顺序，避免高频图片被误淘汰
      imageBlobCache.delete(key);
      imageBlobCache.set(key, blobPromise);
    } else {
      blobPromise = window.fetch(target.pathname + target.search).then(function (response) {
        if (!response.ok) throw new Error('图片请求失败');
        return response.blob();
      }).then(function (blob) { return URL.createObjectURL(blob); });
      imageBlobCache.set(key, blobPromise);
      while (imageBlobCache.size > MAX_IMAGE_BLOB_CACHE) {
        var oldestKey = imageBlobCache.keys().next().value;
        if (oldestKey === undefined || oldestKey === key) break;
        var oldestPromise = imageBlobCache.get(oldestKey);
        imageBlobCache.delete(oldestKey);
        if (oldestPromise) {
          oldestPromise.then(function (oldUrl) {
            if (!isBlobUrlReferencedInDom(oldUrl)) {
              try { URL.revokeObjectURL(oldUrl); } catch (_e) {}
            } else if (oldUrl) {
              pendingRevokeBlobUrls.add(oldUrl);
            }
          }, function () {});
        }
      }
    }
    blobPromise.then(function (blobUrl) {
      // v2.2.15：若在途请求期间 clearImageBlobCache() 已撤销该 blob，禁止把已失效 URL 赋给 <img>，并清标记以便下次重拉
      if (imageBlobCache.get(key) !== blobPromise) {
        if (image.dataset.jhMobileImageSource === key) {
          delete image.dataset.jhMobileImageSource;
          internalImageSrc.delete(image);
        }
        return;
      }
      if (image.dataset.jhMobileImageSource === key) setImageSrcNative(image, blobUrl);
    }).catch(function () {
      // v2.1.91：单次网络失败/401 不能让这张图永久卡死——失败的 Promise 必须从缓存里摘掉，
      // 下一次渲染（重试、重新进入页面）才能重新拉取；旧写法把它留在 Map 里，永远拿到同一个 rejected Promise。
      if (imageBlobCache.get(key) === blobPromise) imageBlobCache.delete(key);
      if (image.dataset.jhMobileImageSource === key) {
        image.removeAttribute('src');
        // v2.1.93：失败后清掉来源标记，下一次再设置同一 src 时才会重新拉取（旧代码命中标记直接 return true，图片永久空白）
        delete image.dataset.jhMobileImageSource;
      }
    });
    return true;
  }
  if (imageSrcDescriptor && imageSrcDescriptor.get && imageSrcDescriptor.set) {
    try {
      Object.defineProperty(HTMLImageElement.prototype, 'src', {
        configurable: true,
        enumerable: imageSrcDescriptor.enumerable,
        get: function () { return imageSrcDescriptor.get.call(this); },
        set: function (value) { if (!processImage(this, value)) imageSrcDescriptor.set.call(this, value); }
      });
    } catch (e) {}
  }
  var originalSetAttribute = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name, value) {
    if (this instanceof HTMLImageElement && String(name).toLowerCase() === 'src' && processImage(this, value)) return;
    return originalSetAttribute.call(this, name, value);
  };
  if (typeof MutationObserver !== 'undefined' && document.documentElement) {
    var imageObserver = new MutationObserver(function (records) {
      records.forEach(function (record) {
        if (record.type === 'attributes' && record.target instanceof HTMLImageElement) processImage(record.target, record.target.getAttribute('src'));
        (record.addedNodes || []).forEach(function (node) {
          if (!(node instanceof Element)) return;
          if (node instanceof HTMLImageElement) processImage(node, node.getAttribute('src'));
          node.querySelectorAll && node.querySelectorAll('img[src]').forEach(function (image) { processImage(image, image.getAttribute('src')); });
        });
      });
    });
    imageObserver.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['src'] });
  }

  // 下载：WKWebView 不支持 <a download>、也不能整页跳到 /api 附件地址（会落回 App 根设置页），
  // 统一改为带 Bearer 令牌拉取文件，再交给系统分享面板（iOS 存储到「文件」、Android 分享/保存）。
  function isLocalApiUrl(raw) {
    var target;
    try { target = new URL(String(raw), window.location.href); } catch (e) { return null; }
    if (target.origin !== window.location.origin || !/^\/api(?:\/|$)/.test(target.pathname)) return null;
    return target;
  }
  function filenameFromDisposition(disposition, fallback) {
    var value = String(disposition || '');
    var star = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(value);
    if (star) { try { return decodeURIComponent(star[1].trim().replace(/^"|"$/g, '')); } catch (e) {} }
    var plain = /filename\s*=\s*"?([^";]+)"?/i.exec(value);
    if (plain) { try { return decodeURIComponent(plain[1].trim()); } catch (e) { return plain[1].trim(); } }
    return fallback;
  }
  function blobToBase64(blob) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () {
        var text = String(reader.result || '');
        var comma = text.indexOf(',');
        resolve(comma >= 0 ? text.slice(comma + 1) : text);
      };
      reader.onerror = function () { reject(reader.error || new Error('读取文件失败')); };
      reader.readAsDataURL(blob);
    });
  }
  function shareBlob(blob, filename) {
    return blobToBase64(blob).then(function (base64) {
      return call(NATIVE, 'shareFile', {
        base64: base64,
        filename: filename,
        mimeType: blob.type || 'application/octet-stream',
        title: filename
      });
    }).then(normalizeResult, fail);
  }
  function reportDownloadResult(result) {
    if (result && !result.ok && result.error && result.error !== 'cancelled') window.alert('文件导出失败：' + result.error);
    return result;
  }
  function downloadFile(rawUrl, fallbackName) {
    var target = isLocalApiUrl(rawUrl);
    if (!target) return Promise.resolve({ ok: false, error: '仅支持下载服务器 API 文件' });
    return window.fetch(target.pathname + target.search, { cache: 'no-store' }).then(function (response) {
      if (!response.ok) {
        return response.json().catch(function () { return {}; }).then(function (data) {
          throw new Error(data && data.error || ('服务器返回 HTTP ' + response.status));
        });
      }
      var name = filenameFromDisposition(response.headers.get('Content-Disposition'), fallbackName || '导出文件');
      return response.blob().then(function (blob) { return shareBlob(blob, name); });
    }).then(reportDownloadResult, function (error) { return reportDownloadResult(fail(error)); });
  }
  function shareDownloadAnchor(anchor) {
    var name = anchor.getAttribute('download') || '导出文件';
    return originalFetch.call(window, anchor.href).then(function (response) { return response.blob(); })
      .then(function (blob) { return shareBlob(blob, name); })
      .then(reportDownloadResult, function (error) { return reportDownloadResult(fail(error)); });
  }
  var originalOpen = window.open;
  window.open = function (url) {
    if (url != null && isLocalApiUrl(url)) { downloadFile(url); return null; }
    return originalOpen.apply(window, arguments);
  };

  // App 本地业务 UI 中打开的外部网页交由系统浏览器，避免跳离内置客户端。
  document.addEventListener('click', function (event) {
    var node = event.target;
    var anchor = node && node.closest ? node.closest('a[href]') : null;
    if (!anchor || !anchor.href) return;
    if (/^(blob|data):/i.test(anchor.href) && anchor.hasAttribute('download')) {
      event.preventDefault();
      event.stopPropagation();
      shareDownloadAnchor(anchor);
      return;
    }
    if (isLocalApiUrl(anchor.href)) {
      event.preventDefault();
      event.stopPropagation();
      downloadFile(anchor.href, anchor.getAttribute('download') || undefined);
      return;
    }
    var target;
    try { target = new URL(anchor.href); } catch (e) { return; }
    if (target.protocol !== 'https:' && target.protocol !== 'http:') return;
    if (target.origin === window.location.origin) return;
    event.preventDefault();
    event.stopPropagation();
    call(NATIVE, 'openExternalUrl', { url: target.href }).catch(function () {});
  }, true);

  // Android 硬件返回键：先派发可取消的 jh-mobile-back 事件（打开的弹层/抽屉可拦截并自行关闭），
  // 否则在 App 内置界面中按 hash 路由后退；位于首页 / 登录页 / 设置页时退出 App。
  function isBackRoot() {
    var path = window.location.pathname || '/';
    if (path === '/' || path === '/index.html' || path === '/error.html') return true;
    var hashPath = String(window.location.hash || '').replace(/^#/, '').split('?')[0] || '/';
    return hashPath === '/' || hashPath === '/login';
  }
  function handleBackButton(info) {
    var event;
    try { event = new CustomEvent('jh-mobile-back', { cancelable: true }); } catch (e) { event = null; }
    if (event && !window.dispatchEvent(event)) return 'handled';
    var path = window.location.pathname || '/';
    var hashPath = String(window.location.hash || '').replace(/^#/, '').split('?')[0] || '/';
    if (path.indexOf('/erp/') === 0 && (hashPath === '/analytics' || hashPath === '/mine')) {
      window.location.hash = '#/';
      return 'home';
    }
    if (!isBackRoot() && info && info.canGoBack) {
      window.history.back();
      return 'back';
    }
    call('App', 'exitApp').catch(function () {});
    return 'exit';
  }
  if (platform === 'android' && typeof cap.nativeCallback === 'function') {
    try { cap.nativeCallback('App', 'addListener', { eventName: 'backButton' }, function (info) { handleBackButton(info || {}); }); } catch (e) {}
  }

  // v2.1.16 App 前后台状态：@capacitor/app 的 appStateChange（iOS / Android）+ visibilitychange 兜底，
  // 统一派发 jh-mobile-app-state 事件（detail.isActive），供生物识别解锁判断「从后台返回」。
  function emitAppState(isActive, source) {
    try { window.dispatchEvent(new CustomEvent('jh-mobile-app-state', { detail: { isActive: !!isActive, source: source } })); } catch (e) {}
  }
  if (typeof cap.nativeCallback === 'function') {
    try { cap.nativeCallback('App', 'addListener', { eventName: 'appStateChange' }, function (state) { emitAppState(state && state.isActive, 'app'); }); } catch (e) {}
  }
  document.addEventListener('visibilitychange', function () { emitAppState(document.visibilityState !== 'hidden', 'visibility'); });

  function biometricResult(result) {
    if (result && typeof result === 'object' && 'ok' in result) return result;
    return { ok: true };
  }

  var bridge = {
    isMobile: true,
    platform: platform,
    appVersion: APP_VERSION,
    clientId: CLIENT_ID,
    getServerUrl: getServerUrl,
    saveServerUrl: function (url) {
      return call(NATIVE, 'saveServerUrl', { url: url }).then(function (result) {
        if (result && result.ok) {
          // 换服务器后旧服务器地址下的图片缓存全部失效
          clearImageBlobCache();
          serverUrlPromise = Promise.resolve(String(result.url || url).replace(/\/$/, ''));
        }
        return normalizeResult(result);
      }, fail);
    },
    testServer: function (url) { return call(NATIVE, 'testServer', { url: url }).then(normalizeResult, fail); },
    returnToServer: function () { return call(NATIVE, 'returnToServer').then(function (result) { return !!(result && result.ok); }, function () { return false; }); },
    openServerSettings: function () { return call(NATIVE, 'openServerSettings').then(function (result) { return !!(result && result.ok); }, function () { return false; }); },
    getAppInfo: function () { return call(NATIVE, 'getAppInfo'); },
    downloadFile: downloadFile,
    scanBarcode: function (options) {
      return call(SCANNER, 'scanBarcode', {
        hint: 17,
        scanInstructions: options && options.prompt || '将条码/二维码放入取景框',
        scanButton: false,
        scanText: ' ',
        cameraDirection: 1,
        scanOrientation: 3,
        cancelButtonAccessibilityLabel: '取消扫码',
        torchButtonOnAccessibilityLabel: '关闭手电筒',
        torchButtonOffAccessibilityLabel: '打开手电筒'
      }).then(function (result) { return { ok: true, text: result && result.ScanResult, format: result && result.format }; }, fail);
    },
    shareFile: function (payload) {
      return call(NATIVE, 'shareFile', { base64: payload.base64, filename: payload.filename, mimeType: payload.mimeType || 'application/octet-stream', title: payload.title || payload.filename }).then(normalizeResult, fail);
    },
    beginShareZipTransfer: function (payload) {
      return call(NATIVE, 'beginShareZipTransfer', {
        filename: String(payload && payload.filename || '单据.zip'),
        title: String(payload && payload.title || payload && payload.filename || '单据.zip'),
        expectedBytes: Number(payload && payload.expectedBytes || 0)
      }).then(normalizeResult, fail);
    },
    appendShareZipChunk: function (payload) {
      return call(NATIVE, 'appendShareZipChunk', {
        transferId: String(payload && payload.transferId || ''),
        sequence: Number(payload && payload.sequence),
        base64: String(payload && payload.base64 || '')
      }).then(normalizeResult, fail);
    },
    completeShareZipTransfer: function (payload) {
      return call(NATIVE, 'completeShareZipTransfer', {
        transferId: String(payload && payload.transferId || ''),
        totalBytes: Number(payload && payload.totalBytes || 0),
        chunkCount: Number(payload && payload.chunkCount || 0)
      }).then(normalizeResult, fail);
    },
    cancelShareZipTransfer: function (payload) {
      return call(NATIVE, 'cancelShareZipTransfer', { transferId: String(payload && payload.transferId || '') }).then(normalizeResult, fail);
    },
    saveFile: function (payload) { return bridge.shareFile(payload); },
    sharePdf: function (payload) { return bridge.shareFile({ base64: payload.base64, filename: payload.filename, mimeType: 'application/pdf', title: payload.title }); },
    shareImage: function (payload) {
      var value = String(payload.dataUrl || '');
      var comma = value.indexOf(',');
      return bridge.shareFile({ base64: comma >= 0 ? value.slice(comma + 1) : value, filename: payload.filename, mimeType: 'image/png', title: payload.title });
    },
    printPdf: function (payload) { return call(NATIVE, 'printPdf', { base64: payload.base64, jobName: payload.jobName || '嘉恒进销存' }).then(normalizeResult, fail); },
    printHtml: function (payload) { return call(NATIVE, 'printHtml', { html: payload.html, jobName: payload.jobName || '嘉恒进销存' }).then(normalizeResult, fail); },
    getAuthContext: getAuthContext,
    clearAuthContext: clearAuthContext,
    // v2.1.16 生物识别解锁（Face ID / Touch ID / Android BiometricPrompt）；偏好保存在原生本机存储
    biometricStatus: function () {
      return call(NATIVE, 'biometricStatus').then(function (result) {
        return {
          available: !!(result && result.available),
          biometryType: result && result.biometryType || 'none',
          deviceCredential: !!(result && result.deviceCredential),
          reason: result && result.reason || '',
          enabled: !!(result && result.enabled),
          graceSeconds: result && typeof result.graceSeconds === 'number' ? result.graceSeconds : 30
        };
      }, function (error) {
        return { available: false, biometryType: 'none', deviceCredential: false, reason: String(error && error.message || error || '当前 App 版本不支持生物识别'), enabled: false, graceSeconds: 30 };
      });
    },
    biometricAuthenticate: function (options) {
      return call(NATIVE, 'biometricAuthenticate', { reason: options && options.reason || '解锁嘉恒进销存' }).then(biometricResult, fail);
    },
    setBiometricLock: function (options) {
      var payload = {};
      if (options && typeof options.enabled === 'boolean') payload.enabled = options.enabled;
      if (options && typeof options.graceSeconds === 'number') payload.graceSeconds = options.graceSeconds;
      return call(NATIVE, 'setBiometricLock', payload).then(biometricResult, fail);
    },
    // v2.1.28：登录凭据只能由 iOS Keychain / Android Keystore 在生物识别授权后释放
    biometricLoginStatus: function () {
      return call(NATIVE, 'biometricLoginStatus').then(function (result) {
        return { available: !!(result && result.available), enabled: !!(result && result.enabled), biometryType: result && result.biometryType || 'none', reason: result && result.reason || '' };
      }, fail);
    },
    saveBiometricLoginCredential: function (credential) {
      return call(NATIVE, 'saveBiometricLoginCredential', {
        serverUrl: String(credential && credential.serverUrl || ''), account: String(credential && credential.account || ''),
        username: String(credential && credential.username || ''), password: String(credential && credential.password || '')
      }).then(biometricResult, fail);
    },
    getBiometricLoginCredential: function (options) {
      return call(NATIVE, 'getBiometricLoginCredential', { serverUrl: String(options && options.serverUrl || ''), reason: options && options.reason || '验证后直接登录嘉恒进销存' }).then(function (result) {
        return result && typeof result === 'object' ? result : { ok: false, error: '原生凭据读取失败' };
      }, fail);
    },
    clearBiometricLoginCredential: function () {
      return call(NATIVE, 'clearBiometricLoginCredential').then(biometricResult, fail);
    },
    // v2.1.20 界面偏好（开单界面样式）：原生本机存储（iOS UserDefaults / Android SharedPreferences）
    getUiPref: function (key) {
      return call(NATIVE, 'getUiPref', { key: String(key || '') }).then(function (result) {
        return result && result.ok !== false && typeof result.value === 'string' && result.value ? result.value : null;
      }, function () { return null; });
    },
    setUiPref: function (key, value) {
      return call(NATIVE, 'setUiPref', { key: String(key || ''), value: String(value || '') }).then(function (result) {
        return !!(result && result.ok);
      }, function () { return false; });
    },
    handleBackButton: handleBackButton
  };
  try { Object.defineProperty(window, 'erpMobile', { value: Object.freeze(bridge), writable: false, configurable: false, enumerable: false }); }
  catch (e) { window.erpMobile = bridge; }
})();
