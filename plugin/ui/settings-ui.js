'use strict';
(function () {
  var U = window.GuildUI;
  var zh = U.isZh();
  var T = (window.GuildText && window.GuildText[zh ? 'zh' : 'en']) || {};
  if (T.settingsTitle) document.title = T.settingsTitle;
  window.GuildSettingsView.init();
  window.addEventListener('guild-open-passport', function () {
    if (!document.body || !document.body.classList.contains('settings-view')) return;
    try { window.location.href = '/main.html?passport=1'; }
    catch (e) { if (U.showToast) U.showToast(T.settingsOutboundOpenHint || 'Open the outbound partner passport from the main view'); }
  });
  U.onError(function (e) {
    if (U.showToast) U.showToast(e && e.message ? e.message : String(e));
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
