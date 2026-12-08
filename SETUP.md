# Oppsett – fase 1 til 6

## 1. DynamoDB-tabell (manuelt i konsollen)

**Tabellnavn:** `frivillig` (Lambdaen leser navnet fra `TABLE_NAME`)
**Capacity:** On-demand

| Nøkkel        | Attributt | Type   |
| ------------- | --------- | ------ |
| Partition key | `PK`      | String |
| Sort key      | `SK`      | String |

**GSI1** – oppgaver og innsjekk

- Navn: `GSI1`, partition key `GSI1PK` (String), sort key `GSI1SK` (String), projection **All**

**GSI2** – «mine ting»

- Navn: `GSI2`, partition key `GSI2PK` (String), sort key `GSI2SK` (String), projection **All**

(GSI-navnene må være nøyaktig `GSI1` og `GSI2`.) Den gamle prototype-tabellen (nøkkel `id`) kan ikke gjenbrukes.

## 2. IAM (Lambdaens rolle)

Erstatt region/konto. Gir tilgang til kun denne tabellen og indeksene:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "dynamodb:GetItem",
        "dynamodb:PutItem",
        "dynamodb:UpdateItem",
        "dynamodb:DeleteItem",
        "dynamodb:Query",
        "dynamodb:Scan",
        "dynamodb:BatchGetItem"
      ],
      "Resource": [
        "arn:aws:dynamodb:eu-north-1:<KONTO-ID>:table/frivillig",
        "arn:aws:dynamodb:eu-north-1:<KONTO-ID>:table/frivillig/index/*"
      ]
    }
  ]
}
```

Transaksjoner (`TransactWriteItems`) krever ikke egne rettigheter utover Put/Update/Delete på elementene.

**I tillegg: tillatelse til å starte seg selv i bakgrunnen.** Etter en godkjenning kjører botten bildepublisering, DM og nivåoppdatering som en bakgrunnsjobb, så knappen svarer innen Discords 3 sekunder. Legg til en ekstra statement i samme policy (erstatt region, konto og funksjonsnavn):

```json
{
  "Effect": "Allow",
  "Action": "lambda:InvokeFunction",
  "Resource": "arn:aws:lambda:eu-north-1:<KONTO-ID>:function:<LAMBDA-NAVN>"
}
```

Uten denne tillatelsen virker godkjenning og poeng som vanlig, men bildet blir ikke publisert i bildekanalen, og det står en advarsel i godkjenningsmeldingen. Pakken `@aws-sdk/client-lambda` følger med Node 22-runtimen i Lambda, så du trenger ikke legge den til i `package.json`.

## 3. Lambda

- Runtime Node.js 22, handler `index.handler`
- Timeout **60 s**, minne **256 MB** eller mer (bildepublisering og innsjekk-jobben kan bruke litt tid)
- **Function URL**, auth type `NONE`. Lim URL-en inn som _Interactions Endpoint URL_ i Discord Developer Portal.

**Miljøvariabler**

| Navn                  | Innhold                                                                               |
| --------------------- | ------------------------------------------------------------------------------------- |
| `TABLE_NAME`          | `frivillig`                                                                           |
| `DISCORD_PUBLIC_KEY`  | Public key fra Developer Portal                                                       |
| `DISCORD_TOKEN`       | Bot-token                                                                             |
| `ADMIN_ROLE_ID`       | (valgfri) ID til admin-rollen. `/oppsett` lager og lagrer den hvis den mangler        |
| `LEADER_ROLE_ID`      | (valgfri) ID til rollen «Voksen leder». `/oppsett` lager og lagrer den hvis den mangler |
| `ADMIN_CHANNEL_ID`    | (valgfri) kanal for godkjenninger – kan i stedet settes med `/innstillinger`          |
| `FALLBACK_CHANNEL_ID` | (valgfri) reservekanal hvis DM er stengt                                              |
| `GUILD_ID`            | (valgfri) Server-ID for nivå-roller og kallenavn. `/oppsett` lagrer den automatisk     |
| `VOLUNTEER_ROLE_ID`   | (valgfri) ID til Frivillig-rollen, kan i stedet settes med `/innstillinger`           |
| `PHOTO_CHANNEL_ID`    | (valgfri) bildekanalen, kan i stedet settes med `/innstillinger`                      |
| `SHOUTOUT_CHANNEL_ID` | (valgfri) kanal for månedens frivillige, kan settes med `/innstillinger`              |
| `SUMMARY_CHANNEL_ID`  | (valgfri) kanal for ukesoppsummering. Uten den brukes admin-kanalen                   |

Brukere med Discord-tillatelsen **Administrator** regnes også som admin.

Botten trenger tillatelsene _Send Messages_ og _Embed Links_ i admin-kanalen, i oppsummeringskanalen og i kanalene der `/møte` brukes (møtemeldingen postes av botten).

## 4. EventBridge (fire planlagte jobber)

Opprett fire schedules i EventBridge Scheduler, alle med Lambdaen som target og **konstant input**. Sett tidssone **Europe/Oslo** på de tre siste.

| Navn                | Schedule                                          | Input                  |
| ------------------- | ------------------------------------------------- | ---------------------- |
| `frivillig-checkin` | `rate(1 hour)`                                    | `{ "job": "checkin" }` |
| `frivillig-nightly` | `cron(0 3 * * ? *)` (hver natt kl. 03:00)         | `{ "job": "nightly" }` |
| `frivillig-weekly`  | `cron(0 8 ? * MON *)` (mandag kl. 08:00)          | `{ "job": "weekly" }`  |
| `frivillig-monthly` | `cron(0 9 1 * ? *)` (den 1. hver måned kl. 09:00) | `{ "job": "monthly" }` |

- `nightly` oppretter oppgaver fra maler og varsler admin om oppgaver ingen har tatt.
- `monthly` kårer månedens frivillige og poster en shoutout. Den kan trygt kjøres flere ganger samme måned.
- `weekly` poster ukesoppsummeringen. Den kan trygt kjøres flere ganger samme uke (den poster bare én gang).
- Ingen nye indekser eller IAM-rettigheter trengs for fase 2.

## 5. GitHub

- Legg til environment-variabelen `GUILD_ID` (Settings → Environments → Dev/Prod → Variables) så kommandoene registreres som guild-kommandoer.
- `package.json` trenger ingen endringer: koden bruker de samme tre pakkene som før (`discord-interactions`, `@aws-sdk/client-dynamodb`, `@aws-sdk/lib-dynamodb`).
- Gamle globale kommandoer (f.eks. `/chores`) fra prototypen ligger igjen når du bruker guild-kommandoer. Fjern dem én gang:
  `curl -X PUT -H "Authorization: Bot $TOKEN" -H "Content-Type: application/json" -d '[]' https://discord.com/api/v10/applications/$APP_ID/commands`

## 6. Første gangs bruk

1. `/innstillinger innstilling:Admin-kanal verdi:<kanal-ID>`
2. `/innstillinger` for å se og endre poeng per størrelse, maks aktive oppgaver og dager før innsjekk. **Poengene er plassholdere (10/25/50) til du setter dine egne.**
3. `/oppgave-ny` for å lage en testoppgave, deretter `/oppgaver`.

## Fase 2: slik fungerer det

**Maler** (`/mal-ny`, `/mal-liste`, `/mal-slett`)

- Intervall: ukentlig (dag 1–7, 1 = mandag), månedlig eller kvartalsvis (dag 1–28 i første måned i kvartalet).
- Nattjobben legger ut oppgaven når perioden har startet, og bare én gang per periode. Lager du en mal midt i en periode, legges oppgaven ut med en gang hvis dagen allerede har passert.
- Når en ny oppgave åpnes, fjernes forrige periodes oppgave **hvis ingen hadde tatt den**. Oppgaver noen har meldt seg på, blir liggende.
- Alle poengverdier og plasser kopieres fra malen når oppgaven opprettes. Endringer i `/innstillinger` påvirker ikke eksisterende maler.
- Rotasjon er ikke innført (felt `rotation: "none"` ligger klart i malen).

**Møter** (`/møte`)

- Tidspunkt oppgis i norsk tid. Møtemeldingen har knappene Meld meg på / Meld meg av / Jeg er her.
- «Jeg er her» virker bare for påmeldte, fra 15 min før start til 3 timer etter start (justerbart i `/innstillinger`), og gir poeng én gang.

**Forslag** (`/foreslå`)

- Går til admin-kanalen. Ved godkjenning fyller admin inn størrelse (og eventuelt poeng og plasser) i et skjema, og oppgaven publiseres. Forslagsstilleren får DM.

**Ukesoppsummering**

