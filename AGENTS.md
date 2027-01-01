# AGENTS.md

Instruksjoner for kodeagenter og andre som jobber i repoet. Beskrivelsen av prosjektet står i [README.md](README.md).

## Prosjektet

Den felles luftromstjenesten (Cloudflare Worker `hofstadnet-airspace`): henter luftrommet (Norden daglig, resten av verden ukentlig), lagrer det
i D1 og gir det til Flylogg og Været over service binding (RPC `AirspaceApi`).

## Kommandoer

| Kommando | Når |
|---|---|
| `npm ci` | Etter kloning og etter endringer i `package-lock.json` |
| `npm run test:unit` | Etter endringer i `src/`, `contracts/` eller `scripts/` |
| `npm run check` | Før hver pull request: stopper ukjente adresser og id-er, og kildenavn når ordlista finnes (`SOURCE_TERMS` eller `.source-terms`) |
| `npm run dev` | Lokalt på http://localhost:4344/ |

## Regler

- Følg de felles retningslinjene i https://github.com/hofstadnet/guidelines.
- Alle endringer går via pull request med grønne sjekker. Ikke push til `main`.
- Oppdater dokumentasjonen i samme pull request som endringen.
- **Ingen kilder i repoet**: navn, adresser og vilkår for kilden og kontrollkilden står bare i D1 (`app_kv`) og
  nøkkelen i hemmeligheten `SOURCE_KEY`. Ikke i kode, filnavn, tester, commits, PR-titler og -tekster eller grennavn.
  Formatene heter etter formen (`enum-list`, `props-m`). Tester bruker oppdiktede soner og adresser på
  `example.invalid`.
- Ingen hemmeligheter, tokens eller private opplysninger i repoet. Repoet er offentlig.
- Alt som går ut av RPC-en og `/v1/`, følger [kontrakten](contracts/rpc/AirspaceApi.json). Nye felt legges inn der og
  i `src/api.js` i samme pull request. Endringer som bryter, får en ny versjon, og Flylogg og Været oppdateres samtidig.
- Svarene skal alltid ha med `credit` og `notice`, og sidene skal vise dem: lisensen krever kreditering, og dataene
  kan være ufullstendige.
- Logger har aldri hvem som spør, posisjoner, adresser eller innhold fra forespørselen. Bare land, antall og status.
- Endringer i Cloudflare gjøres i `wrangler.jsonc` eller arbeidsflyten, aldri i dashbordet.
- Personvernet står i avsnittet Luftrom på personvernsiden til appen (`src/personvern-tekst.js` i hofstadnet/app,
  https://app.hofstad.net/personvern/#luftrom). Endres det som lagres eller tjenestene som brukes, lages en pull request der samtidig.
- Arbeidsflyter: actions låst til SHA med versjonen i en kommentar, minst mulig `permissions`, og tokenene bare i
  miljøet `production`.
- Innstillingene i GitHub (regelsett, påkrevde sjekker, miljøer, variabler) endres i `github.json` i
  [hofstadnet/operations](https://github.com/hofstadnet/operations), ikke i nettleseren.
- Valg som binder tjenesten for lengre tid, får et beslutningsnotat i [docs/decisions/](docs/decisions/).
