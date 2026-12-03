/* 嘉恒进销存移动客户端：服务器地址设置页。 */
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
    saveBtn.disabled = on;
    testBtn.disabled = on;
    returnBtn.disabled = on;
  }
  function errorText(error, fallback) {
    var text = error && (error.error || error.message);
    return typeof text === 'string' && text ? text : fallback;
  }
  function showSettingsPageError(error) {
    var text = error && (error.error || error.message);
    if (!error || (error.code !== 'SERVER_SETTINGS_PAGE_REQUIRED' &&
        text !== '只能在 App 内置的服务器设置页中修改服务器地址')) return false;
    show('服务器设置页状态已失效，请从 App 内重新打开设置页后再试。', 'err');
    return true;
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

  Promise.resolve().then(function () { return bridge.getServerUrl(); }).then(function (url) {
    if (url) {
      input.value = url.replace(/\/$/, '');
      returnBtn.hidden = false;
      current.hidden = false;
      current.textContent = '当前服务器：' + url.replace(/\/$/, '');
      validate();
    }
  }).catch(function (error) {
    show('读取已保存的服务器地址失败：' + errorText(error, '原生桥暂不可用'), 'err');
  });

  input.addEventListener('input', function () { show(''); validate(); });
  input.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') { e.preventDefault(); saveBtn.click(); }
  });

  testBtn.addEventListener('click', function () {
    var parsed = validate();
    if (!parsed.ok) { show(parsed.error, 'err'); return; }
    busy(true);
    show('正在连接 ' + parsed.origin + ' …');
    Promise.resolve().then(function () { return bridge.testServer(parsed.url); }).then(function (result) {
      if (result && result.ok) show('连接成功：服务器运行正常' + (result.version ? '（版本 ' + result.version + '）' : ''), 'ok');
      else if (!showSettingsPageError(result)) show('连接失败：' + errorText(result, '无法访问服务器'), 'err');
    }).catch(function (error) {
      if (!showSettingsPageError(error)) show('连接失败：' + errorText(error, '原生桥暂不可用'), 'err');
    }).finally(function () { busy(false); });
  });

  saveBtn.addEventListener('click', function () {
    var parsed = validate();
    if (!parsed.ok) { show(parsed.error, 'err'); return; }
    busy(true);
    show('正在连接 ' + parsed.origin + ' …');
    Promise.resolve().then(function () { return bridge.testServer(parsed.url); }).then(function (result) {
      if (!result || !result.ok) {
        if (!showSettingsPageError(result)) {
          show('连接失败：' + errorText(result, '无法访问服务器') + '。请检查地址、端口与网络后再保存。', 'err');
        }
        return null;
      }
      show('连接成功，正在进入系统…', 'ok');
      return bridge.saveServerUrl(parsed.url).then(function (saved) {
        if (!saved || !saved.ok) {
          if (!showSettingsPageError(saved)) show('保存失败：' + errorText(saved, '未知错误'), 'err');
        }
      });
    }).catch(function (error) {
      if (!showSettingsPageError(error)) show('连接或保存失败：' + errorText(error, '原生桥暂不可用'), 'err');
    }).finally(function () { busy(false); });
  });

  returnBtn.addEventListener('click', function () {
    busy(true);
    Promise.resolve().then(function () { return bridge.returnToServer(); }).then(function (ok) {
      if (!ok) show('没有已保存的服务器地址', 'err');
    }).catch(function (error) {
      show('返回服务器失败：' + errorText(error, '原生桥暂不可用'), 'err');
    }).finally(function () { busy(false); });
  });
})();
