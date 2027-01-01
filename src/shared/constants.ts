export const API_VERSION = '1.0.0';
export const PARSER_VERSION = '1.1.0';

export const CATALOG_NAMES = ['substances', 'generiques', 'disponibilites', 'formes'] as const;
export type CatalogName = (typeof CATALOG_NAMES)[number];

export function catalogR2Key(rev: number, name: CatalogName): string {
  return `catalogs/rev-${rev}/${name}.json`;
}

export const BDPM_ORIGIN = 'https://base-donnees-publique.medicaments.gouv.fr';
export const BDPM_DOWNLOAD_PAGE_URL = `${BDPM_ORIGIN}/telechargement`;
export const BDPM_LICENCE_URL = `${BDPM_ORIGIN}/docs/telechargement/licence_bdpm.pdf`;
export const BDPM_SPEC_PDF_URL = `${BDPM_ORIGIN}/download/file/Contenu_et_format_des_fichiers_telechargeables_dans_la_BDM_v5.pdf`;

export const SYNC_INTERVAL_MINUTES = 60;
/** Deux cycles horaires manqués + 10 min de tolérance = 130 min. */
export const DEGRADED_AFTER_MS = 130 * 60 * 1000;

export const MAX_FILE_BYTES = 50 * 1024 * 1024;
export const FETCH_TIMEOUT_MS = 30_000;

export interface BdpmSourceSpec {
  readonly id: BdpmSourceId;
  readonly filename: string;
  readonly defaultUrl: string;
  readonly dynamic: boolean;
  readonly expectedColumns: number;
  readonly labelFr: string;
}

export type BdpmSourceId =
  | 'specialites'
  | 'presentations'
  | 'compositions'
  | 'has_smr'
  | 'has_asmr'
  | 'has_liens'
  | 'generiques'
  | 'cpd'
  | 'disponibilites'
  | 'mitm'
  | 'infos_importantes';

export const BDPM_SOURCES: readonly BdpmSourceSpec[] = [
  {
    id: 'specialites',
    filename: 'CIS_bdpm.txt',
    defaultUrl: `${BDPM_ORIGIN}/download/file/CIS_bdpm.txt`,
    dynamic: false,
    expectedColumns: 12,
    labelFr: 'Fichier des spécialités',
  },
  {
    id: 'presentations',
    filename: 'CIS_CIP_bdpm.txt',
    defaultUrl: `${BDPM_ORIGIN}/download/file/CIS_CIP_bdpm.txt`,
    dynamic: false,
    expectedColumns: 13,
    labelFr: 'Fichier des présentations',
  },
  {
    id: 'compositions',
    filename: 'CIS_COMPO_bdpm.txt',
    defaultUrl: `${BDPM_ORIGIN}/download/file/CIS_COMPO_bdpm.txt`,
    dynamic: false,
    expectedColumns: 8,
    labelFr: 'Fichier des compositions',
  },
  {
    id: 'has_smr',
    filename: 'CIS_HAS_SMR_bdpm.txt',
    defaultUrl: `${BDPM_ORIGIN}/download/file/CIS_HAS_SMR_bdpm.txt`,
    dynamic: false,
    expectedColumns: 6,
    labelFr: 'Fichier des avis SMR de la HAS',
  },
  {
    id: 'has_asmr',
    filename: 'CIS_HAS_ASMR_bdpm.txt',
    defaultUrl: `${BDPM_ORIGIN}/download/file/CIS_HAS_ASMR_bdpm.txt`,
    dynamic: false,
    expectedColumns: 6,
    labelFr: 'Fichier des avis ASMR de la HAS',
  },
  {
    id: 'has_liens',
    filename: 'HAS_LiensPageCT_bdpm.txt',
    defaultUrl: `${BDPM_ORIGIN}/download/file/HAS_LiensPageCT_bdpm.txt`,
    dynamic: false,
    expectedColumns: 2,
    labelFr: 'Fichier des liens vers les avis CT de la HAS',
  },
  {
    id: 'generiques',
    filename: 'CIS_GENER_bdpm.txt',
    defaultUrl: `${BDPM_ORIGIN}/download/file/CIS_GENER_bdpm.txt`,
    dynamic: false,
    expectedColumns: 5,
    labelFr: 'Fichier des groupes génériques',
  },
  {
    id: 'cpd',
    filename: 'CIS_CPD_bdpm.txt',
    defaultUrl: `${BDPM_ORIGIN}/download/file/CIS_CPD_bdpm.txt`,
    dynamic: false,
    expectedColumns: 2,
    labelFr: 'Fichier des conditions de prescription et de délivrance',
  },
  {
    id: 'disponibilites',
    filename: 'CIS_CIP_Dispo_Spec.txt',
    defaultUrl: `${BDPM_ORIGIN}/download/file/CIS_CIP_Dispo_Spec.txt`,
    dynamic: false,
    expectedColumns: 8,
    labelFr: 'Fichier des ruptures de stocks et disponibilités',
  },
  {
    id: 'mitm',
    filename: 'CIS_MITM.txt',
    defaultUrl: `${BDPM_ORIGIN}/download/file/CIS_MITM.txt`,
    dynamic: false,
    expectedColumns: 7,
    labelFr: "Fichier des médicaments d'intérêt thérapeutique majeur",
  },
  {
    id: 'infos_importantes',
    filename: 'CIS_InfoImportantes.txt',
    defaultUrl: `${BDPM_ORIGIN}/download/CIS_InfoImportantes.txt`,
    dynamic: true,
    expectedColumns: 4,
    labelFr: 'Fichier des Informations importantes (génération en direct)',
  },
] as const;

export const BDPM_SOURCE_BY_ID: Readonly<Record<BdpmSourceId, BdpmSourceSpec>> =
  Object.fromEntries(BDPM_SOURCES.map((s) => [s.id, s])) as Record<BdpmSourceId, BdpmSourceSpec>;

export const GENERIQUE_TYPE_LABELS: Readonly<Record<string, string>> = {
  '0': 'princeps',
  '1': 'générique',
  '2': 'génériques par complémentarité posologique',
  '4': 'générique substituable',
};

export const DISPO_STATUS_LABELS: Readonly<Record<string, string>> = {
  '1': 'Rupture de stock',
  '2': "Tension d'approvisionnement",
  '3': 'Arrêt de commercialisation',
  '4': 'Remise à disposition',
};

export const ATTRIBUTION_INFO = {
  source: 'Base de Données Publique des Médicaments (BDPM)',
  url: `${BDPM_ORIGIN}/`,
  licence: 'Licence Ouverte Etalab v1.0 (octobre 2011)',
  licenceUrl: BDPM_LICENCE_URL,
  avertissement:
    "Service indépendant sans caution officielle de l'ANSM, de la HAS ou de l'Assurance Maladie. Ne vérifie pas une ordonnance. L'absence de signalement de rupture ne garantit aucun stock.",
} as const;
