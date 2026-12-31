import { $, date, esc, icon, paginate, request } from './app.js';
import { showCode } from './code.js';

const term = $('#term');
const list = $('#list');
const feedback = $('#feedback');
const tabs = document.querySelectorAll('[data-view]');
const pager = $('.pager');
let controller;
let selected = 'list';
let resultPage;
let renderedSearch = location.search;

function selectView(view) {
  selected = view;
  for (const button of tabs) {
    const active = button.dataset.view === view;
    button.setAttribute('aria-pressed', String(active));
    document.getElementById(button.dataset.view).hidden = !active;
  }
  pager.hidden = view !== 'list';
}
for (const tab of tabs) tab.onclick = () => selectView(tab.dataset.view);

function labels(item) {
  const values = [];
  if (item.ruptureEnCours) values.push('Rupture signalée');
  if (item.tensionEnCours) values.push('Tension signalée');
  if (item.estMitm) values.push('MITM');
  return values.length ? ` <span class="flag">· ${values.join(' · ')}</span>` : '';
}

function renderList(payload) {
  const {data, meta: {pagination}} = payload;
  if (!data.length) {
    if (pagination.total > 0) {
      feedback.textContent = 'Cette page ne contient plus de résultats.';
      list.innerHTML = '<button class="link">Retour à la première page</button>';
      list.firstElementChild.onclick = () => navigate(resultPage.query, 1);
      return;
    }
    feedback.textContent = 'Aucun résultat. Essayez un autre nom, une substance ou un code CIS ou CIP.';
    return;
  }
  const total = pagination.total.toLocaleString('fr-FR');
  feedback.textContent = `${total} résultat${pagination.total > 1 ? 's' : ''} pour « ${resultPage.query} »`;
  list.innerHTML = data.map(m => {
    const info = [m.substancesActives?.join(', '), m.etatCommercialisation].filter(Boolean).join(' · ');
    return `<button class="result" data-cis="${esc(m.cis)}">
      <span>${esc(m.denomination)}<small>${esc(info)}${labels(m)}</small></span>
      <code>CIS ${esc(m.cis)}</code>${icon('chevron')}
    </button>`;
  }).join('');
  paginate(pager, pagination, page => navigate(resultPage.query, page));
}

function related(title, rows, render) {
  if (!rows?.length) return '';
  return `<details><summary>${title} (${rows.length})</summary>
    ${rows.map(row => `<article>${render(row)}</article>`).join('')}</details>`;
}

