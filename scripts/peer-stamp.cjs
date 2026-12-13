'use strict';
/**
 * v1.37：在 Node HTTP 层把真实 TCP 来源地址写入 x-jh-peer 请求头（node -r ./peer-stamp.cjs server.js）。
 * 先删除客户端自带的 x-jh-peer / x-jh-https / x-jh-client-ip，防止伪造；中间件据此执行 http 白名单与 Cookie Secure 判定。
 */
const http = require('node:http');
const bodyGuard = require('./request-body-guard.cjs');

const STRIP = ['x-jh-peer', 'x-jh-https', 'x-jh-client-ip'];
const originalEmit = http.Server.prototype.emit;

http.Server.prototype.emit = function patchedEmit(event, req) {
  if (event === 'request' && req && req.headers) {
    for (const name of STRIP) delete req.headers[name];
    if (Array.isArray(req.rawHeaders)) {
      const raw = [];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        if (!STRIP.includes(String(req.rawHeaders[i]).toLowerCase())) raw.push(req.rawHeaders[i], req.rawHeaders[i + 1]);
      }
      req.rawHeaders.length = 0;
      req.rawHeaders.push(...raw);
    }
    const peer = (req.socket && req.socket.remoteAddress) || '';
    req.headers['x-jh-peer'] = peer;
    if (Array.isArray(req.rawHeaders)) req.rawHeaders.push('x-jh-peer', peer);
    const res = arguments[2];
    // Next.js edge Request rejects TRACE before src/proxy.ts can return its intended 501.
    if (req.method === 'TRACE' && res) {
      const body = JSON.stringify({ error: 'TRACE 方法不受支持' });
      try {
        res.writeHead(501, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(body),
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          Connection: 'close',
        });
        res.end(body, () => {
          setImmediate(() => { try { req.socket.destroy(); } catch { /* already closed */ } });
        });
      } catch {
        try { req.socket.destroy(); } catch { /* already closed */ }
      }
      return true;
    }
    // v2.1.54：在 Next.js 缓冲请求体之前按路径上限拒绝（见 request-body-guard.cjs）
    const verdict = bodyGuard.precheck(req.method, req.url, req.headers);
    if (!verdict.ok && res) {
      bodyGuard.reject(req, res, verdict);
      return true;
    }
  }
  return originalEmit.apply(this, arguments);
};
