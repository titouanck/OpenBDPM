import { z } from 'zod';
import { isValidIsoDate, normalizeText, tokenize } from './normalize.js';

const filterText = z.string().trim().min(1).max(120)
  .refine(value => normalizeText(value).length > 0, 'Saisissez au moins une lettre ou un chiffre.');

const min2FilterText = z.string().trim().min(1).max(120)
  .refine(
    value => normalizeText(value).replace(/\s+/g, '').length >= 2,
    'Saisissez au moins 2 caractères alphanumériques.'
  );

export const ALLOWED_MEDICAMENT_FIELDS = [
  'cis',
  'denomination',
  'formePharmaceutique',
  'voiesAdministration',
  'etatCommercialisation',
  'statutAmm',
  'surveillanceRenforcee',
  'estGenerique',
  'estMitm',
  'codeAtc',
  'ruptureEnCours',
  'tensionEnCours',
  'substancesActives',
  'nbPresentations',
] as const;

export const ALLOWED_MEDICAMENT_INCLUDES = [
  'presentations',
  'avisHas',
  'disponibilites',
  'informationsImportantes',
  'generiques',
] as const;

export const ALLOWED_MEDICAMENT_SORTS = [
  'pertinence',
  'denomination',
  '-denomination',
  'cis',
  '-cis',
] as const;

const booleanParamSchema = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1');

export const paginationQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(500).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const medicamentsQuerySchema = paginationQuerySchema.extend({
  search: min2FilterText.optional(),
  cis: z
    .string()
    .trim()
    .min(1)
    .max(600)
    .refine(
      (val) => val.split(',').every((item) => /^\d{4,12}$/.test(item.trim())),
      'Liste CIS invalide (codes numériques séparés par des virgules)'
    )
    .refine((val) => val.split(',').length <= 50, 'Maximum 50 codes CIS par requête')
    .optional(),
  substance: min2FilterText.optional(),
  forme: filterText.optional(),
  voie: z.string().trim().min(1).max(80).optional(),
  remboursement: booleanParamSchema.optional(),
  commercialisation: booleanParamSchema.optional(),
  generique: booleanParamSchema.optional(),
  rupture: booleanParamSchema.optional(),
  mitm: booleanParamSchema.optional(),
  fields: z
    .string()
    .trim()
    .optional()
    .refine((val) => {
      if (!val) return true;
      return val
        .split(',')
        .map((f) => f.trim())
        .every((f) => (ALLOWED_MEDICAMENT_FIELDS as readonly string[]).includes(f));
    }, `Champs autorisés : ${ALLOWED_MEDICAMENT_FIELDS.join(', ')}`),
  include: z
    .string()
    .trim()
    .optional()
    .refine((val) => {
      if (!val) return true;
      return val
        .split(',')
        .map((f) => f.trim())
        .every((f) => (ALLOWED_MEDICAMENT_INCLUDES as readonly string[]).includes(f));
    }, `Inclusions autorisées : ${ALLOWED_MEDICAMENT_INCLUDES.join(', ')}`),
  sort: z.enum(ALLOWED_MEDICAMENT_SORTS).optional(),
}).refine(
  // Garder de la marge pour les filtres cumulés et les variantes de dosage sur D1.
  ({ search, substance }) => tokenize(search ?? '').length + tokenize(substance ?? '').length <= 12,
  'Maximum 12 termes pour la recherche et la substance réunies.'
);

export const cisParamSchema = z
  .string()
  .trim()
  .regex(/^\d{6,10}$/, 'Le code CIS doit être une chaîne numérique (ex. 60234100)');

export const cipParamSchema = z
  .string()
  .trim()
  .regex(/^(\d{7}|\d{13})$/, 'Le code CIP doit comporter exactement 7 ou 13 chiffres');

export const groupeIdParamSchema = z
  .string()
  .trim()
  .regex(/^\d{1,10}$/, 'Identifiant de groupe générique invalide');

export const changementsQuerySchema = paginationQuerySchema.extend({
  since: z
    .string()
    .trim()
    .refine(
      (v) => {
        if (/^\d+$/.test(v)) return Number.isSafeInteger(Number(v));
        return isValidIsoDate(v.slice(0, 10)) &&
          (v.length === 10 || /^T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d+)?Z$/.test(v.slice(10)));
      },
      'Paramètre since invalide (date ISO YYYY-MM-DD, horodatage UTC ou numéro de révision)'
    )
    .optional(),
});

export const exportQuerySchema = z.object({
  format: z.enum(['json', 'csv', 'sqlite']),
});

export const disponibilitesQuerySchema = paginationQuerySchema.extend({
  statut: z.enum(['1', '2', '3', '4']).optional(),
  cis: z.string().trim().regex(/^\d{6,10}$/).optional(),
});

export const avisHasQuerySchema = paginationQuerySchema.extend({
  cis: z.string().trim().regex(/^\d{6,10}$/).optional(),
  dossier: z.string().trim().min(2).max(40).optional(),
  smr: z.string().trim().min(1).max(60).optional(),
  asmr: z.string().trim().min(1).max(60).optional(),
});

