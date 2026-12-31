import { $ } from './app.js';

if (new URLSearchParams(location.search).has('reference') || location.hash.startsWith('#tag/')) {
  $('#guide').hidden = true;
  $('#reference').hidden = false;
  const script = document.createElement('script');
  script.src = 'https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.89.0/dist/browser/standalone.js';
  const fallback = () => {
    $('#scalar').innerHTML = '<p class="container">La référence interactive est indisponible. Consultez la <a href="/openapi.json">spécification OpenAPI</a> ou utilisez le <a href="/playground/">Playground</a>.</p>';
  };
  script.onerror = fallback;
  script.onload = () => {
    try {
      function mount() {
        return window.Scalar.createApiReference('#scalar', {
          url: '/openapi.json',
          forceDarkModeState: document.documentElement.dataset.theme,
          hideDarkModeToggle: true,
          showDeveloperTools: 'never',
          agent: {disabled: true},
          hideOpenInAiLinks: true,
          theme: 'default',
          defaultOpenAllTags: true,
          withDefaultFonts: false,
        });
      }
      let reference = mount();
      // Scalar lit le thème forcé au montage.
      new MutationObserver(() => {
        reference.destroy();
        reference = mount();
      }).observe(document.documentElement, {attributes: true, attributeFilter: ['data-theme']});
    } catch { fallback(); }
  };
  document.head.append(script);
}
