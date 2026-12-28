# Audit de la source BDPM et table de correspondance

Date de l’audit réel : **28 décembre 2026**
Source unique autorisée : `https://base-donnees-publique.medicaments.gouv.fr/telechargement`
Date affichée sur le bandeau BDPM : **30/11/2026**
Descriptif officiel : `Contenu_et_format_des_fichiers_telechargeables_dans_la_BDM_v5.pdf` (mis à jour le **13/10/2026**, 289 Ko)
Licence des données : **Licence Ouverte Etalab v1.0 (octobre 2011)** — `licence_bdpm.pdf` (528 Ko)
RCP et notices : **non proposés** en téléchargement sur la page `/telechargement` → exclus de la V1.

---

## 1. Caractéristiques générales vérifiées

- Format : fichiers `.txt` tabulés (`\t`), sans en-tête ni guillemets de délimitation.
- Volume total mesuré : **164 277 lignes physiques** réparties sur **11 fichiers** (~29,7 Mio bruts non compressés).
- En-têtes HTTP : le serveur BDPM **ne renvoie ni `ETag` ni `Last-Modified`**. La détection de changement s’appuie donc sur :
  1. Les dates officielles et tailles affichées sur `/telechargement` ;
  2. La revalidation périodique des octets par empreinte SHA-256 ;
  3. Le téléchargement systématique à chaque cycle du fichier généré à la demande `CIS_InfoImportantes.txt` (comparaison du contenu par SHA-256 en ignorant le nom horodaté `CIS_InfoImportantes_AAAAMMJJhhmiss_bdpm.txt`).

---

## 2. Divergences constatées (texte PDF vs diagramme p.9 vs données réelles)

| Fichier | Constat dans les données réelles | Divergence avec le PDF v5 | Traitement OpenBDPM |
|---|---|---|---|
| **Tous** | Encodage **hétérogène** : UTF-8 pour 3 fichiers (`CIS_CIP_bdpm.txt` LF, `HAS_LiensPageCT_bdpm.txt` CRLF, `CIS_InfoImportantes.txt` LF) et **Windows-1252 (CP1252)** pour les 8 autres (CRLF). | Non précisé dans le PDF. | Décodage UTF-8 strict (`fatal: true`) puis fallback CP1252 déterministe, normalisation fins de ligne. |
| `CIS_bdpm.txt` | Espaces en début de champ sur `forme` et `titulaires`. | Non mentionné. | `trim()` propre à l’import, préservation des libellés et accents d’origine. |
| `CIS_CIP_bdpm.txt` | **13 colonnes** ; 20 131 lignes finissent par `\t` vide ; **1 029 prix ≥ 1 000 € utilisent la virgule aussi comme séparateur de milliers** (ex. `1,466,29` = `1466.29`) ; taux avec/sans espace (`65%`, `65 %`) ; **5 CIS orphelins**. | Le diagramme p.9 omet *Prix public France* et *Honoraires de dispensation*. | Parsing exact des décimales en chaîne (aucun float), conservation des 3 prix distincts et des orphelins (`orphanCis: true`). |
| `CIS_COMPO_bdpm.txt` | Colonne *Nature* = `SA` (26 853) et **`FT`** (5 526). | Le texte p.4 indique `"ST"` pour fraction thérapeutique. | Acceptation documentée de `SA` et `FT` (et `ST` en alerte warning si jamais apparu). |
| `CIS_HAS_SMR_bdpm.txt` | 15 620 lignes ; dates `AAAAMMJJ` ; **2 970 CIS orphelins** ; plusieurs évaluations possibles pour un même `(cis, dossierHas, motif, date)`. | Non documenté. | Regroupement par `(cis, codeDossierHas)` en conservant **toutes** les évaluations dans des tableaux JSON et les CIS orphelins. |
| `CIS_HAS_ASMR_bdpm.txt` | 10 164 lignes ; dates `AAAAMMJJ` ; **1 682 CIS orphelins**. | Non documenté. | Idem SMR. |
| `HAS_LiensPageCT_bdpm.txt` | 10 532 lignes ; **13 dossiers HAS ont plusieurs liens** ; **3 133 dossiers orphelins** (sans SMR/ASMR). | Relation 1-N et orphelins non précisés. | Conservation de tous les liens par dossier HAS ; liens orphelins stockés dans `has_liens_sans_avis` et dans les exports. |
| `CIS_GENER_bdpm.txt` | 10 702 lignes, 1 700 groupes ; **2 490 CIS orphelins**. | Non mentionné. | Conservation intégrale avec indicateur `orphanCis`. |
| `CIS_CPD_bdpm.txt` | **9 lignes vides** sur 28 625 lignes physiques (`28 616` utiles). | Non mentionné. | Lignes vides ignorées et comptabilisées dans le rapport (`emptyLines`). |
| `CIS_CIP_Dispo_Spec.txt` | **8 colonnes** ; **701 CIP vides** (portée = toutes les présentations commercialisées du CIS) et **32 CIP13** ; **21 doublons exacts** ; **26 CIS orphelins**. | Le diagramme p.9 mentionne `Code CIP7` et omet *Libellé du statut*. | Conservation exacte de `cip13: null` et `portee: "cis"` quand vide (aucun CIP inventé). Déduplication documentée des 21 doublons exacts. |
| `CIS_MITM.txt` | 7 855 lignes ; ATC de longueur **7** (7 769) ou **5** (86) ; **2 CIS orphelins**. | Absent du sommaire et du diagramme p.9 du PDF v5 (décrit p.7). | Intégré intégralement ; `codeAtc` exposé uniquement lorsqu’il est fourni. |
| `CIS_InfoImportantes.txt` | Endpoint `/download/CIS_InfoImportantes.txt` (sans `/file/`) ; **dates réelles `YYYY-MM-DD`** ; HTML avec `<a href=...>` et entités (`&ecirc;`) ; **1 159 CIS orphelins**. | Le PDF p.6 indique un format de date `JJ/MM/AAAA`. | Parsing `YYYY-MM-DD` (avec fallback `JJ/MM/AAAA` si changement), HTML brut conservé dans R2, texte assaini et liens `http(s)` uniquement extraits à l’exposition. |

