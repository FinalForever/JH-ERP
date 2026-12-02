/* 嘉恒进销存 移动客户端：服务器加载失败页（Capacitor server.errorPath）。 */
(function () {
  'use strict';
  var bridge = window.erpMobile;
  var current = document.getElementById('current');
  if (!bridge) return;
  bridge.getServerUrl().then(function (url) {
    if (url) { current.hidden = false; current.textContent = '服务器：' + url.replace(/\/$/, ''); }
  });
  document.getElementById('retry').addEventListener('click', function () { bridge.returnToServer(); });
  document.getElementById('settings').addEventListener('click', function () { bridge.openServerSettings(); });
})();
