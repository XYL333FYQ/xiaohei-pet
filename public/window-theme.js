// 在首次绘制前标出“这是有底色的普通窗口”。桌宠和框选截图窗口是透明的，不能标。
// 必须是单独的文件：安全策略（CSP）只允许加载自己的脚本，不允许内联脚本。
(function () {
  var view = new URLSearchParams(location.search).get('window');
  if (view === 'chat' || view === 'office') {
    document.documentElement.setAttribute('data-window', view);
  }
})();
