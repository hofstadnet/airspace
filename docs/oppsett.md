# Oppsett

## GitHub (én gang)

Repoet lages fra `hofstadnet/repo-template` og må være offentlig (miljøer på GitHub Free). Kjør så i mappen til
repoet, i vanlig Windows PowerShell:

```
gh auth login
powershell -ExecutionPolicy Bypass -File scripts\setup.ps1 -TermsFile <sti til ordlista over kildenavn>
```

Skriptet lager miljøet `production` (bare `main`), kopierer `CLOUDFLARE_ACCOUNT_ID` fra wx og spør om nøkkelen til
kilden (`SOURCE_KEY`). Det du skriver, vises ikke og lagres ikke på PC-en. Tokenet `airspace-deploy` lager og fornyer
fornyeren (hofstadnet/token-rotator) med rettighetene i `tokens.json` der, som er den eneste lista: Individual Workers
Editor bare for Workeren `hofstadnet-airspace`, og D1 Read. Mangler det, lager fornyeren det neste natt, eller det lages
for hånd fra samme liste med `scripts/tokens.mjs` der (se `docs/drift.md` i token-rotator).

| Hemmelighet | Hvor | Hva |
| --- | --- | --- |
| `CLOUDFLARE_DEPLOY_TOKEN` | production | publiserer Workeren og finner databasen |
| `SOURCE_KEY` | production | nøkkelen til kilden, legges i Workeren ved hver publisering |
| `SOURCE_TERMS` | repo | ordlista over kildenavn for `npm run check` (uten tilgang til noe) |

Repovariabler: `CLOUDFLARE_ACCOUNT_ID`, og `DEPLOY_PAUSED=true` for å stoppe publiseringen.

## Oppsettet i D1

Databasen `hofstadnet-airspace` lages én gang fra PC-en, før første publisering:
`npx wrangler d1 create hofstadnet-airspace --location weur`. Publiseringen kan bare lese D1. Oppsettet legges i `app_kv` (kolonnene `k`, `v` som JSON og
`at` i ms), for eksempel med `wrangler d1 execute hofstadnet-airspace --remote --command "…"`. Verdiene under er
oppdiktet.

`source`: kilden.

```json
{
  "url": "https://source.example.invalid/api/airspaces",
  "format": "enum-list",
  "countries": ["NO", "SE", "FI"],
  "more": "*",
  "auth": { "header": "x-key" },
  "credit": { "label": "Kilden", "href": "https://source.example.invalid/", "license": "CC BY-NC 4.0",
              "licenseHref": "https://license.example.invalid/" }
}
```

- `format: enum-list`: sider med `items`, `totalPages`, typene og klassene som tall, og grensene som
  `{ value, unit, referenceDatum }` (se `src/zones.js`). Spørringen får `country`, `page` og `limit`.
- `countries`: landene som betyr mest, hentet på nytt når de er over 20 timer gamle. `more`: de andre landene, hentet
  når de er over 7 dager gamle, enten som en liste eller `"*"` for alle (`src/countries.js`). Land uten soner lagres
  som tomme. `pagesPerRun` (standard 30, høyst 40) er hvor mange sider som hentes per kjøring, så hele verden blir
  hentet over noen timer uten å gå over grensen for kall i Workers.
- `auth`: `{ "header": "<navn>" }` eller `{ "query": "<navn>" }`. Nøkkelen er `SOURCE_KEY`.

`control`: kontrollkilden (valgfri). Den merker soner der kildene er uenige (`check`), og ved uenighet om nedre grense
gjelder den laveste til det er avklart.

```json
{ "url": "https://control.example.invalid/zones.geojson", "format": "props-m", "countries": ["NO"],
  "addMissing": true, "credit": { "label": "<navn>", "href": "https://control.example.invalid/" } }
```

- `format: props-m`: GeoJSON med `name`, `class`, `from (m amsl)` og `to (m amsl)` i egenskapene.
- `addMissing`: med `true` tas soner som bare finnes i kontrollkilden, med som ubekreftede (`unconfirmed`), og appene
  merker dem «Ubekreftet, sjekk AIP». Sett `false` (eller fjern feltet) for å slå det av. Det gjelder fra neste
  henting av landet.
- `verified`: klasser vi har sjekket selv i AIP, `[{ "name": "<navn på sonen>", "cls": "D", "aip": "<utgave>" }]`. Er
  kildene uenige om klassen, og vår klasse stemmer med den sjekkede, varsles det ikke. Gjelder fra neste henting.
