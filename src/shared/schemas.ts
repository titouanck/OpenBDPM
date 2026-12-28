import { z } from 'zod';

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
  search: z.string().trim().min(1).max(120).optional(),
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
  substance: z.string().trim().min(1).max(120).optional(),
  forme: z.string().trim().min(1).max(120).optional(),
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
});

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
      (v) => /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d+)?Z)?$/.test(v) || /^\d+$/.test(v),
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
  atc: z.string().trim().min(1).max(10).optional(),
  cis: z.string().trim().regex(/^\d{6,10}$/).optional(),
});

export const substancesQuerySchema = paginationQuerySchema.extend({
  search: z.string().trim().min(1).max(120).optional(),
});

export const generiquesQuerySchema = paginationQuerySchema.extend({
  search: z.string().trim().min(1).max(120).optional(),
});

// Schémas de sortie pour documentation et vérification de contrat.
export const apiErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.unknown().optional(),
  }),
  meta: z.record(z.unknown()),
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
    datesOfficielles: z.record(z.string().nullable()),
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
    datesOfficielles: z.record(z.string().nullable()),
    volumetrie: z.record(z.number().int()).nullable(),
  }),
  meta: apiMetaSchema,
});
