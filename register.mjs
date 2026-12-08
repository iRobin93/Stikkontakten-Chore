// Registrerer slash-kommandoer mot Discord. Kjøres ved endringer i kommandoene (GitHub Actions).
// Med GUILD_ID satt registreres guild-kommandoer (oppdateres umiddelbart). Uten: globale kommandoer.

const STRING = 3;
const INTEGER = 4;
const BOOLEAN = 5;
const CHANNEL = 7;
const ROLE = 8;
const USER = 6;
const ATTACHMENT = 11;

const commands = [
  // ---- Frivillig ----
  { name: "oppgaver", description: "Se og ta ledige oppgaver" },
  { name: "mine-oppgaver", description: "Se og slipp dine egne oppgaver" },
  {
    name: "ferdig",
    description: "Meld en oppgave som ferdig",
    options: [
      {
        type: STRING,
        name: "oppgave",
        description: "Hvilken oppgave er du ferdig med?",
        required: true,
        autocomplete: true,
      },
      {
        type: ATTACHMENT,
        name: "bilde",
        description: "Bilde av oppgaven (ikke av personer)",
      },
      {
        type: STRING,
        name: "kommentar",
        description: "Kort kommentar til lederne (f.eks. hva du gjorde)",
        max_length: 300,
      },
      {
        type: BOOLEAN,
        name: "ikke_nødvendig",
        description: "Oppgaven trengtes ikke denne gangen (gir litt poeng for å sjekke)",
      },
    ],
  },
  { name: "poeng", description: "Se dine poeng" },
  { name: "hjelp", description: "Slik funker boten: oppgaver, møter og poeng" },
  {
    name: "foreslå",
    description: "Foreslå en ny oppgave",
    options: [
      {
        type: STRING,
        name: "tittel",
        description: "Kort tittel",
        required: true,
        max_length: 80,
      },
      {
        type: STRING,
        name: "beskrivelse",
        description: "Hva bør gjøres?",
        required: true,
        max_length: 300,
      },
      {
        type: INTEGER,
        name: "poeng",
        description: "Hvor mange poeng synes du den bør gi? (admin bestemmer til slutt)",
        min_value: 1,
        max_value: 1000,
      },
      {
        type: STRING,
        name: "størrelse",
        description: "Hvor stor er oppgaven?",
        choices: [
          { name: "Lite", value: "small" },
          { name: "Middels", value: "medium" },
          { name: "Stort", value: "large" },
        ],
      },
      {
        type: BOOLEAN,
        name: "bilde_påkrevd",
        description: "Bør man legge ved bilde når den er ferdig?",
      },
      {
        type: BOOLEAN,
        name: "kan_være_unødvendig",
        description: "Kan det hende den ikke trengs noen ganger (f.eks. søppel som ikke er full)?",
      },
      {
        type: STRING,
        name: "frist",
        description: "Frist: ÅÅÅÅ-MM-DD, evt. med klokkeslett (2026-12-20 18:00)",
        max_length: 10,
      },
    ],
  },

  {
    name: "takk",
    description: "Gi en takk til en annen frivillig",
    options: [
      {
        type: USER,
        name: "bruker",
        description: "Hvem vil du takke?",
        required: true,
      },
      {
        type: STRING,
        name: "melding",
        description: "En liten hilsen (valgfri)",
        max_length: 200,
      },
    ],
  },
  {
    name: "ide",
    description: "Send inn en anonym idé",
    options: [
      {
        type: STRING,
        name: "tekst",
        description: "Hva er ideen din?",
        required: true,
        max_length: 500,
      },
    ],
  },
  {
    name: "ny-gjest",
    description: "Meld at du tok med en ny besøkende",
    options: [
      {
        type: STRING,
        name: "merknad",
        description: "Valgfritt: kort merknad, ikke fullt navn",
        max_length: 100,
      },
    ],
  },
  {
    name: "leaderboard",
    description: "Se månedens aktive (bare du ser den)",
    options: [
      {
        type: BOOLEAN,
        name: "del_med_alle",
        description: "Admin/leder: vis topplisten for alle i kanalen",
      },
    ],
  },

  // ---- Admin/leder ----
  {
    name: "oppgave-ny",
    description: "Opprett en ny oppgave (admin/leder)",
    options: [
      {
        type: STRING,
        name: "tittel",
        description: "Kort tittel",
        required: true,
        max_length: 80,
      },
      {
        type: STRING,
        name: "størrelse",
        description: "Hvor stor er oppgaven?",
        required: true,
        choices: [
          { name: "Lite", value: "small" },
          { name: "Middels", value: "medium" },
          { name: "Stort", value: "large" },
        ],
      },
      {
        type: STRING,
        name: "beskrivelse",
        description: "Hva må gjøres? (valgfritt)",
        max_length: 300,
      },
      {
        type: INTEGER,
        name: "poeng",
        description: "Overstyr poeng fra størrelsen",
        min_value: 0,
        max_value: 10000,
      },
      {
        type: STRING,
        name: "frist",
        description: "Frist: ÅÅÅÅ-MM-DD, evt. med klokkeslett (2026-12-20 18:00)",
      },
      {
        type: BOOLEAN,
        name: "kan_være_unødvendig",
        description: "Kan meldes «Ikke nødvendig» (f.eks. søppel som ikke er fullt). Gir litt poeng for å sjekke",
      },
      {
        type: BOOLEAN,
        name: "bilde_påkrevd",
        description: "Må ferdigmeldingen ha bilde?",
      },
      {
        type: BOOLEAN,
        name: "kommentar_påkrevd",
        description: "Må ferdigmeldingen ha en kort kommentar?",
      },
    ],
  },
  {
    name: "oppgave-rediger",
    description: "Endre en åpen oppgave (admin/leder)",
    options: [
      {
        type: STRING,
        name: "oppgave",
        description: "Hvilken oppgave?",
        required: true,
        autocomplete: true,
      },
      {
        type: STRING,
        name: "tittel",
        description: "Ny tittel",
        max_length: 80,
      },
      {
        type: STRING,
        name: "beskrivelse",
        description: "Ny beskrivelse",
        max_length: 300,
      },
      {
        type: STRING,
        name: "størrelse",
        description: "Ny størrelse (poengene endres ikke av seg selv)",
        choices: [
          { name: "Lite", value: "small" },
          { name: "Middels", value: "medium" },
          { name: "Stort", value: "large" },
        ],
      },
      {
        type: INTEGER,
        name: "poeng",
        description: "Nye poeng",
        min_value: 0,
        max_value: 10000,
      },
      {
        type: STRING,
        name: "frist",
        description: "Frist: ÅÅÅÅ-MM-DD, evt. med klokkeslett (2026-12-20 18:00)",
      },
      {
        type: BOOLEAN,
        name: "kan_være_unødvendig",
        description: "Kan meldes «Ikke nødvendig» (f.eks. søppel som ikke er fullt). Gir litt poeng for å sjekke",
      },
      {
        type: BOOLEAN,
        name: "bilde_påkrevd",
        description: "Må ferdigmeldingen ha bilde?",
      },
      {
        type: BOOLEAN,
        name: "kommentar_påkrevd",
        description: "Må ferdigmeldingen ha en kort kommentar?",
      },
    ],
  },
  {
    name: "oppgave-slett",
    description: "Fjern en åpen oppgave (admin/leder)",
    options: [
      {
        type: STRING,
        name: "oppgave",
        description: "Hvilken oppgave?",
        required: true,
        autocomplete: true,
      },
    ],
  },
  {
    name: "poeng-juster",
    description: "Juster en brukers poeng (admin/leder)",
    options: [
      { type: USER, name: "bruker", description: "Hvem?", required: true },
      {
        type: INTEGER,
        name: "antall",
        description: "Antall poeng (negativt for å trekke)",
        required: true,
        min_value: -10000,
        max_value: 10000,
      },
      {
        type: STRING,
        name: "begrunnelse",
        description: "Hvorfor?",
        required: true,
        max_length: 200,
      },
    ],
  },
  {
    name: "logg",
    description: "Se poenglogg for en bruker (admin/leder)",
    options: [
      { type: USER, name: "bruker", description: "Hvem?", required: true },
    ],
  },
  {
    name: "mal-ny",
    description: "Lag mal for gjentakende oppgave (admin/leder)",
    options: [
      {
        type: STRING,
        name: "tittel",
        description: "Kort tittel",
        required: true,
        max_length: 80,
      },
      {
        type: STRING,
        name: "størrelse",
        description: "Hvor stor er oppgaven?",
        required: true,
        choices: [
          { name: "Lite", value: "small" },
          { name: "Middels", value: "medium" },
          { name: "Stort", value: "large" },
        ],
      },
      {
        type: STRING,
        name: "intervall",
        description: "Hvor ofte?",
        required: true,
        choices: [
          { name: "Ukentlig", value: "weekly" },
          { name: "Månedlig", value: "monthly" },
          { name: "Kvartalsvis", value: "quarterly" },
        ],
      },
      {
        type: INTEGER,
        name: "dag",
        description:
          "Ukentlig: ukedag 1-7 (1 = mandag). Ellers: dag i måneden 1-28",
        required: true,
        min_value: 1,
        max_value: 28,
      },
      {
        type: STRING,
        name: "beskrivelse",
        description: "Hva må gjøres? (valgfritt)",
        max_length: 300,
      },
      {
        type: INTEGER,
        name: "poeng",
        description: "Overstyr poeng fra størrelsen",
        min_value: 0,
        max_value: 10000,
      },
      {
        type: INTEGER,
        name: "fristdager",
        description: "Frist: antall dager etter at oppgaven åpner",
        min_value: 1,
        max_value: 365,
      },
      {
        type: BOOLEAN,
        name: "kan_være_unødvendig",
        description: "Kan meldes «Ikke nødvendig» (f.eks. søppel som ikke er fullt). Gir litt poeng for å sjekke",
      },
      {
        type: BOOLEAN,
        name: "bilde_påkrevd",
        description: "Må ferdigmeldingen ha bilde?",
      },
      {
        type: BOOLEAN,
        name: "kommentar_påkrevd",
        description: "Må ferdigmeldingen ha en kort kommentar?",
      },
    ],
  },
  { name: "mal-liste", description: "Se alle maler (admin/leder)" },
  {
    name: "mal-slett",
    description: "Slett en mal (admin/leder)",
    options: [
      {
        type: STRING,
        name: "mal",
        description: "Hvilken mal?",
        required: true,
        autocomplete: true,
      },
    ],
  },
  {
    name: "møte",
    description: "Opprett et møte med påmelding og innsjekk (admin/leder)",
    options: [
      {
        type: STRING,
        name: "tittel",
        description: "Hva er møtet?",
        required: true,
        max_length: 80,
      },
      {
        type: STRING,
        name: "klokkeslett",
        description: "Starttid som TT:MM (norsk tid)",
        required: true,
      },
      {
        type: STRING,
        name: "dato",
        description: "ÅÅÅÅ-MM-DD (standard: i dag)",
      },
      {
        type: INTEGER,
        name: "plasser",
        description: "Maks antall plasser (standard: ubegrenset)",
        min_value: 1,
        max_value: 200,
      },
      {
        type: BOOLEAN,
        name: "påkrevd",
        description: "Obligatorisk: må oppgi grunn hvis man ikke kan komme",
      },
    ],
  },
  {
    name: "eksport",
    description: "Eksporter data til CSV (admin/leder)",
    options: [
      {
        type: STRING,
        name: "type",
        description: "Hva skal eksporteres?",
        required: true,
        choices: [
          { name: "Alt (alle fire som separate filer)", value: "alt" },
          { name: "Frivillige (poeng, nivå, streak)", value: "frivillige" },
          { name: "Oppgaver", value: "oppgaver" },
          { name: "Poenglogg", value: "poenglogg" },
          { name: "Møter", value: "moter" },
        ],
      },
      {
        type: STRING,
        name: "fra",
        description: "Fra dato (ÅÅÅÅ-MM-DD), valgfri",
      },
      {
        type: STRING,
        name: "til",
        description: "Til og med dato (ÅÅÅÅ-MM-DD), valgfri",
      },
      {
        type: BOOLEAN,
        name: "brukernavn",
        description: "Ta med brukernavn i filen (standard: bare Discord-ID)",
      },
      {
        type: STRING,
        name: "format",
        description: "Filformat (standard: Excel med én fane per type)",
        choices: [
          { name: "Excel (.xlsx), standard", value: "xlsx" },
          { name: "CSV (semikolon)", value: "csv" },
        ],
      },
    ],
  },
  {
    name: "frivillig-knapp",
    description: "Legg ut «Bli frivillig»-knappen i denne kanalen (admin/leder)",
    options: [
      {
        type: STRING,
        name: "tekst",
        description: "Egen tekst i meldingen (valgfri)",
        max_length: 800,
      },
    ],
  },
  {
    name: "frivillig-synk",
    description: "Gi Frivillig-rollen til alle som allerede har poeng (admin/leder)",
  },
  {
    name: "møtemal-ny",
    description: "Lag mal for gjentakende møte (admin/leder)",
    options: [
      {
        type: STRING,
        name: "tittel",
        description: "Hva er møtet?",
        required: true,
        max_length: 80,
      },
      {
        type: STRING,
        name: "klokkeslett",
        description: "Starttid som TT:MM (norsk tid)",
        required: true,
      },
      {
        type: STRING,
        name: "intervall",
        description: "Hvor ofte?",
        required: true,
        choices: [
          { name: "Hver uke", value: "weekly" },
          { name: "Annenhver uke", value: "biweekly" },
          { name: "Hver måned", value: "monthly" },
        ],
      },
      {
        type: INTEGER,
        name: "dag",
        description:
          "Ukedag 1-7 (1 = mandag) for ukentlig. Ellers dag i måneden 1-28",
        required: true,
        min_value: 1,
        max_value: 28,
      },
      {
        type: INTEGER,
        name: "plasser",
        description: "Maks antall plasser (standard: ubegrenset)",
        min_value: 1,
        max_value: 200,
      },
      {
        type: CHANNEL,
        name: "kanal",
        description: "Kanal (brukes bare hvis møtekanalen ikke er satt)",
        channel_types: [0, 5],
      },
      {
        type: INTEGER,
        name: "dagerfor",
        description:
          "Legg ut møtet så mange dager før (standard: innstilling, 0)",
        min_value: 0,
        max_value: 14,
      },
      {
        type: BOOLEAN,
        name: "påkrevd",
        description: "Obligatorisk: må oppgi grunn hvis man ikke kan komme",
      },
    ],
  },
  {
    name: "møtemal-rediger",
    description: "Endre en møtemal (admin/leder)",
    options: [
      {
        type: STRING,
        name: "mal",
        description: "Hvilken møtemal?",
        required: true,
        autocomplete: true,
      },
      {
        type: BOOLEAN,
        name: "påkrevd",
        description: "Obligatorisk: må oppgi grunn hvis man ikke kan komme",
        required: true,
      },
    ],
  },
  { name: "møtemal-liste", description: "Se alle møtemaler (admin/leder)" },
  {
    name: "møtemal-slett",
    description: "Slett en møtemal (admin/leder)",
    options: [
      {
        type: STRING,
        name: "mal",
        description: "Hvilken møtemal?",
        required: true,
        autocomplete: true,
      },
    ],
  },
  {
    name: "oppsett",
    description: "Lag rollene og kanalene boten trenger (admin/leder)",
    options: [
      {
        type: BOOLEAN,
        name: "knapp",
        description: "Legg ut «Bli frivillig»-knappen på nytt",
      },
      {
        type: ROLE,
        name: "adminrolle",
        description: "Bruk en rolle du har fra før som admin i boten",
      },
      {
        type: ROLE,
        name: "lederrolle",
        description: "Bruk en rolle du har fra før som voksen leder",
      },
    ],
  },
  {
    name: "innstillinger",
    description: "Se eller endre innstillinger (admin/leder)",
    options: [
      {
        type: STRING,
        name: "innstilling",
        description: "Hvilken innstilling? (la stå tom for å se alle)",
        autocomplete: true,
      },
      { type: STRING, name: "verdi", description: "Ny verdi" },
    ],
  },
  { name: "tilstede", description: "Se hvem som er sjekket inn på huset nå (admin/leder)" },
  {
    name: "innsjekk-knapp",
    description: "Legg ut Sjekk inn/ut-knappen i denne kanalen (admin/leder)",
  },
  {
    name: "pause",
    description: "Se, sett eller opphev pause fra påmelding (admin/leder)",
    options: [
      { type: USER, name: "bruker", description: "Hvem?", required: true },
      {
        type: INTEGER,
        name: "dager",
        description: "Antall dager pause. 0 = opphev. La stå tom for å se status.",
        min_value: 0,
        max_value: 90,
      },
    ],
  },
  {
    name: "slett-bruker",
    description: "Slett alt boten har lagret om en person (personvern, admin)",
    options: [
      { type: USER, name: "bruker", description: "Hvem?" },
      {
        type: STRING,
        name: "id",
        description: "Discord-ID (hvis personen har forlatt serveren)",
        max_length: 25,
      },
    ],
  },
];

