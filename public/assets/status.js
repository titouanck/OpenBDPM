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
  if (data.protectionActive === true) {
    metrics.push(['Mode protection', 'Actif (listes dynamiques en pause)']);
  }
  $('#metrics').innerHTML = metrics.map(([label,value]) =>
    `<div><dt>${label}</dt><dd>${esc(value)}</dd></div>`).join('');
}

async function renderQualite() {
  const metricsEl = $('#quality-metrics');
  const anomaliesEl = $('#quality-anomalies');
  try {
    const { data } = await request('/v1/qualite');
    const r = data?.resume ?? {};
    const v = data?.volumetrie ?? {};
    const f = data?.fiabiliteSynchro30j ?? null;
    const u = data?.disponibilite30j ?? null;
    const fmt = (n) => Number(n ?? 0).toLocaleString('fr-FR');
    const uptimeValue =
      u && typeof u.disponibilitePct === 'number'
        ? `${u.disponibilitePct.toLocaleString('fr-FR')} %`
        : 'En collecte';
    const uptimeSub =
      u && u.controlesTotal > 0
        ? `${fmt(u.latenceMoyenneMs)} ms moy. · ${fmt(u.controlesTotal)} contrôle(s)`
        : 'Premier contrôle imminent';
    const reliabilityValue =
      f && typeof f.tauxReussitePct === 'number'
        ? `${f.tauxReussitePct.toLocaleString('fr-FR')} %`
        : 'N/A';
    const reliabilitySub = f
      ? `${fmt(f.cyclesReussis)} / ${fmt(f.cyclesReussis + f.cyclesEchoues)} cycles réussis`
      : 'Historique indisponible';
    const cards = [
      ['Disponibilité (30 j)', uptimeValue, uptimeSub],
      ['Fiabilité synchro (30 j)', reliabilityValue, reliabilitySub],
      ['Spécialités', fmt(v.specialites), `${fmt(v.presentations)} présentations`],
      ['Lignes publiées', fmt(r.lignesPubliees), `sur ${fmt(r.lignesLues)} lues`],
      ['Doublons dédupliqués', fmt(r.doublonsDedupliques), r.lignesVides ? `${fmt(r.lignesVides)} lignes vides ignorées` : 'Aucune ligne vide'],
      ['Lignes rejetées', fmt(r.lignesRejetees), r.avertissements ? `${fmt(r.avertissements)} avertissement(s)` : `${fmt(r.anomaliesDocumentees)} exceptions BDPM`],
    ];
    metricsEl.innerHTML = cards.map(([label, value, sub]) =>
      `<div><dt>${esc(label)}</dt><dd>${esc(value)}<small>${esc(sub)}</small></dd></div>`
    ).join('');

    const anomalies = Array.isArray(data?.anomalies) ? data.anomalies : [];
    if (!anomalies.length) {
      anomaliesEl.textContent = 'Aucune anomalie signalée sur cette révision.';
      return;
    }
    const items = anomalies.map((a) => {
      const isWarn = a.severite === 'warning' || a.severite === 'blocking';
      const badgeLabel = isWarn ? 'Avertissement' : 'Documentée';
      const sourceLabel = sourceNames[a.sourceId] || a.sourceId;
      const countTxt = typeof a.compteur === 'number' ? ` (${fmt(a.compteur)})` : '';
      return `<div class="quality-item">
        <span class="badge${isWarn ? ' warning' : ''}">${badgeLabel}</span>
        <strong>${esc(sourceLabel)}${esc(countTxt)}</strong>
        <span class="msg">${esc(a.message)}</span>
      </div>`;
    }).join('');
    anomaliesEl.innerHTML = `<details open>
      <summary>Exceptions connues de la source officielle (${fmt(anomalies.length)})</summary>
      <div class="quality-list">${items}</div>
    </details>`;
  } catch {
    metricsEl.replaceChildren();
    anomaliesEl.textContent = 'Rapport de qualité indisponible. Utilisez le bouton Actualiser pour réessayer.';
  }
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
  $('#quality-metrics').replaceChildren();
  $('#state').textContent = 'Vérification en cours…';
  await Promise.all([renderStatus(status), renderQualite(), renderSources()]);
  $('#refresh').disabled = false;
}
$('#refresh').onclick = () => refresh(checkStatus());
refresh(initialStatus);
