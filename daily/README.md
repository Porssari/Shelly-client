# Pörssärin Shelly-skriptien kehitysversiot

Tämän kansion skriptit on tarkoitettu kehitykseen ja testaukseen. [Julkaistun version käyttöohje](../README.md) on projektin etusivulla. Suorita alla olevat komennot projektin juuresta.

## Shelly MQTT 3.0-rc2

[Lähdekoodi](porssari-shelly-v1-3.0-rc2.js) · [Tiivistetty laiteversio](porssari-shelly-v1-3.0-rc2.min.js) · [Koonti](build_shelly_416.cjs) · [Simulaatiot](porssari-shelly-v1.test.mjs)

Versio 3.0-rc2 ottaa Shellyn omat MQTT-ilmoitukset käyttöön. Pörssärin aikataulut, kuittaukset ja tallennusmuoto säilyvät ennallaan. REST-heartbeatin `script_version` on `3.0-rc2`.

Päivitä ensin välittäjän julkaisuoikeudet. Asenna sitten `porssari-shelly-v1-3.0-rc2.min.js` samaan skriptipaikkaan ja säilytä laitekohtaiset asetukset. Skripti korjaa rc1:n ilmoitusasetukset automaattisesti. Shelly voi vaatia uudelleenkäynnistyksen asetusten vaihtuessa.

### Shellyn omat MQTT-ilmoitukset