- Teller oppgaver godkjent forrige kalenderuke. Oppgaver godkjent før fase 2 ble tatt i bruk, er ikke med i tallene.

## Fase 3: slik fungerer det

**Nivåer og roller**

- Nivå beregnes av `totalEarned`: Rekrutt (start), Veteran og Legende. Grensene settes i `/innstillinger` (plassholdere: 100 og 500).
- For automatiske Discord-roller: lag tre roller, sett IDene i `/innstillinger` (Discord-rolle: Rekrutt/Veteran/Legende), og sett `GUILD_ID` på Lambdaen.
- Botten trenger tillatelsen **Manage Roles**, og botens egen rolle må ligge **over** nivårollene i rollelisten (Serverinnstillinger → Roller, dra den opp).
- Nivået oppdateres når poeng endres. Endrer du grensene, oppdateres folk første gang de får poeng etterpå.

**Streak og multiplikator**

- En streak-uke teller når personen har en **godkjent oppgave** eller en **møteinnsjekk** den uken (uka starter mandag, tidssone Oslo).
- +0,1 per uke på rad, maks +0,5 og maks ×1,5 totalt. Hver hele uke uten oppmøte tar streaken ned **ett trinn** (den nullstilles ikke).
- Multiplikatoren gjelder **alle poeng** som deles ut automatisk: oppgaver, møter, takk, ideer og ny-gjest. Manuelle justeringer med `/poeng-juster` ganges ikke.
- Låses i det poengene deles ut, og lagres i loggen (`basePoints`, `multiplier`, `delta`). Tallene (`streakStep`, `streakMax`, `multiplierCap`) kan endres i `/innstillinger`.
- Ikke innført: «fritt hopp» per kvartal og de andre multiplikatorkildene fra README (de var ikke besluttet).

**Takk** (`/takk`): gir små poeng (standard 2), maks 3 per uke per giver, og bare én gang til samme person per uke.

**Ideboks** (`/idé`): admin-kanalen ser ideen uten avsender. Ved «Tatt i bruk» velger admin poeng, og avsenderen får dem automatisk. Avsender lagres internt i databasen, men vises aldri i Discord.

**Ny besøkende** (`/ny-gjest`): den frivillige melder fra (valgfri kort merknad, bruk ikke fullt navn), og admin/leder bekrefter med knapp at personen møtte opp. Merknaden slettes når admin har tatt stilling. Maks 3 meldinger per uke.

**Månedens frivillige:** `monthly`-jobben henter månedens poeng og poster en shoutout (ved likt poengtall nevnes opptil tre). `/leaderboard` er **av som standard**; slå den på med `/innstillinger innstilling:Toppliste verdi:1`.

**Bildekanal:** sett «Bildekanal» i `/innstillinger`. Ved godkjenning lastes bildet ned og postes på nytt i kanalen (uten navn), siden Discord-lenker utløper. Botten trenger _Attach Files_ i bildekanalen. Dette skjer i en bakgrunnsjobb (se IAM over), så godkjenningen svarer med en gang selv om bildet er stort. Er originalen over grensen, ber botten Discord om en nedskalert versjon (maks 2560 px på lengste side, som WebP) og poster den i stedet. Grensen er innstillingen «Bilde: maks størrelse i MB» (standard 9,5, siden en server uten boost tar imot ca. 10 MB). Har serveren boost, kan du øke den. Hvis det feiler, får admin-kanalen en advarsel, og poengene er likevel delt ut.

**Innstillinger:** det er nå mange, så `innstilling` bruker autocomplete. Skriv f.eks. «poeng» eller «streak» for å finne dem.

## Fase 4: slik fungerer det

**`/oppgave-rediger`** (admin/leder)

- Velg en åpen oppgave fra listen, og fyll inn bare feltene du vil endre: `tittel`, `beskrivelse`, `størrelse`, `plasser`, `poeng`, `frist` (`ÅÅÅÅ-MM-DD`, eller `ingen` for å fjerne fristen).
- **Plasser** kan ikke settes lavere enn antall som allerede har tatt eller fullført en plass. Øker du antallet, rykker de på venteliste opp automatisk og får DM.
- **Størrelse** endrer ikke poengene av seg selv. Bruk `poeng` hvis de skal endres. Nye poeng gjelder også ferdigmeldinger som ennå ikke er godkjent.
- Endres tittel, beskrivelse eller frist, får påmeldte og de på venteliste en DM.
- Opprykk og DM-er kjører i en bakgrunnsjobb, så det krever `lambda:InvokeFunction` (se IAM over).

**`/eksport`** (bare admin)

- Velg `type`: **Alt**, Frivillige, Oppgaver, Poenglogg eller Møter. `fra` og `til` (`ÅÅÅÅ-MM-DD`, inklusive, norsk tid) avgrenser oppgaver, poenglogg og møter. De brukes ikke for Frivillige.
- **Format (`format`):** standard er **Excel (.xlsx)** med én fane per type. «Alt» gir én fil med fire faner (Frivillige, Oppgaver, Poenglogg, Møter). Tomme typer får en fane med bare overskrifter. Velg `format:csv` for CSV i stedet (én fil per type).
- Filen lages i en bakgrunnsjobb og sendes som vedlegg på **DM** til den som kjørte kommandoen. Er DM stengt, havner den i admin-kanalen.
- `brukernavn:ja` legger til en kolonne med navn. Boten bruker kallenavnet på serveren hvis `GUILD_ID` er satt på Lambdaen, ellers det globale brukernavnet. De som har forlatt serveren, markeres. Får boten ikke hentet navn, står det i meldingen sammen med årsaken. Standard er bare Discord-ID.
- **Excel-filen** har fet og frosset overskriftsrad, filter, passende kolonnebredder og ekte datoer og tall (klar for pivottabeller). **ID-er (Discord-ID, oppgave-ID, mal-ID) lagres som tekst**, så Excel og Google Sheets ikke avrunder eller omformer dem. Tekst tolkes aldri som formel. Filen lages uten eksterne pakker, så `package.json` trenger ingen endring.
- **CSV-filen** bruker semikolon, komma som desimaltegn og UTF-8 med BOM. ID-er skrives som `="…"` så de vises riktig ved dobbeltklikk. Importerer du CSV via Power Query, bruk heller xlsx. Tekst som starter med `=`, `+`, `-` eller `@` får en apostrof foran.
- I Google Sheets: Fil → Importer → Last opp → velg xlsx-filen. Alle faner kommer med.
- Eksporten henter data med en **Scan** av tabellen, så Lambdaen trenger `dynamodb:Scan` (lagt til i policyen over). 160 000 poengrader tar ca. 2 sekunder å bygge.
- Filer over ca. 10 MB kan ikke sendes på Discord. Xlsx er komprimert og blir langt mindre enn CSV (160 000 poengrader ≈ 4,6 MB mot over 10 MB). Er filen likevel for stor, sier boten fra. Avgrens da perioden.
- Eksporten inneholder personopplysninger. Del den ikke videre, og slett den fra DM når du er ferdig.

## Fase 5: «Bli frivillig»-knapp og rollekrav

Boten kan ikke lese emoji-reaksjoner (det krever en permanent tilkobling til Discord, og boten kjører på Lambda). Derfor brukes en **knapp** som gir rollen, som virker likt for brukeren.

**Oppsett i riktig rekkefølge**

1. Lag en rolle, f.eks. `Frivillig` (Serverinnstillinger → Roller). Den trenger ingen spesielle tillatelser.
2. Botten trenger tillatelsen **Manage Roles**, og botens egen rolle må ligge **over** Frivillig-rollen i rollelisten.
3. `/innstillinger innstilling:Discord-rolle: Frivillig verdi:@Frivillig` (du kan lime inn rollen eller ID-en).
4. `/frivillig-synk` gir rollen til alle som allerede har poeng, så ingen faller utenfor når kravet gjelder. Du får en DM med resultatet. (Krever `lambda:InvokeFunction`, se IAM.)
5. Gå til kanalen der folk skal melde seg (f.eks. `#bli-frivillig`, lesbar for alle) og skriv `/frivillig-knapp`. Fest meldingen. Du kan skrive egen tekst med `tekst:`.
6. Test med en vanlig konto uten rollen.

**Hva som krever rollen**

- Er `Discord-rolle: Frivillig` satt, må man ha rollen for å: melde seg på oppgaver, ferdigmelde, delta på møter (påmelding og innsjekk), sende `/idé` og `/ny-gjest`, og gi eller få `/takk`.
- Alle kan fortsatt se `/oppgaver` og `/poeng`, og bruke `/foreslå`. Den som mangler rollen får en beskjed som peker til knappen.
- Er innstillingen ikke satt, virker alt som før.
- Admin og ledere trenger også rollen hvis de selv skal samle poeng.

