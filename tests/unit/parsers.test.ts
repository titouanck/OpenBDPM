import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  parseCompositions,
  parseCpd,
  parseDisponibilites,
  parseInfosImportantes,
  parsePresentations,
  parseSpecialites,
} from '../../src/shared/bdpm-parsers.js';
import {
  areDosagesCompatible,
  equivalentQuantityTokens,
  isConcentrationMismatch,
  parseDosageExpression,
} from '../../src/shared/dosage.js';
import { sha256Hex } from '../../src/shared/hash.js';
import {
  decodeBdpmBytes,
  normalizeText,
  parseBdpmPrice,
  parseCompactDate,
  parseFlexibleDate,
  parseFrDate,
} from '../../src/shared/normalize.js';
import { sanitizeInfoImportanteHtml } from '../../src/shared/sanitize.js';
import { isAllowedBdpmUrl, parseDownloadPageHtml } from '../../src/sync/discovery.js';

const enc = new TextEncoder();

describe('sha256Hex portable', () => {
  it('matches node:crypto sha256 exactly', () => {
    for (const s of ['', 'openbdpm', 'paracétamol 1000 mg', 'a'.repeat(128)]) {
      const expected = createHash('sha256').update(s).digest('hex');
      expect(sha256Hex(s)).toBe(expected);
    }
  });
});

describe('normalization, dates, and exact decimals', () => {
  it('normalizes accents and punctuation for indexing only', () => {
    expect(normalizeText('Paracétamol, comprimé (1 000 mg)')).toBe('paracetamol comprime 1 000 mg');
  });

  it('parses French, compact, and ISO dates', () => {
    expect(parseFrDate('12/03/1998')).toBe('1998-03-12');
    expect(parseFrDate('32/03/1998')).toBeNull();
    expect(parseCompactDate('20261104')).toBe('2026-11-04');
    expect(parseFlexibleDate('2019-04-18')).toBe('2019-04-18');
    expect(parseFlexibleDate('18/04/2019')).toBe('2019-04-18');
  });

  it('parses BDPM prices including comma thousand separators without floats', () => {
    expect(parseBdpmPrice('24,34')).toBe('24.34');
    expect(parseBdpmPrice('1,466,29')).toBe('1466.29');
    expect(parseBdpmPrice('12,345,67')).toBe('12345.67');
    expect(parseBdpmPrice('0,5')).toBe('0.50');
    expect(parseBdpmPrice('')).toBeNull();
  });

  it('detects Windows-1252 fallback accurately', () => {
    // 'é' in CP1252 is 0xE9 (invalid standalone UTF-8)
    const cp1252Bytes = new Uint8Array([0x63, 0x6f, 0x6d, 0x70, 0x72, 0x69, 0x6d, 0xe9]);
    const decoded = decodeBdpmBytes(cp1252Bytes);
    expect(decoded.encoding).toBe('windows-1252');
    expect(decoded.text).toBe('comprimé');
  });
});

describe('dosage and unit safety', () => {
  it('treats 1 g and 1000 mg as compatible discrete quantities', () => {
    const g = parseDosageExpression('paracetamol 1 g');
    const mg = parseDosageExpression('DOLIPRANE 1000 mg, comprimé');
    expect(g && mg).toBeTruthy();
    expect(areDosagesCompatible(g!, mg!)).toBe(true);
    expect(equivalentQuantityTokens(g!)).toContain('1000 mg');
  });

  it('never confuses concentration with discrete quantity', () => {
    const q = parseDosageExpression('1 g');
    expect(q).toBeTruthy();
    expect(isConcentrationMismatch(q!, 'Solution injectable 1 g / 100 ml')).toBe(true);
    expect(isConcentrationMismatch(q!, 'Pommade 5 %')).toBe(true);
    expect(isConcentrationMismatch(q!, 'DOLIPRANE 1000 mg, comprimé')).toBe(false);
  });
});

describe('HTML sanitization for CIS_InfoImportantes', () => {
  it('strips active HTML and keeps only safe http(s) links', () => {
    const raw = `<script>alert(1)</script><a href="https://www.ansm.sante.fr/info" onclick="evil()">Info s&eacute;curit&eacute;</a> <a href="javascript:alert(2)">Bad</a><iframe src="https://evil.example"></iframe>`;
    const res = sanitizeInfoImportanteHtml(raw);
    expect(res.texteBrut).toBe('Info sécurité Bad');
    expect(res.texteBrut).not.toContain('script');
    expect(res.texteBrut).not.toContain('alert');
    expect(res.liens).toEqual([{ texte: 'Info sécurité', url: 'https://www.ansm.sante.fr/info' }]);
  });
});

