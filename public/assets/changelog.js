import { $, date, esc, paginate, request } from './app.js';

const changes = {added: 'Ajout', updated: 'Modification', removed: 'Retrait'};
const entities = {
  medicament: 'Médicament', presentation: 'Présentation', disponibilite: 'Disponibilité',
  generique: 'Groupe générique', substance: 'Substance', avis_has: 'Avis HAS',
  info_importante: 'Information importante', mitm: 'MITM', has_lien_orphelin: 'Lien HAS',
  release: 'Publication',
};
async function load(page) {
  const element = $('#changes');
  element.textContent = 'Chargement…';
  $('.pager').replaceChildren();
  try {
    const {data, meta} = await request('/v1/changements?limit=20&page=' + page);
    element.innerHTML = data.map(item => {
      const {message, libelleStatut, denomination, libelle} = item.resume || {};
      const summary = message || [entities[item.typeEntite] || item.typeEntite,
        libelleStatut || denomination || libelle, item.identifiantEntite].filter(Boolean).join(' · ');
      const label = item.cis ? `<a href="/?cis=${encodeURIComponent(item.cis)}#explorer">${esc(summary)}</a>` : esc(summary);
      return `<article>
        <div><strong>${label}</strong>
          <small><span class="flag">${esc(changes[item.typeChangement] || item.typeChangement)}</span> Mise à jour n° ${esc(item.version)}</small>
        </div>
        <div>${date(item.dateOfficielle)}<small>Date officielle</small></div>
        <div>${date(item.dateDetection)}<small>Détection</small></div>
      </article>`;
    }).join('') || 'Aucun changement enregistré.';
    paginate($('.pager'), meta.pagination, next => {
      load(next);
      element.closest('section').scrollIntoView();
    });
  } catch {
    element.textContent = 'Impossible de charger le journal. ';
    const retry = document.createElement('button');
    retry.textContent = 'Réessayer';
    retry.onclick = () => load(page);
    element.append(retry);
  }
}
load(1);