**Slutt som frivillig**

- Knappen «Slutt som frivillig» tar bort rollen. Den avvises hvis personen har aktive oppgaver, ventelisteplass eller ferdigmeldinger som venter på godkjenning. Poengene beholdes.

**Hvis noe feiler**

- Får boten ikke gitt rollen, ser brukeren en høflig beskjed, og admin-kanalen får en melding med årsak (mangler _Manage Roles_, eller rollen ligger over botens).
- `/innstillinger … verdi:ingen` fjerner innstillingen og slår rollekravet av igjen.

## Fase 6: møtemaler

Gjentakende møter som legges ut automatisk, som oppgavemaler.

- `/møtemal-ny tittel klokkeslett intervall dag` – intervall: hver uke, annenhver uke eller hver måned. `dag` er ukedag 1–7 (1 = mandag) for uke-maler, og dag i måneden 1–28 for månedlige. Valgfritt: `plasser` (standard: ubegrenset), `kanal` (standard: kanalen du skriver i) og `dagerfor` (legg ut så mange dager før, standard fra innstillingen «Møtemaler: dager før møtet de legges ut», som er 0 = samme dag).
- `/møtemal-liste` viser malene og neste dato. `/møtemal-slett` (admin) fjerner en mal. Møter som allerede er lagt ut, blir liggende.
- **Nattjobben** (`nightly`) legger ut neste møte når det er innenfor «dager før». Det legges ut bare én gang per møtedato. Møtemeldingen er den vanlige med _Meld meg på_, _Meld meg av_ og _Jeg er her_.
- Lager du en mal og neste møte allerede er innenfor tidsrommet, legges det ut med en gang.
- **Annenhver uke** teller fra første forekomst etter at malen ble laget.
- Kan ikke boten poste i kanalen (mangler _Se kanal_, _Send meldinger_, _Bygg inn lenker_), får admin-kanalen en melding, og boten prøver igjen neste natt.
- Ingen nye indekser, miljøvariabler eller IAM-rettigheter trengs. Nattjobben må være satt opp (se punkt 4).

## Kjente begrensninger i fase 1

- Bilder i `/ferdig` lagres som Discord-CDN-lenker, som utløper. Bildet i admin-meldingen kan derfor bli borte etter en stund. Ved godkjenning ber botten Discord om en fersk lenke før bildet postes på nytt i bildekanalen.
- Alt svares direkte innen 3 sekunder. Lambda kan ikke fortsette arbeid etter at svaret er sendt, så deferred response (type 5) brukes først når noe blir tungt (da via asynkron self-invoke).
- `/oppgave-rediger` er ikke med ennå.
- Poengjusteringer endrer både saldo og `totalEarned`, siden det ikke finnes noe poengforbruk i fase 1.

**Møteplasser:** møter har ubegrenset antall plasser som standard, så alle med Frivillig-rollen kan melde seg på. Sett `plasser` på `/møte` eller `/møtemal-ny` hvis du vil ha et tak. Eksisterende møter beholder sin grense.

**Deltakerliste på møter:** møtemeldingen viser hvem som er påmeldt (🙋) og hvem som har sjekket inn (✅), som Discord-navn uten at noen pinges. Listen oppdateres når noen melder seg på, av eller sjekker inn. Er den lang, vises de første og resten som «…og N til».

## Fase 7: tillitsbaserte oppgaver og obligatoriske møter

**Tillitsbasert eller godkjenning** (`/innstillinger innstilling:Oppgaver: tillitsbasert`)

- `0` (standard): som før. `/ferdig` sendes til admin-kanalen med ✅ Godkjenn / ❌ Avslå.
- `1`: tillitsbasert. `/ferdig` gir poengene med en gang (med multiplikator som vanlig), og oppgaven regnes som fullført. Admin-kanalen får en logglinje uten knapper (med bildet hvis det er lagt ved). Feil rettes med `/poeng-juster`.
- I tillitsbasert modus publiseres bilder **ikke** automatisk i bildekanalen, siden ingen voksen har sett dem først (personvern). Bildet vises i loggmeldingen i admin-kanalen.
- Admin-kanal er ikke påkrevd i tillitsbasert modus, men anbefales så dere ser hva som skjer.
- Ferdigmeldinger som allerede venter på godkjenning når du bytter, ligger igjen med knappene sine.
- Gjelder alle oppgaver. I loggen står `gitt_av` som `tillit` for poeng gitt på denne måten.

**Obligatoriske møter** (`påkrevd`)

- `/møtemal-ny … påkrevd:True` lager en mal der alle møtene er obligatoriske. `/møte … påkrevd:True` gjør det samme for et enkeltmøte.
- `/møtemal-rediger mal:<mal> påkrevd:True/False` slår det av eller på for en eksisterende mal. Gjelder møter som legges ut etter endringen.
- Møtemeldingen merkes «obligatorisk» og har knappene _Jeg kommer_, _Kan ikke komme_ og _Jeg er her_.
- **Kan ikke komme** åpner et skjema der grunn er påkrevd (3–300 tegn). Grunnen postes i admin-kanalen og lagres, men vises aldri i den offentlige møtemeldingen. Der står bare antallet som har meldt forfall.
- Var personen påmeldt, meldes hen av samtidig. Ombestemmer hen seg og trykker _Jeg kommer_, fjernes forfallet og admin-kanalen får beskjed.
- Trykker man _Kan ikke komme_ igjen, kan grunnen endres (den gamle står ferdig utfylt).
- På obligatoriske møter kan man sjekke inn uten å ha meldt seg på først.
- `/eksport` (møter) har nye kolonner: `obligatorisk` og `meldt_forfall`.
- Ingen nye indekser, miljøvariabler eller IAM-rettigheter. Kjør _register-commands_ på nytt (skjer automatisk ved push) for de nye valgene.

## Fase 8: `/oppsett` lager roller og kanaler

Kjør `/oppsett` (admin) én gang etter at boten er invitert. Den lager det som mangler og lagrer alle ID-ene i innstillingene, så du slipper å lime inn ID-er selv.

**Før du kjører den**

- Botten trenger tillatelsene **Manage Roles** og **Manage Channels** (i tillegg til de vanlige). Enklest er å gi botens rolle disse i Serverinnstillinger → Roller.
- Lambdaen trenger `lambda:InvokeFunction` (se IAM), siden oppsettet kjører i bakgrunnen. Svaret kommer i samme melding når det er ferdig (vanligvis noen sekunder).

**Roller** (lages uten Discord-tillatelser, de betyr bare noe for boten)

| Rolle | Innstilling | Brukes til |
| --- | --- | --- |
| Frivillig-admin | `adminRoleId` | Admin i boten (Discord-administratorer er admin uansett) |
| Voksen leder | `leaderRoleId` | Samme tilgang som admin i boten |
| Frivillig | `volunteerRoleId` | Kreves for å samle poeng (se fase 5) |
| Rekrutt, Veteran, Legende | `roleRecruitId` osv. | Nivåroller |

**Kanaler** (i kategorien «Frivillig»)

| Kanal | Hvem ser den | Brukes til |
| --- | --- | --- |
| `#frivillig-admin` | Bare admin og ledere | Godkjenninger, forslag, ideer, gjester, forfall |
| `#frivillig` | Frivillige og ledere | Oppgaver, beskjeder til dem med stengt DM, ukesoppsummering |
| `#møter` | Frivillige og ledere | Alle møter (innstillingen `meetingChannelId`) |
| `#bli-frivillig` | Alle (bare lesing) | «Bli frivillig»-knappen (legges ut automatisk) |
| `#før-og-etter` | Alle (bare lesing) | Bildekanal |
| `#månedens-frivillige` | Alle (bare lesing) | Månedens frivillige |

**Slik oppfører den seg**

- Finnes det allerede en rolle eller kanal som er satt i `/innstillinger`, eller en med samme navn, brukes den. Bare det som mangler, lages.
- Ingenting slettes, og tillatelser på eksisterende kanaler og roller endres ikke. Du kan trygt kjøre den igjen.
- Første gang Frivillig-rollen settes, får alle som allerede har poeng rollen automatisk (som `/frivillig-synk`), så ingen faller utenfor.
- «Bli frivillig»-knappen legges bare ut når kanalen lages. `/oppsett knapp:True` legger den ut på nytt.
- Ligger en eksisterende Frivillig- eller nivårolle over botens rolle, får du beskjed om å flytte botens rolle opp.
- Admin- og lederrollen ligger nå i innstillingene. `ADMIN_ROLE_ID` og `LEADER_ROLE_ID` brukes bare hvis de ikke er satt der.
- Etterpå: gi deg selv og de andre voksne rollene Frivillig-admin eller Voksen leder, og fest knappmeldingen.