describe('BDPM parsers', () => {
  it('parses specialites, presentations, compositions (SA/FT), cpd empty lines, dispo without CIP, infos', () => {
    const spec = parseSpecialites(
      enc.encode('60234100\tDOLIPRANE 1000 mg, comprimé\tcomprimé\torale\tAutorisation active\tProcédure nationale\tCommercialisée\t01/01/2000\t\t\t SANOFI\tNon\r\n')
    );
    expect(spec.parsedRows).toBe(1);
    expect(spec.rows[0]?.titulaires).toEqual(['SANOFI']);
    expect(spec.rows[0]?.surveillanceRenforcee).toBe(false);

    const pres = parsePresentations(
      enc.encode('60234100\t4949729\tplaquette de 8\tPrésentation active\tDéclaration de commercialisation\t16/03/2011\t3400949497294\toui\t65 %\t1,466,29\t1,467,31\t1,02\t\n')
    );
    expect(pres.parsedRows).toBe(1);
    expect(pres.rows[0]?.tauxRemboursement).toEqual(['65%']);
    expect(pres.rows[0]?.prixMedicamentEuro).toBe('1466.29');
    expect(pres.rows[0]?.prixPublicEuro).toBe('1467.31');
    expect(pres.rows[0]?.honorairesDispensationEuro).toBe('1.02');

    const compo = parseCompositions(
      enc.encode('60234100\tcomprimé\t02202\tPARACETAMOL\t1000 mg\tun comprimé\tFT\t1\n')
    );
    expect(compo.rows[0]?.nature).toBe('FT');

    const cpd = parseCpd(enc.encode('60234100\tliste I\n\n\n60234100\tprescription hospitalière\n'));
    expect(cpd.emptyLines).toBe(2);
    expect(cpd.parsedRows).toBe(2);

    const dispo = parseDisponibilites(
      enc.encode(
        '60234100\t\t1\tRupture de stock\t22/12/2026\t22/12/2026\t\thttps://ansm.sante.fr/r\n' +
        '60234100\t\t1\tRupture de stock\t22/12/2026\t22/12/2026\t\thttps://ansm.sante.fr/r\n'
      )
    );
    expect(dispo.duplicateLines).toBe(1);
    expect(dispo.rows[0]?.cip13).toBeNull();
    expect(dispo.rows[0]?.portee).toBe('cis');

    const infos = parseInfosImportantes(
      enc.encode(`60234100\t2026-01-10\t2027-01-10\t<a href='https://www.ansm.sante.fr/x'>Alerte s&eacute;curit&eacute;</a>\n`)
    );
    expect(infos.rows[0]?.dateDebut).toBe('2026-01-10');
    expect(infos.rows[0]?.liens[0]?.url).toBe('https://www.ansm.sante.fr/x');
  });
});

describe('discovery guards', () => {
  it('allows only https BDPM origin and detects unknown/missing resources', () => {
    expect(isAllowedBdpmUrl('https://base-donnees-publique.medicaments.gouv.fr/download/file/CIS_bdpm.txt')).toBe(true);
    expect(isAllowedBdpmUrl('http://base-donnees-publique.medicaments.gouv.fr/download/file/CIS_bdpm.txt')).toBe(false);
    expect(isAllowedBdpmUrl('https://evil.example/download/file/CIS_bdpm.txt')).toBe(false);

    const html = `
      <p>Dernière mise à jour le 30/11/2026</p>
      <a href="/download/file/CIS_bdpm.txt">Fichier des spécialités (Date de mise à jour : 30/11/2026, 3100 Ko)</a>
      <a href="/download/file/NOUVEAU_FICHIER.txt">Nouveau (10 Ko)</a>
    `;
    const disc = parseDownloadPageHtml(html, '2026-12-28T00:00:00.000Z');
    expect(disc.pageDate).toBe('2026-11-30');
    expect(disc.known.map((k) => k.sourceId)).toEqual(['specialites']);
    expect(disc.unknownResources.map((u) => u.filename)).toEqual(['NOUVEAU_FICHIER.txt']);
    expect(disc.missingSources.length).toBe(10);
  });
});
