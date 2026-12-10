// v2.1.55：Node HTTP 层请求体守卫的动态测试。
// 在子进程里以与生产相同的方式加载 peer-stamp.cjs（node -r ./scripts/peer-stamp.cjs），起一个真实 http.Server，
// 用原始 TCP 报文验证：无 Content-Length 且无 Transfer-Encoding 的 POST 按 RFC 9112 §6.3 视为 0 字节正文，
// 服务端不会把后续字节当作正文读入；超限 413、分块无长度 411 都在读取正文前返回。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_SRC = `
const http = require('node:http');
const server = http.createServer((req, res) => {
  let bytes = 0;
  req.on('data', (c) => { bytes += c.length; });
  req.on('end', () => {
    const out = JSON.stringify({ method: req.method, url: req.url, bytes, cl: req.headers['content-length'] ?? null, te: req.headers['transfer-encoding'] ?? null, peer: req.headers['x-jh-peer'] ?? null });
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(out) });
    res.end(out);
  });
});
server.listen(0, '127.0.0.1', () => process.stdout.write('PORT=' + server.address().port + '\\n'));
`;

let child;
let port;

before(async () => {
  child = spawn(process.execPath, ['-r', path.join(root, 'scripts/peer-stamp.cjs'), '-e', SERVER_SRC], { stdio: ['ignore', 'pipe', 'inherit'] });
  port = await new Promise((resolve, reject) => {
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d;
      const m = /PORT=(\d+)/.exec(buf);
      if (m) resolve(Number(m[1]));
    });
    child.on('exit', (code) => reject(new Error(`server exited ${code}`)));
    setTimeout(() => reject(new Error('server start timeout')), 10_000);
  });
});

after(() => { child?.kill('SIGKILL'); });

/** 发送原始报文，收集服务端返回的全部字节直到对端关闭（或超时）。 */
function raw(payload, { waitMs = 3000, keepWriting = null, later = null } = {}) {
  return new Promise((resolve) => {
    const sock = net.connect(port, '127.0.0.1');
    const chunks = [];
    let done = false;
    let written = 0;
    const finish = (why) => { if (done) return; done = true; sock.destroy(); resolve({ text: Buffer.concat(chunks).toString('latin1'), why, written }); };
    sock.on('data', (d) => chunks.push(d));
    sock.on('close', () => finish('closed'));
    sock.on('error', () => finish('error'));
    sock.write(payload);
    if (later) setTimeout(() => { if (!sock.destroyed) sock.write(later); }, 400);
    if (keepWriting) {
      const timer = setInterval(() => {
        if (done || sock.destroyed) { clearInterval(timer); return; }
        const ok = sock.write(keepWriting);
        written += keepWriting.length;
        if (!ok) { /* backpressure: 服务端没有在读 */ }
      }, 5);
      sock.on('close', () => clearInterval(timer));
    }
    setTimeout(() => finish('timeout'), waitMs);
  });
}

function status(text) {
  const m = /^HTTP\/1\.1 (\d{3})/.exec(text);
  return m ? Number(m[1]) : 0;
}
function firstJson(text) {
  const i = text.indexOf('\r\n\r\n');
  const body = text.slice(i + 4);
  const end = body.indexOf('}');
  return JSON.parse(body.slice(0, end + 1));
}

test('v2.1.55 无 Content-Length、无 Transfer-Encoding 的 POST 视为空正文（RFC 9112 §6.3），后续字节不会作为正文读入', async () => {
  // 先只发请求头；服务端必须在没有任何正文的情况下立即完成该请求（不会等待/读取正文）
  const secret = 'X'.repeat(4096);
  const r = await raw(`POST /api/auth/login HTTP/1.1\r\nHost: t\r\nContent-Type: application/json\r\n\r\n`, { later: secret, waitMs: 2000 });
  assert.equal(status(r.text), 200);
  const j = firstJson(r.text);
  assert.equal(j.bytes, 0, '服务端读到的正文字节数必须为 0');
  assert.equal(j.cl, null);
  assert.equal(j.te, null);
  assert.equal(j.peer, '127.0.0.1');
  // 随后到达的 4096 字节不是正文，而是被当作下一条请求解析：不是合法请求行 → 400 并断开
  assert.match(r.text.slice(r.text.indexOf('}') + 1), /HTTP\/1\.1 400/);
});

test('v2.1.55 无头 POST 与后续字节同包到达：解析器同样不把它们当作正文（整段按畸形请求 400 拒绝，处理器读到 0 字节）', async () => {
  const r = await raw(`POST /api/uploads HTTP/1.1\r\nHost: t\r\n\r\n{"evil":true}`);
  // 同一 TCP 包里紧跟的非请求行字节触发 llhttp 解析错误；无论 200 是否先发出，都不会有处理器读到这些字节作为正文
  assert.ok(!/"bytes":(?!0)\d+/.test(r.text), '任何响应中都不应出现非 0 的正文字节数');
  assert.match(r.text, /HTTP\/1\.1 (200|400)/);
});

test('v2.1.55 声明长度超过路径上限：413 且不读取正文就断开连接', async () => {
  const declared = 9 * 1024 * 1024; // 普通接口上限 8MiB
  const r = await raw(`POST /api/auth/login HTTP/1.1\r\nHost: t\r\nContent-Length: ${declared}\r\n\r\n`, { keepWriting: Buffer.alloc(64 * 1024, 0x41), waitMs: 3000 });
  assert.equal(status(r.text), 413);
  assert.notEqual(r.why, 'timeout', '服务端应主动断开连接');
  assert.ok(r.written < declared, `断开前客户端仅写入 ${r.written} 字节，远小于声明的 ${declared}`);
});

test('v2.1.55 有正文却不声明长度（分块传输）：411', async () => {
  const r = await raw(`POST /api/uploads HTTP/1.1\r\nHost: t\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n`);
  assert.equal(status(r.text), 411);
});

test('v2.1.55 合法小正文照常读完；Content-Length 与 Transfer-Encoding 同时出现被 HTTP 解析器拒绝', async () => {
  const ok = await raw(`POST /api/auth/login HTTP/1.1\r\nHost: t\r\nConnection: close\r\nContent-Length: 5\r\n\r\nhello`);
  assert.equal(status(ok.text), 200);
  assert.equal(firstJson(ok.text).bytes, 5);
  const both = await raw(`POST /api/auth/login HTTP/1.1\r\nHost: t\r\nContent-Length: 5\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n`);
  assert.equal(status(both.text), 400);
});

test('v2.1.55 客户端伪造的 x-jh-peer 被剥离并替换为真实来源地址', async () => {
  const r = await raw(`POST /api/auth/login HTTP/1.1\r\nHost: t\r\nConnection: close\r\nX-JH-Peer: 8.8.8.8\r\nContent-Length: 0\r\n\r\n`);
  assert.equal(firstJson(r.text).peer, '127.0.0.1');
});
