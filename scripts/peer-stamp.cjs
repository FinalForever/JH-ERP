'use strict';
/**
 * v1.37：在 Node HTTP 层把真实 TCP 来源地址写入 x-jh-peer 请求头（node -r ./peer-stamp.cjs server.js）。
 * 先删除客户端自带的 x-jh-peer / x-jh-https / x-jh-client-ip，防止伪造；中间件据此执行 http 白名单与 Cookie Secure 判定。
 */
const http = require('node:http');
const bodyGuard = require('./request-body-guard.cjs');

const STRIP = ['x-jh-peer', 'x-jh-https', 'x-jh-client-ip'];
const originalEmit = http.Server.prototype.emit;

if (!originalEmit.__jhPeerStamped) {
const patchedEmit = function patchedEmit(event, req) {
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
patchedEmit.__jhPeerStamped = true;
http.Server.prototype.emit = patchedEmit;
}

// v2.2.73：统一为服务端 stdout/stderr 每一行补充本地时间戳（YYYY-MM-DD HH:mm:ss），
// 兼容容器日志查看与跨 chunk 分片输出；若行首已包含时间戳则不重复添加。
const HAS_TIMESTAMP_PREFIX = /^\s*(?:\x1b\[[0-9;]*m)*\d{4}[-/]\d{2}[-/]\d{2}[ T]\d{2}:\d{2}:\d{2}/;

function formatLogTimestamp() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
}

const { StringDecoder } = require('string_decoder');

function patchStreamWithTimestamp(stream) {
  if (!stream || typeof stream.write !== 'function' || stream.__jhTimestampPatched) return;
  const origWrite = stream.write.bind(stream);
  const utf8Decoder = new StringDecoder('utf8');
  let atLineStart = true;
  stream.__jhTimestampPatched = true;
  stream.write = function patchedWrite(chunk, encoding, callback) {
    let enc = encoding;
    let cb = callback;
    if (typeof encoding === 'function') {
      cb = encoding;
      enc = undefined;
    }
    let text;
    if (Buffer.isBuffer(chunk)) {
      text = utf8Decoder.write(chunk);
    } else if (ArrayBuffer.isView(chunk)) {
      text = utf8Decoder.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    } else if (typeof chunk === 'string') {
      const normalizedEnc = typeof enc === 'string' ? enc.toLowerCase() : 'utf8';
      if (normalizedEnc === 'hex' || normalizedEnc === 'base64' || normalizedEnc === 'base64url') {
        text = utf8Decoder.write(Buffer.from(chunk, normalizedEnc));
      } else if (
        !normalizedEnc || normalizedEnc === 'utf8' || normalizedEnc === 'utf-8'
        || normalizedEnc === 'ascii' || normalizedEnc === 'latin1' || normalizedEnc === 'binary'
        || normalizedEnc === 'utf16le' || normalizedEnc === 'utf-16le' || normalizedEnc === 'ucs2' || normalizedEnc === 'ucs-2'
      ) {
        const pending = utf8Decoder.end();
        text = pending ? pending + chunk : chunk;
      } else {
        return origWrite(chunk, enc, cb);
      }
    } else {
      text = String(chunk);
    }
    if (!text) {
      if (typeof cb === 'function') process.nextTick(cb);
      return true;
    }
    let out = '';
    let i = 0;
    while (i < text.length) {
      const nl = text.indexOf('\n', i);
      const end = nl === -1 ? text.length : nl + 1;
      const segment = text.slice(i, end);
      if (atLineStart && segment !== '\n' && segment !== '\r\n') {
        if (!HAS_TIMESTAMP_PREFIX.test(segment)) {
          out += `${formatLogTimestamp()} `;
        }
      }
      out += segment;
      atLineStart = nl !== -1;
      i = end;
    }
    return origWrite(out, 'utf8', cb);
  };
}

if (process.env.JH_LOG_TIMESTAMPS !== '0') {
  patchStreamWithTimestamp(process.stdout);
  patchStreamWithTimestamp(process.stderr);
}