- `credit`: krediteringen for kontrollkilden. Den kommer som `controlCredit` i svar som har ubekreftede soner.

`aip`: den offisielle publikasjonen (AIP) per land (valgfri). Den går foran begge kildene: sonene rettes der AIP gir
et rent omriss (bare rette linjer mellom hjørnene), og merkes ellers (`check.about: "aip"`).

```json
{ "pagesPerRun": 8,
  "countries": { "XX": {
    "index": "https://aip.example.invalid/history.html", "current": "Currently Effective",
    "codes": ["XXD", "XXR", "XXP", "XXT"],
    "pages": [{ "path": "eAIP/XX-ENR-5.1-en.html", "format": "sd" },
              { "path": "eAIP/XX-ENR-5.2-en.html", "format": "sd", "type": "MTA" },
              { "path": "eAIP/XX-ENR-5.1-en.html", "format": "rows", "desig": "XX[RDP]\\s?\\d+[A-Z]?" },
              { "path": "eAIP/XX-GEN-3.3-en.html", "format": "units" }],
    "menu": { "path": "eAIP/XX-menu-en.html", "match": "XX-AD-2\\.[A-Z]{4}", "format": "sd" } } } }
```

- `index` er siden som lister utgavene, og `current` teksten foran gjeldende utgave. Første lenke etter den er utgaven,
  og `path` er relativt til mappen den ligger i. Indeksen sjekkes hver 6. time.
- `format: sd`: verdiene står i `<span class="SD">` med feltnavnet i `sdParams` (hjørner, høyder, klasse). `format:
  rows`: tabellrader som starter med betegnelsen (`desig`), med hjørnene i teksten og uten høyder.
- `format: units`: tabellen over enhetene (tårn, AFIS) med telefon. Hver rad har navnet og typen til enheten
  (`TUNIT`), numrene (`TTEL_CONTACT;TXT_PHONE`) og AFS-adressen, der de fire første bokstavene er stedet. På
  flyplassenes sider (`menu`) står enheten rett foran sonen den har ansvaret for, og stedet tas fra adressen til siden
  (`…-XXAA-en-GB.html`). Når utgaven er komplett, lagres telefonlista i `contacts:XX` (`src/contacts.js`).
- `contacts_extra` (valgfri): numre som ikke står i AIP, for eksempel et nummer klubben har fått oppgitt:
  `{ "XX": { "XXAA": [{ "text": "+47 00 00 00 00", "label": "Oppgitt til klubben", "type": "TWR" }] } }`. De vises
  ved siden av AIP-numrene, merket med `label`, aldri i stedet. Numrene står bare i D1, ikke i repoet.
  De går til alle som ser telefonlista i Flylogg og Været og til alle med token til `/v1/contacts` og `/v1/units`,
  så bare numre som kan vises for alle, legges her (for eksempel numre som alt står på en åpen side), aldri
  private mobilnumre.
- Endres `pages` eller `menu`, hentes gjeldende utgave på nytt ved neste kjøring, uten å vente på neste utgave.
- `type` gir typen til områdene med kode på siden (for eksempel `MTA` for øvingsområdene). `menu` legger til alle
  sidene i menyen som passer `match` (flyplassene).
- `codes`: betegnelsene AIP dekker fullt ut. En sone med en slik betegnelse som ikke står i AIP, merkes `mangler`
  (det kan være et tillegg, AIP SUP).
- Sidene hentes `pagesPerRun` om gangen over flere kjøringer (`aip:XX` viser hvor langt den har kommet, og
  `aip:XX:<n>` har områdene per side). En ny utgave tas i bruk først når alle sidene er hentet, og da hentes landet
  på nytt. Hva som ble rettet, lagt til og merket, står i `check` under `aip`.
- Alt går av seg selv: ingen utgave legges inn for hånd. Statussiden får jobben `aip`: `late` når indeksen ikke er
  sjekket på 2 døgn, `failed` når siste forsøk feilet. Er utgaven ikke bekreftet på 28 døgn (en AIRAC-syklus), brukes
  den ikke lenger, så gamle data ikke vises som gjeldende. Da står `stale` under `aip` i `check`.
