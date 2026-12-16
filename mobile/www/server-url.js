/*
 * 嘉恒进销存 移动客户端：服务器地址校验（设置页与单元测试共用，规则与 Windows 客户端 desktop/main.js 的 parseServerUrl 对齐）。
 * - 只允许 http/https；不允许账号密码、查询参数、片段、路径（反代子路径部署不支持）。
 * - 未写协议时按 https 补全（局域网地址需用户显式写 http://）。
 * - http 仅建议用于局域网（私网 IP、.local、localhost）；公网 http 会给出警告，且 iOS ATS 默认会拦截。
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.JHServerUrl = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function isPrivateIPv4(host) {
    // v2.1.94：每段不允许前导零（`0` 或 `1`–`999`）。旧正则会把 `010.0.0.1` 按十进制读成 10.0.0.1 判为私网，
    // 而系统解析器按八进制读成 8.0.0.1（公网）——两端规则与原生端（ServerStore.java / ServerStore.swift）保持一致。
    var m = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/.exec(host);
    if (!m) return false;
    var a = Number(m[1]);
    var b = Number(m[2]);
    if ([a, b, Number(m[3]), Number(m[4])].some(function (n) { return n > 255; })) return false;
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254);
  }

  function isLocalNetworkHost(hostname) {
    var host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
    if (!host) return false;
    if (host === 'localhost' || host.endsWith('.local')) return true;
    // v2.1.94：无点主机名放行，但纯整数（2130706433）与 0x 十六进制（0x7f000001）是 IPv4 的另一种写法，
    // 不算局域网主机名（与原生端同一口径）。
    if (host.indexOf('.') === -1 && host.indexOf(':') === -1) {
      return !/^\d+$/.test(host) && !/^0x[0-9a-f]+$/.test(host);
    }
    if (isPrivateIPv4(host)) return true;
    if (host.indexOf(':') !== -1) return /^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host) || host === '::1';
    return false;
  }

  /**
   * @returns {{ ok: true, origin: string, url: string, isHttp: boolean, warning: string } | { ok: false, error: string }}
   *   origin 不带末尾斜杠；url = origin + '/'（原生层保存与比较都用带斜杠形式，避免前缀匹配到 example.com.evil.com）
   */
  function parseServerUrl(input) {
    if (typeof input !== 'string') return { ok: false, error: '请输入服务器地址' };
    var raw = input.trim();
    if (!raw) return { ok: false, error: '请输入服务器地址' };
    if (raw.length > 2048) return { ok: false, error: '服务器地址过长' };
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = 'https://' + raw;
    var u;
    try { u = new URL(raw); } catch (e) { return { ok: false, error: '请输入有效的 HTTP(S) 服务器地址' }; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, error: '仅支持 http:// 或 https:// 地址' };
    if (u.username || u.password) return { ok: false, error: '服务器地址不能包含账号或密码' };
    if (u.search || u.hash || raw.indexOf('?') !== -1 || raw.indexOf('#') !== -1) return { ok: false, error: '服务器地址不能包含 ? 或 # 后的参数' };
    if (u.pathname !== '/' && u.pathname !== '') return { ok: false, error: '服务器地址不能包含路径，只填写协议、域名/IP 和端口' };
    if (!u.hostname) return { ok: false, error: '缺少域名或 IP' };
    var isHttp = u.protocol === 'http:';
    var warning = '';
    if (isHttp && !isLocalNetworkHost(u.hostname)) {
      warning = '公网地址请使用 https://。明文 http 只适合局域网，且 iOS 默认会拦截公网 http 连接。';
    } else if (isHttp) {
      warning = '正在使用局域网明文 http 连接，离开局域网后将无法访问；外网请使用 https:// 地址。';
    }
    return { ok: true, origin: u.origin, url: u.origin + '/', isHttp: isHttp, warning: warning };
  }

  /** 判断某个 URL 是否属于已保存服务器（同协议、同主机、同端口）。 */
  function isSameServer(candidate, serverUrl) {
    try {
      return new URL(candidate).origin === new URL(serverUrl).origin;
    } catch (e) {
      return false;
    }
  }

  return { parseServerUrl: parseServerUrl, isLocalNetworkHost: isLocalNetworkHost, isSameServer: isSameServer };
});
