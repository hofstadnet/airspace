# airspace

Den felles luftromstjenesten for hofstad.net. Workeren `hofstadnet-airspace` henter luftrommet (CTR, TMA, CTA,
restriksjons- og fareområder, militære øvingsområder, TIZ og luftsportsområder) for landene i oppsettet én gang i
døgnet for Norden og én gang i uka for resten av verden, kontrollerer det mot en annen kilde og gir det til Flylogg og Været. Alle sidene viser derfor det samme
luftrommet, og nøkkelen og hentingen ligger bare her ([beslutning 0001](docs/decisions/0001-felles-luftromstjeneste.md)).

```
kilden ──(Norden daglig, ellers ukentlig, nøkkel)──► hofstadnet-airspace ──► D1 (sonene, oppsettet)
kontrollkilden ────────────────────────────────────►        │
                                                            ├── RPC AirspaceApi ──► Flylogg (flights), Været (wx)
                                                            └── /v1/ med token ───► sider utenfor kontoen
```

- **Status:** etter hver kjøring sendes et sammendrag til den felles statussiden (hofstadnet-status/1 over service
  binding `STATUS`, `src/status.js`): om hentingen gikk, hvor mange land som er ferske, når den sist gikk og neste
  kjøring. Jobbene er merket som hentinger (`fetch`, med navnene Luftrom, NOTAM og Kontroll mot AIP) til «Henter nå» på
  statussiden. Aldri hvilke land som feiler, kildenavn eller adresser. Den samlede tilstanden er `ok` bare når alle
  kritiske deler er friske: sonene, NOTAM når de vises for sidene (`show`), og AIP-kontrollen når den er satt opp. En av
  dem gammel eller feilet gir `degraded`, ingen soner gir `down` (`overall()` i `src/status.js`).
- **Hva som sendes ut:** ingenting om brukerne. Hentingen er den samme uansett hvem som bruker tjenesten, og oppslagene fra sidene går over
  service binding inne i Cloudflare.
- **Kilden** og kontrollkilden står bare i D1 (`app_kv`), aldri i repoet ([docs/oppsett.md](docs/oppsett.md)).
  Krediteringen kommer derfra og skal vises ved sonene, med teksten om at AIP og NOTAM gjelder (`notice`).
- **Kontrollen:** soner der kildene er uenige, merkes (`check`), og den laveste nedre grensen gjelder. Soner som bare
  finnes i kontrollkilden, kan tas med som ubekreftede (`addMissing`, av og på i D1).
- **AIP:** den offisielle publikasjonen hentes ved hver ny utgave og går foran begge kildene. Omriss, høyder og klasse
  rettes der AIP har rene omriss, områder som mangler, legges til, og resten merkes «avviker fra AIP» (`aip` i D1,
  `src/aipfetch.js`, `src/aip.js`).
- **Hvem man ringer:** tårnene og AFIS-enhetene med telefonnummer leses fra AIP ved hver utgave og kobles til
  kontrollsonene og TIZ-ene de har ansvaret for (`src/contacts.js`, `app_kv` `contacts:XX`). `contacts` gir sonene nær
  et punkt med enheten, og `units` hele lista per land. Finnes ingen enhet, er `unit` null, og sidene sier at nummeret
  mangler.
- **Kontrakten** for RPC-en: [contracts/rpc/AirspaceApi.json](contracts/rpc/AirspaceApi.json).
- **Dekningen** står i hvert svar (`coverage`: full, partial, unknown eller none, og `truncated` og `old`). Sidene sier
  «ingen soner» bare ved `full`.
- **Når tjenesten er nede**, viser sidene det siste de hentet, med tidspunktet (`at`).
- **Sikkerhetskopi:** hver natt fra kl. 02:20 UTC, i en egen kjøring utenom hentingen, skrives oppsettet og det som er hentet fra AIP (`app_kv`) og NOTAM til R2
  (bøtta `airspace-backup`, `src/backup.js`), og sonene én gang i uka. Kopiene beholdes i 35 dager og kopieres kryptert
  ut av Cloudflare av jobben i [hofstadnet/operations](https://github.com/hofstadnet/operations) (`offsite.json`). Se
  «Gjenoppretting» i [docs/oppsett.md](docs/oppsett.md).

## Publisering og kontroll etterpå

`deploy` i `.github/workflows/ci.yml` publiserer fra `main`. Før publiseringen lagres versjonen som kjører. Etterpå
kontrolleres det at den nye versjonen kjører (`wrangler deployments status`), og at den første faste kjøringen i den
nye versjonen går uten unntak og innenfor grensene for CPU og minne (`scripts/watch-version.mjs`, som følger versjonen
med `wrangler tail` i høyst 6½ minutt og bare skriver antall til loggen). Feiler noe av dette, settes Workeren tilbake
til versjonen fra før, og jobben blir rød. Databasen endres ikke: skjemaet utvides bare (`ensureSchema`), så den forrige
versjonen virker mot det. Kan ikke `wrangler tail` startes, eller kommer ingen fast kjøring i tide, gir kontrollen en
advarsel og setter ikke noe tilbake. Feil i hentingen som kilden står for (svar med feil), fanges i koden og vises på
statussiden, ikke her.

## Kom i gang

```
npm ci
npm run test:unit
npm run dev        # http://localhost:4344, tom database. Oppsettet legges inn som i docs/oppsett.md.
```

Første gang i GitHub: [docs/oppsett.md](docs/oppsett.md) (miljø, token, nøkkel). Publiseringen skjer fra `main`
(`.github/workflows/ci.yml`).

## Sikkerhet

Se [SECURITY.md](SECURITY.md).