## Fase 9: møtepåminnelser

Timesjobben (`frivillig-checkin`) sender nå også påminnelser før møter. Ingen ny schedule trengs.

- **Alle påmeldte** som ikke har sjekket inn, får en DM: når møtet starter, at de må trykke «Jeg er her», og en lenke til møtemeldingen hvis de ikke kan likevel («Kan ikke komme» på obligatoriske møter, «Meld meg av» ellers).
- **Obligatoriske møter:** boten svarer også på møtemeldingen og nevner Frivillig-rollen, så de som ikke har svart, får beskjed. (Boten kan ikke vite hvem som ikke har svart uten tillatelsen *Server Members*, så rollen nevnes for alle.)
- **Når:** første gang timesjobben kjører innenfor vinduet. Med standard 120 minutter kommer påminnelsen mellom 2 og 1 time før start. Hver påminnelse sendes bare én gang.

| Innstilling | Standard | Betydning |
| --- | --- | --- |
| `meetingReminderMin` | 120 | Påminnelse sendes inntil så mange minutter før start. 0 = av |
| `meetingReminderPing` | 1 | 1 = nevn Frivillig-rollen ved obligatoriske møter, 0 = bare DM |

**Merk**

- Gjelder møter som opprettes etter denne oppdateringen. Møter som allerede er lagt ut, får ingen påminnelse.
- For at rollen faktisk skal varsle folk, må den kunne nevnes. `/oppsett` lager Frivillig-rollen slik nå. Har du rollen fra før: Serverinnstillinger → Roller → Frivillig → slå på «Tillat at alle kan @nevne denne rollen», eller gi botens rolle tillatelsen «Nevn @everyone, @here og alle roller».
- DM sendes ikke på nytt i reservekanalen hvis DM er stengt (for å unngå støy). Rollen nevnes uansett ved obligatoriske møter.

## Fase 10: møtekanal

- `/oppsett` lager `#møter` (synlig for frivillige og ledere) og lagrer den som `meetingChannelId`. Kjør `/oppsett` på nytt for å få kanalen hvis du har kjørt det før. Det som finnes fra før, røres ikke.
- Når møtekanalen er satt, legges **alle** møter ut der: `/møte` uansett hvilken kanal kommandoen kjøres i, og møter fra møtemaler, også maler som ble laget før møtekanalen fantes.
- `kanal`-valget på `/møtemal-ny` brukes bare hvis møtekanalen ikke er satt. Velger du en annen kanal mens møtekanalen er satt, sier boten fra.
- Vil du tilbake til gammel oppførsel (møtet legges ut der kommandoen kjøres / i malens kanal): `/innstillinger innstilling:Møtekanal verdi:ingen`.
- Møter som allerede er lagt ut, blir liggende der de er.

## Fase 11: bruk egne admin- og lederroller

- `/oppsett adminrolle:@Admin lederrolle:@Leder` bruker roller du har fra før, i stedet for å lage Frivillig-admin og Voksen leder. Kan kjøres på nytt for å bytte rolle.
- Du kan også endre rollene med `/innstillinger innstilling:Discord-rolle: Admin verdi:@Admin`.
- **Låst ute?** Sett `ADMIN_ROLE_ID` i Lambda (Configuration → Environment variables) til ID-en til rollen din. Den teller alltid i tillegg til rollen i innstillingene, så du kommer inn igjen uten å endre noe i databasen. Det samme gjelder `LEADER_ROLE_ID`.

## Fase 12: første oppsett er åpent for alle

- **Første gang** `/oppsett` kjøres i en server, kan hvem som helst kjøre det. Da slipper du at ingen kommer inn fordi admin-rollen mangler Discord-tillatelsen *Administrator*.
- Den som kjører det, **blir admin**: velger hen `adminrolle:` som hen har selv, brukes den. Ellers får hen rollen boten lager (Frivillig-admin). Man kan ikke velge en rolle man ikke har.
- Etterpå er oppsettet **låst**: bare admin kan kjøre `/oppsett` igjen. Admin-kanalen får beskjed om hvem som kjørte det.
- Låsen settes bare når noen faktisk ble admin. Mangler boten tillatelser så ingen admin-rolle ble laget, står oppsettet åpent, og rapporten sier hvilke tillatelser og roller boten har.
- `@everyone` kan ikke velges som admin- eller lederrolle.
- Låsen er server-ID-en og admin-rollen i innstillingene. Den **åpner seg igjen** når boten brukes i en ny server, så første oppsett der er også åpent.
- Feiler første oppsett underveis, åpnes låsen igjen så du kan prøve på nytt.
- **Åpne låsen for hånd** (f.eks. hvis feil person kom først): en admin kjører `/innstillinger innstilling:Server-ID verdi:ingen`. Eller slett feltet `guildId` på raden `CONFIG / SETTINGS` i DynamoDB.
- Tips: kjør `/oppsett` med en gang etter at boten er invitert, så ingen andre rekker det først.

## Fase 13: voksne ledere har full tilgang

- Rollen Voksen leder (`leaderRoleId` / `LEADER_ROLE_ID`) har nå **samme tilgang som admin**: slette oppgaver og maler, `/innstillinger`, `/poeng-juster`, `/poenglogg`, `/eksport`, `/oppsett`, `/frivillig-knapp`, `/frivillig-synk` osv.
- Ingen admin eller leder kan godkjenne eller avslå sin egen ferdigmelding, eller en de var med på (se fase 22).

## Fase 14: alle kan melde seg på, først til mølla får poengene

- **Ingen plasser og ingen venteliste:** alle kan melde seg på en oppgave. Valget `plasser` er fjernet fra `/oppgave-ny`, `/mal-ny`, `/oppgave-rediger` og godkjenning av forslag. (Møter har fortsatt `plasser`.)
- **Beskrivelse er valgfri** på `/oppgave-ny` og `/mal-ny`.
- **Den første som ferdigmelder, «låser» oppgaven.** Andre som prøver `/ferdig`, får beskjed om at noen allerede har ferdigmeldt, og nye påmeldinger stoppes til den er behandlet.
  - **Godkjent** (eller med en gang i tillitsbasert modus): oppgaven lukkes, bare den personen får poeng, og alle andre påmeldte får DM om at oppgaven er gjort og at påmeldingen er avsluttet.
  - **Avslått:** oppgaven åpner seg igjen, så noen andre kan ferdigmelde den.
- Oppgavelisten viser hvor mange som er påmeldt, eller at den venter på godkjenning.
- `/eksport` (oppgaver) har nå kolonnene `påmeldte` og `fullført_av` i stedet for `plasser`, `tatt` og `fullført`.
- Gamle oppgaver med flere plasser følger de nye reglene fra nå av. Står noen på venteliste fra før, blir de liggende til oppgaven er fullført.

## Fase 15: nye oppgaver legges ut i #frivillig

- Når kanalen for frivillige (`hubChannelId`, `#frivillig` fra `/oppsett`) er satt, legges **alle nye oppgaver** ut der: fra `/oppgave-ny` (uansett hvilken kanal kommandoen kjøres i), fra gjentakende oppgaver (maler) og fra godkjente forslag.
- Meldingen har knappen **Meld meg på**. Svaret går bare til den som trykker, og meldingen står urørt.
- Meldingen oppdateres av seg selv: **✅ Fullført av @person** når oppgaven er godkjent, og **fjernet** når den slettes eller en urørt gjentakende oppgave byttes ut. Knappen forsvinner da.
- Er kanalen ikke satt, legges `/oppgave-ny` ut der kommandoen kjøres, som før. Maler og forslag legges da ikke ut noe sted (de finnes i `/oppgaver`).
- Oppgaver som fantes før denne oppdateringen, blir ikke lagt ut på nytt.

## Fase 16: boten nevner @Frivillig ved nye oppgaver og møter

- Nye oppgaver i `#frivillig` og nye møter (fra `/møte` og møtemaler) nevner nå Frivillig-rollen, så frivillige får varsel.
- Når meldingen senere oppdateres (påmeldinger, fullført osv.), varsles det ikke på nytt.
- Slå av eller på i `/innstillinger`: `taskPingRole` (nye oppgaver) og `meetingPingRole` (nye møter). 1 = på (standard), 0 = av.
- Påminnelsen før obligatoriske møter har sin egen innstilling (`meetingReminderPing`, se fase 9).
- Rollen må kunne nevnes for at folk faktisk skal få varsel: slå på «Tillat at alle kan @nevne denne rollen» på Frivillig-rollen, eller gi botens rolle «Nevn @everyone, @here og alle roller». `/oppsett` lager rollen slik.

