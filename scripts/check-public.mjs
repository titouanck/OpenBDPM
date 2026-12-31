// Vérification explicite, en lecture seule. Ne fait pas partie de la suite hors ligne.
import assert from 'node:assert/strict';

const base = process.argv[2] ?? 'https://openbdpm.korch.app';
const paths = new Set();
let calls = 0;
async function request(path, status = 200, method = 'GET') {
  const response = await fetch(new URL(path, base), {method, signal: AbortSignal.timeout(20000)});
  calls++;
  assert.equal(response.status, status, path + ' → HTTP ' + response.status);
  assert.equal(response.headers.get('access-control-allow-origin'), '*', path);
  if (status === 200) paths.add(path.split('?')[0]);
  if (method !== 'GET') return response;
  const payload = await response.json();
  if (status >= 400) assert.ok(payload.error.code, path);
  if (path.startsWith('/v1/') && status === 200) {
    assert.ok(payload.meta.version > 0, path);
    if (payload.meta.pagination) {
      const {page, limit, total} = payload.meta.pagination;
      assert.equal(payload.data.length, Math.min(limit, Math.max(0, total - (page - 1) * limit)), path);
    }
  }
  console.log(status, path, payload.meta?.pagination?.total ?? '');
  return payload;
}

const spec = await request('/openapi.json');
const {data: status} = await request('/v1/status');
assert.equal(status.etat, 'ok');
const {data: sources} = await request('/v1/sources');
assert.equal(sources.length, 11);
for (const source of sources) assert.equal(source.parsedRows, status.volumetrie[source.sourceId]);
const {data: fiche} = await request('/v1/medicaments/60234100');
assert.equal(fiche.cis, '60234100');
assert.equal(fiche.presentations.length, fiche.nbPresentations);
await request('/v1/medicaments/60234100/historique');
for (const cip of ['3595583', '3400935955838']) {
  assert.equal((await request('/v1/presentations/' + cip)).data.cis, fiche.cis);
  assert.equal((await request('/v1/medicaments?search=' + cip)).data[0].cis, fiche.cis);
}
const meds = await request('/v1/medicaments?limit=100&fields=cis&include=avisHas,presentations,generiques,informationsImportantes,disponibilites');
assert.equal(meds.meta.pagination.total, status.volumetrie.specialites);
for (const item of meds.data) {
  for (const key of ['avisHas','presentations','generiques','informationsImportantes','disponibilites']) {
    assert.ok(item[key].every(row => row.cis === item.cis));
  }
}
const whole = await request('/v1/medicaments?search=doliprane+100');
assert.ok(whole.data.length && whole.data.every(item => !item.denomination.includes('1000 mg')));
const dose = await request('/v1/medicaments?search=doliprane+1g');
assert.ok(dose.data.some(item => item.cis === fiche.cis));
assert.deepEqual((await request('/v1/medicaments?search=doliprane+1000+mg')).data, dose.data);
assert.equal((await request('/v1/medicaments?search=doliparne&cis=99999999')).data.length, 0);
assert.ok((await request('/v1/medicaments?search=abilify+1mg/ml')).data.length);
const {data: avis} = await request('/v1/avis-has?asmr=I');
assert.ok(avis.length && avis.every(row => row.asmr.some(a => a.valeur === 'I')));
const presentations = await request('/v1/presentations?limit=5');
assert.equal(presentations.meta.pagination.total, status.volumetrie.presentations);
const groups = await request('/v1/generiques?limit=5');
const groupPath = '/v1/generiques/' + groups.data[0].groupeId;
assert.equal((await request(groupPath)).data.membres.length, groups.data[0].nbSpecialites);
for (const path of ['substances?search=paracétamol', 'disponibilites?statut=2', 'ruptures',
  'informations-importantes?actives=true', 'mitm?atc=N', 'changements?since=1']) {
  await request('/v1/' + path);
}
for (const format of ['csv', 'json', 'sqlite']) {
  const r = await request('/v1/export?format=' + format, 200, 'HEAD');
  assert.equal(r.headers.get('x-openbdpm-version'), String(status.versionActive));
  assert.ok(r.headers.has('content-disposition'));
}
for (const invalid of ['medicaments?limit=101', 'medicaments?search=---', 'changements?since=2026-02-29', 'export?format=xml']) {
  await request('/v1/' + invalid, 400);
}
await request('/v1/medicaments/99999999', 404);
await request('/v1/inconnu', 404);
await request('/v1/medicaments', 204, 'OPTIONS');
for (const path of Object.keys(spec.paths)) {
  const route = path.replace('{cis}', fiche.cis).replace('{cip}', '3595583').replace('{groupeId}', groups.data[0].groupeId);
  assert.ok(paths.has(route), 'Route non vérifiée ' + path);
}
console.log('OK', Object.keys(spec.paths).length, 'routes,', calls, 'requêtes, révision', status.versionActive);
