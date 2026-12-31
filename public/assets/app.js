export const $ = selector => document.querySelector(selector);
const paths = {
  arrow: 'M4 12h16m-7-7 7 7-7 7',
  external: 'M5 19 19 5M6 5h13v13',
  chevron: 'm9 6 6 6-6 6',
  search: 'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0ZM16 16l5 5',
  menu: 'M3 6h18M3 12h18M3 18h18',
  close: 'M5 5l14 14M5 19 19 5',
  book: 'M12 6C9 4 5 4 2 5v14c3-1 7-1 10 1 3-2 7-2 10-1V5c-3-1-7-1-10 1v14',
  terminal: 'M4 5l7 7-7 7m9 0h7',
  code: 'm7 6-6 6 6 6M17 6l6 6-6 6M14 3l-4 18',
  list: 'M8 5h13M8 12h13M8 19h13M3 5h.2M3 12h.2M3 19h.2',
  braces: 'M9 3H7a2 2 0 0 0-2 2v5l-2 2 2 2v5a2 2 0 0 0 2 2h2m6-18h2a2 2 0 0 1 2 2v5l2 2-2 2v5a2 2 0 0 1-2 2h-2',
  download: 'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
  copy: 'M9 9h12v12H9zM5 15H3V3h12v2',
  table: 'M3 4h18v16H3zM3 10h18M3 15h18M10 10v10',
  database: 'M3 6c0-5 18-5 18 0S3 11 3 6v12c0 5 18 5 18 0V6M3 12c0 5 18 5 18 0',
  moon: 'M21 13A9 9 0 0 1 11 3a9 9 0 1 0 10 10Z',
  sun: 'M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0ZM12 1v2m0 18v2M1 12h2m18 0h2M4 4l1.5 1.5m13 13L20 20M4 20l1.5-1.5m13-13L20 4',
  refresh: 'M3 5v6h6M21 19v-6h-6M3 11a9 9 0 0 1 17-3M21 13a9 9 0 0 1-17 3',
  play: 'm6 3 14 9-14 9Z',
};

export function icon(name) {
  return `<svg class="glyph" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths[name]}"/></svg>`;
}

for (const el of document.querySelectorAll('[data-icon]')) el.outerHTML = icon(el.dataset.icon);

const root = document.documentElement;
const theme = $('#theme-toggle');
const preference = matchMedia('(prefers-color-scheme: dark)');
let selectedTheme = root.dataset.theme;
function updateTheme() {
  const dark = selectedTheme ? selectedTheme === 'dark' : preference.matches;
  root.dataset.theme = dark ? 'dark' : 'light';
  theme.innerHTML = icon(dark ? 'sun' : 'moon');
  theme.title = dark ? 'Activer le thème clair' : 'Activer le thème sombre';
  theme.setAttribute('aria-label', theme.title);
}
updateTheme();
theme.onclick = () => {
  selectedTheme = root.dataset.theme === 'dark' ? 'light' : 'dark';
  try { localStorage.setItem('openbdpm_theme', selectedTheme); } catch {}
  updateTheme();
};
preference.addEventListener('change', updateTheme);

const menu = $('#menu');
function toggleMenu(open) {
  $('#navigation').classList.toggle('open', open);
  menu.setAttribute('aria-expanded', String(open));
  menu.innerHTML = icon(open ? 'close' : 'menu');
}
menu.onclick = () => toggleMenu(menu.getAttribute('aria-expanded') !== 'true');
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && $('#navigation').classList.contains('open')) {
    toggleMenu(false);
    menu.focus();
  }
});
document.addEventListener('click', event => {
  if ($('#navigation').classList.contains('open') && !event.composedPath().includes($('.site-header'))) {
    toggleMenu(false);
  }
});

export function esc(value) {
  const text = document.createElement('span');
  text.textContent = String(value ?? '');
  return text.innerHTML.replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

export function date(value) {
  if (!value) return 'Non précisée';
  const instant = new Date(value);
  if (Number.isNaN(instant.getTime())) return 'Non précisée';
  const dayOnly = value.length === 10;
  return instant.toLocaleString('fr-FR', {
    dateStyle: 'medium', timeStyle: dayOnly ? undefined : 'short',
    timeZone: dayOnly ? 'UTC' : 'Europe/Paris',
  });
}

export async function request(path, signal) {
  const timeout = AbortSignal.timeout?.(20000);
  const requestSignal = signal && timeout && AbortSignal.any
    ? AbortSignal.any([signal, timeout])
    : signal || timeout;
  const response = await fetch(path, {signal: requestSignal});
  const payload = await response.json();
  if (!response.ok) {
    const message = payload.error?.message || 'Requête impossible.';
    throw Object.assign(new Error(message), {payload, status: response.status});
  }
  return payload;
}

export const states = {ok: 'API opérationnelle', degrade: 'Service dégradé', indisponible: 'Service indisponible'};
export async function checkStatus() {
  const health = $('#health span:last-child');
  try {
    const {data} = await request('/v1/status');
    root.dataset.state = data.etat;
    health.textContent = states[data.etat] || 'État inconnu';
    return data;
  } catch {
    delete root.dataset.state;
    health.textContent = 'Statut inaccessible';
    return null;
  }
}
export const initialStatus = checkStatus();

export function paginate(element, pagination, onPage) {
  element.replaceChildren();
  if (!pagination || pagination.totalPages < 2) return;
  const {page, totalPages} = pagination;
  const last = Math.min(500, totalPages);
  element.innerHTML = `<button ${page <= 1 ? 'disabled' : ''}>Précédent</button>
    <span>Page ${page} / ${last}</span><button ${page >= last ? 'disabled' : ''}>Suivant</button>`;
  element.firstElementChild.onclick = () => onPage(page - 1);
  element.lastElementChild.onclick = () => onPage(page + 1);
  if (page === last && last < totalPages) {
    element.insertAdjacentHTML('beforeend', '<a href="/#exports">Liste limitée à 500 pages. Télécharger la base</a>');
  }
}

const toast = document.createElement('div');
toast.className = 'toast';
toast.setAttribute('role', 'status');
document.body.append(toast);
let timeout;
export async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast.textContent = 'Copié dans le presse-papiers';
  } catch {
    window.prompt('Copiez le texte sélectionné', text);
  }
  clearTimeout(timeout);
  timeout = setTimeout(() => { toast.textContent = ''; }, 1800);
}