## Fase 17: påmeldt-liste på oppgavene i #frivillig

- Hver oppgave i `#frivillig` viser hvem som er påmeldt: **👥 Påmeldt (3): @Ola, @Kari, @Per**. Navnene vises uten å varsle noen.
- Listen oppdateres når noen melder seg på eller slipper oppgaven. Når noen ferdigmelder, står det **📤 @person har ferdigmeldt, venter på godkjenning**. Blir den avslått, er den borte igjen.
- Når oppgaven er godkjent, erstattes listen med **✅ Fullført av @person**.
- Gjelder oppgaver som legges ut etter fase 15. Eldre oppgaver har ingen melding i `#frivillig` å oppdatere.

## Fase 18: dele poengene på en oppgave

- Etter `/ferdig` (eller Ferdig-knappen) velger du andre **påmeldte** som gjorde oppgaven sammen med deg (se fase 19).
- **Poengene deles likt.** Går det ikke opp, får den som ferdigmeldte det som er til overs først (25 på 3 = 9 + 8 + 8). Hver person får sin egen streak-bonus på sin del.
- Admin ser i ferdigmeldingen hvem som var med og hvordan poengene deles. Meldingen i `#frivillig` viser «@a har ferdigmeldt sammen med @b og @c».
- **Godkjent** (eller med en gang i tillitsbasert modus): alle får sin del og en DM, og oppgaven står som «Fullført av @a, @b og @c». Poengloggen viser «(delt på 3)».
- **Avslått:** alle er påmeldt igjen, og de som var med, får beskjed.
- De som er valgt, kan ikke slippe oppgaven eller ferdigmelde den selv mens den venter på godkjenning.
- Ukesoppsummeringens «Takk til» teller alle som var med.

## Fase 19: Ferdig-knapp og liste over hvem som var med

- Oppgavemeldingen i `#frivillig` har nå to knapper: **🙋 Meld meg på** og **✅ Ferdig**. Du trenger ikke skrive `/ferdig`.
- **Hvem var med?** Er andre påmeldt når du trykker Ferdig (eller bruker `/ferdig`), får du et privat spørsmål med en nedtrekksliste over **bare de påmeldte**, med navn. Velg alle som var med (så mange du vil), eller trykk **Bare meg**. Poengene deles likt som i fase 18.
- Er ingen andre påmeldt, sendes ferdigmeldingen inn med en gang.
- `med1`–`med3` er fjernet fra `/ferdig`.
- Knappen kan ikke legge ved bilde. Vil du ha med bilde, bruk `/ferdig bilde:`. Du får samme liste, og bildet blir med.
- **Redigering oppdaterer meldingen:** `/oppgave-rediger` oppdaterer nå meldingen i `#frivillig` med ny tittel, beskrivelse, poeng og frist.

## Fase 20: stille timer (kl. 21–10)

- **Ingen DM fra boten mellom kl. 21 og 10** (norsk tid, sommer- og vintertid håndteres). DM-er som skulle gått ut da (godkjenninger, avslag osv.), legges i kø og sendes ved første timesjobb etter kl. 10. Innsjekkene (etter 2 dager) venter i stedet til første timesjobb etter kl. 10, så de fortsatt kan havne i reservekanalen hvis DM er stengt.
- **Ingen @Frivillig om natta.** Oppgaver og møter som legges ut i stille timer (f.eks. gjentakende oppgaver fra nattjobben kl. 04), legges ut uten å nevne rollen. Ved første timesjobb etter kl. 10 kommer én samlet melding per kanal: «@Frivillig 🌅 Nytt siden i går kveld: **Ta pant**, **Hente vann**».
- **Møtepåminnelser hoppes over i stille timer** og sendes ved første timesjobb etterpå hvis møtet ikke har startet. (Et møte kl. 09 får derfor ingen påminnelse.)
- Meldinger i kanaler uten å nevne noen (ukesoppsummering, ferdigmeldinger til admin osv.) går som før, siden de ikke varsler noen.
- Endre tidene i `/innstillinger`: `quietStart` (fra kl., standard 21) og `quietEnd` (til kl., standard 10). Samme verdi på begge slår stille timer av.
- Timesjobben kjører én gang i timen, så morgenmeldingene kommer mellom kl. 10.00 og 11.00.

## Fase 21: «Ikke nødvendig» – poeng for å sjekke

- Oppgaver kan merkes **kan være unødvendig** (`kan_være_unødvendig:True` på `/oppgave-ny`, `/mal-ny` eller `/oppgave-rediger`). Passer for f.eks. «Ta søppel» og «Hente vann», der det noen ganger ikke trengs.
- Da får oppgavemeldingen knappen **✔️ Ikke nødvendig** ved siden av Ferdig. Det går også med `/ferdig ikke_nødvendig:True` (f.eks. med bilde av en halvtom søppelbøtte).
- **Hver som sjekket, får 15 % av oppgavens poeng** (avrundet, minst 1). Poengene deles *ikke*: velger du to andre i listen, får alle tre 15 % hver. Endre prosenten med `skipPointsPct` i `/innstillinger`.
- **Teller for streak**, som en vanlig oppgave.
- Ellers samme flyt som Ferdig: liste over hvem som var med, først til mølla, godkjenning eller tillitsbasert som vanlig. Admin ser at det er meldt «ikke nødvendig». Blir det avslått (f.eks. «søpla var full»), åpner oppgaven seg igjen.
- Når den er godkjent, står det **«✔️ Sjekket av @Ola og @Kari: ikke nødvendig denne gangen»** på meldingen. Andre påmeldte får beskjed, og poengloggen viser «Sjekket, ikke nødvendig».
- Gjentakende oppgaver legges ut på sin dag, så ingen kan melde tirsdagens søppel som unødvendig på mandag.
- Ukesoppsummeringen skiller mellom oppgaver som ble fullført og oppgaver som ble sjekket uten at det trengtes.
- Oppgaver uten merket kan ikke meldes som ikke nødvendig.

## Fase 22: forbedringer og personvern

**Må gjøres etter oppdateringen**

1. **Admin-kommandoene er skjult for frivillige.** De vises bare for roller med Discord-tillatelsen *Administrer meldinger* (Manage Messages) eller *Administrator*. Slå på *Administrer meldinger* for **Frivillig-admin** og **Voksen leder** (Serverinnstillinger → Roller → rollen → Tillatelser, under «Tekstkanaltillatelser»). Gi den ikke til Frivillig-rollen. Nye roller fra `/oppsett` får den automatisk hvis boten selv har tillatelsen, og `/oppsett` sier fra hvis en rolle mangler den. Boten sjekker fortsatt rollene selv, så dette handler bare om hva som vises i kommandolisten. Vil du ha det som før: sett GitHub-variabelen `HIDE_ADMIN_COMMANDS` til `0` (Settings → Environments → Dev/Prod → Variables) og kjør «Register Discord commands» på nytt.
2. Registrer kommandoene på nytt (skjer automatisk ved push av `register.mjs`), siden `/pause` og `/slett-bruker` er nye.
3. Ingen nye tabeller, indekser eller IAM-rettigheter. `lambda:InvokeFunction` (se IAM over) brukes nå også av Godkjenn-knappen og `/slett-bruker`.

**Endringer**

- **Godkjenn-knappen svarer med en gang.** Godkjenningen kjører i bakgrunnen, og meldingen i admin-kanalen oppdateres når den er ferdig (vanligvis innen et sekund). Før kunne knappen få «Interaksjonen mislyktes» ved kaldstart. Mangler `lambda:InvokeFunction`, gjøres det som før. Dobbeltklikk og nytt forsøk etter en feil gir aldri dobbelt poeng.
- **Ingen kan vurdere sitt eget arbeid.** Admin og ledere kan ikke godkjenne eller avslå en ferdigmelding de har sendt inn eller var med på, eller bekrefte sin egen gjest. Eneste unntak er de med Discord-tillatelsen *Administrator* (f.eks. servereier), så et oppsett med én voksen ikke låser seg.
- **Innsjekk i stille timer** venter til morgenen (se fase 20). Før kunne innsjekken gå tapt for frivillige med stengt DM.
- **Raskere svar:** innstillingene hentes én gang per klikk i stedet for mange.

**Nytt: `/slett-bruker` (admin)** – personvern