Skripti ottaa käyttöön [Shellyn molemmat ilmoitustavat](https://shelly-api-docs.shelly.cloud/gen2/ComponentsAndServices/Mqtt/). Salli välittäjällä laitteen julkaista seuraaviin aiheisiin oman `<topic_prefix>`-etuliitteensä alla. Nämä oikeudet täydentävät [Pörssärin aikataulun ja kuittausten oikeuksia](#julkaisu-ja-synkronointi).

| Aihe | Sisältö |
|---|---|
| `<topic_prefix>/status/+` | Komponentin koko tila merkittävän muutoksen jälkeen (`status_ntf: true`) |
| `<topic_prefix>/events/rpc` | `NotifyStatus`- ja `NotifyEvent`-ilmoitukset (`rpc_ntf: true`). Tilapäivitys voi sisältää pelkät muuttuneet kentät. |
| `<topic_prefix>/online` | Laitteen MQTT-yhteyden tila |

Pidä laitteen tilaukset aiheisiin `<topic_prefix>/rpc` ja `<topic_prefix>/command/#` estettyinä. Skripti poistaa käytöstä sekä saapuvat MQTT-RPC-kutsut (`enable_rpc: false`) että suorat komponenttikomennot (`enable_control: false`), jotta MQTT-ohjaus kulkee skriptin kautta. Aiemman asennuksen ilmoitusasetukset korjautuvat myös HTTPS-katkon aikana ilman tunnusten uudelleenkirjoitusta.

### Koonti ja simulaatiot

Käytä Node.js:ää sekä paketteja `@babel/core` ja `terser`. Täytä laitekohtaiset asetukset vasta koonnin jälkeen. Simulaatiot lukevat myös aiempia versioita ja testaavat päivityksen rc1:stä ilman HTTPS-yhteyttä, kaikkien neljän MQTT-asetuksen korjauksen ja ohjauksen skriptin kautta.

```bash
node daily/build_shelly_416.cjs 3.0-rc2
deno test --allow-read=daily daily/porssari-shelly-v1.test.mjs -- --notifications
deno test --allow-read=daily daily/porssari-shelly-v1.test.mjs -- --notifications --min
```

## Shelly MQTT 3.0-rc1

[Lähdekoodi](porssari-shelly-v1-3.0-rc1.js) · [Tiivistetty laiteversio](porssari-shelly-v1-3.0-rc1.min.js) · [Koonti](build_shelly_416.cjs) · [Simulaatiot](porssari-shelly-v1.test.mjs)

3.0-rc1 on version 2.0 seuraajan ensimmäinen julkaisuehdokas. Skripti ilmoittaa REST-heartbeatissa version `3.0-rc1`. Tiedostonimen `v1` tarkoittaa MQTT-protokollan versiota.

Käytä jakelussa valmista `.min.js`-tiedostoa. Täytä laitekohtaiset asetukset vasta koonnin jälkeen ja säilytä sama skriptipaikka päivityksessä. MQTT-, HTTPS- ja flash-muodot säilyvät. Aiemman aikataulun voi palauttaa ilman verkkoa. Fyysinen tulo ohittaa muut ohjaukset, ja enintään 15 sekunnin kellokorjaus säilyttää viimeisen hyväksytyn ajan.

### Mistä muistisäästö syntyy

- Yhden sivun aikataulussa skripti vapauttaa jo luetun alkuosan, kun se on saavuttanut nykyhetken ja lukenut vähintään 96 tavua. Seuraava siirtymä on jo purettu. Usean sivun aikatauluissa flash-lukujen kohdat säilyvät ennallaan.
- Sisäinen kanavarivi lyheni seitsemästä viiteen kenttään. Vanhat aikataulut saavat lisäksi kentän kertakomennon päättymisajalle. Aikataulu ja pysyvän varatilan muistissa oleva kopio jakavat samat tarkistetut tiedot.
- Vastaanotin ohittaa jo jonossa olevan aikatauluversion ennen JSON-jäsennystä. Käynnistyksessä ensimmäisen tallenteen merkkijono vapautuu ennen seuraavan lukemista.
- Koonti ryhmittelee 36 apufunktiota neljään ryhmään. Ylätason nimettyjen funktioiden määrä laski 23:sta 19:ään ja niiden parametrien määrä 54:stä 40:een. Tiedostokoko pieneni 29 808 tavusta 29 234 tavuun. Pelkkä Terser-ajo ohittaa ryhmittelyn.

### Mittaukset Gen3-testilaitteella

Laitemittaukset tehtiin ennen uudelleennimeämistä. Julkaisuehdokkaan koodissa muuttui mittausten jälkeen vain versionumero.

| Mittaus | 4.1.7 | 3.0-rc1 | Muutos |
|---|---:|---:|---:|
| Yksi kanava, 67 tapahtumaa, `mem_used` | 5 516 B | 4 774 B | −13,5 % |
| Saman ajon `mem_peak` | 10 136 B | 9 660 B | −4,7 % |
| Kaksi kanavaa, 96 tapahtumaa, `mem_used` | 7 182 B | 6 622 B | −7,8 % |
| Saman ajon `mem_peak` | 9 632 B | 9 128 B | −5,2 % |
| Vaihto 1 024 tapahtumaan, `mem_used` | 7 546 B | 6 944 B | −8,0 % |
| Vaihdon jälkeen kertynyt `mem_peak` | 17 598 B | 17 038 B | −3,2 % |
| Vastaanotto, 96 tapahtumaa | 275 ms | 288 ms | +4,8 % |
| Aktivointi, 96 tapahtumaa | 5,86 s | 5,93 s | +1,2 % |
| Vastaanotto, 1 024 tapahtumaa | 670 ms | 679 ms | +1,4 % |
| Aktivointi, 1 024 tapahtumaa | 37,33 s | 37,09 s | −0,7 % |
| 10 ylläpitokierrosta ilman siirtymää | 997 ms | 1 036 ms | +3,9 % |

Shellyn oma tulkki suoritti kummankin koonnin laiteohjelmistolla 2.2.2. Verkko, kello, tulot, releet ja tallennus simuloitiin. Yhden kanavan testissä palautettiin 201 tavun aikataulu 44. siirtymän kohdalla. Muistissa ollut sivu lyheni 66 tavuun. Kahden kanavan testissä vastaanotettiin ensin 96 ja sitten 1 024 tapahtumaa. Aktivointi sisältää vastaanoton, työjonon odotukset ja tarkistukset. Ylläpito mitattiin erikseen kahden siirtymän aikataululla.

Tuloksissa on yksi ajo kummallakin versiolla testitapausta kohti. Muistiluvut sisältävät testikehyksen ja viestin luonnin. Vertaa versioita saman rivin sisällä. Fyysisen releen vasteaikaa ei mitattu. Kolmen ryhmän kokeilu säästi vielä 126 tavua, mutta 96 tapahtuman viestin käsittely kesti 344 ms. Neljän ryhmän koonti jättää usein kutsutut tarkistukset erilleen.

### Tarkistukset ja koonti

Lähde- ja laiteversio läpäisivät kumpikin 66 Deno-testiä, yhdeksän Espruino-skenaariota ja kellotestit 1, 6, 15 ja 16 sekunnin korjauksille. Shellyllä kuuden sekunnin korjaus säilytti releet päällä ilman ylimääräisiä relekutsuja tai kirjoituksia. Aktiivinen tulo piti oman releensä päällä poiskytkennän yli vapautukseen asti. Myös 400 tapahtuman palautus kahdesta simuloidusta flash-lohkosta onnistui.

Espruino 2v28:n Linux-tulkissa `process.memory().usage` laski uudelleenkytkennän jälkeen 1 799:stä 1 742:een. Suurin käsittelijöiden välillä mitattu arvo 1 024 tapahtuman latauksessa laski 4 117:stä 4 030:een. Kolme mittausta antoivat samat lukemat. Nämä ovat tulkin muistiyksiköitä. Vastaavan latauksen mediaani oli 13 vuorottelevassa vertailuparissa 476 ms ja 451 ms.

Käytä Node.js:ää sekä paketteja `@babel/core` ja `terser`. Anna versio erikseen, sillä ilman argumenttia koonti tuottaa edelleen 4.1.6:n. Koonti säilyttää viisi ensimmäistä asetusriviä. Aja komennot projektin juuresta. Säilytä koko `daily`-hakemisto, sillä päivitystestit lukevat myös aiempia versioita.

```bash
node daily/build_shelly_416.cjs 3.0-rc1
deno test --allow-read=daily daily/porssari-shelly-v1.test.mjs -- --memory
deno test --allow-read=daily daily/porssari-shelly-v1.test.mjs -- --memory --min
```

## Shelly MQTT 4.1.7

[Lähdekoodi](porssari-shelly-v1-4.1.7.js) · [Tiivistetty laiteversio](porssari-shelly-v1-4.1.7.min.js) · [Koonti](build_shelly_416.cjs) · [Simulaatiot](porssari-shelly-v1.test.mjs)

Päivitä tiivistetty laiteversio samaan skriptipaikkaan ja säilytä laitekohtaiset asetukset. Versio osaa käyttää 4.1.6:n tallentamaa aikataulua ilman verkkoyhteyttä. MQTT-viestit, HTTPS-heartbeat ja flash-muoto säilyvät. Työjono, fyysisen tulon etusija ja [4.1.6:n kellokorjaus](#shelly-mqtt-416) ovat edelleen käytössä.

### Muistihuipun pienentäminen

- **A. Väliaikaisten tietojen vapautus.** Skripti vapauttaa jäsennetyn `data`-kentän ja tallennettavan tietueen väliversion aikaisemmin. Yhdelle 384 tavun sivulle mahtuvasta aikataulusta voidaan poistaa lohkojen osoitteet ja tarkistussummat muistista, kun tallennus on varmistettu.
- **B. Suuren viestin käsittely.** Koko MQTT-viesti saapuu edelleen kerralla. Jos yli 1 024 tavun viestissä yksiselitteinen `"data":"…"` vie yli puolet viestistä, skripti antaa JSON-jäsentimelle otsakkeen, jossa data on tyhjä. Se tarkistaa tapahtumat alkuperäisestä viestistä 512 Base64-merkin sivuina. Myös flashista takaisin luettujen lohkojen pituus ja sisältö tarkistetaan alkuperäistä viestiä vasten. Jos kenttää ei voi erottaa varmasti, skripti jäsentää koko viestin.

Shellyn pinoraja ylittyi kehitysversion laitetesteissä sekä vastaanotossa että flashista palautettaessa. Lopullisessa versiossa ajastin käsittelee työjonon suoraan, aikataulun tarkistus käy läpi enintään 32 tapahtumaa kerrallaan ja sivun lataus tarkistaa flash-lohkot samassa funktiossa. Sivun irrotus ja Base64-purku tehdään erikseen.

[MQTT](https://docs.oasis-open.org/mqtt/mqtt/v3.1.1/os/mqtt-v3.1.1-os.html) jättää viestin muodon sovellukselle. Pörssärin `codec: 1` käyttää Base64:ää, jotta aikavälien ja releiden bittimaskien binääridata sopii [JSON-merkkijonoon](https://www.rfc-editor.org/rfc/rfc8259.html#section-7) ja läpäisee flash-tietueen ASCII-tarkistuksen. Enimmäiskokoinen 2 560 tavun tapahtumadata vie 3 416 Base64-merkkiä. `atob` purkaa sivun ja `btoa` varmistaa, että se vastaa alkuperäistä koodausta myös viimeisen merkin täytebittien osalta. Binääriseen siirtoon vaihtaminen edellyttäisi yhteistä muutosta palvelimella ja laitteella.

### Vertailu versioon 4.1.6

| Kahden kanavan testi Gen3-laitteella | 4.1.6 | 4.1.7 | Muutos |
|---|---:|---:|---:|
| `mem_peak`, 96 tapahtumaa | 10 304 B | 9 632 B | −6,5 % |
| `mem_used` aktivoinnin jälkeen | 7 336 B | 7 182 B | −2,1 % |
| `mem_peak`, vaihto 1 024 tapahtumaan | 19 334 B | 17 598 B | −9,0 % |
| `mem_used` vaihdon jälkeen | 7 602 B | 7 546 B | −0,7 % |
| Viestin vastaanotto, 96 tapahtumaa | 269 ms | 275 ms | +2,0 % |
| Koko aktivointi, 96 tapahtumaa | 5,81 s | 5,88 s | +1,2 % |
| Viestin vastaanotto, 1 024 tapahtumaa | 1 290 ms | 669 ms | −48,2 % |
| Koko aktivointi, 1 024 tapahtumaa | 38,42 s | 37,40 s | −2,7 % |

Ajot tehtiin Shellyn omalla tulkilla laiteohjelmistolla 2.2.2. Kummallekin versiolle tehtiin yksi vertailuajo samalla testikehyksellä. Ensin aktivoitiin 96 tapahtumaa ja sitten 1 024 tapahtumaa. Viestien koot olivat 611 ja 3 645 tavua. Kello, tulot, releet, verkko ja tallennus simuloitiin. Tallennus palautti viimeksi kirjoitetun lohkon tarkistettavaksi. `Script.GetStatus`-lukemat sisältävät testikehyksen. Kertynyt huippu sisältää myös viestin muodostamisen, jossa 4.1.7 saavutti jo 17 598 tavua. Eri testikehysten lukemia ei voi verrata suoraan.

Vastaanottoaika kattaa viestinkäsittelijän suorituksen. Aktivointi alkaa samasta hetkestä ja päättyy, kun uusi aikataulu on käytössä ja tilaus puretaan. Se sisältää työjonon odotusajat ja kaikki tarkistukset. Aika ei mittaa fyysisen releen vastetta.

Erillisessä kahden siirtymän kokeessa kymmenen ylläpitokierroksen yhteisaika laski 1 022 millisekunnista 997 millisekuntiin. Muistihuippu oli lähes sama, 11 550 ja 11 564 tavua. Kummallakin versiolla kuuden sekunnin kellokorjaus säilytti molemmat releet päällä ilman ylimääräisiä relekutsuja tai kirjoituksia. Kun aikataulu sammutti releet, aktiivinen tulo piti oman releensä päällä vapautukseen asti. Erillisessä verkkoyhteydettömän käynnistyksen kokeessa 4.1.7 palautti kahdesta simuloidusta flash-lohkosta 400 tapahtuman aikataulun ja luki ensimmäisen siirtymän oikein.

### Simulaatio ja Espruino

Deno-simulaatiossa 4.1.7 läpäisi 62 testiä ja 4.1.6 läpäisi 58 testiä sekä lähde- että laiteversiona. Yhden kanavan 1 024 tapahtuman viestissä JSON-jäsentimen syöte pieneni 3 634 tavusta 218 tavuun. Molemmat kirjoittivat neljä aikataululohkoa. Latauksen mediaani oli 31 ajolla 2,26 ms ja 2,21 ms. Simulaatiossa mitattu jäsentimen syötteen koko ei kuvaa koko skriptin muistia.

| Tiivistetty versio | 4.1.6 | 4.1.7 |
|---|---:|---:|
| Laiteversion tiedostokoko | 29 076 B | 29 808 B |
| Linux-tulkin muistiyksiköt aktivoinnin ja uudelleenkytkennän jälkeen | 1 784 | 1 799 |
| Suurin käsittelyvaiheiden välissä havaittu muistiyksikkömäärä latauksessa | 4 060 | 4 117 |
| Käynnistys ja rekisteröinti | 38,51 ms | 44,54 ms |
| Aikataulun aktivointi ja uudelleenkytkentä | 40,18 ms | 45,49 ms |
| Ylläpitokierros ilman siirtymää | 1,31 ms | 1,43 ms |
| Kahden releen samanaikainen siirtymä | 28,12 ms | 27,79 ms |
| Ulkoinen kytkin ja aikataulun poiskytkentä | 17,66 ms | 17,37 ms |
| 1 024 tapahtuman lataus | 395,42 ms | 386,11 ms |
| Jäljellä olevien siirtymien käsittely | 479,17 ms | 443,95 ms |

Espruino 2v28:n Linux-tulkilla ajat ovat 31 vertailuparin mediaaneja testikehyksineen. Ajojärjestystä vaihdeltiin. Ajat vaihtelivat paljon. Suuren aikataulun lataus oli nopeampi 16 parissa 31:stä, joten johdonmukaista nopeusetua ei havaittu. Käynnistyksen mediaani kasvoi. `process.memory().usage` mitattiin kolmesti. Linux-tulkin muistiyksiköitä kului hieman enemmän. Käsittelijöiden välillä otettu näyte ei tavoita jäsennyksen sisäistä huippua. Molempien versioiden lähde- ja laitetiedostot läpäisivät yhdeksän Espruino-skenaariota sekä kellotestit 1, 6, 15 ja 16 sekunnin korjauksille.

### Koonti ja testit

Käytä Node.js-asennusta, jossa ovat `@babel/core` ja `terser`. Yhteinen koontiskripti tuottaa ilman argumenttia edelleen 4.1.6:n. Valinta `--peak` sisältää myös 4.1.6:n `--ntp`-testit. Pidä laitekohtaiset tunnukset poissa lähdekoodista.

```bash
node daily/build_shelly_416.cjs 4.1.7
deno test --allow-read=daily daily/porssari-shelly-v1.test.mjs -- --peak
deno test --allow-read=daily daily/porssari-shelly-v1.test.mjs -- --peak --min
```

## Shelly MQTT 4.1.6

[Lähdekoodi](porssari-shelly-v1-4.1.6.js) · [Tiivistetty laiteversio](porssari-shelly-v1-4.1.6.min.js) · [Koonti](build_shelly_416.cjs) · [Simulaatiot](porssari-shelly-v1.test.mjs)

Päivitä tiivistetty laiteversio samaan skriptipaikkaan ja säilytä laitekohtaiset asetukset. Versio lukee 4.1.5:n tallennetun aikataulun myös ilman verkkoyhteyttä. MQTT-viestit, HTTPS-heartbeat ja flash-tallennusmuoto säilyvät ennallaan. Aktiivinen `switch`-tulo pakottaa samannumeroisen releen päälle. Aseta releen tulotilaksi `detached`. Katso [asennusohjeet](#shelly-mqtt-414).

**Kellon korjaus** voi siirtää aikaa enintään 15 sekuntia taaksepäin ilman varatilaan siirtymistä. Työjono käyttää viimeistä hyväksyttyä aikaa, kunnes kello saavuttaa sen. Raja lasketaan samasta ajasta myös peräkkäisille korjauksille. Jo tehtyjä ohjauksia ei toisteta. Tuntikohtainen varatila säilyttää voimassa olevat relekohtaiset tilat tuntirajan yli. Puuttuva tai virheellinen aika ja yli 15 sekunnin poikkeama taaksepäin käynnistävät varatilan. Ulkoisella kytkimellä on etusija myös kellovirheen aikana.

**Muistia säästyy** yhdistämällä harvoin kutsuttavia apufunktioita koontivaiheessa. Laiteversion ylätason funktioiden määrä laski 83:sta 24:ään. Skripti vapauttaa käynnistyksessä käytetyt funktiot, säilyttää kanavan tiedot ja jonotetun työn samalla rivillä sekä lukee aikataulua enintään 384 tavun lohkoissa. Kun ohjaustöitä ei eräänny, skripti ohittaa turhan aikataulun käsittelyn ja tarkistaa edelleen fyysiset tulot.

### Mittaukset Shellyllä

| Kahden kanavan testi | 4.1.5 | 4.1.6 | Vähennys |
|---|---:|---:|---:|
| `mem_used` kahden siirtymän jälkeen | 10 920 B | 5 754 B | 47,3 % |
| `mem_peak` samassa ajossa | 16 506 B | 11 648 B | 29,4 % |
| `mem_used` 96 siirtymän aikataulun alussa | 11 228 B | 6 160 B | 45,1 % |
| `mem_peak` samassa ajossa | 17 346 B | 12 460 B | 28,2 % |
| 10 ylläpitokierrosta, 96 siirtymän aikataulu | 1 510 ms | 1 015 ms | 32,8 % |

Ajot tehtiin Gen3-testilaitteen väliaikaisessa skriptipaikassa laiteohjelmistolla 2.2.2. Skripti suoritettiin laitteen tulkissa. Kello, tulot, releet, tallennus ja verkkorajapinnat simuloitiin. Taulukossa ovat `Script.GetStatus`-lukemat testikehyksineen. Jatkuva kulutus oli sama 2 ja 5 sekuntia testivaiheiden päättymisestä. Pidemmässä aikataulussa oli vielä 94 siirtymää jäljellä.

Tyhjä testikehys käytti 672 tavua. Vähentämällä sen jatkuvasta kulutuksesta saadaan kahden siirtymän testissä arviot 10 248 ja 5 082 tavua (−50,4 %) ja 96 siirtymän testissä 10 556 ja 5 488 tavua (−48,0 %). Huipusta ei ole vähennetty testikehystä. Todellinen kulutus riippuu muun muassa kanavista ja aikataulusta.

Molemmissa testeissä kellon siirto 02.43.39 → 02.43.33 aiheutti 4.1.5:llä kaksi ylimääräistä relekutsua ja neljä kirjoitusta simuloituun tallennukseen. Versio 4.1.6 säilytti molemmat releet päällä ilman kutsuja tai kirjoituksia. Klo 02.45 aktiivinen tulo piti oman releensä päällä vapautukseen asti.

### Espruino ja simulaatiot

| Tiivistetty skripti, Espruino 2v28 Linux | 4.1.5 | 4.1.6 |
|---|---:|---:|
| Tiedoston koko | 28 664 B | 29 076 B |
| Tulkin muistiyksiköt aktivoinnin ja uudelleenkytkennän jälkeen | 2 176 | 1 784 |
| Suurin käsittelyvaiheiden välissä mitattu muistiyksikkömäärä 1 024 tapahtuman latauksessa | 4 442 | 4 060 |
| Käynnistys ja rekisteröinti | 27,45 ms | 27,20 ms |
| Aikataulun aktivointi ja uudelleenkytkentä | 28,17 ms | 27,26 ms |
| Ylläpitokierros ilman siirtymää | 1,08 ms | 0,87 ms |
| Kahden releen samanaikainen siirtymä | 19,24 ms | 18,36 ms |
| Ulkoinen kytkin ja aikataulun poiskytkentä | 11,38 ms | 11,27 ms |
| 1 024 tapahtuman lataus | 300,91 ms | 248,08 ms |
| Jäljellä olevien siirtymien käsittely | 341,04 ms | 299,46 ms |

Ajat ovat 13 vuorottelevan ajon mediaaneja testikehyksineen. Muisti mitattiin kolmesti `process.memory().usage`-arvosta. Linux-tulkin muistiyksiköt ja laitteen tavut eivät ole suoraan vertailukelpoisia. Molempien versioiden lähde- ja laitetiedostot läpäisivät yhdeksän yhteistä Espruino-testiä. Erillisissä kellotesteissä 4.1.6 säilytti ohjauksen 1, 6 ja 15 sekunnin korjauksissa ja siirtyi varatilaan 16 sekunnin kohdalla.

Koonti käyttää Node.js:ää sekä paketteja `@babel/core` (testattu 7.20.12) ja `terser` (5.46.1). Käytä Node-asennusta, jossa molemmat paketit ovat käytettävissä. Koonti jättää viisi ensimmäistä asetusriviä ennalleen. Pidä laitekohtaiset tunnukset poissa lähdekoodista. Deno-valinta `--ntp` ajaa 4.1.6:n 58 testiä. Aja 4.1.5:n 51 vertailutestiä vaihtamalla valinnaksi `--optimized`.

```bash
node daily/build_shelly_416.cjs
deno test --allow-read=daily daily/porssari-shelly-v1.test.mjs -- --ntp
deno test --allow-read=daily daily/porssari-shelly-v1.test.mjs -- --ntp --min
```

## Shelly MQTT 4.1.5

[Lähdekoodi](porssari-shelly-v1-4.1.5.js) · [Tiivistetty laiteversio](porssari-shelly-v1-4.1.5.min.js) · [Simulaatiot](porssari-shelly-v1.test.mjs)

Päivitä samaan skriptipaikkaan. 4.1.4:n asetukset, ulkoisen kytkimen etusija, MQTT-viestit, HTTPS-heartbeat ja flash-tallennusmuoto säilyvät. Aseta ulkoinen tulo tilaan `switch` ja releen tulotila arvoon `detached`. Tarkemmat asennusohjeet ovat [4.1.4:n kohdalla](#shelly-mqtt-414).

Skripti käyttää suoraa viitettä `Array.isArray`-metodiin ja vanhojen aikataulujen varttipyöristyksessä `Math.round`-metodia. Adler-32-laskenta tekee jakojäännökset vasta kunkin enintään 1 024 tavun lohkon lopussa. Se tarkistaa samalla ASCII-merkit, jolloin jo tarkistettua tekstiä ei tarvitse käydä uudelleen läpi. RegExp-tukea ei tarvita.

### Vertailu versioon 4.1.4

| Mittaus tiivistetyllä skriptillä | 4.1.4 | 4.1.5 |
|---|---:|---:|
| Tiedoston koko tavuina | 28 675 | 28 664 |
| Tulkin muistiyksiköt kahden kanavan aikataulun aktivoinnin ja uudelleenkytkennän jälkeen | 2 187 | 2 176 |
| Suurin käsittelyvaiheiden välissä havaittu muistiyksikkömäärä 1 024 tapahtuman latauksessa | 4 453 | 4 442 |
| 1 024 tapahtuman aikataulun käsittely | 521,8 ms | 402,4 ms |
| Kahden releen samanaikaisen siirtymän käsittely | 51,6 ms | 24,6 ms |

Vertailu tehtiin Espruino 2v28:n Linux-tulkilla simuloiduilla Shelly-rajapinnoilla. Ajat ovat yhdeksän vuorottelevan ajon mediaaneja ja sisältävät testikehyksen työn. Muisti mitattiin kolmesti `process.memory().usage`-arvosta. Mukana on myös testikehys. Latauksen aikana muisti luettiin käsittelijöiden jälkeen, joten käsittelijän sisäinen huippu voi olla suurempi. Käytä laitteella `Script.GetStatus`-arvoja todellisen muistinkulutuksen ja kuormituksen tarkistamiseen. Mittaukset eivät kuvaa releen fyysistä vasteaikaa.

Luo tiivistetty tiedosto ja aja simulaatiot projektin juuresta. Valinta `--optimized` sisältää myös 4.1.4:n testit. Valinta `--priority` ajaa 4.1.4:n erikseen.

```bash
src=daily/porssari-shelly-v1-4.1.5.js
{ head -n 5 "$src"; tail -n +6 "$src" | terser --mangle 'toplevel,reserved=[active]' --format max_line_len=256; } > daily/porssari-shelly-v1-4.1.5.min.js
deno test --allow-read=daily daily/porssari-shelly-v1.test.mjs -- --optimized
deno test --allow-read=daily daily/porssari-shelly-v1.test.mjs -- --optimized --min
```

## Shelly MQTT 4.1.4

[Lähdekoodi](porssari-shelly-v1-4.1.4.js) · [Tiivistetty laiteversio](porssari-shelly-v1-4.1.4.min.js) · [Simulaatiot](porssari-shelly-v1.test.mjs)

Gen2–4, firmware 1.7.x tai uudempi. Päivitä samaan skriptipaikkaan ja säilytä laitteen omat asetukset. Versio lukee 4.1.3:n aikataulun ja kirjanpidon myös ilman verkkoa. MQTT-viestit, aiheet ja HTTPS-heartbeat säilyvät 4.1.3:n mukaisina. Pidä laitekohtaiset tunnukset poissa julkisesta lähdekoodista.

**Ulkoinen kytkin on etusijalla.** Valitse [tulon tyypiksi `switch`](https://shelly-api-docs.shelly.cloud/gen2/ComponentsAndServices/Input/) ja [releen tulotilaksi `detached`](https://shelly-api-docs.shelly.cloud/gen2/ComponentsAndServices/Switch/). Tarkista tulon mahdollinen käänteinen logiikka. Tilattomalla painikkeella ei ole pysyvää aktiivista tilaa.

- Aktiivinen `input:N` pitää `switch:N`-lähdön päällä. Skripti tarkistaa tulon jo tunnistaessaan releen käynnistyksessä. Tulon ohjaus voi edetä, vaikka työjono odottaa toisen releen tai MQTT-asetuksen vastausta. Enintään kolme tulon ohjauskutsua voi odottaa vahvistusta kerralla.
- Tulon vapautuessa käytetään voimassa olevaa pakko-ohjausta, ajantasaista aikataulua tai varatilaa. Jos mitään niistä ei ole, palautetaan ennen pakotusta havaittu tila. Tämä aiempi tila säilyy vain RAM-muistissa. Tulon peittämä kertakäsky merkitään käsitellyksi.
- Jo lähetettyä relekutsua ei voi peruuttaa. Skripti tarkistaa lähdön tilamuutoksista ja sekunnin välein ja korjaa havaitsemansa OFF-tilan, jos tulo on edelleen aktiivinen. Ohjaus edellyttää toimivaa skriptiä ja relettä. Vasteaika on mitattava laitteella.
- MQTT-yhteyden tapahtumakäsittelijät palauttavat tilaukset myös lyhyen katkon jälkeen. Jos aikataulu puuttuu, sen tilaus uusitaan. Samaan aikaan päättyvien pakotusten kirjanpito tallennetaan yhdellä kirjoituksella, kun lähtöjä ei tarvitse muuttaa.

Luo tiivistetty versio ja aja testit projektin juuressa. `--priority` valitsee 4.1.4:n ja sisältää myös 4.1.3:n yhteiset testit.

```bash
src=daily/porssari-shelly-v1-4.1.4.js
{ head -n 5 "$src"; tail -n +6 "$src" | terser --mangle 'toplevel,reserved=[active]' --format max_line_len=256; } > daily/porssari-shelly-v1-4.1.4.min.js
deno test --allow-read=daily daily/porssari-shelly-v1.test.mjs -- --priority
deno test --allow-read=daily daily/porssari-shelly-v1.test.mjs -- --priority --min
```

Simulaatio käyttää virtuaalikelloa. Tarkista [Shellyn muokatulla Espruino-tulkilla](https://shelly-api-docs.shelly.cloud/gen2/Scripts/Overview/) todellinen vaste sekä [Script.GetStatus](https://shelly-api-docs.shelly.cloud/gen2/ComponentsAndServices/Script/)-arvot `mem_peak`, `mem_free`, `cpu` ja `errors` käynnistyksessä, aikataulun vaihtuessa ja yhteyskatkossa.

## Shelly MQTT 4.1.3

[Ohjausskripti](porssari-shelly-v1-4.1.3.js) ja [tiivistetty laiteversio](porssari-shelly-v1-4.1.3.min.js) käyttävät laitekohtaista metatietoa. **Palvelimen on tuettava uusia aiheita ennen käyttöönottoa.** Päivitä samaan skriptipaikkaan. 4.1.3 palauttaa vanhan 4.1.2-aikataulun myös ilman verkkoa. Ensimmäisen erillisen aikataulun version pitää ylittää vanha aktiivinen versio ja mahdollinen odottava versio. Vanhan yhdistetyn aiheen uusia viestejä ei tilata.

### Julkaisu ja synkronointi

Käytä etuliitettä `<topic_prefix>/porssari/v1`. Salli laitteelle vain seuraavat MQTT-oikeudet. Paikallinen työjono, automaattiset yhteysasetukset, MQTT-RPC:n esto ja HTTPS-heartbeat säilyvät.

| Aihe | Laitteen oikeus | Toiminta |
|---|---|---|
| `/meta` | Luku | Pysyvä tilaus, yksi koko laitteen tilannekuva |
| `/schedule` | Luku | Tilapäinen tilaus puuttuvalle aikataululle |
| `/probe` | Luku | Pysyvä tilaus, palvelimen tilakysely |
| `/ack` | Kirjoitus | Vastaus tilakyselyyn, ei retain-lippua |

Julkaise ensin `/schedule`, sitten siihen viittaava `/meta`, molemmat retain-lipulla ja QoS-tasolla 1. Saman aikatauluversion sisällön on pysyttävä muuttumattomana. Kasvata metatiedon `rev`-arvoa jokaisella päivityksellä. Kasvata `schedule_rev`-arvoa vain aikataulun vaihtuessa. Molemmissa viesteissä pitää olla sama laitesidos, sukupolvi ja nouseva kanavajärjestys.

#### Esimerkki aiheesta `/meta`

```json
{
  "v": 2, "binding": 27, "generation": 3,
  "rev": 405, "schedule_rev": 127,
  "base": 1800000000, "calculated": -300,
  "channels": [[0, 1, 0, 1200], [1, 0, null, null]]
}
```

`base` on viestin UTC-aika Unix-sekunteina. Viimeisin onnistunut laskenta valmistui esimerkissä 300 sekuntia aiemmin. Skripti tarkistaa `calculated`-kentän ja ratkaisee lataustarpeen version perusteella. Enimmäiskoko on 1 024 tavua. Lähetä jokaisella päivityksellä kaikki kanavat.

Rivi on `[rele, tavoitetila, viimeisin päivitys, pakko-ohjauksen loppu]`. Ajat ovat kokonaisia sekunteja suhteessa tämän viestin alkuhetkeen. Säilytä saman käskyn absoluuttinen aikaleima myös uuden alkuhetken yhteydessä. Saman kanavan uusien käskyjen aikaleimojen pitää kasvaa.

- `[0,1,0,1200]` pakottaa releen 0 päälle 20 minuutiksi. Määräaika toimii myös ilman verkkoyhteyttä, kun laitteen kello on ajassa.
- `[0,0,-1200,null]` tarkoittaa 20 minuuttia vanhaa kertakäskyä. Shelly toteuttaa sen kerran, kun oikea aikataulu on käytettävissä ja kanavalla ei ole ollut myöhempää siirtymää. Toisen kanavan siirtymä ei vanhenna käskyä. Erillistä 15 minuutin aikarajaa ei ole.
- Kun pakotus perutaan tai päättyy, lähetä seuraavassa tilannekuvassa molemmat aikakentät tyhjinä, esimerkiksi `[0,0,null,null]`. Jos pelkkä päättymisaika poistetaan, alkuperäisen pakotuksen aikana verkosta poissa ollut laite voisi tulkita aikaleiman uudeksi kertakäskyksi.

Ulkoinen aktiivinen `input:N` pakottaa aina saman numeron releen päälle. Signaalin poistuessa voimassa oleva pakko-ohjaus jatkuu. Aikataulu etenee molempien pakotusten aikana. Pakotuksen päättyessä rele palaa ajantasaiseen aikatauluun, varatilaan tai näiden puuttuessa RAM-muistissa olevaan aiempaan tilaan. Kertakäsky vaikuttaa vain kerran. Ulkoisen signaalin peittämä käsky merkitään käsitellyksi.

#### Esimerkki aiheesta `/schedule`

```json
{
  "v": 2, "binding": 27, "generation": 3, "rev": 127,
  "base": 1800000000, "until": 1800007200,
  "channels": [[0, 0, -300], [1, 0, null]],
  "failsafe": {"mode": "state", "state": 0},
  "codec": 1, "count": 2, "data": "hAcDhAcA",
  "cid": "34a4087024fdc10cdc979852e0c21ff4"
}
```

Aikataulun rivi on `[rele, lähtötila, viimeisin aikataulusiirtymä]`. Viimeinen kenttä on sekunteja suhteessa aikataulun omaan `base`-aikaan tai `null`. Lähtötila ei yksinään aiheuta kytkentää. Tapahtumien koodaus ja enimmäiskoko 4 096 tavua ovat samat kuin 4.1.2:ssa. Esimerkissä molemmat kanavat ovat aikataulun mukaan päällä 900 sekunnin kohdalla ja pois päältä 1 800 sekunnin kohdalla.

Shelly hyväksyy vain pyydetyn version. Se poistaa tilauksen, kun aikataulu on tarkistettu ja tallennettu aktiiviseksi tai odottamaan alkuaikaa. Jos viesti puuttuu, tilaus uusitaan 30 sekunnin kuluttua. Uusi metatieto voi vaihtaa pyydetyn version kesken latauksen. Edellinen voimassa oleva aikataulu toimii vaihdon ajan.

Flashin `journal`-tietueessa säilyvät versiot, kanavien päivitysajat, tavoitetilat, pakotusten määräajat ja käsittelytilat. Pelkkä metatiedon muutos päivittää kirjanpitoa koskematta aikataulupankkeihin. Jos aikataulupankki vioittuu ja kirjanpito on ehjä, skripti käyttää varatilaa ja pyytää aikataulun uudelleen. Saman version korjauksessa tarkistussumman on täsmättävä. Vaurioitunut kirjanpito estää uudet verkko-ohjaukset.

Kuittauksen `meta_rev` kertoo viimeisimmän hyväksytyn metatiedon version. `mask` kuvaa aikataulua ja kanavarivin viimeinen kenttä todellista lähtöä. Pakko-ohjauksen peittämän aikataulupyynnön tulos on `unknown`.

### Simulaatio ja muistivertailu 4.1.2:een

Mittaus käyttää samansisältöistä yhden kanavan 1 024 tapahtuman aikataulua molempien versioiden v2-muodossa. Kaikki arvot ovat tavuja. MQTT-luvut kattavat tiiviin JSON-hyötykuorman.

| Mittaus | 4.1.2 | 4.1.3 |
|---|---:|---:|
| Ensimmäinen lataus yhteensä | 3 652 | 3 763 |
| Ensimmäisen latauksen suurin viesti | 3 652 | 3 634 |
| Uudelleenyhteys samalla aikataululla | 3 652 | 129 |
| Käynnistyksessä jäsennetty aikataulun otsake | 236 | 218 |
| Purettu tapahtumadata ajossa | 384 | 384 |
| Purettu tapahtumadata aikataulun vaihdossa | 768 | 768 |
| Flashin kirjanpitotietue ensimmäisen aktivoinnin jälkeen | 169 | 205 |
| Tiivistetyn skriptin tiedostokoko | 24 231 | 27 414 |

Suurin säästö tulee uudelleenyhteydessä vastaanotettavasta ja jäsennettävästä viestistä. Ensilatauksessa 4.1.3 saa kaksi viestiä. Uusi ohjauslogiikka ja kanavakohtainen tila vievät lisää tilaa. Simulaatio ei mittaa mJS:n kokonaismuistia. Tarkista laitteelta `Script.GetStatus`-arvot `mem_used` ja `mem_peak`.

Luo tiivistetty kopio ja aja [simulaatio](porssari-shelly-v1.test.mjs) projektin juuressa. Vertailuversiolle 4.1.2 jätä `--split` pois.

```sh
src=daily/porssari-shelly-v1-4.1.3.js
{ head -n 5 "$src"; tail -n +6 "$src" | terser --mangle 'toplevel,reserved=[active]' --format max_line_len=256; } > daily/porssari-shelly-v1-4.1.3.min.js
deno test --allow-read=daily daily/porssari-shelly-v1.test.mjs -- --split
deno test --allow-read=daily daily/porssari-shelly-v1.test.mjs -- --split --min
```

## Shelly MQTT 4.1.2

[Ohjausskripti](porssari-shelly-v1-4.1.2.js) ja sen [tiivistetty laiteversio](porssari-shelly-v1-4.1.2.min.js) ovat Gen2–4-laitteiden kehitysversioita firmwarelle 1.7.x tai uudemmalle. Valitse laitteelle vain toinen versio. Kirjasto täyttää `DEVICE_UUID`- ja `HEARTBEAT_URL`-paikkamerkit. Ensirekisteröinti tarvitsee myös liitoskoodin. Päivityksessä säilytä sama skriptipaikka, rekisteröintitunniste ja tallennustiedot. Vältä kahden ohjausskriptin samanaikaista ajoa samoilla releillä.

**Ulkoinen kytkin** vaikuttaa myös ilman verkkoa ja ennen rekisteröintiä. Valitse Shellyssä [tulon tyypiksi `switch`](https://shelly-api-docs.shelly.cloud/gen2/ComponentsAndServices/Input/) ja [releen tulotilaksi `detached`](https://shelly-api-docs.shelly.cloud/gen2/ComponentsAndServices/Switch/), jotta laite ei kytke relettä itsenäisesti ennen skriptin tilalukua. Tarkista tulon mahdollinen käänteinen logiikka. Skripti ei muuta näitä laiteasetuksia.

- Jokainen aktiivinen `input:N` pakottaa `switch:N`-lähdön päälle myös varatilassa. Tilaton painike ei aktivoi pakotusta.
- Signaalin poistuessa rele seuraa voimassa olevaa aikataulua tai varatilaa. Jos kanavalle ei ole kumpaakaan, skripti palauttaa ennen signaalia havaitun tilan. Tämä aiempi tila säilyy vain RAM-muistissa. Kesken signaalin käynnistynyt skripti käyttää ensimmäistä havaitsemaansa lähtötilaa.
- Tilamuutos herättää työjonon, ja sekunnin välein tehtävä tarkistus varmistaa tilan. Käynnissä olevaa relekutsua ei voi peruuttaa. Jono tarkistaa tulon uudestaan kutsun valmistuttua tai aikakatkaisussa.

**MQTT välittää vain tietoa.** Skripti lukee aikataulun aiheesta `<topic_prefix>/porssari/v1` ja tilakyselyn sen aliaiheesta `/probe`. Se lähettää kuittauksen aliaiheeseen `/ack`. Skripti hylkää viestit, joissa on ylimmän tason `method`-kenttä, ja toteuttaa aikataulun paikallisesti komennolla `Switch.Set`.

Skripti asettaa yhteyden automaattisesti [paikallisella Shelly.call-kutsulla](https://shelly-api-docs.shelly.cloud/gen2/Scripts/APIs/Shelly/) käyttäen metodia `MQTT.SetConfig`. Se pitää [Shellyn omat MQTT-ohjauskanavat ja ilmoitukset](https://shelly-api-docs.shelly.cloud/gen2/ComponentsAndServices/Mqtt/) pois käytöstä (`enable_rpc`, `enable_control`, `rpc_ntf` ja `status_ntf` ovat `false`). Jos nämä asetukset muuttuvat hallitulla yhteydellä, skripti keskeyttää uusien viestien käsittelyn ja yrittää korjata asetukset myös HTTPS-katkon aikana.

Rajaa välittäjän käyttöoikeudet laitekohtaisesti. Salli skriptille yllä mainittujen kahden aiheen luku ja kuittausaiheen kirjoitus. Estä erityisesti `<topic_prefix>/rpc` ja `<topic_prefix>/command/#`, jotta esto toimii myös ennen skriptin käynnistymistä ja asetusten korjauksen aikana.

Työjono säilyttää uusimman tavoitteen kanavaa kohti ja ajaa yhden paikallisen RPC-kutsun kerrallaan. HTTPS-heartbeat voi edetä rinnalla. Aikataulun tarkistus ja tallennus etenevät pienissä erissä. Toteutumatta jäänyt pyyntö saa kuittauksessa tuloksen `unknown`.

### Suhteelliset sekunnit

4.1.2 lukee nykyisen `v:1`-aikataulun sekä kokeellisen `v:2`-aikataulun samasta aiheesta. Seuraava esimerkki näyttää uuden viestin.

```json
{
  "v": 2, "binding": 27, "generation": 3, "rev": 127, "settings": 9,
  "base": 1800000000, "until": 1800007200,
  "channels": [[0, 1, -300, 0, 1800], [1, 0, null, null]],
  "failsafe": {"mode": "state", "state": 0},
  "codec": 1, "count": 2, "data": "hAcDhAcA",
  "cid": "7614b27b573cd1f1d05680967ffdf4a4"
}
```

`base` ja `until` ovat UTC-aikoja Unix-sekunteina. Kanavarivi on `[rele, tila, viimeisin aikataulusiirtymä, viimeisin päivitys, valinnainen käskyn takaraja]`. Aikakentät ovat kokonaisia sekunteja suhteessa `base`-aikaan. Nolla tarkoittaa alkuhetkeä ja `null` puuttuvaa aikaleimaa. Positiivinen takaraja tekee rivistä heti toteutettavan käskyn. Esimerkissä rele 0 pyydetään päälle ja käsky vanhenee 1 800 sekunnissa. Releen 1 lähtötila ei aiheuta kytkentää.

`data` käyttää edelleen Base64-koodattuja tapahtumia. Ensimmäinen aikaväli lasketaan alkuhetkestä ja seuraavat edellisestä tapahtumasta. Jokaista positiivista ULEB128-sekuntilukua seuraa yksi kaikkien kanavien tilatavu, jonka vähiten merkitsevä bitti vastaa ensimmäistä kanavariviä. Esimerkissä molemmat kanavat ovat päällä 900 sekunnin kohdalla ja pois päältä 1 800 sekunnin kohdalla.

Palvelimen on säilytettävä saman tapahtuman absoluuttinen aika myös alkuhetken vaihtuessa. Anna saman kanavan eri päivityksille kasvavat sekuntiarvot. Jos muutoksia tulee saman sekunnin aikana, yhdistä ne viimeiseen tavoitetilaan ennen julkaisua. Kuittauksen kanavarivillä `v:2` käyttää päivityksen ja siirtymän tunnisteina absoluuttisia sekunteja. Puuttuva tunniste on 0. Kuittauksen, tilakyselyn ja heartbeat-yhteyden protokollaversio säilyy ykkösenä.

**Käyttöönotto edellyttää palvelintukea.** Ensimmäinen aktivoitu aikataulu lukitsee viestimuodon laitesidokselle, koska vanhat laskurit ja varttitunnisteet eivät ole vertailukelpoisia sekuntien kanssa. Vanha laitesidos jatkaa `v:1`-muodolla ja saa lohkoluvun käyttöön heti. Kokeile `v:2`-muotoa uudella sidoksella. Olemassa olevien sidosten siirto vaatii erikseen sovitun palvelinmuutoksen.

### Flash-muisti ja MQTT-aiheet

Vastaanotossa koko MQTT-viesti (enintään 4 096 tavua) käy muistissa. Skripti tallentaa sen otsaketietoineen toiseen kahdesta pankista. Kummassakin on neljä 1 024 tavun avainta ja yksi hakemisto. Laitetunnusten ja toteutuneiden ohjausten kirjanpidon kanssa käytössä on enintään 12 [Script.storage-avainta](https://shelly-api-docs.shelly.cloud/gen2/Scripts/APIs/Shelly/).

Käynnistyksessä skripti tarkistaa pankin lohkoittain ja kokoaa JSON-jäsentimelle vain otsaketiedot. Se tarkistaa tapahtumat 32 tapahtuman erissä ennen aktivointia. Ajon aikana skripti lukee seuraavat 512 Base64-merkkiä tarpeen mukaan, tarkistaa luettujen lohkojen eheyden ja säilyttää enintään 384 purettua tavua aikataulua kohti. Tilapäinen kellokatko säilyttää lukukohdan. Viimeisen tapahtuman lukeminen vapauttaa puskurin.

4.1.1:n pankista puuttuu tietokentän sijainti. Sen palautus vaatii koko viestin jäsentämisen, kunnes uusi aikataulu korvaa sen. Jos vanhan viestin Base64-merkkijono sisältää JSON-merkintätavan pakomerkkejä, myös koodattu merkkijono voi jäädä muistiin ajon ajaksi.

Erillinen `/meta` sopisi tietoihin, jotka voidaan menettää uudelleenkäynnistyksessä. Mahdollisen `/schedule`-viestin on yksinään riitettävä ohjaukseen ilman verkkoa. Siihen kuuluvat tapahtumien lisäksi voimassaolo, kanavat ja lähtötilat, käskyjen tunnisteet, varatila sekä sidoksen ja julkaisun tunnisteet. 4.1.2 käyttää edelleen yhtä aikatauluviestiä, joten eri päivityskertojen tietoja ei tarvitse yhdistää laitteessa.

### Muistivertailu simulaatiossa

Sama `v:1`-syöte molemmille versioille. Luvut kertovat, montako tavua purettua tapahtumadataa skripti säilytti ennen ensimmäistä siirtymää.

| Aikataulu | 4.1.1 | 4.1.2 |
|---|---:|---:|
| 95 tapahtumaa | 285 | 285 |
| 760 tapahtumaa | 1 615 | 384 |
| 1 024 tapahtumaa | 2 176 | 384 |
| 1 024 tapahtumaa, täysi tietokenttä | 2 560 | 384 |

Täyden aikataulun vaihdossa aktiivisen ja tarkistettavan aikataulun puretun datan yhteismäärä pieneni 5 120 tavusta 768 tavuun. Testissä 4 096 tavuun täytetyn viestin palautus antoi JSON-jäsentimelle aiemman 4 096 tavun sijaan 680 tavua. Aikataulun tallennusavainten lukukerrat kasvoivat käynnistyksessä 4:stä 15:een ja koko aikataulun ajossa 0:sta 9:ään. Tiivistetyn skriptin tiedostokoko kasvoi 22 523 tavusta 24 231 tavuun.

Luvut eivät mittaa mJS:n koko muistinkäyttöä. Lisäksi muistia vievät muun muassa skripti, oliot, saapuva viesti ja väliaikaiset merkkijonot. Tarkista laitteella [Script.GetStatus](https://shelly-api-docs.shelly.cloud/gen2/ComponentsAndServices/Script/)-vastauksen `mem_used` ja `mem_peak` käynnistyksessä, päivityksessä ja ajossa.

Muokkaa luettavaa lähdetiedostoa. Luo tiivistetty kopio projektin juuressa Terserillä (testattu versiolla 5.46.1). Ensimmäiset viisi riviä säilyvät sellaisinaan kirjastoa ja liitoskoodia varten.

```sh
src=daily/porssari-shelly-v1-4.1.2.js
{ head -n 5 "$src"; tail -n +6 "$src" | terser --mangle 'toplevel,reserved=[active]' --format max_line_len=256; } > daily/porssari-shelly-v1-4.1.2.min.js
```

### Palautuminen ja testaus

Kaksi tallennuspankkia suojaavat aktiivisen aikataulun päivityksen keskeytyessä. Jos odottavan aikataulun tiedot ovat yhä kokonaan ehjät, skripti voi palauttaa myös sen. Osittain ylikirjoitettu ehdokas hylätään ja tarvitaan uusi toimitus.

Suorita [simulaatio](porssari-shelly-v1.test.mjs) projektin juuresta. Kaksi viimeistä komentoa ajavat yhteiset testit [vertailuversiolle 4.1.1](porssari-shelly-v1-4.1.1.js).

```sh
testfile=daily/porssari-shelly-v1.test.mjs
deno test --allow-read=daily "$testfile"
deno test --allow-read=daily "$testfile" -- --min
deno test --allow-read=daily "$testfile" -- --baseline
deno test --allow-read=daily "$testfile" -- --baseline --min
```

Ennen käyttöönottoa varmista laitekohtaisesti käynnistys, muistinkulutus, kytkimen ja releen todellinen vaste sekä palautuminen sähkökatkosta.

## Dokumentaatio

- [Shelly API Docs MCP — ohje agenteille](../docs/shelly-api-docs-mcp-agents.md)