// Kommandoer for admin/ledere skjules for frivillige i kommandolisten. De vises for alle med
// Discord-tillatelsen «Administrer meldinger» (Manage Messages) eller «Administrator».
// /oppsett gir admin- og lederrollen denne tillatelsen. Boten sjekker uansett rollene selv.
// /oppsett er ikke med, fordi første oppsett må kunne kjøres av hvem som helst.
// Sett HIDE_ADMIN_COMMANDS=0 for å vise alle kommandoer for alle (som før).
const STAFF_PERMISSION = String(1n << 13n); // MANAGE_MESSAGES
const STAFF = new Set([
  "oppgave-ny",
  "oppgave-rediger",
  "oppgave-slett",
  "poeng-juster",
  "logg",
  "mal-ny",
  "mal-liste",
  "mal-slett",
  "møte",
  "eksport",
  "frivillig-knapp",
  "frivillig-synk",
  "møtemal-ny",
  "møtemal-rediger",
  "møtemal-liste",
  "møtemal-slett",
  "innstillinger",
  "pause",
  "slett-bruker",
  "tilstede",
  "innsjekk-knapp",
]);
if (process.env.HIDE_ADMIN_COMMANDS !== "0")
  for (const c of commands)
    if (STAFF.has(c.name)) c.default_member_permissions = STAFF_PERMISSION;

const { APP_ID, BOT_TOKEN, GUILD_ID } = process.env;
const url = GUILD_ID
  ? `https://discord.com/api/v10/applications/${APP_ID}/guilds/${GUILD_ID}/commands`
  : `https://discord.com/api/v10/applications/${APP_ID}/commands`;

const res = await fetch(url, {
  method: "PUT", // erstatter hele settet, så gamle kommandoer (f.eks. /chores) fjernes i dette scopet
  headers: {
    Authorization: `Bot ${BOT_TOKEN}`,
    "Content-Type": "application/json",
  },
  body: JSON.stringify(commands),
});

const data = await res.json();
if (!res.ok) {
  console.error(
    "Registration failed:",
    res.status,
    JSON.stringify(data, null, 2),
  );
  process.exit(1);
}
console.log(
  `Registrerte ${data.length} kommandoer (${GUILD_ID ? "guild" : "global"}):`,
  data.map((c) => c.name).join(", "),
);