- Sletter alt boten har lagret om én person: profil og poeng, poenglogg, påmeldinger, ferdigmeldinger, møteoppmøte og forfall, takk, ideer, gjester, forslag og ventende DM-er. Nivårollene fjernes også.
- Der personen er nevnt hos andre (godkjent av, gitt av, fullført sammen med osv.), byttes ID-en ut med «slettet». Tellere på oppgaver og møter justeres.
- Velg `bruker`, eller lim inn Discord-ID i `id` hvis personen har forlatt serveren. Du må bekrefte med en rød knapp. Slettingen kan ikke angres.
- Har personen ferdigmeldinger som venter på godkjenning, må de behandles først.
- Meldinger som allerede ligger i Discord-kanaler, slettes ikke. Fjern dem for hånd ved behov.
- Bruker en Scan av tabellen (rettigheten finnes fra før).

**Nytt: pause ved uteblivelser** (av som standard)

- Slå på med `/innstillinger innstilling:noShowLimit verdi:2`. Da gir 2 uteblivelser innen 90 dager en pause på 14 dager fra påmelding.
- **Uteblivelse:** man er fortsatt påmeldt en oppgave når fristen har gått ut (bare oppgaver med frist), eller man var påmeldt et møte og sjekket ikke inn. Slipper man oppgaven, melder seg av eller melder forfall, teller det ikke.
- Nattjobben finner uteblivelsene. Den ser bare noen dager bakover, og aldri før funksjonen ble slått på, så det kommer ingen bølge av pauser i det du skrur den på.
- Under pausen kan man ikke melde seg på oppgaver eller frivillige møter. Obligatoriske møter er alltid åpne. Poengene røres ikke.
- Den frivillige får en vennlig DM som forklarer hvorfor og hvordan man unngår det, og admin-kanalen får beskjed. `/poeng` viser pausen og regelen.
- `/pause bruker:@… dager:0` opphever pausen (og nullstiller tellingen). `dager:N` setter en pause for hånd, og uten `dager` ser du status.
- Innstillinger: `noShowLimit` (antall, 0 = av), `noShowPauseDays` (14), `noShowWindowDays` (90).

**Nytt: frie hopp i streaken** (av som standard)

- `/innstillinger innstilling:streakFreeSkips verdi:1` gir hver frivillig ett «fritt hopp» per kvartal: én uke uten oppmøte (skole, ferie, sykdom) tar ikke ned streaken.
- Hoppet brukes automatisk neste gang personen møter opp etter en tapt uke, og tilbakestilles hvert kvartal.

**Utvikling**

- `npm test` kjører testene i `test/` (datoer, sommertid, poengdeling, streak, stille timer, CSV). Deploy-workflowen kjører `npm run check` og `npm test` først og stopper hvis noe feiler.
- AWS SDK-pakkene ligger som `devDependencies`, bare for testene. De tas ikke med i zip-filen, siden Lambda-runtimen har dem.

## Fase 23: mer i forslag, og «krever bilde» på oppgaver

**`/foreslå`** har nye valgfrie felt. Alle er bare forslag: admin bestemmer til slutt.

- `poeng`: hvor mange poeng den frivillige synes oppgaven bør gi (1–1000)
- `størrelse`: lite, middels eller stort
- `bilde_påkrevd`: om man bør legge ved bilde når den er ferdig
- `kan_være_unødvendig`: om den noen ganger ikke trengs (se fase 21)
- `frist`: ÅÅÅÅ-MM-DD

Admin ser forslagene i admin-kanalen. Når admin trykker **Godkjenn og publiser**, er skjemaet allerede fylt ut med det som ble foreslått (størrelse, poeng, bilde ja/nei, ikke nødvendig ja/nei, frist), så admin bare justerer det som skal endres. Endrer admin poengene, står det i DM-en til den som foreslo («Du foreslo 40, og en voksen satte den til 30»).

**Krever bilde** (`bilde_påkrevd`) finnes nå på `/oppgave-ny`, `/oppgave-rediger` og `/mal-ny` (oppgaver fra malen arver det).

- Oppgaven viser «📸 krever bilde» i `/oppgaver`, `/mine-oppgaver`, `/mal-liste` og i `#frivillig`.
- Ferdigmelding uten bilde stoppes med en forklaring. Ferdig-knappen kan ikke legge ved bilde, så den ber personen bruke `/ferdig` med `bilde`. Det samme gjelder «Ikke nødvendig» (bilde av f.eks. en halvtom søppelbøtte).
- Gjelder også tillitsbasert modus.
- Slår du det på med `/oppgave-rediger`, får påmeldte beskjed på DM.

Kjør «Register Discord commands» (skjer automatisk ved push av `register.mjs`) så de nye valgene dukker opp.

## Fase 24: `/hjelp`, og bilder som blir liggende

**`/hjelp`** (alle)

- Kort, vennlig forklaring av oppgaver, møter, poeng og de andre kommandoene. Bare den som spør, ser den.
- Teksten følger innstillingene: pause-regelen vises bare når `noShowLimit` er på, stille timer bare når de er på, frie hopp og toppliste bare når de er slått på, og antall dager før innsjekk og maks multiplikator hentes fra innstillingene.
- Er personen ikke frivillig ennå, står det først hvordan man blir det.
- Admin og ledere får i tillegg en liste over admin-kommandoene.
- «Bli frivillig»-meldingen har fått knappen **❓ Hvordan funker det?**, som viser det samme. Meldinger som allerede er lagt ut, får knappen først når du legger dem ut på nytt (`/frivillig-knapp` eller `/oppsett knapp:True`).

**Bilder blir liggende**

- Bildet fra `/ferdig` er et midlertidig vedlegg hos Discord, og lenken slutter å virke etter omtrent et døgn. Ble en ferdigmelding liggende over en helg, så admin et ødelagt bilde.
- Nå lastes bildet opp på nytt som et ekte vedlegg på ferdigmeldingen i admin-kanalen, rett etter at den er sendt inn. Det skjer i bakgrunnen, så den frivillige får svar med en gang. Bildet blir da liggende så lenge meldingen finnes, også etter godkjenning.
- Bildet til `#før-og-etter` hentes fra admin-meldingen, så det virker selv om godkjenningen kommer flere dager senere.
- Gjelder også tillitsbasert modus (logglinjen i admin-kanalen).
- Store bilder skaleres ned etter innstillingen «Bilde: maks størrelse i MB», som før.
- Krever `lambda:InvokeFunction` (se IAM) og at boten har *Attach Files* i admin-kanalen (`/oppsett` gir det). Mangler noe, vises bildet som før via den midlertidige lenken.
- Gjelder ferdigmeldinger sendt inn etter denne oppdateringen.

## Fase 25: privat toppliste

- **Frivillige** ser `/leaderboard` bare selv (privat svar), når topplisten er slått på (`leaderboardEnabled` = 1). Står de ikke blant de 5 øverste, ser de i tillegg sine egne poeng for måneden. Ingen andre ser at de spurte.
- **Admin og ledere** kan alltid se topplisten privat, også når den er av for frivillige.
- **Dele med alle:** `/leaderboard del_med_alle:True` (bare admin/ledere) legger topplisten ut i kanalen for alle. Navnene vises uten å varsle noen. Frivillige som prøver, får beskjed om at bare ledere kan dele.
- `leaderboardEnabled` styrer nå bare om frivillige kan se den. Standard er fortsatt av.
- Kjør «Register Discord commands» (skjer automatisk ved push av `register.mjs`) så det nye valget dukker opp.

## Fase 26: innsjekk på huset utenom åpningstid

Frivillige som er på Stikkontakten utenom åpningstid, kan sjekke inn og ut med knapper. Det gir **ingen poeng** og teller **ikke** for streak. Det er bare så de voksne vet hvem som er på huset.

**Oppsett**

- Kjør `/oppsett` på nytt. Den lager kanalen `#innsjekk` (synlig for frivillige og ledere) og legger ut knappene **✅ Sjekk inn** og **👋 Sjekk ut**. Fest meldingen.
- Vil du heller ha knappene i en annen kanal: kjør `/innsjekk-knapp` der (admin/ledere).

**Slik virker det**

- **Sjekk inn:** den frivillige får et privat svar med klokkeslett og når de blir sjekket ut automatisk. Trykker man to ganger, står det at man allerede er sjekket inn.
- **Sjekk ut:** privat svar med hvor lenge man var der.
- **Automatisk utsjekk:** alle som fortsatt er sjekket inn, sjekkes ut **kl. 23** (timesjobben, ingen ny schedule). Sjekker noen inn etter kl. 23, sjekkes de ut etter 12 timer. Endre tidspunktet med `/innstillinger innstilling:presenceAutoOutHour verdi:22`.
- Den som ble sjekket ut automatisk, får **ingen melding om natta**. Neste gang de sjekker inn, står det «Sist glemte du å sjekke ut, så jeg gjorde det kl. 23:00».
- Bare de med Frivillig-rollen (og admin/ledere) kan sjekke inn.

