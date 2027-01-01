import type { BdpmSourceId } from './constants.js';

export type EncodingDetected = 'utf-8' | 'windows-1252';

export interface ParseWarning {
  readonly code: string;
  readonly line?: number;
  readonly message: string;
}

export interface ParseReport<T> {
  readonly sourceId: BdpmSourceId;
  readonly encoding: EncodingDetected;
  readonly readLines: number;
  readonly emptyLines: number;
  readonly duplicateLines: number;
  readonly rejectedLines: number;
  readonly parsedRows: number;
  readonly warnings: ParseWarning[];
  readonly rows: T[];
}

export interface SpecialiteRow {
  readonly cis: string;
  readonly denomination: string;
  readonly formePharmaceutique: string;
  readonly voiesAdministration: string[];
  readonly statutAmm: string;
  readonly typeProcedureAmm: string;
  readonly etatCommercialisation: string;
  readonly dateAmm: string | null;
  readonly statutBdm: string | null;
  readonly numeroAutorisationEuropeenne: string | null;
  readonly titulaires: string[];
  readonly surveillanceRenforcee: boolean;
}

export interface PresentationRow {
  readonly cis: string;
  readonly cip7: string;
  readonly libelle: string;
  readonly statutAdministratif: string;
  readonly etatCommercialisation: string;
  readonly dateDeclarationCommercialisation: string | null;
  readonly cip13: string;
  readonly agrementCollectivites: string;
  readonly tauxRemboursementBrut: string | null;
  readonly tauxRemboursement: string[];
  readonly prixMedicamentEuro: string | null;
  readonly prixPublicEuro: string | null;
  readonly honorairesDispensationEuro: string | null;
  readonly indicationsRemboursement: string | null;
}

export interface CompositionRow {
  readonly cis: string;
  readonly elementPharmaceutique: string;
  readonly codeSubstance: string;
  readonly denominationSubstance: string;
  readonly dosage: string | null;
  readonly referenceDosage: string | null;
  readonly nature: 'SA' | 'FT' | 'ST';
  readonly numeroLiaison: string | null;
}

export interface HasEvaluationRow {
  readonly cis: string;
  readonly codeDossierHas: string;
  readonly motifEvaluation: string | null;
  readonly dateAvis: string | null;
  readonly valeur: string | null;
  readonly libelle: string | null;
}

export interface HasLinkRow {
  readonly codeDossierHas: string;
  readonly url: string;
}

export interface GeneriqueRow {
  readonly groupeId: string;
  readonly libelleGroupe: string;
  readonly cis: string;
  readonly typeCode: string;
  readonly typeLibelle: string;
  readonly ordreTri: string;
}

export interface CpdRow {
  readonly cis: string;
  readonly condition: string;
}

export interface DisponibiliteRow {
  readonly rowKey: string;
  readonly cis: string;
  readonly cip13: string | null;
  readonly portee: 'cis' | 'cip13';
  readonly codeStatut: string;
  readonly libelleStatut: string;
  readonly dateDebut: string | null;
  readonly dateMiseAJour: string | null;
  readonly dateRemiseDisposition: string | null;
  readonly urlAnsm: string | null;
}

export interface MitmRow {
  readonly cis: string;
  readonly codeAtc: string | null;
  readonly denomination: string;
  readonly titulaire: string | null;
  readonly exploitant: string | null;
  readonly datePublication: string | null;
  readonly urlBdpm: string | null;
}

export interface SafeLink {
  readonly texte: string;
  readonly url: string;
}

export interface InfoImportanteRow {
  readonly rowKey: string;
  readonly cis: string;
  readonly dateDebut: string | null;
  readonly dateFin: string | null;
  readonly texteBrut: string;
  readonly liens: SafeLink[];
}

export interface ParsedDataset {
  readonly specialites: ParseReport<SpecialiteRow>;
  readonly presentations: ParseReport<PresentationRow>;
  readonly compositions: ParseReport<CompositionRow>;
  readonly has_smr: ParseReport<HasEvaluationRow>;
  readonly has_asmr: ParseReport<HasEvaluationRow>;
  readonly has_liens: ParseReport<HasLinkRow>;
  readonly generiques: ParseReport<GeneriqueRow>;
  readonly cpd: ParseReport<CpdRow>;
  readonly disponibilites: ParseReport<DisponibiliteRow>;
  readonly mitm: ParseReport<MitmRow>;
  readonly infos_importantes: ParseReport<InfoImportanteRow>;
}