function sourceLink(url, label) {
  if (!/^https?:\/\//i.test(url)) return '';
  return `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(label || url)} ↗</a>`;
}

function renderFiche(m) {
  feedback.textContent = '';
  const properties = [
    ['CIS', m.cis], ['Substances actives', m.substancesActives?.join(', ')],
    ['Voies', m.voiesAdministration?.join(', ')], ['Commercialisation', m.etatCommercialisation],
    ['AMM', m.statutAmm], ['Titulaires', m.titulaires?.join(', ')], ['Code ATC', m.codeAtc],
  ];
  list.innerHTML = `<button id="back" class="link">← Retour aux résultats</button>
    <h3>${esc(m.denomination)}${labels(m)}</h3>
    <dl class="glossary">${properties.filter(([, value]) => value).map(([name,value]) =>
      `<dt>${name}</dt><dd>${esc(value)}</dd>`).join('')}</dl>
    ${related('Présentations', m.presentations, p => {
      const price = p.prixPublicEuro && `Prix public ${p.prixPublicEuro.replace('.', ',')} €`;
      const rate = p.tauxRemboursementBrut && `Remboursement ${p.tauxRemboursementBrut}`;
      const info = [p.cip13 || p.cip7, price, rate, p.etatCommercialisation].filter(Boolean).join(' · ');
      return `<strong>${esc(p.libelle)}</strong><p>${esc(info)}</p>`;
    })}
    ${related('Signalements de disponibilité', m.disponibilites, item =>
      `<strong>${esc(item.libelleStatut)}</strong>
       <p>Mise à jour du ${date(item.dateMiseAJour)}${item.cip13 ? ' · CIP ' + esc(item.cip13) : ''}</p>
       ${sourceLink(item.urlAnsm, 'Consulter le signalement ANSM')}`)}
    ${related('Avis de la HAS', m.avisHas, item => {
      const notices = ['smr', 'asmr'].flatMap(type => item[type].map(a =>
        `<p>${type.toUpperCase()} · ${date(a.dateAvis)} · ${esc(a.valeur)}</p><p>${esc(a.libelle).replace(/&lt;br\s*\/?&gt;/gi, '<br>')}</p>`));
      const links = item.liensCt.map(url => sourceLink(url, 'Consulter l’avis de la HAS'));
      return `<strong>${esc(item.codeDossierHas)}</strong>${notices.join('')}${links.join('')}`;
    })}
    ${related('Informations importantes', m.informationsImportantes, item => {
      const links = (item.liens || []).map(link => sourceLink(link.url, link.texte));
      return esc(item.texteBrut) + links.join('');
    })}
    <p class="small">La réponse JSON contient l’ensemble des données disponibles pour cette fiche.</p>`;
  $('#back').onclick = () => {
    if (history.state?.fromList) history.back();
    else navigate(currentQuery().query, currentQuery().page);
  };
}

function currentQuery() {
  const params = new URLSearchParams(location.search);
  const page = Number(params.get('page'));
  return {
    query: params.get('q')?.trim().slice(0,120) || 'doliprane',
    page: Number.isInteger(page) && page >= 1 && page <= 500 ? page : 1,
    cis: params.get('cis') || '',
  };
}

function navigate(query, page, cis) {
  const params = new URLSearchParams({q:query});
  if (page > 1) params.set('page', page);
  if (cis) params.set('cis', cis);
  history.pushState({fromList: Boolean(cis)}, '', '/?' + params + '#explorer');
  render(true);
}

async function render(focus) {
  renderedSearch = location.search;
  controller?.abort();
  controller = new AbortController();
  const {signal} = controller;
  const {query, page, cis} = currentQuery();
  term.value = query;
  const params = new URLSearchParams({search: query, limit: 6});
  if (page > 1) params.set('page', page);
  const path = cis ? '/v1/medicaments/' + encodeURIComponent(cis) : '/v1/medicaments?' + params;
  showCode(path);
  $('#test-link').href = '/playground/?path=' + encodeURIComponent(path);
  $('#output').textContent = '';
  $('[data-copy="output"]').disabled = true;
  list.replaceChildren();
  pager.replaceChildren();
  feedback.className = '';
  feedback.textContent = 'Chargement…';
  if (focus) $('#explorer').scrollIntoView();
  try {
    let payload;
    if (!cis && resultPage?.path === path) payload = resultPage.payload;
    else payload = await request(path, signal);
    if (signal.aborted) return;
    if (cis) renderFiche(payload.data);
    else {
      resultPage = {path, query, payload};
      renderList(payload);
    }
    $('#output').textContent = JSON.stringify(payload, null, 2);
    $('[data-copy="output"]').disabled = false;
    if (focus && selected === 'list') {
      const target = cis ? $('#back') : $('.result');
      target?.focus({preventScroll: true});
    }
  } catch (error) {
    if (signal.aborted) return;
    feedback.className = 'error';
    feedback.textContent = error.payload?.error?.details?.formErrors?.[0] || error.payload?.error?.message || 'Impossible de charger les données. Réessayez.';
    $('#output').textContent = error.payload ? JSON.stringify(error.payload, null, 2) : feedback.textContent;
    $('[data-copy="output"]').disabled = !error.payload;
    if (cis) {
      list.innerHTML = '<button class="link">← Retour aux résultats</button>';
      list.firstElementChild.onclick = () => navigate(query, page);
    }
  }
}

list.addEventListener('click', event => {
  const row = event.target.closest('[data-cis]');
  if (row) navigate(resultPage.query, currentQuery().page, row.dataset.cis);
});
term.oninput = () => term.setCustomValidity('');
$('#search').onsubmit = event => {
  event.preventDefault();
  const query = term.value.trim();
  if (!/[a-z0-9]/i.test(query.normalize('NFD'))) {
    term.setCustomValidity('Saisissez un nom, une substance ou un code.');
    term.reportValidity();
    return;
  }
  resultPage = null;
  navigate(query, 1);
};
window.addEventListener('popstate', () => {
  if (renderedSearch !== location.search) render(true);
});
render(false);