---

## 3. Tables de correspondance par fichier

### 3.1 `CIS_bdpm.txt` (Spécialités — 15 884 lignes, CP1252, CRLF, date officielle 30/11/2026)

| Col | Source BDPM | Type | Clé | Valeur manquante | Chemin JSON API |
|---|---|---|---|---|---|
| 0 | Code CIS | Chaîne (8 chiffres) | PK | Non | `cis` |
| 1 | Dénomination du médicament | Chaîne | — | Non | `denomination` |
| 2 | Forme pharmaceutique | Chaîne | — | Non | `formePharmaceutique` |
| 3 | Voies d’administration (`;` séparateur) | Liste de chaînes | Index | `[]` | `voiesAdministration[]` |
| 4 | Statut administratif AMM | Chaîne | — | Non | `statutAmm` |
| 5 | Type de procédure AMM | Chaîne | — | Non | `typeProcedureAmm` |
| 6 | État de commercialisation | Chaîne | — | Non | `etatCommercialisation` |
| 7 | Date d’AMM (`JJ/MM/AAAA`) | Date ISO `YYYY-MM-DD` | — | `null` | `dateAmm` |
| 8 | StatutBdm | Chaîne (`Alerte`, `Warning disponibilité`) | — | `null` | `statutBdm` |
| 9 | Numéro autorisation européenne | Chaîne | — | `null` | `numeroAutorisationEuropeenne` |
| 10 | Titulaire(s) (`;` séparateur) | Liste de chaînes | — | `[]` | `titulaires[]` |
| 11 | Surveillance renforcée (`Oui`/`Non`) | Booléen | — | `false` si `Non` | `surveillanceRenforcee` |

### 3.2 `CIS_CIP_bdpm.txt` (Présentations — 20 927 lignes, UTF-8, LF, date officielle 28/12/2026)

