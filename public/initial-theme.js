(function () {
  try {
    var stored = localStorage.getItem('3bot-theme');
    var theme = (stored === 'light' || stored === 'dark')
      ? stored
      : (window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
    document.documentElement.setAttribute('data-theme', theme);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'light' ? '#f3f6f4' : '#07090e');
  } catch (e) {
    document.documentElement.setAttribute('data-theme', 'dark');
  }
})();