export interface SourceFileMetadata {
  readonly sourceId: BdpmSourceId;
  readonly filename: string;
  readonly remoteFilename: string | null;
  readonly url: string;
  readonly officialDate: string | null;
  readonly fetchedAt: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly r2Key: string;
  readonly encoding: EncodingDetected;
  readonly readLines: number;
  readonly emptyLines: number;
  readonly duplicateLines: number;
  readonly rejectedLines: number;
  readonly parsedRows: number;
  readonly parserVersion: string;
}

export interface ExportArtifact {
  readonly format: 'json' | 'csv' | 'sqlite';
  readonly r2Key: string;
  readonly filename: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly sha256: string;
}

export interface SubstanceCatalogItem {
  readonly codeSubstance: string;
  readonly denomination: string;
  readonly norm: string;
  readonly nature: string;
  readonly nbSpecialites: number;
}

export interface GeneriqueGroupCatalogItem {
  readonly groupeId: string;
  readonly libelleGroupe: string;
  readonly norm: string;
  readonly nbSpecialites: number;
}

export interface DisponibiliteCatalogItem {
  readonly cis: string;
  readonly cip13: string | null;
  readonly portee: 'cis' | 'cip13';
  readonly codeStatut: string;
  readonly libelleStatut: string;
  readonly dateDebut: string | null;
  readonly dateMiseAJour: string | null;
  readonly dateRemiseDisposition: string | null;
  readonly urlAnsm: string | null;
  readonly cisOrphelin: boolean;
}

export interface HasEvaluationEntry {
  readonly motifEvaluation: string | null;
  readonly dateAvis: string | null;
  readonly valeur: string | null;
  readonly libelle: string | null;
}

export interface MedicamentSummary {
  readonly cis: string;
  readonly denomination: string;
  readonly formePharmaceutique: string;
  readonly voiesAdministration: string[];
  readonly etatCommercialisation: string;
  readonly statutAmm: string;
  readonly surveillanceRenforcee: boolean;
  readonly estGenerique: boolean;
  readonly estMitm: boolean;
  readonly codeAtc: string | null;
  readonly ruptureEnCours: boolean;
  readonly tensionEnCours: boolean;
  readonly substancesActives: string[];
  readonly nbPresentations: number;
}

export interface MedicamentDetail extends MedicamentSummary {
  readonly typeProcedureAmm: string;
  readonly dateAmm: string | null;
  readonly statutBdm: string | null;
  readonly numeroAutorisationEuropeenne: string | null;
  readonly titulaires: string[];
  readonly compositions: Array<{
    readonly elementPharmaceutique: string;
    readonly codeSubstance: string;
    readonly denominationSubstance: string;
    readonly dosage: string | null;
    readonly referenceDosage: string | null;
    readonly nature: 'SA' | 'FT' | 'ST';
    readonly numeroLiaison: string | null;
  }>;
  readonly conditionsPrescriptionDelivrance: string[];
  readonly groupeGenerique: {
    readonly groupeId: string;
    readonly libelleGroupe: string;
    readonly typeCode: string;
    readonly typeLibelle: string;
    readonly ordreTri: string;
  } | null;
  readonly mitm: {
    readonly codeAtc: string | null;
    readonly titulaire: string | null;
    readonly exploitant: string | null;
    readonly datePublication: string | null;
    readonly urlBdpm: string | null;
  } | null;
}

export interface ApiMeta {
  readonly version: number | null;
  readonly apiVersion: string;
  readonly pagination?: {
    readonly page: number;
    readonly limit: number;
    readonly total: number;
    readonly totalPages: number;
  };
  readonly dates: {
    readonly dernierControleReussi: string | null;
    readonly dernierChangementPublie: string | null;
    readonly datesOfficielles: Record<string, string | null>;
  };
  readonly attribution: {
    readonly source: string;
    readonly url: string;
    readonly licence: string;
    readonly licenceUrl: string;
    readonly avertissement: string;
  };
}