- Kontrollen kan ikke rette omriss med buer, sirkler eller grenser langs kysten eller riksgrensen. De merkes med
  største avstand i km (`was`).

`tokens`: tokenene for `/v1/` (valgfri): `{ "<navn>": "<SHA-256 av tokenet i hex>" }`. Selve tokenet gis til den som
skal bruke det, og står ikke noe sted her.

Land uten kontroll og AIP skrives side for side mens de hentes, så store land ikke må ligge i minnet samtidig. Den nye
utgaven av landet tas i bruk først når alle sidene er skrevet. Sidene må komme som en hel rekke: en tom side før den
siste, eller et antall sider (`totalPages`) som endrer seg underveis, er en feil, og den forrige utgaven beholdes. Det samme
gjelder en side som sier at den er en annen side enn den som ble bedt om (`page`), samme sone på flere sider, og færre
lagrede rader enn skrevne (like id-er). Det
gjelder begge veiene, med og uten kontroll og AIP.

Hentingen kjører hver time. Et land som feiler, prøves igjen tidligst etter 6 timer. Forsøket noteres før hentingen (`failed`, «avbrutt»), så en kjøring som stopper underveis (for lite minne med store soner), ikke prøver landet igjen hver time: ventetiden dobles for hvert avbrutte forsøk (høyst 7 døgn), og sidene halveres (høyst ned til 50 soner). Sidestørrelsen som virket, står i `page_size`. Hver kjøring noteres i `last`, også når ingenting skulle hentes (`fresh`), så Status ser at jobben går. NOTAM-sammendraget sendes ved full henting, ved feil og én gang til når hentingen går igjen etter en feil. Svarer ikke kontrollkilden (`control`), beholdes forrige utgave av landene den dekker i opptil 3 døgn, så sonene som bare finnes der, ikke forsvinner; etter det hentes landet uten kontrollen. Etter at `source` er lagt inn, kan
den startes med en gang ved å publisere på nytt (Actions → Build → Run workflow) og vente på neste kjøring, eller
lokalt med `curl "http://localhost:4344/__scheduled"` under `npm run dev`.

## NOTAM

NOTAM blir en egen del av tjenesten. Nøklene lagres med `scripts/notam-keys.ps1 -Env test` (eller `-Env prod`) som
hemmeligheten `NOTAM_KEY_TEST` eller `NOTAM_KEY_PROD` i miljøet `production`, på formen `KEY:SECRET`, og sendes til
Workeren ved hver publisering. Adressene og hvilket miljø som brukes, står i `app_kv` «notam», aldri i repoet. NOTAM
fra testmiljøet vises aldri som ekte NOTAM i sidene.

Første steg er en måling av dekningen (`src/notam.js`): ett spørsmål per region i `firs`, sted i `locations` og punkt
i `points`, med antall, regionene og når den nyeste ble endret. Den kjøres høyst én gang i døgnet, eller ved neste
kjøring når `probeNow` er `true`, og lagres i `app_kv` «notam_probe».

```json
{ "use": "test", "test": { "token": "https://notam.example.invalid/auth/token", "api": "https://notam.example.invalid/api" },
  "prod": { "token": "…", "api": "…" }, "firs": ["ENOR", "ESAA", "EFIN"], "locations": ["ENEV"],
  "points": [{ "lat": 68.8, "lon": 16.5, "nm": 50 }], "probeNow": true, "sync": true, "show": false, "prefixes": ["EN", "ES", "EF"],
  "credit": { "label": "…", "href": "https://…" }, "notice": "…" }
```

Hentingen (`src/notams.js`, hvert 5. minutt når `sync` er `true`):

- **Full henting** én gang i døgnet: hele klassen INTERNATIONAL som én fil, lest bit for bit. Bare NOTAM der stedet
  eller regionen begynner med et prefiks i `prefixes`, lagres, som en ny generasjon i tabellen `notams`. Den byttes inn
  først når fila er lest ferdig og JSON-en er lukket: en fil som slutter midt i (avkortet uten feil i overføringen),
