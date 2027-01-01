import { CATALOG_NAMES, catalogR2Key, type CatalogName } from '../shared/constants.js';
import { normalizeText } from '../shared/normalize.js';
import type {
  DisponibiliteCatalogItem,
  GeneriqueGroupCatalogItem,
  SubstanceCatalogItem,
} from '../shared/types.js';
import type { SourceLoader } from './exports.js';
import type { ObjectStorage } from './storage.js';

export { CATALOG_NAMES, catalogR2Key, type CatalogName };

function cmpBinary(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sqliteInt(value: string): number {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Génère les 4 petits catalogues JSON pré-agrégés dans R2 pour permettre au Worker
 * de servir /v1/substances, /v1/generiques, /v1/disponibilites, /v1/ruptures et
 * le préfiltre ?forme= avec 0 ligne D1 lue.
 */
export async function generateAndUploadCatalogs(params: {
  rev: number;
  loadSource: SourceLoader;
  validCisSet: Set<string>;
  storage: ObjectStorage;
}): Promise<Record<CatalogName, number>> {
  const { rev, loadSource, validCisSet, storage } = params;
  const enc = new TextEncoder();

  // 1. Substances (équivalent EXACT du GROUP BY code_substance, denomination, nature sur medicament_substances)
  const subMap = new Map<string, { codeSubstance: string; denomination: string; nature: string; cisSet: Set<string> }>();
  for (const c of (await loadSource('compositions')).rows) {
    const k = `${c.codeSubstance}\x1f${c.denominationSubstance}\x1f${c.nature}`;
    let entry = subMap.get(k);
    if (!entry) {
      entry = {
        codeSubstance: c.codeSubstance,
        denomination: c.denominationSubstance,
        nature: c.nature,
        cisSet: new Set(),
      };
      subMap.set(k, entry);
    }
    entry.cisSet.add(c.cis);
  }
  const substances: SubstanceCatalogItem[] = Array.from(subMap.values())
    .map((e) => ({
      codeSubstance: e.codeSubstance,
      denomination: e.denomination,
      norm: normalizeText(e.denomination),
      nature: e.nature,
      nbSpecialites: e.cisSet.size,
    }))
    .sort(
      (a, b) =>
        cmpBinary(a.denomination, b.denomination) ||
        cmpBinary(a.codeSubstance, b.codeSubstance) ||
        cmpBinary(a.nature, b.nature)
    );
  await storage.put(catalogR2Key(rev, 'substances'), enc.encode(JSON.stringify(substances)), 'application/json; charset=utf-8');

  // 2. Groupes génériques (équivalent EXACT du GROUP BY groupe_id, groupe_libelle)
  const genMap = new Map<string, { groupeId: string; libelleGroupe: string; nbSpecialites: number }>();
  for (const g of (await loadSource('generiques')).rows) {
    const k = `${g.groupeId}\x1f${g.libelleGroupe}`;
    let entry = genMap.get(k);
    if (!entry) {
      entry = {
        groupeId: g.groupeId,
        libelleGroupe: g.libelleGroupe,
        nbSpecialites: 0,
      };
      genMap.set(k, entry);
    }
    entry.nbSpecialites++;
  }
  const generiques: GeneriqueGroupCatalogItem[] = Array.from(genMap.values())
    .map((e) => ({
      groupeId: e.groupeId,
      libelleGroupe: e.libelleGroupe,
      norm: normalizeText(e.libelleGroupe),
      nbSpecialites: e.nbSpecialites,
    }))
    .sort(
      (a, b) =>
        sqliteInt(a.groupeId) - sqliteInt(b.groupeId) ||
        cmpBinary(a.groupeId, b.groupeId) ||
        cmpBinary(a.libelleGroupe, b.libelleGroupe)
    );
  await storage.put(catalogR2Key(rev, 'generiques'), enc.encode(JSON.stringify(generiques)), 'application/json; charset=utf-8');

  // 3. Disponibilités & ruptures (triées par date_maj DESC nulls last, cis ASC, row_key ASC)
  const disposRaw = (await loadSource('disponibilites')).rows.slice().sort((a, b) => {
    if (a.dateMiseAJour !== b.dateMiseAJour) {
      if (a.dateMiseAJour === null) return 1;
      if (b.dateMiseAJour === null) return -1;
      return cmpBinary(b.dateMiseAJour, a.dateMiseAJour);
    }
    return cmpBinary(a.cis, b.cis) || cmpBinary(a.rowKey, b.rowKey);
  });
  const disponibilites: DisponibiliteCatalogItem[] = disposRaw.map((d) => ({
    cis: d.cis,
    cip13: d.cip13,
    portee: d.portee,
    codeStatut: d.codeStatut,
    libelleStatut: d.libelleStatut,
    dateDebut: d.dateDebut,
    dateMiseAJour: d.dateMiseAJour,
    dateRemiseDisposition: d.dateRemiseDisposition,
    urlAnsm: d.urlAnsm,
    cisOrphelin: !validCisSet.has(d.cis),
  }));
  await storage.put(catalogR2Key(rev, 'disponibilites'), enc.encode(JSON.stringify(disponibilites)), 'application/json; charset=utf-8');

  // 4. Formes pharmaceutiques normalisées uniques (pour préfiltre indexé idx_fiches_forme)
  const formesSet = new Set<string>();
  for (const s of (await loadSource('specialites')).rows) {
    const f = normalizeText(s.formePharmaceutique);
    if (f) formesSet.add(f);
  }
  const formes = Array.from(formesSet).sort(cmpBinary);
  await storage.put(catalogR2Key(rev, 'formes'), enc.encode(JSON.stringify(formes)), 'application/json; charset=utf-8');

  return {
    substances: substances.length,
    generiques: generiques.length,
    disponibilites: disponibilites.length,
    formes: formes.length,
  };
}