**Hvem ser hvem som er her**

- **Bare admin og ledere.** Frivillige ser ikke hvem andre som er sjekket inn.
- Admin-kanalen har én melding, **🏠 På Stikkontakten nå**, som oppdateres av seg selv. Den *redigeres*, så ingen får varsel. Bare første gang (eller hvis den slettes) lages en ny melding. Fest den gjerne.
- `/tilstede` viser det samme privat, uansett kanal.

**Data**

- Hvert besøk lagres (inn, ut, antall minutter, og om det var automatisk). `/slett-bruker` sletter også disse.
- Besøkene er ikke med i `/eksport` ennå.

## Fase 27: nettside for admin og ledere

En nettside der admin og voksne ledere kan gjøre det meste uten slash-kommandoer. Den kjører i samme Lambda som boten, på samme Function URL, under `/admin`. Ingen ny server, database eller hosting.

**Sider**

| Side | Hva du kan gjøre |
| --- | --- |
| Oversikt | Hva som venter på godkjenning, hvem som er på huset, åpne oppgaver og neste møter |
| Godkjenninger | Godkjenne/avslå ferdigmeldinger (med bilde), forslag (med alle valg), ideer og nye besøkende |
| Oppgaver | Se, lage, redigere og slette oppgaver. Lage og slette gjentakende oppgaver (maler) |
| Møter | Se kommende møter med påmeldte, oppmøte og forfall. Lage møter og møtemaler, gjøre maler obligatoriske, slette maler |
| Frivillige | Alle med poeng: poeng, nivå, streak og pause. Per person: poenglogg, justere poeng, sette/oppheve pause, slette alle data |
| Tilstede | Hvem som er på huset nå (og sjekke dem ut), timer per person og alle besøk siste 7/30/90 dager |
| Innstillinger | Alle innstillinger på én side, med nedtrekkslister for kanaler og roller |

Alt går gjennom de samme funksjonene som slash-kommandoene og knappene. Reglene er derfor de samme, de frivillige får de samme DM-ene, og meldingene i admin-kanalen oppdateres (knappene forsvinner) når noe behandles på nettsiden.

**Oppsett (én gang)**

1. **Discord Developer Portal** → appen din → **OAuth2**:
   - Kopier **Client ID** og **Client Secret** (trykk «Reset Secret» hvis den ikke vises).
   - Under **Redirects**: legg til `https://<din-function-url>/admin/callback`, f.eks. `https://abc123.lambda-url.eu-north-1.on.aws/admin/callback`. Den må være nøyaktig lik, uten skråstrek på slutten.
2. **Lambda → Configuration → Environment variables**, legg til:

   | Navn | Innhold |
   | --- | --- |
   | `DISCORD_CLIENT_ID` | Client ID fra steg 1 (samme som Application ID) |
   | `DISCORD_CLIENT_SECRET` | Client Secret fra steg 1 |
   | `WEB_SESSION_SECRET` | Minst 32 tilfeldige tegn. Lag med `openssl rand -hex 32`, eller i PowerShell 7: `$b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Fill($b); [Convert]::ToHexString($b)` |
   | `WEB_BASE_URL` | (valgfri) bare hvis du bruker eget domene i stedet for Function URL-en |

3. Åpne `https://<din-function-url>/admin` og trykk **Logg inn med Discord**.

Mangler noe, viser siden hvilke variabler som mangler. Ingen nye IAM-rettigheter eller DynamoDB-indekser trengs.

**Hvem slipper inn**

- Bare de som har admin- eller lederrollen i serveren (samme roller som boten bruker), eller Discord-tillatelsen *Administrator*. Alle andre får «Ingen tilgang».
- Rollene sjekkes mot Discord ved hver side (lagres i 3 minutter). Tar du fra noen rollen, mister de tilgangen innen 3 minutter.
- Innloggingen varer i 4 timer. Husk **Logg ut** på delte PC-er.
- Discord spør bare om navnet ditt («identify»). Boten lagrer ikke noe fra innloggingen.

**Sikkerhet**

- All tekst fra frivillige escapes, så ingen kan legge inn kode via en oppgavetittel eller idé.
- Alle skjemaer har en skjult nøkkel (CSRF), så andre nettsider ikke kan sende inn skjemaer på dine vegne.
- Strenge sikkerhetshoder: ingen JavaScript, siden kan ikke vises i en ramme på andre sider, og ingenting caches.
- Ideer er anonyme også på nettsiden: avsenderen sendes aldri til nettleseren.
- Ingen kan godkjenne sitt eget arbeid på nettsiden heller (samme regel som i Discord).
- Handlinger logges i CloudWatch med bruker-ID.

**Begrensninger**

- Lager du en oppgave mens «Kanal for frivillige» ikke er satt, legges den ikke ut i Discord (den finnes i `/oppgaver`). Siden sier fra.
- Møter kan ikke slettes (heller ikke i Discord ennå). Eksport finnes fortsatt bare som `/eksport`.
- Forslag, ideer og gjester sendt inn **før** denne oppdateringen kan behandles på nettsiden, men knappene på den gamle meldingen i admin-kanalen blir stående. Trykker noen på dem, står det at det allerede er behandlet.
- `/oppsett` finnes ikke på nettsiden. Kjør den i Discord.

## Fase 28: redigere maler og møtemaler på nettsiden

- Under **Oppgaver** og **Møter** har hver mal fått en **Rediger**-lenke. Alle feltene kan endres:
  - **Gjentakende oppgaver:** tittel, beskrivelse, størrelse, poeng, hvor ofte, dag, frist (dager etter), krever bilde og kan være unødvendig.
  - **Faste møter:** tittel, klokkeslett, hvor ofte, dag, plasser, hvor mange dager før det legges ut, kanal (hvis møtekanalen ikke er satt) og obligatorisk.
- **Endringer gjelder fra neste gang** malen legger ut noe. Oppgaver og møter som allerede er lagt ut, endres ikke. En oppgave som allerede er ute, redigerer du under Oppgaver.
- **Ingen doble oppgaver:** bytter du hvor ofte en oppgave gjentas, regnes denne perioden som gjort hvis dagen allerede har passert. Neste oppgave kommer da i neste periode. Bytter du bare dag, kommer det heller ikke en ekstra oppgave samme uke/måned.
- **Ingen doble møter:** et møte som allerede er lagt ut for en dato, legges ikke ut på nytt. Øker du «legg ut dager før» så neste møte skal være ute allerede, legges det ut med en gang.
- Bytter du til «annenhver uke» eller endrer ukedagen, starter annenhver-uke-rytmen på nytt fra neste gang den dagen kommer.
- Redigering av maler finnes bare på nettsiden, ikke som slash-kommando.

## Fase 29: frist med klokkeslett, og bedre valg av dag

**Frist med klokkeslett**

- Oppgaver kan ha frist med klokkeslett, f.eks. «20.12.2026 kl. 18:00». Uten klokkeslett gjelder fristen ut dagen, som før.
- **Nettsiden:** datovelger og klokkeslett ved siden av hverandre (ny oppgave, rediger oppgave og godkjenning av forslag).
- **Discord** (`/oppgave-ny`, `/oppgave-rediger`, `/foreslå`): skriv `2026-12-20 18:00`. Norsk format virker også: `20.12.2026 18:00`. Bare dato virker som før.
- Fristen vises med klokkeslett overalt: `/oppgaver`, `/mine-oppgaver`, `#frivillig`, påmeldingssvaret, ukesoppsummeringen og eksporten.
- Eksisterende oppgaver er uendret (de har frist ut dagen).

**Gjentakende oppgaver og faste møter på nettsiden**

- **Hvilken dag:** for «hver uke» og «annenhver uke» velger du ukedag fra en liste (mandag … søndag). For «hver måned» og «hvert kvartal» velger du «den 1.» til «den 28.». Bare listen som passer, vises.
- **Frist på gjentakende oppgaver:** velg «Ingen frist», «Samme dag» eller «1–14 dager etter» (regnet fra dagen oppgaven legges ut), og eventuelt klokkeslett. Eksempel: hver fredag, frist samme dag kl. 21:00.
- «Samme dag» og klokkeslett finnes bare på nettsiden. `/mal-ny` i Discord har fortsatt bare «fristdager» (1 eller mer).
- Velgerne bruker ny CSS (`:has`) som virker i alle oppdaterte nettlesere. I veldig gamle nettlesere vises begge dag-listene, og boten bruker den som passer.

## Fase 30: egen kanal for oppgaver (#oppgaver)

