(function () {
  const THEME_KEY = 'openbdpm_theme';

  function applyTheme(theme) {
    if (theme === 'light' || theme === 'dark') {
      document.documentElement.setAttribute('data-theme', theme);
    } else {
      document.documentElement.removeAttribute('data-theme');
    }
    const btn = document.getElementById('theme-toggle');
    if (btn) {
      const isDark =
        theme === 'dark' ||
        (!theme && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
      btn.textContent = isDark ? 'Clair' : 'Sombre';
      btn.setAttribute('aria-pressed', String(isDark));
    }
  }

  function initTheme() {
    let saved = null;
    try { saved = localStorage.getItem(THEME_KEY); } catch {}
    applyTheme(saved);
    const btn = document.getElementById('theme-toggle');
    if (btn) {
      btn.addEventListener('click', () => {
        const current = document.documentElement.getAttribute('data-theme');
        const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
        const next = (current === 'dark' || (!current && prefersDark)) ? 'light' : 'dark';
        try { localStorage.setItem(THEME_KEY, next); } catch {}
        applyTheme(next);
      });
    }
  }

  function buildSnippets(fullUrl) {
    return {
      curl: `curl -sS "${fullUrl}"`,
      js: `const res = await fetch("${fullUrl}");\nconst data = await res.json();\nconsole.log(data);`,
      ts: `interface ApiResponse<T> {\n  data: T;\n  meta: { version: number | null; apiVersion: string };\n}\n\nconst res = await fetch("${fullUrl}");\nconst payload = (await res.json()) as ApiResponse<unknown>;\nconsole.log(payload.meta.version, payload.data);`,
      python: `import urllib.request, json\n\nwith urllib.request.urlopen("${fullUrl}") as r:\n    data = json.loads(r.read().decode("utf-8"))\nprint(data["meta"]["version"], len(data["data"]) if isinstance(data["data"], list) else data["data"].get("cis"))`,
    };
  }

  function copyText(text, btn) {
    if (!navigator.clipboard) return;
    navigator.clipboard.writeText(text).then(() => {
      if (!btn) return;
      const prev = btn.textContent;
      btn.textContent = 'Copié !';
      setTimeout(() => { btn.textContent = prev; }, 1400);
    }).catch(() => {});
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function loadFooterAttribution() {
    const el = document.getElementById('footer-meta');
    if (!el) return;
    fetch('/v1/status')
      .then((r) => r.json())
      .then((payload) => {
        const d = payload && payload.data;
        if (!d) return;
        const rev = d.versionActive !== null ? `v${d.versionActive}` : 'en attente';
        const lastOk = d.dernierControleReussi ? new Date(d.dernierControleReussi).toLocaleString('fr-FR') : 'jamais';
        el.textContent = `Données actives : ${rev} · Dernier contrôle réussi : ${lastOk} · État : ${d.etat}.`;
      })
      .catch(() => {});
  }

  window.OpenBDPM = { buildSnippets, copyText, escapeHtml };

  document.addEventListener('DOMContentLoaded', () => {
    initTheme();
    loadFooterAttribution();
  });
})();
