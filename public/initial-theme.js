(function () {
  try {
    var stored = localStorage.getItem('3bot-theme');
    var theme = (stored === 'light' || stored === 'dark')
      ? stored
      : (window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
    document.documentElement.setAttribute('data-theme', theme);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'light' ? '#F5F7FF' : '#07112E');
  } catch (e) {
    document.documentElement.setAttribute('data-theme', 'dark');
  }
})();
