'use strict';
(function () {
  var U = window.GuildUI;
  var zh = U.isZh();
  var T = (window.GuildText && window.GuildText[zh ? 'zh' : 'en']) || {};
  if (T.settingsTitle) document.title = T.settingsTitle;
  window.GuildSettingsView.init();
  U.onError(function (e) {
    var saved = document.getElementById('settings-saved');
    if (saved) saved.textContent = e && e.message ? e.message : String(e);
  });
  var params = new URLSearchParams(window.location.search || '');
  if (params.get('demo') === '1') {
    if (params.get('theme') === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
    else if (params.get('theme') === 'light') document.documentElement.setAttribute('data-theme', 'light');
    if (window.GuildDemoMessage) {
      var msg = window.GuildDemoMessage();
      window.GuildSettingsView.render(msg);
    }
  } else {
    U.initPage();
  }
})();