gir en feil, og resten av den nye generasjonen slettes. Antallet er det som faktisk er lagret (unike id-er i
generasjonen), ikke det som er lest: samme id flere ganger blir én rad, og kopiene står i «notam_state» (`dup`). Gir fila under halvparten så mange NOTAM som sist (minst 50),
beholdes den forrige generasjonen; gir neste fulle henting omtrent like få, tas den i bruk. Full henting gjøres også når siste endringshenting er over 23 timer gammel, fordi
  kilden bare ser 24 timer tilbake, og når `use` er byttet. Endringene etter en full henting tas fra den nyeste
  endringen i fila, fordi fila kan være laget en stund før den hentes. Kilden tillater én full henting per døgn, også når den
  feiler, så forsøket lagres før fila hentes (`fullTry`), og et nytt forsøk i samme miljø venter et døgn. Imens
  fortsetter endringene hvis de vi har, er under et døgn gamle.
- **Ugyldige poster** (ikke JSON eller uten id) telles. I den fulle fila tåles høyst 5 eller 0,1 % (og aldri over en
  tidel), og antallet står i «notam_state» (`bad`). I endringene gjør én ugyldig post hele svaret ugyldig. Et svar med
  `status` ulik `Success` er en feil, også med HTTP 200. En tom liste med endringer er gyldig.
- **Endringer** ellers: alt som er endret siden forrige henting, med ett minutts overlapp. Kansellerte fjernes. Et
  svar som ikke er JSON eller mangler lista (`data.geojson`), er en feil og ikke «ingen endringer»: `deltaAt` og
  `syncAt` blir stående, så neste kall henter fra samme sted, og `updatedAt` og `stale` viser hvor gammelt det er.
  Utløpte kommer ikke med i endringene. Oppslaget tar bare med NOTAM som fortsatt gjelder ut fra sluttiden, og de
  fjernes ved neste fulle henting.
- `app_kv` «notam_state» har generasjonen og tidene, «notam_last» siste kjøring. Statussiden får jobben `notam`
  (sen etter 30 minutter). Når NOTAM vises (`show`), gjør en sen, feilet eller aldri kjørt NOTAM-jobb hele tjenesten
  `degraded` på statussiden, også om sonene er ferske.

Oppslaget `notams({ bbox, locations, firs })` gir `available: false` med en grunn til `show` er `true` og `use` er
`prod`. Da skal sidene si at NOTAM mangler, aldri at det ikke finnes noen. `updatedAt` og `stale` (over 30 minutter
gammelt) skal alltid vises.

## Når noe er galt

- `info()` over RPC-en (eller `/v1/info`) viser når hvert land sist ble hentet, land som feilet (`failed`), siste kjøring og sammendraget fra
  kontrollen: hvor mange soner som ble sammenlignet, hvilke som er uenige, og soner som bare finnes i kontrollkilden.
- Et land med under halvparten så mange soner som sist lagres ikke. Det gamle gjelder til neste vellykkede henting.

## Gjenoppretting

Kopien ligger i R2 i `airspace-backup/backup/<dag>/` (og kryptert utenfor Cloudflare, se `docs/restore-drill.md` i
hofstadnet/operations). Hver dag har `manifest.json` med skjemaet, antall rader og SHA-256 for hver del. `app_kv` og
`notams` er med hver dag, `zones` bare i kopien én gang i uka (`tables` i manifestet sier hva som er med).

1. Hent mappa for dagen (for eksempel med `wrangler r2 object get` eller fra `restore-drill.mjs --behold` i operations).
2. Lag SQL-en. Skriptet kontrollerer hver del mot manifestet og stopper ved avvik:

   ```powershell
   cd D:\git\hofstadnet\airspace
   node scripts\restore.mjs D:\gjenoppretting\airspace\backup\2027-01-04 D:\gjenoppretting\airspace.sql
   ```

   `--uten zones` tar bare oppsettet og NOTAM; sonene hentes da på nytt fra kilden de neste timene.
3. Prøv alltid på en testdatabase først (`npx.cmd wrangler d1 create restore-drill-airspace`, så
   `npx.cmd wrangler d1 execute restore-drill-airspace --remote --file …`), sammenlign antall rader, og slett den.
4. Mot driften: `npx.cmd wrangler d1 execute hofstadnet-airspace --remote --file …`. SQL-en tømmer tabellene som er
   med i kopien først. For feil som nettopp har skjedd, er tidsreisen i D1 bedre (`wrangler d1 time-travel restore`,
   30 dager tilbake, på minuttet).

Bøtta lages av `scripts/backup-buckets.mjs` i hofstadnet/operations, som også gir lesetokenet for kopien utenfor
Cloudflare tilgang til den. Den må finnes før første publisering med sikkerhetskopien.
