# Pörssärin Shelly-ohjausskripti 2.0

[Ohjausskripti](release/porssari-main-script.js) hakee Pörssäristä kanavakohtaiset aikataulut ja kytkee Shellyn releet niiden mukaan. Voit muuttaa ohjausasetuksia Pörssärissä muokkaamatta skriptiä.

## Käyttöönotto

Tarvitset skriptejä tukevan Shelly-laitteen, jossa on laiteohjelmisto 1.0.3 tai uudempi.

1. Lisää Shelly Pörssärin laitehallintaan ja määritä ohjattavien kanavien asetukset. Katso [Pörssärin käyttöönotto-ohjeet](https://docs.porssari.fi/).
2. Kopioi [ohjausskriptin lähdekoodi](release/porssari-main-script.js) Shellyn skriptieditoriin ja tallenna se.
3. Käynnistä skripti ja ota automaattinen käynnistys käyttöön, jotta ohjaus jatkuu myös sähkökatkon jälkeen.
4. Tarkista skriptin lokista versio `Shelly-2.0` ja ensimmäisen onnistuneen haun ilmoitus `Get controls successful. Code 200.`

## Miten ohjaus toimii?

Ensimmäisen onnistuneen haun jälkeen skripti asettaa releet Pörssärin ilmoittamiin tiloihin. Se tarkistaa aikataulun 15 sekunnin välein ja hakee päivityksiä palvelimelta noin viiden minuutin välein. Skripti muistaa kunkin kanavan viimeisimmän ohjausajan, jotta samaa aikataulumerkintää ei suoriteta uudelleen.

**Verkkokatkon aikana** Shelly jatkaa ohjausta muistissa olevan aikataulun mukaan. Jos aikataulu vanhenee ennen seuraavaa onnistunutta hakua, skripti käynnistää Shellyn uudelleen. Käynnistyksen jälkeen ohjaus edellyttää uutta onnistunutta hakua.

## Valinnainen valvontaskripti

[Valvontaskripti](release/porssari-monitor-script.js) tarkistaa kahden minuutin välein, onko ohjausskripti käynnissä, ja käynnistää sen tarvittaessa uudelleen.

Asenna valvontaskripti omaan skriptipaikkaansa. Tarkista, että `MonitoredScript1` vastaa ohjausskriptin tunnusta. Oletusarvo on `"1"`.
