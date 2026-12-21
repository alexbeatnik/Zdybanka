// Ще до стилів і застосунку. Окремий файл, а не <script> у сторінці: вставлений код заборонено (Content-Security-Policy).
// ключі, збережені до перейменування застосунку (ft_…), — під новими назвами (zd_…); нові, якщо вже є, лишаються
(function () {
  [localStorage, sessionStorage].forEach(function (s) {
    try {
      Object.keys(s).forEach(function (k) {
        if (k.indexOf('ft_') !== 0) return;
        var to = 'zd_' + k.slice(3);
        if (s.getItem(to) === null) s.setItem(to, s.getItem(k));
        s.removeItem(k);
      });
    } catch (e) {}
  });
})();
// тема до завантаження застосунку, щоб не блимало
(function () {
  var t = localStorage.getItem('zd_theme') || 'auto';
  var dark = t === 'dark' || (t === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.documentElement.dataset.accent = localStorage.getItem('zd_accent') || 'teal';
})();