export const infosImportantesQuerySchema = paginationQuerySchema.extend({
  cis: z.string().trim().regex(/^\d{6,10}$/).optional(),
  actives: booleanParamSchema.optional(),
});

export const mitmQuerySchema = paginationQuerySchema.extend({
  atc: z.string().trim().regex(/^[A-Za-z0-9]{1,10}$/).optional(),
  cis: z.string().trim().regex(/^\d{6,10}$/).optional(),
});

export const substancesQuerySchema = paginationQuerySchema.extend({
  search: filterText.optional(),
});

export const generiquesQuerySchema = paginationQuerySchema.extend({
  search: filterText.optional(),
});

// Schémas de sortie pour documentation et vérification de contrat.
export const apiErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.unknown().optional(),
  }),
  meta: z.record(z.string(), z.unknown()),
});

export const apiMetaSchema = z.object({
  version: z.number().int().nullable(),
  apiVersion: z.string(),
  pagination: z
    .object({
      page: z.number().int(),
      limit: z.number().int(),
      total: z.number().int(),
      totalPages: z.number().int(),
    })
    .optional(),
  dates: z.object({
    dernierControleReussi: z.string().nullable(),
    dernierChangementPublie: z.string().nullable(),
    datesOfficielles: z.record(z.string(), z.string().nullable()),
  }),
  attribution: z.object({
    source: z.string(),
    url: z.string(),
    licence: z.string(),
    licenceUrl: z.string(),
    avertissement: z.string(),
  }),
});

export const medicamentSummarySchema = z.object({
  cis: z.string(),
  denomination: z.string(),
  formePharmaceutique: z.string(),
  voiesAdministration: z.array(z.string()),
  etatCommercialisation: z.string(),
  statutAmm: z.string(),
  surveillanceRenforcee: z.boolean(),
  estGenerique: z.boolean(),
  estMitm: z.boolean(),
  codeAtc: z.string().nullable(),
  ruptureEnCours: z.boolean(),
  tensionEnCours: z.boolean(),
  substancesActives: z.array(z.string()),
  nbPresentations: z.number().int(),
});

export const statusResponseSchema = z.object({
  data: z.object({
    etat: z.enum(['ok', 'degrade', 'indisponible']),
    versionActive: z.number().int().nullable(),
    versionPrecedente: z.number().int().nullable(),
    derniereTentative: z.string().nullable(),
    statutDerniereTentative: z.string().nullable(),
    dernierControleReussi: z.string().nullable(),
    dernierChangementPublie: z.string().nullable(),
    retardSecondes: z.number().int().nullable(),
    cyclesManquesEstimes: z.number().int().nullable(),
    message: z.string(),
    protectionActive: z.boolean().optional(),
    datesOfficielles: z.record(z.string(), z.string().nullable()),
    volumetrie: z.record(z.string(), z.number().int()).nullable(),
  }),
  meta: apiMetaSchema,
});

export const qualiteResponseSchema = z.object({
  data: z.object({
    version: z.number().int().nullable(),
    parserVersion: z.string().nullable(),
    statutValidation: z.enum(['ok', 'avertissement']),
    resume: z.object({
      nbFichiersSources: z.number().int(),
      lignesLues: z.number().int(),
      lignesPubliees: z.number().int(),
      lignesVides: z.number().int(),
      doublonsDedupliques: z.number().int(),
      lignesRejetees: z.number().int(),
      anomaliesDocumentees: z.number().int(),
      avertissements: z.number().int(),
    }),
    fichiers: z.array(
      z.object({
        sourceId: z.string(),
        fichier: z.string(),
        encodage: z.string(),
        dateOfficielle: z.string().nullable(),
        lignesLues: z.number().int(),
        lignesPubliees: z.number().int(),
        lignesVides: z.number().int(),
        doublonsDedupliques: z.number().int(),
        lignesRejetees: z.number().int(),
      })
    ),
    anomalies: z.array(
      z.object({
        severite: z.enum(['documented', 'warning', 'blocking']),
        sourceId: z.string(),
        code: z.string(),
        compteur: z.number().int().nullable(),
        message: z.string(),
      })
    ),
    volumetrie: z.record(z.string(), z.number().int()).nullable(),
    fiabiliteSynchro30j: z
      .object({
        fenetreJours: z.number().int(),
        cyclesReussis: z.number().int(),
        cyclesEchoues: z.number().int(),
        cyclesEnPause: z.number().int(),
        tauxReussitePct: z.number().nullable(),
      })
      .optional(),
    disponibilite30j: z
      .object({
        fenetreJours: z.number().int(),
        controlesTotal: z.number().int(),
        controlesReussis: z.number().int(),
        disponibilitePct: z.number().nullable(),
        latenceMoyenneMs: z.number().int().nullable(),
        dernierControle: z.string().nullable(),
      })
      .optional(),
  }),
  meta: apiMetaSchema,
});