| Col | Source BDPM | Type | Clé | Valeur manquante | Chemin JSON API |
|---|---|---|---|---|---|
| 0 | Code CIS | Chaîne | FK → `CIS` (5 orphelins) | Non | `cis` |
| 1 | Code CIP7 | Chaîne (7 chiffres) | Index unique | Non | `cip7` |
| 2 | Libellé de la présentation | Chaîne | — | Non | `libelle` |
| 3 | Statut administratif | Chaîne | — | Non | `statutAdministratif` |
| 4 | État de commercialisation | Chaîne | — | Non | `etatCommercialisation` |
| 5 | Date déclaration commercialisation (`JJ/MM/AAAA`) | Date ISO | — | `null` | `dateDeclarationCommercialisation` |
| 6 | Code CIP13 | Chaîne (13 chiffres) | PK | Non | `cip13` |
| 7 | Agrément aux collectivités | Chaîne (`oui`/`non`/`inconnu`) | — | `null` | `agrementCollectivites` |
| 8 | Taux de remboursement (`;`) | Chaîne brute + liste normalisée | — | `null` / `[]` | `tauxRemboursementBrut`, `tauxRemboursement[]` |
| 9 | Prix du médicament (€) | Décimale exacte (chaîne) | — | `null` | `prixMedicamentEuro` |
| 10 | Prix public France (€) | Décimale exacte (chaîne) | — | `null` | `prixPublicEuro` |
| 11 | Honoraires de dispensation (€) | Décimale exacte (chaîne) | — | `null` | `honorairesDispensationEuro` |
| 12 | Indications remboursement | Chaîne | — | `null` | `indicationsRemboursement` |

### 3.3 `CIS_COMPO_bdpm.txt` (Compositions — 32 379 lignes, CP1252, CRLF)

| Col | Source BDPM | Type | Clé | Valeur manquante | Chemin JSON API |
|---|---|---|---|---|---|
| 0 | Code CIS | Chaîne | FK → `CIS` | Non | `cis` |
| 1 | Élément pharmaceutique | Chaîne | — | Non | `elementPharmaceutique` |
| 2 | Code substance | Chaîne | Index | Non | `codeSubstance` |
| 3 | Dénomination substance | Chaîne | Index | Non | `denominationSubstance` |
| 4 | Dosage substance | Chaîne | — | `null` (2 853 vides) | `dosage` |
| 5 | Référence de dosage | Chaîne | — | `null` (2 853 vides) | `referenceDosage` |
| 6 | Nature (`SA` / `FT`) | Enum chaîne | — | Non | `nature` |
| 7 | Numéro de liaison SA/FT | Chaîne | — | `null` | `numeroLiaison` |

### 3.4 `CIS_HAS_SMR_bdpm.txt` (15 620 lignes) & 3.5 `CIS_HAS_ASMR_bdpm.txt` (10 164 lignes) — CP1252, CRLF

| Col | Source BDPM | Type | Clé | Valeur manquante | Chemin JSON API |
|---|---|---|---|---|---|
| 0 | Code CIS | Chaîne | FK (orphelins gardés) | Non | `cis` |
| 1 | Code de dossier HAS | Chaîne (`CT-...`) | Clé jointure liens CT | Non | `codeDossierHas` |
| 2 | Motif d’évaluation | Chaîne | — | `null` | `smr[].motifEvaluation` / `asmr[].motifEvaluation` |
| 3 | Date de l’avis (`AAAAMMJJ`) | Date ISO | — | `null` | `smr[].dateAvis` / `asmr[].dateAvis` |
| 4 | Valeur SMR / ASMR | Chaîne | — | `null` | `smr[].valeur` / `asmr[].valeur` |
| 5 | Libellé SMR / ASMR | Chaîne | — | `null` | `smr[].libelle` / `asmr[].libelle` |

### 3.6 `HAS_LiensPageCT_bdpm.txt` (10 532 lignes, UTF-8, CRLF)

| Col | Source BDPM | Type | Clé | Valeur manquante | Chemin JSON API |
|---|---|---|---|---|---|
| 0 | Code de dossier HAS | Chaîne | FK logique SMR/ASMR | Non | `codeDossierHas` |
| 1 | Lien page CT HAS | URL HTTPS (non suivie) | — | Non | `liensCt[]` |

### 3.7 `CIS_GENER_bdpm.txt` (10 702 lignes, CP1252, CRLF)

