# Deployment nach Azure

Ziel: `https://pain-therapy.online` (bis Iteration 11 `https://pain-therapy.ayanta.ch`, siehe [Iteration 12](#iteration-12-praxen-pain-therapyonline)), alle Daten in **Switzerland North**. Die Infrastruktur steht in [`infra/main.bicep`](../infra/main.bicep), das Deployment läuft über [`.github/workflows/deploy.yml`](../.github/workflows/deploy.yml).

## Was angelegt wird

| Ressource | Zweck |
| --- | --- |
| Container App `ca-pain-therapy` | die App (Next.js), 1–2 Replikate, eigene Domain mit verwaltetem Zertifikat |
| Container App `ca-pain-therapy-zone` | Patienten-Zone (ab Iteration 4): Heimprogramm und Übungstagebuch für Patient:innen, ohne Entra-Anmeldung, 0–2 Replikate, eigene Domain `patient.pain-therapy.ayanta.ch` |
| Container Apps Job `caj-pain-therapy-migrate` | `prisma/migrate.sh` vor jeder neuen Revision: `prisma migrate deploy`, Rolle `patient_zone` mit ihren Rechten, danach `catalog:sync` (Therapiekatalog) |
| Container Registry | Images aus GitHub Actions |
| PostgreSQL Flexible Server 16 (B1ms) | Datenbank, 35 Tage Backup, nur Azure-Dienste dürfen verbinden |
| Storage Account (ZRS), Container `signed-documents` | PDF-Archiv mit Versionierung und unveränderlicher Aufbewahrung (20 Jahre) |
| Container `clinical-photos` im selben Storage Account | Fotos von Behandlungen und Konsultationen, privat, Versionierung und Soft Delete (365 Tage), ohne Unveränderlichkeit; *Entfernen* in der App blendet nur aus |
| Container `exercise-media` im selben Storage Account | Bilder und Texte der digitalisierten L&B-Übungsblätter, privat, von Hand geladen (siehe Iteration 3); die App liefert die Bilder nur an angemeldete Benutzer:innen aus |
| Key Vault | `AUTH_SECRET`, Client Secret, Datenbank-URL; ab Iteration 4 `patient-zone-database-url`, `patient-zone-db-password`, `patient-zone-secret`; ab Iteration 5 `zone-internal-secret` |
| User-assigned Managed Identity `id-pain-therapy` | Zugriff auf Registry, Key Vault, Blob Storage und Graph (E-Mail) |
| User-assigned Managed Identity `id-pain-therapy-zone` | nur für die Patienten-Zone: *AcrPull*, *Key Vault Secrets User* nur auf ihren Secrets, *Storage Blob Data Reader* nur auf `exercise-media` und (ab Iteration 6) `signed-documents` |
| Log Analytics | Logs der Container Apps, 90 Tage |

Die App greift mit der Managed Identity auf Blob Storage, Key Vault und Graph zu. Für PostgreSQL nutzt sie Benutzer und Passwort aus dem Key Vault; Prisma kann keine Entra-Tokens für Postgres erneuern (Abweichung von design.md D2, siehe offene Punkte).

## Einmalige Einrichtung

Voraussetzungen: Azure CLI ≥ 2.60, Rechte *Owner* auf der Subscription (für Rollenzuweisungen), Zugriff auf die DNS-Zone `ayanta.ch`.

### 1. Entra ID

Bis Iteration 11: App-Registrierung, Rollen und Client Secret nach [entra.md](entra.md) Schritte 1–5 anlegen. Seit Iteration 12 entfällt dieser Schritt (Anmeldung ohne Entra).

### 2. Ressourcengruppe und erstes Deployment

```bash
az login
az group create -n rg-pain-therapy -l switzerlandnorth

export ENTRA_TENANT_ID=<tenant-id> ENTRA_CLIENT_ID=<client-id> ENTRA_CLIENT_SECRET=<secret>
export AUTH_SECRET=$(openssl rand -base64 32)
export POSTGRES_ADMIN_PASSWORD=$(openssl rand -base64 24)
export MAIL_SENDER=pain-therapy@ayanta.ch
# IMAGE_TAG leer lassen: die Container App startet mit einem Platzhalter-Image
az deployment group create -g rg-pain-therapy -n main -f infra/main.bicep -p infra/main.bicepparam
```

`AUTH_SECRET` und `POSTGRES_ADMIN_PASSWORD` gleich als GitHub-Secrets speichern (Schritt 5), sie werden bei jedem Deployment wieder gesetzt.

Die Ausgaben ansehen: `az deployment group show -g rg-pain-therapy -n main --query properties.outputs`

### 3. DNS

In der Zone `ayanta.ch`:

| Typ | Name | Wert |
| --- | --- | --- |
| CNAME | `pain-therapy` | Ausgabe `appFqdn` |
| TXT | `asuid.pain-therapy` | Ausgabe `customDomainVerificationId` |

Azure prüft den TXT-Eintrag, sobald die Domain an der App hängt; deshalb kommt sie erst jetzt dazu. Sobald beide Einträge auflösen (`dig +short TXT asuid.pain-therapy.ayanta.ch`), in zwei Läufen erst die Domain hinzufügen und dann das verwaltete Zertifikat ausstellen und binden:

```bash
CUSTOM_DOMAIN_MODE=add  az deployment group create -g rg-pain-therapy -n main -f infra/main.bicep -p infra/main.bicepparam
CUSTOM_DOMAIN_MODE=bind az deployment group create -g rg-pain-therapy -n main -f infra/main.bicep -p infra/main.bicepparam
```

Danach die GitHub-Variable `CUSTOM_DOMAIN_MODE` auf `bind` setzen.

### 4. E-Mail

Graph-Berechtigung und Beschränkung auf das Absenderpostfach nach [entra.md](entra.md) Schritt 6.

### 5. GitHub: OIDC und Umgebung

1. App-Registrierung für GitHub Actions anlegen (z. B. `github-pain-therapy-deploy`), *Federated credential* → *GitHub Actions deploying Azure resources*: Organisation `bluemike`, Repository `pain-therapy`, Entity *Environment*, Name `production`.
2. Dieser App auf der Ressourcengruppe die Rollen *Contributor*, *User Access Administrator* (für die Rollenzuweisungen im Bicep, eingeschränkt auf die vier Rollen AcrPull, Key Vault Secrets User, Storage Blob Data Contributor, Storage Blob Data Reader) und auf der Registry *AcrPush* geben.
3. Im Repository unter *Settings → Environments* die Umgebung `production` anlegen (empfohlen: *Required reviewers*) mit
   - **Variables:** `AZURE_CLIENT_ID` (GitHub-App), `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`, `AZURE_RESOURCE_GROUP` = `rg-pain-therapy`, `ENTRA_TENANT_ID`, `ENTRA_CLIENT_ID`, `MAIL_SENDER`, `CUSTOM_DOMAIN_MODE`, ab Iteration 4 `ZONE_CUSTOM_DOMAIN_MODE`
   - **Secrets:** `ENTRA_CLIENT_SECRET`, `AUTH_SECRET`, `POSTGRES_ADMIN_PASSWORD`, ab Iteration 4 `PATIENT_ZONE_DB_PASSWORD`
4. Repository-Variable `AZURE_DEPLOY_ENABLED` = `true`. Ab dann deployt jeder Push auf `main`; manuell über *Actions → Deploy to Azure → Run workflow*.

## Ablauf eines Deployments

0. Ab Iteration 4: Abbruch mit klarer Meldung, wenn das GitHub-Secret `PATIENT_ZONE_DB_PASSWORD` fehlt, bevor etwas gebaut oder in Azure geändert wird.
1. Images bauen und als `pain-therapy:<commit>` und `pain-therapy-zone:<commit>` in die Registry schieben.
2. Migrationsjob mit dem neuen Image starten (`sh prisma/migrate.sh`: Migrationen, Rolle `patient_zone`, dann Therapiekatalog aus `prisma/catalog/`) und auf Erfolg warten. Schlägt er fehl, bricht das Deployment ab und die alte Revision läuft weiter. Ein frisches Deployment hat danach den vollständigen Katalog; erneutes Einspielen ändert nichts.
3. Bicep anwenden: Infrastruktur abgleichen (ab Iteration 2 inklusive Container `clinical-photos` und `AZURE_STORAGE_PHOTO_CONTAINER`, ab Iteration 3 Container `exercise-media`, `AZURE_STORAGE_EXERCISE_CONTAINER` und Blob-Zugriff des Migrationsjobs) und neue Revision mit dem neuen Image ausrollen.
4. Smoke-Test auf `/api/health` beider Apps.

**Rollback:** `az containerapp revision list -g rg-pain-therapy -n ca-pain-therapy -o table`, dann die vorherige Revision aktivieren oder den Workflow mit dem alten Commit erneut starten. Migrationen sind nur additiv (Iteration 2: neue Tabellen für Katalog, Behandlungen, Konsultationen und Fotos), ein Rollback der App braucht kein Rollback der Datenbank.

## Iteration 2 (Behandlungen, Konsultationen, Fotos)

Vor dem ersten Deployment mit Iteration 2 einmal prüfen, dass Bicep nur den neuen Container und die neue Umgebungsvariable ändert:

```bash
az deployment group what-if -g rg-pain-therapy -n main -f infra/main.bicep -p infra/main.bicepparam
```

Erwartet: *Create* `…/blobServices/default/containers/clinical-photos`, *Modify* der Container App (`AZURE_STORAGE_PHOTO_CONTAINER`, neues Image) und des Migrationsjobs (Kommando `sh prisma/migrate.sh`). Die bestehende Rolle *Storage Blob Data Contributor* gilt für den ganzen Storage Account und deckt den neuen Container ab. Formulare mit Fotos dürfen bis 25 MB gross sein (`serverActions.bodySizeLimit`); bei der Abnahme einmal 10 Fotos auf einmal speichern, um auch die Grenze des Ingress zu prüfen.

## Iteration 3 (Selbstausführung, Übungsblatt)

Die Bilder und Texte der Übungsblätter gehören Liebscher & Bracht und liegen **nie** im Repository oder im Image. Sie kommen einmalig von Hand aus OneDrive (`Ayanta Home - Dokumente/pain-therapy/exercises/digitalisiert/`) in den privaten Container `exercise-media`. Fehlen sie, läuft die App trotzdem: Bilder zeigen "Bild nicht verfügbar", das PDF druckt die Texte oder "Blatt nicht verfügbar", und der Zeitbedarf kommt ohnehin aus `prisma/catalog/exercise-sheets.json`.

### 1. Bicep prüfen

```bash
az deployment group what-if -g rg-pain-therapy -n main -f infra/main.bicep -p infra/main.bicepparam
```

Erwartet: *Create* `…/blobServices/default/containers/exercise-media`, *Modify* der Container App (`AZURE_STORAGE_EXERCISE_CONTAINER`, neues Image) und des Migrationsjobs (Umgebungsvariablen `AZURE_CLIENT_ID`, `STORAGE_DRIVER`, `AZURE_STORAGE_ACCOUNT_URL`, `AZURE_STORAGE_EXERCISE_CONTAINER`). Sonst nichts. Die Managed Identity hat über *Storage Blob Data Contributor* auf dem Storage Account bereits Lesezugriff auf den neuen Container.

### 2. Medien hochladen

Der Container ist flach, ohne Unterordner. Die Dateinamen stehen pro Übung in `prisma/catalog/exercise-sheets.json` (`mainImage`, `sheetImage`) und müssen genau so heissen (Gross-/Kleinschreibung beachten):

```
exercise-media/
  1A.jpg  1A-blatt.png      Hauptbild (JPEG) und ganzes Blatt (PNG), je Code
  1B.jpg  1B-blatt.png
  …                          1A–1F, 2A–2F, 3A–3H, 4A–4G (27 Übungen, 54 Bilder)
  4G.jpg  4G-blatt.png
  exercises-content.json    Texte der Abschnitte
```

`uebersicht-hauptbilder.png` wird nicht gebraucht und kann mitkommen oder wegbleiben. `exercises-content.json` hat diese Form (die Leseroutine in `prisma/catalog/sync.mjs` akzeptiert auch `{ "exercises": [...] }`, ein Objekt mit dem Code als Schlüssel, `sections` als Unterobjekt und Schritte als reine Texte):

```json
[
  {
    "code": "1A",
    "rolling": "Text des Abschnitts Faszien-Rollmassage",
    "steps": [{ "label": "Schritt 1", "text": "…" }, { "label": "Schritt 2", "text": "…" }],
    "variants": "Text der Varianten oder null"
  }
]
```

Hochladen mit einem Konto, das auf dem Storage Account die Rolle *Storage Blob Data Contributor* hat (einmalig zuweisen: `az role assignment create --assignee <upn> --role "Storage Blob Data Contributor" --scope <storageAccountId>`):

```bash
az storage blob upload-batch --account-name <storageAccountName> --auth-mode login \
  -d exercise-media -s "<OneDrive>/pain-therapy/exercises/digitalisiert" \
  --pattern "*" --overwrite
az storage blob list --account-name <storageAccountName> --auth-mode login -c exercise-media --query "length(@)"
```

Erwartet: 55 Blobs (56 mit der Übersicht). Neu digitalisieren lässt sich mit `scripts/import-exercise-sheets.py` aus dem PDF der Sammelmappe; das Skript schreibt dieselben Dateinamen.

### 3. Texte einspielen

`catalog:sync` im Migrationsjob liest `exercises-content.json` aus dem Container. Beim ersten Deployment mit Iteration 3 läuft der Job noch vor Bicep, also ohne die neuen Umgebungsvariablen; er meldet dann `exercises-content.json: not found; exercise texts unchanged` und lässt die Texte leer. Nach dem Deployment (und nach jedem späteren Upload neuer Texte) den Job einmal von Hand starten:

```bash
az containerapp job start -g rg-pain-therapy -n caj-pain-therapy-migrate
```

Prüfen: *Katalog → Übungen → 2A* zeigt Hauptbild, Abschnitte, Zeitbedarf und das ganze Blatt. Bilder ersetzen braucht keinen Neustart (die Browser halten sie höchstens eine Stunde im Cache); geänderte Texte brauchen den Job.

## Iteration 4 (Patienten-Zone)

Die Patienten-Zone ist eine zweite Container App (`apps/patient-zone`, Image `pain-therapy-zone`) mit eigener Identität und eigener Datenbankrolle `patient_zone`, die nur die nötigen Spalten lesen und nur eigene Einträge schreiben darf (`prisma/patient-zone-role.sql`). Alles ist additiv: bestehende Ressourcen behalten Namen und Verhalten, die Praxis-App bekommt nur die Variable `PATIENT_ZONE_URL`. Solange sie leer ist (bis der Hostname gebunden ist), bleiben *Link senden* und die Checkbox *Link zur Patienten-Zone mitsenden* ausgeblendet.

### 1. Vor dem ersten Deployment (Praxis)

1. **GitHub-Secret** `PATIENT_ZONE_DB_PASSWORD` in der Umgebung `production` anlegen, nur Buchstaben und Ziffern:
   ```bash
   openssl rand -base64 32 | tr -d '/+='
   ```
   Fehlt es, bricht der Workflow im ersten Schritt mit der Meldung *Missing secret* ab, ohne etwas zu ändern.
2. **Rolle der GitHub-App erweitern:** Die neue Identität braucht *Storage Blob Data Reader* (auf `exercise-media`). Ist *User Access Administrator* der Deploy-App auf bestimmte Rollen eingeschränkt (Einrichtung Schritt 5.2), *Storage Blob Data Reader* zur Bedingung hinzufügen. Sonst scheitert das Bicep-Deployment an der Rollenzuweisung.
3. Optional prüfen, was Bicep ändert (mit den Secrets als Umgebungsvariablen wie in Schritt 2 der Einrichtung, zusätzlich `PATIENT_ZONE_DB_PASSWORD`):
   ```bash
   az deployment group what-if -g rg-pain-therapy -n main -f infra/main.bicep -p infra/main.bicepparam
   ```
   Erwartet: *Create* Identität `id-pain-therapy-zone`, drei Key-Vault-Secrets, vier Rollenzuweisungen, Container App `ca-pain-therapy-zone`; *Modify* der Container App `ca-pain-therapy` (nur `PATIENT_ZONE_URL`, leer, und das Image) und des Migrationsjobs (Secret und Variable `PATIENT_ZONE_DB_PASSWORD`). Sonst nichts.

### 2. Erstes Deployment: Reihenfolge

Der Workflow erledigt das allein; diese Reihenfolge ist nötig, weil der Migrationsjob vor dem Bicep-Lauf startet und das Passwort der Rolle sonst noch nicht kennt:

1. Prüfen, dass `PATIENT_ZONE_DB_PASSWORD` gesetzt ist.
2. Beide Images bauen und pushen.
3. **Nur beim ersten Mal** (der Migrationsjob hat noch keine Variable `PATIENT_ZONE_DB_PASSWORD`): Bicep mit dem Image-Tag, das gerade live ist, und ohne Zonen-Image. Das legt Secrets, Identität, die Variable des Migrationsjobs und eine Platzhalter-Zone an; die Praxis-App läuft mit ihrem bisherigen Image weiter.
4. Migrationsjob mit dem neuen Image: neue Tabellen, Rolle `patient_zone` mit Passwort und Rechten, Katalog.
5. Bicep mit beiden neuen Images.
6. Smoke-Test `/api/health` beider Apps (die Zone skaliert auf 0, der erste Aufruf dauert einige Sekunden).

Ab dem zweiten Deployment entfällt Schritt 3. Von Hand (ohne Workflow) dieselbe Reihenfolge: `IMAGE_TAG=<live-Tag> ZONE_IMAGE_TAG= az deployment group create …`, dann `az containerapp job start -g rg-pain-therapy -n caj-pain-therapy-migrate`, dann `IMAGE_TAG=<neu> ZONE_IMAGE_TAG=<neu> az deployment group create …`.

### 3. DNS und Hostname (später, durch die Praxis)

Erst wenn die Praxis bereit ist, in der Zone `ayanta.ch`:

| Typ | Name | Wert |
| --- | --- | --- |
| CNAME | `patient.pain-therapy` | Ausgabe `zoneFqdn` |
| TXT | `asuid.patient.pain-therapy` | Ausgabe `customDomainVerificationId` (dieselbe wie für die Praxis-App) |

Sobald beide auflösen, wie bei der Praxis-App in zwei Läufen: GitHub-Variable `ZONE_CUSTOM_DOMAIN_MODE` = `add`, Workflow starten; dann `bind`, Workflow erneut starten. Mit `bind` setzt Bicep `PATIENT_ZONE_URL=https://patient.pain-therapy.ayanta.ch` in der Praxis-App, und *Link senden* sowie die Checkbox erscheinen.

### 4. Vor dem Go-live der Zone (Praxis)

- **Datenschutzhinweis** der Zone (`apps/patient-zone/messages/de.json` und `en.json`, Abschnitt `privacy`) und den kurzen Hinweis unter der Bestätigung (`common.privacyShort`) prüfen und bestätigen.
- **Text der E-Mails** mit dem Link (`messages/de.json` und `en.json`: `accessLinkEmail.body` und `handoutEmail.bodyWithLink`) sowie das Zugangsblatt (`accessSheet`) prüfen und bestätigen.
- Einmal durchspielen: Übungsblatt mit Link an eine Test-Patientin senden, Link auf dem Telefon öffnen, Geburtsdatum bestätigen, Einträge erfassen, *Heimprogramm* im Cockpit und *Übungstagebuch* in der Akte prüfen, *Link sperren*.

**Rollback:** vorherige Revision beider Apps aktivieren (`az containerapp revision list -n ca-pain-therapy-zone …`). Die neuen Tabellen und die Rolle bleiben; die alte Praxis-App kennt sie nicht und stört sich nicht daran. Die Zone lässt sich jederzeit abschalten, indem `ZONE_CUSTOM_DOMAIN_MODE` auf `off` zurückgeht (blendet die Link-Funktionen aus) oder bis zum nächsten Deployment die Rolle `patient_zone` gesperrt wird (`ALTER ROLE patient_zone NOLOGIN`; der Migrationsjob setzt `LOGIN` wieder).

## Iteration 5 (Unterschrift in der Patienten-Zone)

Die Patientin unterschreibt den Haftungsausschluss auf dem eigenen Telefon. Die Zone speichert nur Unterschrift und Einwilligungen; PDF, Archiv und E-Mail macht weiterhin die Praxis-App. Alles ist additiv, ohne neuen Parameter und ohne neues GitHub-Secret:

- **Key Vault:** Secret `zone-internal-secret` (aus `AUTH_SECRET` und `PATIENT_ZONE_DB_PASSWORD` abgeleitet), gelesen von der Praxis-App (Rolle auf dem Vault wie bisher) und von der Zone (neue Rollenzuweisung *Key Vault Secrets User* nur auf diesem Secret).
- **Praxis-App:** Variable `ZONE_INTERNAL_SECRET`. Die Routen `/api/internal/signatures/…` sind von der Entra-Anmeldung ausgenommen und nehmen nur Aufrufe mit gültigem HMAC an.
- **Zone:** Variablen `ZONE_INTERNAL_SECRET` und `PRACTICE_INTERNAL_URL` (Standard-Hostname `ca-pain-therapy.<Umgebung>.azurecontainerapps.io`, unabhängig vom eigenen Hostnamen). Nach einer Unterschrift ruft sie die Praxis-App auf, die das PDF erzeugt.
- **Job** `caj-pain-therapy-finalize` (Zeitplan alle 5 Minuten, Image und Identität der Praxis-App, `node scripts/finalize-pending.mjs`): erzeugt das PDF für Unterschriften, bei denen der direkte Aufruf nicht geklappt hat.
- **Datenbank:** additive Migration `20261015120000_zone_consent`; der Migrationsjob erweitert die Rechte der Rolle `patient_zone` (Personalien zur Prüfung, Formulartexte, Unterschrift schreiben; keine Dokumente, keine Unterschriftsbilder).

`az deployment group what-if` erwartet: *Create* Secret `zone-internal-secret`, eine Rollenzuweisung, Job `caj-pain-therapy-finalize`; *Modify* der beiden Container Apps (Secret und Variablen). Die Einladung erscheint in der Akte nur, wenn `PATIENT_ZONE_URL` gesetzt ist.

**Vor dem Go-live (Praxis):** Texte der Einladungs-E-Mail (`messages/*.json`, `signatureInviteEmail`), des Zugangsblatts zur Unterschrift (`accessSheet.introSign`, `step3Sign`, `validitySign`) und der Seiten in der Zone (`apps/patient-zone/messages/*.json`, `signTask`, `signForm`, `signThanks`) bestätigen. Einmal durchspielen: neue Test-Patientin per E-Mail einladen, auf dem Telefon unterschreiben, PDF unter *Dokumente* (Kanal *Patienten-Zone*) und die E-Mail prüfen.

**Rollback:** vorherige Revisionen beider Apps aktivieren. Unterschriften aus der Zone ohne PDF verarbeitet der Job nach dem erneuten Ausrollen; der Job selbst lässt sich mit `az containerapp job stop`/`update --trigger-type Manual` anhalten.

## Iteration 6 (Patientenakte in der Patienten-Zone)

Der Patientenmodus auf dem iPad ist entfernt; die Zone zeigt Behandlungen, Konsultationen und Dokumente. Ohne neuen Parameter, ohne neues Secret und ohne manuellen Schritt:

- **Speicher:** neue Rollenzuweisung *Storage Blob Data Reader* der Zonen-Identität auf dem Container `signed-documents` (nur lesen; der Container bleibt unveränderbar). Die Deploy-App darf diese Rolle seit Iteration 4 vergeben.
- **Zone:** Variable `AZURE_STORAGE_CONTAINER` (= `signed-documents`). Abrufe eines PDFs erscheinen im Verlauf der Akte ("Dokument in der Patienten-Zone abgerufen").
- **Datenbank:** Migration `20261016090000_zone_record` setzt offene, nie abgeschlossene iPad-Unterschriften auf "abgebrochen"; unterschriebene iPad-Sitzungen und ihre PDFs bleiben unverändert gültig. Der Migrationsjob erweitert die Rechte der Rolle `patient_zone` um ausgewählte Spalten von Behandlungen, Konsultationen (mit Punkten, Übungen, Rollmassage), Katalognamen, unterschriebenen Dokumenten und Übungsblättern, nur `SELECT` (ohne Archivpfad, Prüfsumme, Zustellungen, Benutzerfelder, Fotos und Anamnese).
- **Abmelden im alten Patientenmodus:** Ein iPad, das beim Deployment noch im Patientenmodus war, muss sich neu anmelden.

`az deployment group what-if` erwartet: *Create* eine Rollenzuweisung auf `…/containers/signed-documents`; *Modify* der Container App `ca-pain-therapy-zone` (Variable, neues Image) und der Praxis-App (neues Image).

**Vor dem Go-live (Praxis):** Texte der neuen Seiten in der Zone (`apps/patient-zone/messages/*.json`: `nav`, `day`, `treatments`, `treatment`, `documents`) bestätigen. Einmal auf iPhone und Android durchspielen: Link öffnen, Reiter, eine Behandlung, ein Dokument öffnen, gestern nachtragen, in der Akte "nachgetragen" prüfen.

**Rollback:** vorherige Revisionen beider Apps aktivieren. Die Migration ist datenseitig harmlos (nur abgebrochene, unvollständige iPad-Sitzungen); die zusätzlichen Leserechte der Rolle stören die alte Zone nicht.

## Iteration 7 (Übungen vorlesen)

Jede Engpassdehnung hat eine gesprochene Fassung ihres Übungsblatts. Die MP3s entstehen einmalig mit Azure AI Speech aus den digitalisierten Texten (`exercises-content.json`) und liegen wie die Bilder im privaten Container `exercise-media`, benannt wie das Hauptbild (`1A.jpg` → `1A.mp3`). Die App braucht dafür keinen neuen Parameter, kein Secret und keine Bicep-Änderung; der Speech-Dienst wird nur beim Erzeugen benutzt. Fehlt eine MP3, zeigt die App "Audio nicht verfügbar".

### 1. Speech-Dienst anlegen (einmalig, kostenlos)

```bash
az cognitiveservices account create -n spch-pain-therapy -g rg-pain-therapy \
  --kind SpeechServices --sku F0 -l switzerlandnorth --yes
export AZURE_SPEECH_KEY=$(az cognitiveservices account keys list -n spch-pain-therapy -g rg-pain-therapy --query key1 -o tsv)
```

Stufe F0 ist gratis (500 000 Zeichen neuronale Stimmen pro Monat; alle 27 Blätter brauchen grob 40 000). Pro Abonnement und Region ist nur ein F0-Dienst möglich; gibt es schon einen, dessen Schlüssel verwenden. An den Dienst gehen nur die Texte von L&B, nie Patientendaten.

### 2. MP3s erzeugen

Im Repository auf dem Mac, mit dem Ordner, in dem `exercises-content.json` liegt:

```bash
npm run media:audio -- "<OneDrive>/pain-therapy/exercises/digitalisiert"
```

Standardstimme ist `de-CH-LeniNeural` (Hochdeutsch mit Schweizer Akzent); `--voice de-CH-JanNeural` wählt die männliche Stimme. Vorhandene MP3s bleiben, `--force` ersetzt sie, `--only 2A,2B` erzeugt nur einzelne Übungen (zum Beispiel nach einer Textkorrektur). Das Skript schreibt die MP3s in denselben Ordner.

### 3. Hochladen

Wie die Bilder in Iteration 3, Schritt 2:

```bash
az storage blob upload-batch --account-name <storageAccountName> --auth-mode login \
  -d exercise-media -s "<OneDrive>/pain-therapy/exercises/digitalisiert" --pattern "*.mp3" --overwrite
```

Prüfen: *Katalog → Engpassdehnungen* zeigt bei jeder Übung "Anhören"; ein Klick spielt die Aufnahme. Ersetzte MP3s brauchen keinen Neustart (Browser-Cache höchstens eine Stunde).

## Iteration 8 (Bereiche, Sitzungen, Übungsteile)

4 Bereiche mit je 3 Schmerzbereichen, "Sitzung" statt "Konsultation", Körperseite, Übung = Faszien-Rollmassage (FRM) + Engpassdehnung (Standardübung oder Variante), Selbstausführung pro Tag und Wochentage, "Mein Profil". Kein neuer Parameter, kein Secret, keine Bicep-Änderung.

### 1. Patientendaten löschen (unmittelbar vor dem Deployment)

Die Migration `20261018090000_areas_sessions` bricht ab, solange es Behandlungen gibt (alte Konsultationen lassen sich nicht in das neue Modell übertragen). Deshalb vorher nach dem bestehenden Ablauf löschen (Skript `~/Desktop/pain-therapy-purge` auf dem Mac, nur nach ausdrücklichem OK von Mike Franz; nicht umkehrbar). Katalog, Benutzer und Formulartexte bleiben. Läuft das Deployment ohne Löschen, schlägt der Migrationsjob fehl und die alte Revision bleibt aktiv.

### 2. Medien hochladen

Zusätzlich zu den Bildern und MP3s aus Iteration 3 und 7, im selben flachen Container `exercise-media`:

```
1A-frm.png  1A-std.png  1A-var.png     Bildbänder FRM, Standardübung, Varianten (fehlt eines, zeigt die App das ganze Blatt)
1A-frm.mp3  1A-std.mp3  1A-V1.mp3 …    Audio je Teil und Variante
segments-content.json                  Texte der Teile (= segments.json der Blattanalyse)
```

Die Quelle ist OneDrive `pain-therapy/exercises/analyse-v2`. Die MP3s nach den Korrekturen von Mike neu erzeugen, damit sie zu den Texten passen:

```bash
cd "<OneDrive>/pain-therapy/exercises/analyse-v2"
AZURE_SPEECH_KEY=$(az cognitiveservices account keys list -n spch-pain-therapy -g rg-pain-therapy --query key1 -o tsv) \
  node make-audio.mjs --force
cp segments.json segments-content.json
az storage blob upload-batch --account-name <storageAccountName> --auth-mode login -d exercise-media -s bilder --pattern "*.png" --overwrite
az storage blob upload-batch --account-name <storageAccountName> --auth-mode login -d exercise-media -s . --pattern "*.mp3" --overwrite
az storage blob upload --account-name <storageAccountName> --auth-mode login -c exercise-media -f segments-content.json -n segments-content.json --overwrite
```

Erwartet: 81 Bildbänder, 27 × 2 + 92 = 146 MP3s. Die Variantennummern kommen aus der Id (`1A-V3`) und müssen zu `prisma/catalog/exercise-variants.json` passen.

### 3. Texte einspielen und prüfen

Den Migrationsjob nach dem Upload einmal starten (`az containerapp job start -g rg-pain-therapy -n caj-pain-therapy-migrate`); `catalog:sync` liest `segments-content.json` wie `exercises-content.json`. Fehlt die Datei, bleiben die Texte unverändert.

Prüfen: *L&B Basisdaten* zeigt die 4 Bereiche; *Übungen → 2A* zeigt FRM, Standardübung und Varianten mit Bild und "Anhören". Eine Test-Sitzung mit Körperseite, Verordnung und Wochentagen anlegen, das Übungsblatt drucken und in der Patienten-Zone die Anleitung öffnen. Danach den Testpatienten wieder löschen oder mit Mike Franz abmachen, dass er bleibt.

**Rollback:** nur mit leerer Datenbank sinnvoll (die Migration ist nicht umkehrbar); vorherige Revision aktivieren und Datenbank aus dem Point-in-time-Backup vor der Migration wiederherstellen.

## Iteration 10 (Handschrift in Bemerkungen)

Neu ist die Ressource `di-pain-therapy` (Azure AI Document Intelligence, Stufe F0, Switzerland North, ohne Schlüssel) mit der Rollenzuweisung *Cognitive Services User* für die Identität der Praxis-App. Die App erhält `AZURE_DOCINTEL_ENDPOINT`.

- **Vor dem ersten Deployment:** Die Deploy-Identität muss die Rolle *Cognitive Services User* (`a97b65f3-24c7-4388-baec-2e87135dc908`) zuweisen dürfen. Dafür wird sie in die Bedingung ihrer Rollenzuweisung (Role Based Access Control Administrator, erlaubte Rollen) aufgenommen. Mike Franz hat das am 21.11.2026 freigegeben.
- Ohne diese Freigabe kann man mit `handwritingRecognition=false` deployen. Die Erkennung meldet dann «Erkennung gerade nicht verfügbar», «Handschrift als Bild» funktioniert trotzdem.
- **Kontingent:** F0 bietet 500 Seiten pro Monat und 20 Aufrufe pro Minute. Bei mehr Bedarf setzt man `handwritingSku=S0` (etwa USD 1.50 pro 1000 Seiten).
- Die Migration `20261121090000_handwriting` ergänzt nur Spalten. Der Migrations-Job setzt die Spaltenrechte der Zone neu (`prisma/patient-zone-role.sql`).

## Iteration 12 (Praxen, pain-therapy.online)

Die App wird mandantenfähig (design.md der Änderung `iteration-12-mandanten`). Was sich im Betrieb ändert:

- **Anmeldung ohne Entra:** E-Mail-Code mit Passkey oder Authenticator. Die Entra-App, `Mail.Send` und das Secret `entra-client-secret` werden nach der Umstellung nicht mehr gebraucht (Schritt 5).
- **Datenbank:** Die Praxis-App verbindet sich als Rolle `practice_app` (Key-Vault-Secret `practice-app-database-url`), begrenzt durch Row-Level Security auf die Praxis der Anmeldung. Der Eigentümer (`database-url`) bleibt für Benutzer, Praxen, die Plattform-Funktionen und die Jobs als `DATABASE_ADMIN_URL`.
- **Mail:** nur noch Links, per SMTP über `noreply@pain-therapy.online` bei Infomaniak (`mail.infomaniak.com:465`), Anzeigename = Praxis, Antwort an die Kontaktadresse der Praxis. Keine Anhänge, kein Graph.
- **Neu im Storage Account:** Container `practice-exports` (Export einer Praxis als ZIP, 24 Stunden abrufbar, danach vom 5-Minuten-Job gelöscht).
- **Plattform-Konto:** Solange es keinen Plattform-Admin gibt, lädt der 5-Minuten-Job `admin@pain-therapy.online` ein (`PLATFORM_ADMIN_EMAIL`). Unter `/platform` legt er Praxen an und lädt deren Admin ein.

### 1. Vor dem ersten Deployment (Mike)

1. **GitHub-Secrets** in der Umgebung `production` anlegen:

   | Secret | Wert |
   | --- | --- |
   | `PRACTICE_APP_DB_PASSWORD` | `openssl rand -base64 32 \| tr -d '/+='` |
   | `AUTH_ENCRYPTION_KEY` | `openssl rand -base64 32`, **nie mehr ändern** (alle Authenticator-Apps hängen daran) |
   | `SMTP_PASSWORD` | Gerätepasswort von `noreply@pain-therapy.online` bei Infomaniak (Schlüsselbund) |

   Fehlt eines, bricht der Workflow im ersten Schritt mit *Missing secret* ab, ohne etwas zu ändern.
2. **GitHub-Variablen:** `DOMAIN_MODE` und `ZONE_DOMAIN_MODE` (erst `off`, siehe Schritt 3). Die Variablen `ENTRA_TENANT_ID`, `ENTRA_CLIENT_ID`, `MAIL_SENDER` und das Secret `ENTRA_CLIENT_SECRET` werden nicht mehr gelesen und können nach der Umstellung weg.
3. Optional `what-if` wie in Iteration 4 (mit den drei neuen Secrets als Umgebungsvariablen). Erwartet: *Create* vier Key-Vault-Secrets und Container `practice-exports`; *Modify* beider Container Apps und des Migrations- und Finalize-Jobs. `entra-client-secret` bleibt im Key Vault stehen (Bicep löscht nichts).

### 2. Erstes Deployment: Reihenfolge und Unterbruch

Wie in Iteration 4 startet der Migrationsjob vor Bicep und kennt das Passwort von `practice_app` beim ersten Mal noch nicht. Der Workflow erkennt das (Migrationsjob ohne `PRACTICE_APP_DB_PASSWORD`) und lässt Bicep einmal mit den live laufenden Images vorlaufen. Dabei bekommt die alte Praxis-App schon die neuen Einstellungen (ohne Entra, als `practice_app`) und ist **für einige Minuten nicht erreichbar**, bis Migration und neue Revision durch sind. Das Deployment deshalb zu einer ruhigen Zeit starten.

Die Migration ordnet alle bestehenden Daten der Praxis «Pain Therapy Falera» zu. Bestehende Anmeldungen und Sitzungen gelten nicht mehr; alle melden sich neu per Einladung an.

**Passkeys hängen am Hostnamen** (`AUTH_URL`). Solange `DOMAIN_MODE` nicht `bind` ist, läuft die App unter `pain-therapy.ayanta.ch`; dort angelegte Passkeys funktionieren nach dem Wechsel nicht mehr (Authenticator-Codes schon). Deshalb Schritt 3 erledigen, bevor Chrissie eingeladen wird.

### 3. DNS bei Swizzonic und Hostnamen

Werte aus den Bicep-Ausgaben (`az deployment group show -g rg-pain-therapy -n main --query properties.outputs`):

| Typ | Name | Wert |
| --- | --- | --- |
| A | `@` (pain-therapy.online) | Ausgabe `environmentStaticIp` |
| TXT | `asuid` | Ausgabe `customDomainVerificationId` |
| CNAME | `www` | Ausgabe `appFqdn` |
| TXT | `asuid.www` | `customDomainVerificationId` |
| CNAME | `patient` | Ausgabe `zoneFqdn` |
| TXT | `asuid.patient` | `customDomainVerificationId` |

MX, SPF, DKIM und DMARC für Infomaniak bleiben unverändert. Sobald alles auflöst: `DOMAIN_MODE` und `ZONE_DOMAIN_MODE` = `add`, Workflow starten; dann beide `bind`, Workflow erneut starten. Mit `bind`:

- `AUTH_URL` wird `https://pain-therapy.online`; `pain-therapy.ayanta.ch` und `www` leiten mit 308 dorthin weiter (`src/lib/legacy-host.ts`).
- Neue Links an Patient:innen gehen auf `patient.pain-therapy.online`. `patient.pain-therapy.ayanta.ch` bleibt gebunden und bedient alte Links, bis der letzte abgelaufen ist (höchstens 6 Monate), danach `ZONE_CUSTOM_DOMAIN_MODE` = `off`.

### 4. Inbetriebnahme

1. Spätestens 5 Minuten nach dem Deployment geht die Einladung an `admin@pain-therapy.online`. Annehmen, Passkey oder Authenticator einrichten.
2. Unter `/platform` bei «Pain Therapy Falera» Chrissie (`christina.franz@pain-therapy.online`) als Praxis-Admin einladen.
3. Zum Prüfen der Trennung eine «Test-Praxis» mit Admin `test-therapist@pain-therapy.online` anlegen.

### 5. Aufräumen nach der Abnahme

- Entra-App «Ayanta Schmerztherapie» und die Graph-Berechtigung `Mail.Send` der Managed Identity samt Application Access Policy entfernen ([entra.md](entra.md), gilt nur noch historisch).
- Key-Vault-Secret `entra-client-secret` löschen: `az keyvault secret delete --vault-name <keyVaultName> -n entra-client-secret`.
- GitHub: `ENTRA_TENANT_ID`, `ENTRA_CLIENT_ID`, `MAIL_SENDER`, `ENTRA_CLIENT_SECRET` löschen.
- DMARC bei Swizzonic von `p=none` auf `p=reject`, sobald der Versand stabil läuft.

**Rollback:** vorherige Revision aktivieren genügt nicht, weil die Migration Spalten und RLS ergänzt hat und die alte App Entra und Graph braucht. Im Notfall: Commit vor Iteration 12 erneut deployen mit den alten Variablen und Secrets; die neuen Spalten stören die alte Praxis-App nicht, und RLS greift für den Eigentümer nicht. Die alte Patienten-Zone sieht unter RLS ohne Praxis-Kontext dagegen nichts mehr; für einen Rollback der Zone müsste RLS der Zonen-Tabellen vorübergehend abgeschaltet werden.

## Iteration 15 (Behandlungslage, Audio in drei Sprachen, Fotos per Smartphone, FRM verordnen)

Zwei Migrationen (`20261122090000_iteration_15`, `20261122090100_photo_handoff`) und `catalog:sync` (Behandlungslagen) laufen im Migrationsjob wie immer. Kein neues Secret in Azure, keine Bicep-Änderung. Die Seite `/foto/<token>` ist ohne Anmeldung erreichbar, nimmt aber nur Fotos an (15 Minuten, 10 Fotos, 30 Versuche pro IP und Stunde). Nicht gespeicherte Fotos löscht der bestehende Job `caj-pain-therapy-finalize` nach 24 Stunden.

### Aufnahmen Englisch und Mundart

Bis die Dateien hochgeladen sind, spielt die App Hochdeutsch und zeigt «Mundart folgt» bzw. «Englisch folgt». Auf dem Mac im Repository, mit den Texten im Ordner `analyse-v2` (`segments-content.en.json`, `segments-content.gsw.json`, gleicher Aufbau wie `segments.json`):

```bash
# Englisch: Azure AI Speech F0, en-GB-SoniaNeural
AZURE_SPEECH_KEY=$(az cognitiveservices account keys list -n spch-pain-therapy -g rg-pain-therapy --query key1 -o tsv) \
  npm run media:audio-parts -- "<OneDrive>/pain-therapy/exercises/analyse-v2/segments-content.en.json" --lang en
# Mundart: Google Gemini TTS (Schlüssel aus Google AI Studio, nur im Schlüsselbund), braucht ffmpeg (brew install ffmpeg)
GEMINI_API_KEY=… npm run media:audio-parts -- "<OneDrive>/pain-therapy/exercises/analyse-v2/segments-content.gsw.json" --lang gsw
```

Die Dateien heissen `<name>.en.mp3` und `<name>.gsw.mp3` (zum Beispiel `2A-frm.gsw.mp3`) und kommen in denselben Container:

```bash
az storage blob upload-batch --account-name <storageAccountName> --auth-mode login \
  -d exercise-media -s "<OneDrive>/pain-therapy/exercises/analyse-v2" --pattern "*.??*.mp3" --overwrite
```

An die Sprachdienste gehen nur die L&B-Texte, nie Patientendaten. Chrissie hört die Mundart-Dateien ab; einzelne lassen sich mit `--only 2A --force` neu erzeugen.

## Iteration 17 (Datenschutz-Vorlage, Nutzung pro Praxis, Modelle)

Keine neuen Geheimnisse und keine neue Infrastruktur. Die Migration `20261125090000_plans_consent_fields` legt die Modelle
«Freemium» (20 Patient:innen, seit 23.12.2026 10) und «Unlimited» an, setzt `prc_falera` auf Unlimited, alle anderen Praxen auf Freemium,
und füllt die verantwortliche Person mit der ersten aktiven Praxis-Admin. Die Rollenskripte geben der Patienten-Zone
Strasse, PLZ, Ort und verantwortliche Person der Praxis frei und entziehen der Praxis-App das Schreiben in `Plan`.

Nach dem Deployment:

1. Plattform-Seite: Karten zeigen «Zuletzt angemeldet», «Zuletzt geändert», die Zähler und das Modell. Unter «Modelle»
   weitere Modelle anlegen (Name, Limite oder leer für unbegrenzt).
2. Falera: unter «Formulartexte» erscheint «Neue Vorlage verfügbar». «Als neue Version übernehmen», Text prüfen und
   veröffentlichen. Seit Iteration 18 mit «Bei der nächsten Behandlung oder Sitzung», dann bleiben bestehende
   Unterschriften gültig.
3. Unter «Praxis» die verantwortliche Person (Datenschutz) prüfen.

Gezählt werden Patient:innen mit unterschriebenem Formular (auch deaktivierte), Behandlungen mit mindestens einer
Sitzung und Sitzungen mit Datum bis heute. Bei erreichter Limite ist nur «Neuer Patient» gesperrt; der Plattform-Admin
erhält einmal eine E-Mail.

## Iteration 18 (neue Formularversion bei der nächsten Behandlung oder Sitzung)

Keine neuen Geheimnisse und keine neue Infrastruktur. Die Migration `20261126090000_consent_next_visit` ergänzt nur
Spalten: `ConsentTextVersion.resignRequired` (bestehende Versionen `true` über den Spalten-Default, weil die Tabelle
unveränderbar ist; neue Versionen standardmässig `false`) und `Patient.signatureRequiredVersion`. Der Migrations-Job
gibt beide Spalten der Patienten-Zone zum Lesen frei (`prisma/patient-zone-role.sql`). Am Status bestehender
Patient:innen ändert sich nichts.

Nach dem Deployment unter «Formulartexte» eine neue Version mit «Bei der nächsten Behandlung oder Sitzung»
veröffentlichen: Der Hinweis zeigt, wie viele die neue Version bei der nächsten Behandlung oder Sitzung unterschreiben.
Öffnet man für eine solche Person «Neue Behandlung» oder «Neue Sitzung», wird die Unterschrift verlangt (Verlauf:
«Neue Unterschrift verlangt»).

## Nach dem Go-live

- **Aufbewahrung sperren:** Die Retention-Policy des Containers `signed-documents` ist zunächst entsperrt, damit sie korrigiert werden kann. Nach der Abnahme sperren (nicht umkehrbar):
  ```bash
  az storage container immutability-policy lock --account-name <storageAccountName> -c signed-documents \
    --if-match $(az storage container immutability-policy show --account-name <storageAccountName> -c signed-documents --query etag -o tsv)
  ```
- **Formulartexte:** Version 1 wird beim ersten Aufruf automatisch angelegt. Vor dem Go-live die Texte rechtlich prüfen lassen und unter *Formulartexte* eine neue Version veröffentlichen.
- **Entwickler-Anmeldung:** ist in Azure immer aus (`CONTAINER_APP_NAME` ist gesetzt), auch wenn `AUTH_DEV_LOGIN` versehentlich gesetzt wäre.

## Offene Punkte

- Datenbankzugriff per Entra-Token statt Passwort, sobald Prisma Token-Erneuerung unterstützt; bis dahin Passwort im Key Vault und Rotation per neuem Deployment.
- Netzwerkisolation (VNet-Integration, Private Endpoints für Postgres, Storage, Key Vault), falls Ayanta das für Gesundheitsdaten verlangt. Die Container Apps Umgebung müsste dazu mit VNet neu angelegt werden.
- Läuft der bestehende Ayanta-Container als App Service statt Container App, ändern sich nur Bicep und Workflow (design.md, offene Fragen).
