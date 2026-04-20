# Shelly API Docs MCP — ohje agenteille

Tämä dokumentti kertoo, miten koodia tai Shelly-integraatioita käsittelevän agentin tulisi hyödyntää **Shelly API Docs** -MCP-palvelinta. Virallinen kuvaus, asennusohjeet ja työkaluluettelo: [Shelly API Docs MCP Server](https://shelly-api-docs.shelly.cloud/mcp/).

## Miksi käyttää

Palvelin antaa suoran pääsyn Shellyn IoT-laitteiden API-dokumentaatioon. Käytä sitä aina, kun tarvitset **tarkkoja, ajantasaisia** tietoja esimerkiksi RPC-metodeista, parametreista, vastausmuodoista, laitteiden komponenteista tai firmware-muutoksista — älä arvaa API-yksityiskohtia pelkän yleistiedon varassa.

## Palvelin

| Kohta | Arvo |
|--------|------|
| **URL** | `https://shelly-api-docs.mcp.shelly.link/mcp` |
| **Kuljetus** | Streamable HTTP (etä-MCP, ei paikallista asennusta) |
| **Todennus** | Ei vaadita |

Terveystarkistus (ihmisille): `https://shelly-api-docs.mcp.shelly.link/mcp/health`

## Työskentely agentille

1. **Varmista, että MCP on käytössä** käyttäjän Cursorissa (tai muussa asiakasohjelmassa). Ilman yhteyttä työkaluja ei voi kutsua; kerro käyttäjälle tarvittaessa, että palvelin lisätään konfiguraatioon (ks. [viralliset Cursor-ohjeet](https://shelly-api-docs.shelly.cloud/mcp/)).
2. **Ennen ensimmäistä työkalukutsua** lue MCP-työkalun skeema/deskriptori, jos ympäristö tarjoaa sen — parametrien nimet ja pakollisuus vaihtelevat palvelimen version mukaan.
3. **Aloita laajasta hausta**, tarkenna sitten:
   - `search_docs` — koko dokumentaation koko tekstihaku; rajaa tarvittaessa osiin (esim. gen2, integrator-api) tai dokumenttityyppiin.
   - `search_changelog` — firmware-changelog; versio- tai muutostyypin suodatus mahdollinen.
4. **Syvennä tiettyyn aiheeseen**:
   - `get_document` — yksittäisen sivun täysi sisältö polun perusteella.
   - `get_api_method` — yhden RPC-metodin yksityiskohdat (parametrit, vastaus), esim. `Switch.Set`, `Shelly.GetStatus`.
5. **Luettelot ja esimerkit**:
   - `list_devices` — laitteet suodattimilla (sukupolvi, tuoteperhe, komponentti).
   - `list_methods` — kaikki metodit tietylle komponentille (esim. `Switch`, `Cover`, `WiFi`).
   - `get_example` — HTTP-URL, curl tai mos -muotoinen esimerkki valitulle metodille/toiminnolle.
6. **Luku-resurssit** (jos asiakas tukee): `shelly://docs`, `shelly://methods`, `shelly://devices`, `shelly://components` — indeksit ja metatiedot.
7. **Valmiit promptit** palvelimella (jos käytettävissä): `api_help`, `device_setup`, `code_example` — käytä niitä, kun ne sopivat käyttäjän kysymykseen.

## Työkalut (yhteenveto)

| Työkalu | Käyttötarkoitus |
|---------|------------------|
| `search_docs` | Etsi aiheita koko docsista |
| `search_changelog` | Etsi firmware-muutoksia |
| `get_document` | Hae sivu polulla |
| `get_api_method` | Metodin täydelliset speksit |
| `list_devices` | Laiteluettelo + komponentit |
| `list_methods` | Komponentin kaikki metodit |
| `get_example` | Esimerkkikoodi (URL / curl / mos) |

Palvelin on **beta**; työkalujen nimet tai käyttäytyminen voivat muuttua — luota viralliseen dokumentaatioon ja skeemoihin.

## Cursor: MCP-konfiguraatio (käyttäjälle)

Projektin `.cursor/mcp.json` tai globaali `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "shelly-api-docs": {
      "type": "url",
      "url": "https://shelly-api-docs.mcp.shelly.link/mcp"
    }
  }
}
```

Ikkunan uudelleenlataus tai Cursorin uudelleenkäynnistys, jonka jälkeen työkalut näkyvät asetuksissa (MCP).

## Lähteet

- [Shelly API Docs MCP Server — virallinen sivu](https://shelly-api-docs.shelly.cloud/mcp/)