- **Kjør `/oppsett` på nytt.** Den lager kanalen `#oppgaver` og lagrer den som «Oppgavekanal» (`taskChannelId`).
- **Frivillige kan se kanalen og trykke på knappene** (Meld meg på, Ferdig, Ikke nødvendig), men **kan ikke skrive** meldinger eller lage tråder der. Admin, ledere og boten kan skrive.
- **Alle nye oppgaver legges ut i `#oppgaver`:** fra `/oppgave-ny`, nettsiden, gjentakende oppgaver og godkjente forslag. `#frivillig` blir da fri for oppgaver og kan brukes til prat. Morgenvarselet («Nytt siden i går kveld») for oppgaver kommer også i `#oppgaver`.
- **Åpne oppgaver flyttes automatisk** når kanalen lages: de legges ut i `#oppgaver` med påmeldt-listen (uten å nevne Frivillig-rollen), og den gamle meldingen i `#frivillig` viser «➡️ Flyttet til #oppgaver» uten knapper.
- **Har du allerede en kanal som heter `oppgaver`**, tas den i bruk, men `/oppsett` endrer ikke tillatelsene på kanaler som finnes fra før. Gjør det selv: Rediger kanal → Tillatelser → Frivillig: slå **av** *Send meldinger*, *Opprett offentlige tråder*, *Opprett private tråder* og *Send meldinger i tråder*. Slå **på** *Se kanal* og *Les meldingshistorikk*. Åpne oppgaver flyttes ikke i dette tilfellet.
- **Velg en annen kanal** med «Oppgavekanal» i innstillingene (nettsiden eller `/innstillinger`). Fjerner du den, legges oppgaver i «Kanal for frivillige» igjen, som før.
- Slash-kommandoene (`/oppgaver`, `/ferdig` osv.) virker fortsatt overalt. Svarene er private, så de roter ikke til kanalen.

## Fase 31: kommentar på ferdigmeldinger

**Krever kommentar** (`kommentar_påkrevd`) er et nytt valg på oppgaver, akkurat som «krever bilde». Det finnes på nettsiden (ny/rediger oppgave og gjentakende oppgaver), `/oppgave-ny`, `/oppgave-rediger` og `/mal-ny`. Oppgaver fra en mal arver det.

- Oppgaven viser «💬 krever kommentar» i `/oppgaver`, `/mine-oppgaver`, `#oppgaver` og på nettsiden.
- **Ferdig-knappen** (og «Ikke nødvendig») åpner et lite skjema: «Pant: hva gjorde du?». Kommentaren må være minst 2 tegn (maks 300).
- **`/ferdig`** har fått feltet `kommentar`. Uten bilde åpnes samme skjema hvis kommentaren mangler.
- **Krever oppgaven både bilde og kommentar**, må den ferdigmeldes med `/ferdig` med både `bilde` og `kommentar` (Discord-skjemaer kan ikke ta imot bilder). Boten sier fra om dette.
- **Kommentar er alltid mulig:** alle kan legge til `kommentar` i `/ferdig`, også når den ikke er påkrevd.
- **Lederne ser kommentaren** i ferdigmeldingen i admin-kanalen («💬 Kommentar»), på nettsiden under Godkjenninger, og i logglinjen i tillitsbasert modus.
- Kommentaren følger med når andre var med (listen «hvem var med»), og slettes med `/slett-bruker`.
- `/foreslå` har ikke fått dette valget (godkjenningsskjemaet i Discord er fullt). Rediger oppgaven etter godkjenning hvis den skal kreve kommentar.

Kjør «Register Discord commands» (skjer automatisk ved push av `register.mjs`) så de nye valgene dukker opp.

## Fase 32: rette innsjekk på huset

På nettsiden under **Tilstede**:

- **Rediger et besøk:** trykk «Rediger» på et besøk og endre dato, inn og ut. Er ut-tiden før inn-tiden, regnes den som etter midnatt (f.eks. 22:00–01:30). Et besøk kan vare maks 24 timer og kan ikke starte i fremtiden.
- **Slett et besøk:** under «Rediger», kryss av og trykk «Slett». Bruk det for innsjekk som var en feil.
- **Fjern en innsjekk som pågår:** «Fjern» ved siden av «Sjekk ut» fjerner innsjekken uten å lagre et besøk.
- Rettede besøk merkes «rettet av …» (holder du musen over, ser du når). Rettes et besøk som ble sjekket ut automatisk kl. 23, forsvinner «automatisk»-merket.
- Timer per person regnes ut på nytt med de rettede tidene.
- Alt logges i CloudWatch med hvem som gjorde det.

## Fase 33: alle med Frivillig-rollen på nettsiden

Siden **Frivillige** viser nå alle som har Frivillig-rollen i Discord, også de som ikke har fått poeng ennå («ingen poeng ennå»).

**Må gjøres én gang:** boten må få lov til å se medlemslisten.

1. Discord Developer Portal → appen din → **Bot**.
2. Under **Privileged Gateway Intents**: slå på **Server Members Intent**.
3. Trykk **Save Changes**.

Det trengs ingen ny kode eller omstart. Er det ikke slått på, viser siden bare de som har fått poeng (som før), med en melding om hva som mangler. Boten trenger ikke godkjenning fra Discord for dette så lenge den er i færre enn 100 servere.

**På siden**

- **Med Frivillig-rollen** (standard): alle med rollen, sortert etter totalt opptjente poeng, deretter navn.
- **Har ikke rollen lenger:** de som har poeng eller pause, men ikke lenger har rollen.
- **Alle:** begge deler.
- **Søk etter navn** øverst.
- Klikk på et navn for poenglogg, justering, pause og sletting. Det virker også for de uten poeng.

Medlemslisten hentes på nytt hvert 5. minutt, så nye frivillige dukker opp innen 5 minutter. Navnene hentes samtidig, så siden blir ikke tregere med mange frivillige. Boter vises aldri.

## Fase 34: oppgaver lukkes når fristen går ut

**Slik virker det**

- Timesjobben lukker åpne oppgaver der fristen har gått ut, innen en time etter fristen. Uten klokkeslett gjelder fristen ut dagen, så de lukkes like etter midnatt.
- **Posten slettes fra `#oppgaver`**, og en kopi legges i **`#oppgave-arkiv`**: tittel, beskrivelse, poeng, frist, når den ble lagt ut, og hvem som var påmeldt.
- **«🔁 Legg ut igjen»** på arkivkopien spør om ny frist (eller ingen) og legger oppgaven ut på nytt i `#oppgaver`, med varsel som en ny oppgave. Arkivkopien viser da «Lagt ut igjen av …». Det samme finnes på nettsiden under **Oppgaver → ⏰ Fristen gikk ut**.
- **Påmeldte** får en vennlig DM om at fristen gikk ut og påmeldingen er avsluttet. Er pause ved uteblivelser slått på, teller det som en uteblivelse (som før).
- **Lukkes aldri:** oppgaver som er ferdigmeldt og venter på godkjenning, og oppgaver uten frist.

**Oppsett**

- Kjør `/oppsett` på nytt. Den lager `#oppgave-arkiv` (bare admin og ledere ser den). Uten arkivkanal havner kopiene i admin-kanalen.
- Slå av med `expireAtDeadline` = 0 (nettsiden: Innstillinger → Oppgaver og poeng). Da er alt som før.

**⚠️ Første gang etter oppdateringen:** alle åpne oppgaver der fristen allerede har gått ut, lukkes ved første timesjobb, og påmeldte får DM. Se gjerne over listen på nettsiden (Oppgaver) før du deployer, og gi nye frister til det som fortsatt skal gjøres.

## Fase 35: slettede oppgaver arkiveres også

- **Sletter du en oppgave** (`/oppgave-slett` eller nettsiden), slettes posten fra `#oppgaver` i stedet for å bli stående overstreket. En kopi legges i `#oppgave-arkiv` (eller admin-kanalen) med «🗑️ Slettet av …», hvem som var påmeldt, og knappen **«🔁 Legg ut igjen»**. Slettet du noe ved en feil, kan du hente det tilbake derfra.
- Påmeldte får beskjed på DM som før. Svaret på `/oppgave-slett` sier hvor kopien ligger.
- **Nettsiden:** Oppgaver → **🗄️ Arkiv: lukket og slettet (siste 60 dager)** viser begge deler, merket «slettet av …» eller «frist ute», og kan legge dem ut igjen.
- **Gjentakende oppgaver ingen tok:** når neste periodes oppgave legges ut, slettes den gamle posten nå helt (før ble den stående overstreket). Disse arkiveres ikke, siden en ny kopi allerede er ute.
