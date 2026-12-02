/* 嘉恒进销存 移动客户端：服务器地址设置页（App 内置本地页面，不使用原生 alert/confirm）。 */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var input = $('url');
  var msg = $('msg');
  var warn = $('warn');
  var saveBtn = $('save');
  var testBtn = $('test');
  var returnBtn = $('return');
  var current = $('current');
  var bridge = window.erpMobile;

  function show(text, kind) {
    msg.textContent = text || '';
    msg.className = 'msg' + (kind ? ' ' + kind : '');
  }
  function busy(on) {
    saveBtn.disabled = on; testBtn.disabled = on; returnBtn.disabled = on;
  }
  function validate() {
    var parsed = window.JHServerUrl.parseServerUrl(input.value);
    if (!parsed.ok) { warn.hidden = true; return parsed; }
    warn.hidden = !parsed.warning;
    warn.textContent = parsed.warning || '';
    return parsed;
  }

  if (!bridge) {
    show('当前环境没有移动客户端原生能力，请在嘉恒进销存 App 中打开。', 'err');
    busy(true);
    return;
  }

  bridge.getServerUrl().then(function (url) {
    if (url) {
      input.value = url.replace(/\/$/, '');
      returnBtn.hidden = false;
      current.hidden = false;
      current.textContent = '当前服务器：' + url.replace(/\/$/, '');
      validate();
    }
  });

  input.addEventListener('input', function () { show(''); validate(); });
  input.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); saveBtn.click(); } });

  testBtn.addEventListener('click', function () {
    var parsed = validate();
    if (!parsed.ok) { show(parsed.error, 'err'); return; }
    busy(true);
    show('正在连接 ' + parsed.origin + ' …');
    bridge.testServer(parsed.url).then(function (r) {
      if (r.ok) show('连接成功：服务器运行正常' + (r.version ? '（版本 ' + r.version + '）' : ''), 'ok');
      else show('连接失败：' + (r.error || '无法访问服务器'), 'err');
    }).finally(function () { busy(false); });
  });

  saveBtn.addEventListener('click', function () {
    var parsed = validate();
    if (!parsed.ok) { show(parsed.error, 'err'); return; }
    busy(true);
    show('正在连接 ' + parsed.origin + ' …');
    bridge.testServer(parsed.url).then(function (r) {
      if (!r.ok) {
        show('连接失败：' + (r.error || '无法访问服务器') + '。请检查地址、端口与网络后再保存。', 'err');
        busy(false);
        return;
      }
      show('连接成功，正在进入系统…', 'ok');
      return bridge.saveServerUrl(parsed.url).then(function (s) {
        if (!s.ok) { show('保存失败：' + (s.error || '未知错误'), 'err'); busy(false); }
      });
    });
  });

  returnBtn.addEventListener('click', function () {
    busy(true);
    bridge.returnToServer().then(function (ok) {
      if (!ok) { show('没有已保存的服务器地址', 'err'); busy(false); }
    });
  });
})();
