import { $, esc, date, initialStatus, checkStatus, request, states } from './app.js';

const attempts = {
  completed: 'Publication réussie', no_change: 'Aucun changement', running: 'En cours',
  paused_budget: 'En pause (quota)', paused_timeout: 'En attente de reprise',
  locked: 'Contrôle déjà en cours', failed: 'Échec',
};
const sourceNames = {
  specialites: 'Spécialités', presentations: 'Présentations', compositions: 'Compositions',
  has_smr: 'Service médical rendu', has_asmr: 'Amélioration du service médical rendu',
  has_liens: 'Liens vers les avis de la HAS', generiques: 'Groupes génériques',
  cpd: 'Conditions de prescription et de délivrance', disponibilites: 'Disponibilité et ruptures',
  mitm: 'Médicaments d’intérêt thérapeutique majeur', infos_importantes: 'Informations importantes',
};

async function renderStatus(status) {
  const data = await status;
  $('#state').innerHTML = '<span class="dot"></span>' + (states[data?.etat] || 'Statut inaccessible');
  if (!data) return;
  const metrics = [
    ['Dernier contrôle réussi', date(data.dernierControleReussi)],
    ['Dernière publication', date(data.dernierChangementPublie)],
    ['Mise à jour des données', data.versionActive ? 'n° ' + data.versionActive : 'Aucune'],
    ['Dernière tentative', date(data.derniereTentative)],
    ['Résultat', attempts[data.statutDerniereTentative] || 'Inconnu'],
    ['Cycles manqués estimés', data.cyclesManquesEstimes ?? 'Inconnu'],
  ];
  $('#metrics').innerHTML = metrics.map(([label,value]) =>
    `<div><dt>${label}</dt><dd>${esc(value)}</dd></div>`).join('');
}

async function renderSources() {
  const sources = $('#sources');
  try {
    const {data} = await request('/v1/sources');
    sources.innerHTML = data.map(file => `<article>
      <div><strong>${esc(sourceNames[file.sourceId] || file.sourceId)}</strong>
        <small>${esc(file.filename)} · ${esc(file.encoding)}</small></div>
      <div>${date(file.officialDate)}<small>Date officielle</small></div>
      <div>${esc(file.parsedRows.toLocaleString('fr-FR'))}<small>Lignes publiées</small></div>
      <details><summary>Empreinte SHA-256</summary><code>${esc(file.sha256)}</code></details>
    </article>`).join('') || 'Aucun fichier publié.';
  } catch {
    sources.textContent = 'Fichiers indisponibles. Utilisez le bouton Actualiser pour réessayer.';
  }
}

async function refresh(status) {
  $('#refresh').disabled = true;
  $('#metrics').replaceChildren();
  $('#state').textContent = 'Vérification en cours…';
  await Promise.all([renderStatus(status), renderSources()]);
  $('#refresh').disabled = false;
}
$('#refresh').onclick = () => refresh(checkStatus());
refresh(initialStatus);
