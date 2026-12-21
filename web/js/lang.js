// Мова інтерфейсу: визначити до запуску застосунку й підвантажити словник. Звичайний скрипт, а не модуль: до нього
// жоден модуль ще не виконався, тож тексти в константах модулів одразу потрібною мовою (i18n.js).
(function () {
  var LANGS = ['uk', 'en'];
  var known = function (l) { return LANGS.indexOf(l) >= 0 ? l : ''; };
  var cfg = window.ZDYBANKA_CONFIG || {};
  var saved = '';
  var used = false;
  try {
    saved = known(localStorage.getItem('zd_lang'));
    used = !!localStorage.getItem('zd_token'); // уже користувалися, коли була лише українська: мову не міняємо самі
  } catch (e) {}
  var asked = known((/[?&]lang=(\w+)/.exec(location.search) || [])[1]); // вікно запису голосу (desktop/main.mjs)
  var system = /^uk\b/i.test(navigator.language || '') ? 'uk' : 'en';
  var lang = asked || saved || known(cfg.lang) || (used ? 'uk' : system);
  window.ZDYBANKA_LANG = lang;
  document.documentElement.lang = lang;
  if (lang !== 'uk') document.write('<script src="js/locales/' + lang + '.js"><\/script>');
})();
