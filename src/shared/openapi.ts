import { API_VERSION, ATTRIBUTION_INFO, BDPM_DOWNLOAD_PAGE_URL } from './constants.js';
import {
  ALLOWED_MEDICAMENT_FIELDS,
  ALLOWED_MEDICAMENT_INCLUDES,
  ALLOWED_MEDICAMENT_SORTS,
} from './schemas.js';

function standardErrorResponses() {
  return {
    '400': {
      description: 'Paramètre invalide ou hors bornes.',
      content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } },
    },
    '429': {
      description: 'Trop de requêtes. Respectez l’en-tête Retry-After.',
      headers: {
        'Retry-After': { schema: { type: 'integer' }, description: 'Délai d’attente en secondes' },
      },
      content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } },
    },
    '500': {
      description: 'Erreur interne. Réessayez dans quelques instants.',
      content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } },
    },
    '503': {
      description: 'Aucune révision valide publiée pour le moment, ou mode protection temporaire actif sur les recherches dynamiques.',
      content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } },
    },
  };
}

function paginationParameters() {
  return [
    {
      name: 'page',
      in: 'query',
      schema: { type: 'integer', minimum: 1, maximum: 500, default: 1 },
      description: 'Numéro de page (commence à 1, max 500).',
    },
    {
      name: 'limit',
      in: 'query',
      schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
      description: 'Nombre de résultats par page (max 100).',
    },
  ];
}

