# 0001 Felles luftromstjeneste

Dato: 26.12.2026. Status: vedtatt.

## Bakgrunn

Flylogg brukte tre kilder for luftrom (en fil nær klubbens flysteder, en fil tolket fra AIP for hele Norge og en
appkobling utenfor), og Været hadde ikke luftrom. Eieren ville ha én felles tjeneste som begge spør, ikke flere av samme
slag, og at tjenestene holdes adskilt.

## Valg

- Eget repo og egen Worker (`hofstadnet-airspace`), uten offentlig adresse. Flylogg og Været spør over service binding
  (RPC `AirspaceApi`). Sider utenfor kontoen kan få et token for `/v1/` senere.
- Én kilde med åpent API og nøkkel, hentet én gang i døgnet for landene som betyr mest og én gang i uka for resten av verden, og lagret i D1. Kontrollen mot en annen kilde
  merker soner der de er uenige, men den andre kilden vises aldri.
- Hvert land byttes helt eller ikke i det hele tatt (generasjoner i D1): alle sidene må komme, uten tomme sider før den
  siste, og et svar med under halvparten så mange soner som sist lagres ikke.
- Databasen lages av publiseringen med navnet i `wrangler.jsonc`. Tjenesten har ingen Access-app eller annen
  infrastruktur, så det trengs ikke OpenTofu her.
- NOTAM skal inn som egen modul i samme tjeneste når det finnes en lovlig kilde med API.

## Følger

- Alle sidene viser det samme luftrommet, med samme kreditering og merknad om at AIP og NOTAM gjelder.
- Stopper tjenesten, viser sidene det siste de hentet, med tidspunktet.