| Col | Source BDPM | Type | Clé | Valeur manquante | Chemin JSON API |
|---|---|---|---|---|---|
| 0 | Identifiant groupe générique | Chaîne | PK groupe | Non | `groupeId` |
| 1 | Libellé groupe générique | Chaîne | — | Non | `libelleGroupe` |
| 2 | Code CIS | Chaîne | Index (2 490 orphelins) | Non | `cis` |
| 3 | Type de générique (`0`,`1`,`2`,`4`) | Chaîne + libellé officiel | — | Non | `typeCode`, `typeLibelle` |
| 4 | Numéro de tri | Chaîne numérique | Tri | Non | `ordreTri` |

### 3.8 `CIS_CPD_bdpm.txt` (28 625 lignes physiques / 28 616 non vides, CP1252, CRLF)

| Col | Source BDPM | Type | Clé | Valeur manquante | Chemin JSON API |
|---|---|---|---|---|---|
| 0 | Code CIS | Chaîne | FK → `CIS` | Non | `cis` |
| 1 | Condition de prescription / délivrance | Chaîne | — | Lignes vides ignorées | `conditionsPrescriptionDelivrance[]` |

### 3.9 `CIS_CIP_Dispo_Spec.txt` (733 lignes, 21 doublons exacts, CP1252, CRLF, 24/12/2026)

| Col | Source BDPM | Type | Clé | Valeur manquante | Chemin JSON API |
|---|---|---|---|---|---|
| 0 | Code CIS | Chaîne | Index (26 orphelins) | Non | `cis` |
| 1 | Code CIP13 (souvent vide) | Chaîne ou `null` | — | `null` (701 lignes = `portee: "cis"`) | `cip13`, `portee` |
| 2 | Code statut (`1`,`2`,`3`,`4`) | Chaîne | — | Non | `codeStatut` |
| 3 | Libellé du statut | Chaîne | — | Non | `libelleStatut` |
| 4 | Date de début (`JJ/MM/AAAA`) | Date ISO | — | `null` | `dateDebut` |
| 5 | Date de mise à jour (`JJ/MM/AAAA`) | Date ISO | — | `null` | `dateMiseAJour` |
| 6 | Date de remise à disposition (`JJ/MM/AAAA`) | Date ISO | — | `null` | `dateRemiseDisposition` |
| 7 | Lien ANSM | URL HTTPS (non suivie) | — | `null` | `urlAnsm` |

> L’absence de signalement dans ce fichier **ne garantit aucun stock disponible**.

### 3.10 `CIS_MITM.txt` (7 855 lignes, CP1252, CRLF, 13/10/2026)

| Col | Source BDPM | Type | Clé | Valeur manquante | Chemin JSON API |
|---|---|---|---|---|---|
| 0 | Code CIS | Chaîne | PK (2 orphelins) | Non | `cis` |
| 1 | Code ATC | Chaîne (5 ou 7 car.) | — | `null` si vide | `codeAtc` |
| 2 | Dénomination | Chaîne | — | Non | `denomination` |
| 3 | Titulaire | Chaîne | — | `null` | `titulaire` |
| 4 | Exploitant | Chaîne | — | `null` | `exploitant` |
| 5 | Date de publication (`JJ/MM/AAAA`) | Date ISO | — | `null` | `datePublication` |
| 6 | Lien BDPM | URL (non suivie) | — | `null` | `urlBdpm` |

### 3.11 `CIS_InfoImportantes.txt` (10 856 lignes, UTF-8, LF, généré à la demande)

| Col | Source BDPM | Type | Clé | Valeur manquante | Chemin JSON API |
|---|---|---|---|---|---|
| 0 | Code CIS | Chaîne | Index (1 159 orphelins) | Non | `cis` |
| 1 | Date de début (`YYYY-MM-DD`) | Date ISO | — | `null` | `dateDebut` |
| 2 | Date de fin (`YYYY-MM-DD`) | Date ISO | — | `null` | `dateFin` |
| 3 | Texte HTML + lien(s) | Texte assaini + liens sûrs | — | Non | `texteBrut`, `liens[]` (`{ texte, url }`) |