export function buildOpenApiSpec(serverUrl: string): Record<string, unknown> {
  return {
    openapi: '3.1.0',
    info: {
      title: 'OpenBDPM — API publique des médicaments (France)',
      version: API_VERSION,
      summary: 'API REST gratuite, sans compte ni clé, basée sur la Base de Données Publique des Médicaments (BDPM).',
      description: [
        'OpenBDPM expose les 11 fichiers officiels de la Base de Données Publique des Médicaments (BDPM) sous forme d’API REST lisible et rapide.',
        '',
        `**Source unique** : [${ATTRIBUTION_INFO.source}](${BDPM_DOWNLOAD_PAGE_URL}) — ${ATTRIBUTION_INFO.licence}.`,
        '',
        `**Avertissement** : ${ATTRIBUTION_INFO.avertissement}`,
        '',
        '**Distinction des licences** : le code source OpenBDPM est sous licence MIT ; les données pharmaceutiques restent sous Licence Ouverte Etalab v1.0.',
      ].join('\n'),
      license: {
        name: 'MIT (code) / Licence Ouverte Etalab v1.0 (données)',
        url: ATTRIBUTION_INFO.licenceUrl,
      },
    },
    servers: [{ url: serverUrl, description: 'Serveur OpenBDPM' }],
    tags: [
      { name: 'Médicaments', description: 'Recherche, filtrage combiné, fiche complète et historique.' },
      { name: 'Présentations', description: 'Boîtes, codes CIP7/CIP13, prix exacts en euros et remboursement.' },
      { name: 'Substances & Génériques', description: 'Substances actives, fractions thérapeutiques et groupes génériques.' },
      { name: 'HAS & Sécurité', description: 'Avis SMR/ASMR, liens CT, disponibilités/ruptures, informations importantes et MITM.' },
      { name: 'Exploitation & Exports', description: 'État du service, sources, changements et exports JSON/CSV/SQLite.' },
    ],
    paths: {
      '/v1/medicaments': {
        get: {
          tags: ['Médicaments'],
          summary: 'Rechercher ou lister des médicaments',
          description:
            'Recherche par nom, substance, CIS, CIP7 ou CIP13 (tolérance aux fautes légères sur texte, jamais sur identifiant). Maximum 12 termes pour `search` et `substance` réunis. Les filtres `remboursement` et `commercialisation` doivent être satisfaits par la **même présentation**. `1 g` et `1000 mg` ne sont rapprochés que lorsque dimension et référence sont compatibles (jamais concentration vs quantité).',
          parameters: [
            { name: 'search', in: 'query', schema: { type: 'string', minLength: 2, maxLength: 120 }, description: 'Texte (min. 2 caractères alphanumériques) ou code exact (ex. `doliprane`, `paracetamol 1 g`, `60234100`).', example: 'doliprane' },
            { name: 'cis', in: 'query', schema: { type: 'string' }, description: 'Liste de codes CIS séparés par des virgules (max 50).' },
            { name: 'substance', in: 'query', schema: { type: 'string', minLength: 2, maxLength: 120 }, description: 'Filtre sur la substance active ou fraction thérapeutique (min. 2 caractères alphanumériques).', example: 'paracetamol' },
            { name: 'forme', in: 'query', schema: { type: 'string' }, description: 'Filtre sur la forme pharmaceutique (ex. `comprime`).' },
            { name: 'voie', in: 'query', schema: { type: 'string' }, description: "Filtre sur la voie d'administration (ex. `orale`).", example: 'orale' },
            { name: 'remboursement', in: 'query', schema: { type: 'boolean' }, description: 'Au moins une présentation remboursée (combinée avec `commercialisation` sur la même présentation).' },
            { name: 'commercialisation', in: 'query', schema: { type: 'boolean' }, description: 'Au moins une présentation en déclaration de commercialisation.' },
            { name: 'generique', in: 'query', schema: { type: 'boolean' }, description: 'Appartient à un groupe générique.' },
            { name: 'rupture', in: 'query', schema: { type: 'boolean' }, description: 'Signalement actif de rupture de stock (code statut 1). Faux ne garantit aucun stock.' },
            { name: 'mitm', in: 'query', schema: { type: 'boolean' }, description: 'Médicament d’intérêt thérapeutique majeur.' },
            { name: 'fields', in: 'query', schema: { type: 'string' }, description: `Liste blanche de champs séparés par virgules : ${ALLOWED_MEDICAMENT_FIELDS.join(', ')}.` },
            { name: 'include', in: 'query', schema: { type: 'string' }, description: `Relations à inclure : ${ALLOWED_MEDICAMENT_INCLUDES.join(', ')}.` },
            { name: 'sort', in: 'query', schema: { type: 'string', enum: [...ALLOWED_MEDICAMENT_SORTS] }, description: 'Tri stable (tie-breaker `cis ASC`).' },
            ...paginationParameters(),
          ],
          responses: {
            '200': {
              description: 'Liste compacte (éventuellement vide `[]`) avec pagination et attribution.',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      data: { type: 'array', items: { $ref: '#/components/schemas/MedicamentSummary' } },
                      meta: { $ref: '#/components/schemas/ApiMeta' },
                    },
                  },
                },
              },
            },
            ...standardErrorResponses(),
          },
        },
      },
      '/v1/medicaments/{cis}': {
        get: {
          tags: ['Médicaments'],
          summary: 'Fiche complète d’un médicament par CIS',
          description: 'Retourne la fiche complète d’un médicament (spécialité, compositions SA/FT, présentations, avis HAS SMR/ASMR/CT, groupe générique, disponibilités, informations importantes assainies, MITM).',
          parameters: [
            { name: 'cis', in: 'path', required: true, schema: { type: 'string', pattern: '^\\d{6,10}$' }, example: '60234100' },
          ],
          responses: {
            '200': { description: 'Fiche complète du médicament.' },
            '404': { description: 'Médicament introuvable.' },
            ...standardErrorResponses(),
          },
        },
      },
      '/v1/medicaments/{cis}/historique': {
        get: {
          tags: ['Médicaments'],
          summary: 'Historique observé pour un médicament',
          description: 'Démarre à la première observation dans OpenBDPM et distingue `dateOfficielle` et `dateDetection`.',
          parameters: [
            { name: 'cis', in: 'path', required: true, schema: { type: 'string', pattern: '^\\d{6,10}$' }, example: '60234100' },
            ...paginationParameters(),
          ],
          responses: {
            '200': { description: 'Événements d’historique pour ce CIS.' },
            ...standardErrorResponses(),
          },
        },
      },
      '/v1/presentations': {
        get: {
          tags: ['Présentations'],
          summary: 'Lister les présentations (CIP7/CIP13)',
          parameters: paginationParameters(),
          responses: { '200': { description: 'Liste paginée des présentations.' }, ...standardErrorResponses() },
        },
      },
      '/v1/presentations/{cip}': {
        get: {
          tags: ['Présentations'],
          summary: 'Détail d’une présentation par CIP7 ou CIP13',
          description: 'Les prix (`prixMedicamentEuro`, `prixPublicEuro`, `honorairesDispensationEuro`) sont des chaînes décimales exactes en euros.',
          parameters: [
            { name: 'cip', in: 'path', required: true, schema: { type: 'string', pattern: '^(\\d{7}|\\d{13})$' }, example: '3400949497294' },
          ],
          responses: {
            '200': { description: 'Présentation trouvée.' },
            '404': { description: 'Présentation introuvable.' },
            ...standardErrorResponses(),
          },
        },
      },
      '/v1/substances': {
        get: {
          tags: ['Substances & Génériques'],
          summary: 'Lister ou rechercher les substances',
          parameters: [
            { name: 'search', in: 'query', schema: { type: 'string' }, description: 'Filtre textuel insensible aux accents.' },
            ...paginationParameters(),
          ],
          responses: { '200': { description: 'Liste des substances actives et fractions thérapeutiques.' }, ...standardErrorResponses() },
        },
      },
      '/v1/generiques': {
        get: {
          tags: ['Substances & Génériques'],
          summary: 'Lister les groupes génériques',
          parameters: [
            { name: 'search', in: 'query', schema: { type: 'string' } },
            ...paginationParameters(),
          ],
          responses: { '200': { description: 'Groupes génériques paginés.' }, ...standardErrorResponses() },
        },
      },
      '/v1/generiques/{groupeId}': {
        get: {
          tags: ['Substances & Génériques'],
          summary: 'Détail d’un groupe générique',
          parameters: [{ name: 'groupeId', in: 'path', required: true, schema: { type: 'string' }, example: '1' }],
          responses: { '200': { description: 'Membres triés du groupe générique.' }, '404': { description: 'Groupe introuvable.' }, ...standardErrorResponses() },
        },
      },
      '/v1/avis-has': {
        get: {
          tags: ['HAS & Sécurité'],
          summary: 'Consulter les avis SMR/ASMR et liens CT HAS',
          parameters: [
            { name: 'cis', in: 'query', schema: { type: 'string' } },
            { name: 'dossier', in: 'query', schema: { type: 'string' }, description: 'Code dossier HAS (ex. `CT-22050`).' },
            { name: 'smr', in: 'query', schema: { type: 'string' }, description: 'Valeur exacte du niveau SMR (ex. Important).' },
            { name: 'asmr', in: 'query', schema: { type: 'string' }, description: 'Valeur exacte du niveau ASMR (ex. IV).' },
            ...paginationParameters(),
          ],
          responses: { '200': { description: 'Dossiers HAS avec toutes les évaluations multiples.' }, ...standardErrorResponses() },
        },
      },
      '/v1/disponibilites': {
        get: {
          tags: ['HAS & Sécurité'],
          summary: 'Signalements ANSM de disponibilité',
          description: 'Distingue `1` rupture, `2` tension, `3` arrêt de commercialisation, `4` remise à disposition. Un `cip13: null` signifie `portee: "cis"` (toutes les présentations commercialisées).',
          parameters: [
            { name: 'statut', in: 'query', schema: { type: 'string', enum: ['1', '2', '3', '4'] } },
            { name: 'cis', in: 'query', schema: { type: 'string' } },
            ...paginationParameters(),
          ],
          responses: { '200': { description: 'Liste des signalements.' }, ...standardErrorResponses() },
        },
      },
      '/v1/ruptures': {
        get: {
          tags: ['HAS & Sécurité'],
          summary: 'Ruptures de stock uniquement (statut 1)',
          parameters: paginationParameters(),
          responses: { '200': { description: 'Signalements de rupture de stock.' }, ...standardErrorResponses() },
        },
      },
      '/v1/informations-importantes': {
        get: {
          tags: ['HAS & Sécurité'],
          summary: 'Informations importantes de sécurité (assainies)',
          description: 'HTML actif neutralisé ; seuls les liens `http(s)` vérifiés sont retournés.',
          parameters: [
            { name: 'cis', in: 'query', schema: { type: 'string' } },
            { name: 'actives', in: 'query', schema: { type: 'boolean' }, description: 'Ne garder que les alertes dont la date de fin est future ou absente.' },
            ...paginationParameters(),
          ],
          responses: { '200': { description: 'Liste des informations importantes.' }, ...standardErrorResponses() },
        },
      },
      '/v1/mitm': {
        get: {
          tags: ['HAS & Sécurité'],
          summary: 'Médicaments d’intérêt thérapeutique majeur (MITM)',
          parameters: [
            { name: 'atc', in: 'query', schema: { type: 'string' }, description: 'Préfixe ou code ATC exact.' },
            { name: 'cis', in: 'query', schema: { type: 'string' } },
            ...paginationParameters(),
          ],
          responses: { '200': { description: 'Liste MITM (codeAtc uniquement si fourni).' }, ...standardErrorResponses() },
        },
      },
      '/v1/status': {
        get: {
          tags: ['Exploitation & Exports'],
          summary: 'État du service et fraîcheur (jamais mis en cache)',
          description: 'Expose séparément dernière tentative, dernier contrôle réussi, dernier changement publié et retard calculé en temps réel. Passe en `degrade` après deux cycles horaires manqués (> 130 min).',
          responses: { '200': { description: 'État opérationnel courant.' } },
        },
      },
      '/v1/sources': {
        get: {
          tags: ['Exploitation & Exports'],
          summary: 'Métadonnées des 11 fichiers sources BDPM',
          responses: { '200': { description: 'Dates officielles, empreintes SHA-256 et compteurs par fichier.' } },
        },
      },
      '/v1/qualite': {
        get: {
          tags: ['Exploitation & Exports'],
          summary: 'Rapport de qualité et d’intégrité des données BDPM',
          description: 'Expose le bilan de validation de la révision active (lignes lues, publiées, vides, doublons dédupliqués, lignes rejetées par fichier) ainsi que les anomalies connues et documentées de la source officielle (CIS orphelins, dossiers HAS sans évaluation, etc.). Mis en cache par révision.',
          responses: {
            '200': { description: 'Rapport de qualité structuré de la révision active.' },
            ...standardErrorResponses(),
          },
        },
      },
      '/v1/changements': {
        get: {
          tags: ['Exploitation & Exports'],
          summary: 'Journal des changements détectés',
          parameters: [
            { name: 'since', in: 'query', schema: { type: 'string' }, description: 'Date ISO (`YYYY-MM-DD`), horodatage UTC ou numéro de révision.' },
            ...paginationParameters(),
          ],
          responses: { '200': { description: 'Changements publiés depuis le repère demandé.' }, ...standardErrorResponses() },
        },
      },
      '/v1/export': {
        get: {
          tags: ['Exploitation & Exports'],
          summary: 'Télécharger l’export complet en flux depuis R2',
          parameters: [
            { name: 'format', in: 'query', required: true, schema: { type: 'string', enum: ['json', 'csv', 'sqlite'] }, description: '`csv` renvoie une archive `.zip` contenant 11 CSV relationnels.' },
          ],
          responses: {
            '200': { description: 'Fichier d’export servi en flux binaire.' },
            '404': { description: 'Export indisponible pour la version active.' },
            ...standardErrorResponses(),
          },
        },
      },
      '/openapi.json': {
        get: {
          tags: ['Exploitation & Exports'],
          summary: 'Spécification OpenAPI 3.1.0',
          responses: { '200': { description: 'Document OpenAPI 3.1 JSON.' } },
        },
      },
    },
    components: {
      schemas: {
        ApiError: {
          type: 'object',
          required: ['error', 'meta'],
          properties: {
            error: {
              type: 'object',
              required: ['code', 'message'],
              properties: {
                code: { type: 'string' },
                message: { type: 'string' },
                details: {},
              },
            },
            meta: { type: 'object' },
          },
        },
        ApiMeta: {
          type: 'object',
          properties: {
            version: { type: ['integer', 'null'] },
            apiVersion: { type: 'string' },
            pagination: {
              type: 'object',
              properties: {
                page: { type: 'integer' },
                limit: { type: 'integer' },
                total: { type: 'integer' },
                totalPages: { type: 'integer' },
              },
            },
            dates: {
              type: 'object',
              properties: {
                dernierControleReussi: { type: ['string', 'null'] },
                dernierChangementPublie: { type: ['string', 'null'] },
                datesOfficielles: { type: 'object', additionalProperties: { type: ['string', 'null'] } },
              },
            },
            attribution: {
              type: 'object',
              properties: {
                source: { type: 'string' },
                url: { type: 'string' },
                licence: { type: 'string' },
                licenceUrl: { type: 'string' },
                avertissement: { type: 'string' },
              },
            },
          },
        },
        MedicamentSummary: {
          type: 'object',
          properties: {
            cis: { type: 'string', example: '60234100' },
            denomination: { type: 'string', example: 'DOLIPRANE 1000 mg, comprimé' },
            formePharmaceutique: { type: 'string', example: 'comprimé' },
            voiesAdministration: { type: 'array', items: { type: 'string' } },
            etatCommercialisation: { type: 'string' },
            statutAmm: { type: 'string' },
            surveillanceRenforcee: { type: 'boolean' },
            estGenerique: { type: 'boolean' },
            estMitm: { type: 'boolean' },
            codeAtc: { type: ['string', 'null'] },
            ruptureEnCours: { type: 'boolean' },
            tensionEnCours: { type: 'boolean' },
            substancesActives: { type: 'array', items: { type: 'string' } },
            nbPresentations: { type: 'integer' },
          },
        },
      },
    },
  };
}
