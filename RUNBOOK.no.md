[🇬🇧 English](./RUNBOOK.md)

# RUNBOOK — nokto-agent-orchestrator

## Helsesjekk

Alle kommandoer, også `doctor`, krever `AGENT_ORCH_REPO_ROOT`: roten av git-repoet orkestratoren skal arbeide i. Den har ingen standardverdi. Orkestratoren leser ikke `.env`; last den med `node --env-file=.env` eller eksporter variablene.

```bash
nokto-agent doctor
nokto-agent doctor --base-branch main
```

`doctor` rapporterer faktisk (ikke antatt) tilgjengelighet av `claude`, `codex` og GitHub-tilgang (`GITHUB_TOKEN`). For `claude` og `codex` viser den også om installert versjon er kontrakttestet. Under `sandbox` viser den Docker-versjonen, om sandbox-imaget finnes, allowlisten for verter, `claude`- og `codex`-versjonene i imaget og `codexWriteBlocker` (hvorfor Codex ikke kan implementere i sandboxen, ellers `null`) og `credentialBlocker` (hvilken nøkkel som mangler per CLI); `readiness` oppsummerer om en kontrakt med standardverdier kan kjøre fra plan til pull request, og `problems` sier hva som mangler; når sandboxen er utilgjengelig, skriver den også en advarsel. Under `gitleaks` viser den modus (`AGENT_GITLEAKS`), binæren og versjonen; med `AGENT_GITLEAKS=required` og ingen binær skriver den en advarsel. Under `telemetry` viser den om OTLP-eksporten er på, endepunktene uten spørrestreng, tjenestenavnet og navnene på headerne, aldri verdiene; den kontakter ikke mottakeren. Kjør denne først ved enhver uventet feil — de fleste driftsproblemer er en manglende eller feilkonfigurert leverandør, ikke en bug i orkestratoren.

GitHub rapporteres som tilgjengelig bare når `GITHUB_TOKEN` er satt: opprettelse av pull request og sjekken av basegrenen bruker REST-API-et med det tokenet. En installert `gh` CLI vises som informasjon og brukes ikke. Tokenets rettigheter verifiseres først når det brukes. `--base-branch` sjekker grenbeskyttelsen og gir exit-kode 1 når kravene ikke er oppfylt.

```bash
nokto-agent status                 # alle lagrede oppgaver: fase, feiltype, resumable, bruk
nokto-agent status --task-id <id>  # full historikk: hvert forsøk, steg, gjennomgang, feilårsak
```

`usage` inneholder rapportert kostnad i USD, antall modellkall, kall uten pris (Codex, Gemini) og input- og output-tokens. Den består på tvers av `resume`.

## Grenbeskyttelse for basegrenen

`run` og `resume` stopper før planlegging med mindre basegrenen krever pull request med minst én godkjenning og blokkerer force-push. Slik oppfylles kravet på GitHub:

1. Settings → Rules → Rulesets → New branch ruleset.
2. Enforcement status: Active. Target: basegrenen (for eksempel standardgrenen).
3. Slå på "Require a pull request before merging" med minst 1 påkrevd godkjenning.
4. Slå på "Block force pushes".
5. Ikke legg eieren av `GITHUB_TOKEN` på bypass-listen.
6. Verifiser med `nokto-agent doctor --base-branch main`.

Klassisk grenbeskyttelse med de samme innstillingene godtas også. Å lese den krever Administration: read på tokenet; rulesets krever bare lesetilgang til repoet.

`--allow-unprotected-base` (MCP: `allowUnprotectedBase`) kjører likevel. Overstyringen skrives til auditloggen som `base_protection_overridden`, med problemene som ble funnet.

## Sandbox

Alle agentroller (planlegging, planvalidering, implementering, gjennomgang, sekundær kontroll) og verifiseringskommandoene kjører i Docker (se [SECURITY.md](SECURITY.md#sandbox)). Planlegging og planvalidering monterer repo-roten skrivebeskyttet; gjennomgang monterer worktreet skrivebeskyttet. Docker-daemonen må kjøre på samme vert som orkestratoren, fordi worktreet bind-monteres inn i containeren.

1. Bygg imaget fra repo-roten:

   ```bash
   docker build -t nokto-agent-sandbox:latest sandbox/
   ```

   `AGENT_SANDBOX_IMAGE` velger en annen tag. Imaget må inneholde `node`, `git`, `claude` og `codex`; versjonene er låst i `sandbox/Dockerfile`.

2. Autentiser via miljøvariabler. `~/.claude` og `~/.codex` på verten monteres ikke, og ingenting annet fra vertens miljø når containeren:

   | Leverandør | Variabel                                                                      |
   | ---------- | ----------------------------------------------------------------------------- |
   | Claude     | `ANTHROPIC_API_KEY`, eller `CLAUDE_CODE_OAUTH_TOKEN` fra `claude setup-token` |
   | Codex      | `CODEX_API_KEY` eller `OPENAI_API_KEY`                                        |

   `ANTHROPIC_BASE_URL` og `OPENAI_BASE_URL` sendes også videre, men egress-proxyen tunnelerer bare HTTPS (`CONNECT`): en base-URL med `http://` virker ikke i sandboxen.

3. Nettverk: containeren når bare `api.anthropic.com`, `api.openai.com` og `registry.npmjs.org` på port 443. Legg til eksakte verter med `AGENT_SANDBOX_ALLOW_HOSTS=vert,vert:port`, for eksempel `chatgpt.com` hvis Codex trenger det med din innloggingsmetode, eller et privat register som verifiseringskommandoene bruker. Bak en bedriftsproxy settes `AGENT_SANDBOX_EGRESS_UPSTREAM=http://proxy:port`; allowlisten gjelder fortsatt.

4. Kontroller med `nokto-agent doctor`: `sandbox.available` må være `true`, og begge agentene må vise en versjon.

Med rootless Docker kjører containeren som `0:0`, som tilsvarer din egen bruker på verten. Med rootful Docker kjører den som orkestratorens uid:gid. `AGENT_SANDBOX_USER=uid:gid` overstyrer begge.

`--unsafe-host` (MCP: `unsafeHost`) kjører agentene og verifiseringen på verten uten isolasjon. `plan`, `dry-run`, `review` og `verify` tar den også. Agenten har da samme fil- og nettverkstilgang som orkestratoren. Overstyringen skrives til auditloggen som `sandbox_disabled`. Bruk den bare på en maskin som ikke har noe agenten ikke skal lese.

## gitleaks

Hemmelighetsskanningen før gjennomgang og før push har to lag: orkestratorens egne mønstre og [gitleaks](https://github.com/gitleaks/gitleaks) med standardreglene. gitleaks får samme tekst som første lag (patch, melding og forfatter for hver commit) på stdin, aldri repoets egen gitleaks-konfigurasjon, og `gitleaks:allow`-kommentarer respekteres ikke.

| `AGENT_GITLEAKS`  | Uten binær                                                                | gitleaks feiler (exit-kode, tidsavbrudd, uleselig rapport) |
| ----------------- | ------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `auto` (standard) | Laget hoppes over; `secret_scan_passed` registrerer `gitleaks: "skipped"` | Oppgaven stopper som `policy_violation`, ingenting pushes  |
| `required`        | Oppgaven stopper som `policy_violation`                                   | Oppgaven stopper som `policy_violation`, ingenting pushes  |
| `off`             | Laget hoppes over                                                         | —                                                          |

`AGENT_GITLEAKS_BIN` velger binæren. Laget er testet med gitleaks 8.28.0. CI-jobben `security` kjører testene mot den versjonen, med kontrollert SHA-256.

## Vanlige feil

| Symptom                                                                                                                                        | Sannsynlig årsak                                                                                                                                                         | Tiltak                                                                                                                                                                                                                                                        |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AGENT_ORCH_REPO_ROOT er ikke satt`                                                                                                            | Variabelen mangler; den har ingen standardverdi                                                                                                                          | Sett den til roten av git-repoet orkestratoren skal arbeide i, eller last `.env` med `--env-file`                                                                                                                                                             |
| `OTEL_EXPORTER_OTLP_PROTOCOL=<x> støttes ikke`, `Ugyldig OTLP-endepunkt`, `OTLP-endepunktet ...` eller `... OTEL_EXPORTER_OTLP_HEADERS ...`    | En `OTEL_*`-innstilling er ugyldig. Alle kommandoer stopper, også `doctor`                                                                                               | Rett eller fjern variabelen. Bare `http/json`, `http(s)`-URL-er uten brukernavn eller passord, og headere som `nøkkel=verdi,...`                                                                                                                              |
| `telemetry_export_failed` i `audit/<id>.jsonl`                                                                                                 | OTLP-mottakeren svarte ikke, fikk tidsavbrudd eller avviste forespørselen                                                                                                | Oppgaven ble ikke påvirket, og auditfilen er komplett. `lastError` viser årsaken; sjekk endepunktet, headerne og nettverket fra orkestratorens vert. Poster som fortsatt feiler etter de nye forsøkene, sendes ikke igjen                                     |
| `audit verify` gir exit-kode 1                                                                                                                 | En linje i auditfilen er endret, fjernet, satt inn eller flyttet, eller er ikke JSON                                                                                     | Behandle det som en hendelse. Se [Auditkjede](#auditkjede)                                                                                                                                                                                                    |
| `quarantine_bundle_failed` i `audit/<id>.jsonl`                                                                                                | Bundelen kunne ikke skrives (disk, rettigheter, ukjent base)                                                                                                             | Grenen beholdes lokalt. Undersøk den som i [Hemmelighet i karantene](#hemmelighet-i-karantene), uten å rotere noe, og slett den deretter                                                                                                                      |
| `doctor` viser `claude`/`codex` som `available: false`                                                                                         | CLI ikke installert, eller ikke i `PATH`                                                                                                                                 | Installer CLI-en, eller sett `AGENT_CLAUDE_BIN`/`AGENT_CODEX_BIN` til full sti                                                                                                                                                                                |
| `doctor` advarer om at versjonen ikke er kontrakttestet                                                                                        | Installert CLI avviker fra `src/providers/cliVersions.ts`                                                                                                                | Kjør `NOKTO_CLI_CONTRACT=1 pnpm exec vitest run tests/contract`. Består den, oppdater den låste versjonen                                                                                                                                                     |
| `Basegrenen "<b>" er ikke tilstrekkelig beskyttet`                                                                                             | Ingen ruleset eller grenbeskyttelse, `GITHUB_TOKEN` mangler, eller beskyttelsen kan ikke leses                                                                           | Se [Grenbeskyttelse for basegrenen](#grenbeskyttelse-for-basegrenen)                                                                                                                                                                                          |
| `Oppgave "<id>" kjøres allerede`                                                                                                               | En annen prosess holder låsen for oppgaven (`<stateDir>/<id>.lock`)                                                                                                      | Vent til den er ferdig. En lås etter en død prosess på samme vert tas over automatisk. Fjern filen bare når prosessen er borte                                                                                                                                |
| `Oppgave "<id>" har allerede lagret status`                                                                                                    | `run` ble startet for en id som allerede har status                                                                                                                      | Bruk `resume --task-id <id>`, eller gi kontrakten en ny id                                                                                                                                                                                                    |
| `Statusfilen for "<id>" ...` (korrupt status)                                                                                                  | Statusfilen er ikke gyldig JSON, har feil form eller tilhører en annen id                                                                                                | Undersøk `<stateDir>/<id>.json`. Orkestratoren reparerer den ikke                                                                                                                                                                                             |
| `NoImplementerAvailableError` eller `Ingen av de tillatte gjennomgangsleverandørene` (`failure.kind: provider_unavailable`)                    | Ingen leverandør i kontraktens `allowedImplementers` eller `reviewers` kan startes                                                                                       | Kjør `doctor`, installer CLI-en som mangler eller sett nøkkelen, og kjør `resume --task-id <id>`. Oppgaven kan gjenopptas                                                                                                                                     |
| `phase: "failed"` rett etter planlegging                                                                                                       | Plan avvist av statisk sjekk eller LLM-validering                                                                                                                        | Se `attempts[0].planValidation.reasons` i `status`-output                                                                                                                                                                                                     |
| `phase: "completed"` men `prUrl: null`                                                                                                         | Opprettelse av PR ble hoppet over (push, token eller API feilet); årsaken står i hendelsen `pr_creation_skipped` i `audit/<id>.jsonl`                                    | `nokto-agent publish --task-id <id>` når årsaken er rettet. Den sjekker basegrenen, fester agentgrenen, krever orkestratorens commit og uendret Git-konfigurasjon, og kjører samme skanninger som `run`. Hemmelighetsfunn ender aldri her; de feiler oppgaven |
| `Mulig hemmelighet funnet <steg> ...` (auditlogg: `secret_detected`)                                                                           | En commit-patch, commit-melding, forfatterlinje eller teksten i pull requesten traff et hemmelighetsmønster. Steg: før gjennomgang, før push eller før opprettelse av PR | `phase: "failed"`, ingenting pushet, ingen PR. Agentbranchen beholdes lokalt i karantene (`quarantinedBranch` i hendelsen). Se [Hemmelighet i karantene](#hemmelighet-i-karantene) — overstyr aldri skanningen                                                |
| `Filsti "<p>" er alltid blokkert (...)` (auditlogg: `scope_violation`, regel `hard_blocked`)                                                   | Agenten endret CI-, agent-, IDE-, hook-, pakkebehandler- eller skannerkonfigurasjon, en nøkkel- eller hemmelighetsfil eller Git-metadata                                 | Ingen kontraktfelt åpner disse stiene. Gjør endringen manuelt i en vanlig pull request                                                                                                                                                                        |
| `Filsti "<p>" er beskyttet (...)` (regel `protected`)                                                                                          | Agenten endret et manifest, en låsefil eller bygg-, test-, lint- eller containerkonfigurasjon som ikke står i `scope.allowProtectedPaths`                                | Er endringen tilsiktet, legg den eksakte stien i `scope.allowProtectedPaths` og kjør kontrakten med ny id. Ellers snevr inn oppgaven                                                                                                                          |
| `Filsti "<p>" er uforanderlig i kontrakten (...)` (regel `immutable`)                                                                          | Nettodiffen endrer, sletter eller endrer modus på en fil som matcher `scope.immutablePaths` og finnes på basebranchen                                                    | Fjern stien fra `immutablePaths` bare hvis endringen er tilsiktet; ellers snevr inn oppgaven                                                                                                                                                                  |
| `Ingen uavhengig gjennomgang: ...` (auditlogg: `independent_review_missing`)                                                                   | Bare implementererens egen leverandør gjennomgikk endringen, for eksempel implementerte og gjennomgikk Claude, og verken Codex eller Gemini var tilgjengelig             | Kjør `doctor`. Installer `codex`-CLI-en eller sett `GEMINI_API_KEY`, og kjør med ny id. `constraints.requireIndependentReview: false` lar oppgaven fortsette og registreres som `independent_review_waived`                                                   |
| Gjennomgang avvist: `Diffen er for stor til å gjennomgås i sin helhet`                                                                         | Diffen er over 100 000 tegn. Den kuttes aldri                                                                                                                            | Del oppgaven eller snevr inn `allowedPaths`                                                                                                                                                                                                                   |
| `Tidsfristen for oppgave "<id>" (<n> min) er nådd` (`failure.kind: deadline_exceeded`)                                                         | Kjøringen passerte `constraints.timeoutMinutes`. Kallet som kjørte, ble stoppet                                                                                          | `resume --task-id <id>` starter en ny frist fra lagret steg. Øk `timeoutMinutes` under ny id hvis oppgaven trenger mer tid                                                                                                                                    |
| `Budsjettet for oppgave "<id>" (<n> USD) er brukt opp` (`failure.kind: budget_exceeded`)                                                       | Modellkostnaden, oppgitt eller beregnet, nådde `constraints.maxCostUsd`                                                                                                  | Endelig. Se `usage` i `status`, og kjør kontrakten under ny id med større budsjett eller mindre oppgave                                                                                                                                                       |
| `Kostnadstaket for kjøringen (<n> USD igjen da oppgave "<id>" startet) er brukt opp` (`failure.kind: run_budget_exceeded`)                     | Køen nådde `--max-cost-usd`. Oppgavens eget budsjett er ikke brukt opp                                                                                                   | Kjør samme `run-queue`-kommando igjen (taket teller fra null for hver kommando), eller `resume --task-id <id>`                                                                                                                                                |
| `Samlet kjøretid for oppgave "<id>" (<n> min) er brukt opp` (`failure.kind: budget_exceeded`)                                                  | Kjøretiden på tvers av kjøringer nådde `constraints.maxTotalMinutes`                                                                                                     | Endelig. Se `activeMs` i `status`, og kjør kontrakten under ny id med mer tid eller mindre oppgave                                                                                                                                                            |
| `Agentgrenen <b> står på <sha>, ikke på commiten orkestratoren laget` eller `Worktreet <p> står på ...` (`failure.kind: policy_violation`)     | Ved `resume` eller `publish` står agentgrenen eller worktreet på en annen commit enn den orkestratoren laget                                                             | Endelig: orkestratoren fortsetter aldri fra en commit den ikke laget selv. Finn ut hva som flyttet grenen. Slett den med `git branch -D` og kjør under ny id                                                                                                  |
| `Hemmelighetsskanning: gitleaks ...` (før gjennomgang) eller `Scope-vakt før push: gitleaks ...` (før push) (`failure.kind: policy_violation`) | `AGENT_GITLEAKS=required` uten binær, eller gitleaks fullførte ikke rent                                                                                                 | Installer gitleaks 8 eller sett `AGENT_GITLEAKS_BIN`, kontroller med `doctor`, og kjør under ny id. Se [gitleaks](#gitleaks)                                                                                                                                  |
| `Svaret fra <leverandør> har feil form` eller `<leverandør> (<rolle>) feilet` (`failure.kind: provider_error`)                                 | Et modellkall feilet, eller svaret fulgte ikke JSON-skjemaet, også etter `AGENT_STEP_RETRIES` nye forsøk (auditlogg: `step_retry`)                                       | Teller aldri som godkjenning eller avvisning, og bruker ikke opp `maxRetries`. `resume --task-id <id>` fortsetter fra lagret steg. Gjentar det seg, kjør CLI-kontrakttesten mot installert versjon                                                            |
| `Sandboxen kunne ikke startes: Docker svarer ikke ...` (auditlogg: `sandbox_unavailable`)                                                      | Docker-daemonen kjører ikke, brukeren har ikke tilgang til den, eller `AGENT_SANDBOX_DOCKER_BIN` er feil                                                                 | Start Docker og kontroller `docker version` som orkestratorens bruker. Sandboxen åpnes før status lagres, så ingenting har kjørt: gjenta samme `run`- eller `resume`-kommando                                                                                 |
| `Sandbox-imaget <image> finnes ikke lokalt`                                                                                                    | Imaget er ikke bygget, eller `AGENT_SANDBOX_IMAGE` peker til en annen tag                                                                                                | `docker build -t nokto-agent-sandbox:latest sandbox/`. Images hentes aldri (`--pull never`)                                                                                                                                                                   |
| `Ugyldig vert i AGENT_SANDBOX_ALLOW_HOSTS` eller en annen `Ugyldig AGENT_SANDBOX_*`                                                            | Jokertegn, skjema, sti eller ugyldig port i innstillingen                                                                                                                | Bare eksakte verter: `vert` eller `vert:port`                                                                                                                                                                                                                 |
| `Egress-proxyen svarte ikke innen 10 sekunder` eller `Egress-proxyen feilet`                                                                   | Imaget mangler `node`, eller proxyen kan ikke starte                                                                                                                     | Kjør `doctor`. Kontroller at imaget er bygget fra `sandbox/Dockerfile`                                                                                                                                                                                        |
| `Ingen av de tillatte implementeringsleverandørene (codex) kan brukes i sandbox-imaget (codex: ... bwrap ...)`                                 | Codex sin egen Linux-sandbox får ikke opprette navnerom under Dockers standard seccomp-profil, så Codex kan ikke endre filer. Codex kan fortsatt gjennomgå kode          | Sett `allowedImplementers: [codex, claude]` eller `[claude]` i kontrakten. Med Claude som implementerer må Codex eller Gemini stå i `secondaryReviewers`                                                                                                      |
| `Ingen uavhengig gjennomgang er mulig: ...` eller `Planleggingen krever claude, ...` (`failure.kind: provider_unavailable`)                    | Sjekken før planleggingen fant at oppgaven ikke kan nå en pull request med nøklene og CLI-ene som finnes. Ingen modellkall er gjort                                      | Sett nøkkelen som er nevnt i meldingen (`doctor` viser den under `readiness`), og kjør `resume --task-id <id>`                                                                                                                                                |
| Implementeringen feiler med autentiseringsfeil, bare i sandboxen                                                                               | CLI-en er innlogget på verten, men nøkkelen er ikke satt som miljøvariabel                                                                                               | Sett `ANTHROPIC_API_KEY`/`CLAUDE_CODE_OAUTH_TOKEN` eller `CODEX_API_KEY`/`OPENAI_API_KEY`. Se [Sandbox](#sandbox)                                                                                                                                             |
| En agent eller verifiseringskommando får timeout på nettverket                                                                                 | Verten står ikke på allowlisten                                                                                                                                          | Mens oppgaven kjører, viser `docker logs <proxy>` `deny <vert>:<port>` (finn navnet med `docker ps --filter label=nokto.sandbox=1`). Legg den eksakte verten til i `AGENT_SANDBOX_ALLOW_HOSTS`                                                                |
| `Git-konfigurasjonen ... er endret mens oppgaven kjørte`                                                                                       | `.git/config` eller global Git-konfigurasjon ble endret under kjøringen                                                                                                  | Finn ut hva som endret den før neste kjøring. Orkestratoren committer, henter og pusher ikke med endret konfigurasjon                                                                                                                                         |
| `CommandNotAllowedError` i verifiseringssteget                                                                                                 | En kommando i `testRequirements.commands` bruker en ikke-allowlistet binær, innebygd kode (`node -e`, `python3 -c`, `npx` uten `--no`) eller en destruktiv git-operasjon | Bruk kun binærer fra `ALLOWED_BINARIES` i `src/security/allowlist.ts`, og legg kode i en skriptfil i repoet                                                                                                                                                   |
| `Worktree-sti finnes allerede` (`failure.kind: infra`)                                                                                         | En worktree-sti fra en tidligere kjøring finnes, og orkestratoren kjenner den ikke                                                                                       | `git worktree list`, `git worktree remove --force <sti>`, `git worktree prune`, deretter `resume`. Worktrees og grener fra avbrutte forsøk rydder `resume` selv                                                                                               |
| Oppgave i `retry_pending` eller en annen kjørende fase, uten at noen prosess kjører                                                            | Prosessen ble drept (krasj, omstart, `kill`)                                                                                                                             | `nokto-agent resume --task-id <id>` fortsetter fra lagret steg                                                                                                                                                                                                |

## Hemmelighet i karantene

Et hemmelighetsfunn stopper oppgaven i fasen `failed`. Worktreet fjernes, ingenting pushes, og agentbranchen beholdes i det lokale repoet slik at funnet kan undersøkes. Hendelsen `secret_detected` i `audit/<id>.jsonl` viser steg, mønsternavn og branch; selve hemmeligheten skrives aldri til loggen.

```bash
git log -p <baseBranch>..agent/<id>-<forsøk>
```

1. Avgjør om treffet er en ekte hemmelighet. Er det det, regn den som eksponert for implementeringsleverandøren og roter den.
2. Push aldri branchen, og opprett aldri en pull request fra den manuelt.
3. Slett branchen når undersøkelsen er ferdig:

```bash
git branch -D agent/<id>-<forsøk>
```

4. Kjør kontrakten på nytt med ny id når årsaken er fjernet, for eksempel en hemmelighet i en fil agenten kunne lese.

## Karantenebundel

Et scope-brudd, en feilet Git-integritetskontroll eller en flyttet gren stopper oppgaven som `policy_violation`. Før grenen slettes, skrives commitene fra basen til en bundle i `<auditDir>/quarantine` (`AGENT_ORCH_QUARANTINE_DIR`). Hendelsen `quarantine_bundle` i `audit/<id>.jsonl` har `path`, `sha256`, `branch`, `head` og `base`. Undersøk den fra repo-roten, der base-commiten finnes:

```bash
sha256sum <sti>
git bundle verify <sti>
git fetch <sti> refs/heads/<gren>:refs/quarantine/<id>
git log -p <base>..refs/quarantine/<id>
git update-ref -d refs/quarantine/<id>
```

1. Sjekksummen må stemme med `sha256` i hendelsen. Gjør den ikke det, er filen endret etter kjøringen: behandle det som en hendelse.
2. Push aldri ref-en som ble hentet, og opprett aldri en pull request fra den.
3. Behold filen så lenge hendelsen krever det; auditloggen peker på den. Slett den med `rm <sti>` når du er ferdig.

En gren uten commits utover basen har ingenting å lagre (`quarantine_bundle_skipped`). Manglende uavhengig gjennomgang sletter grenen uten bundle.

## Auditkjede

```bash
nokto-agent audit verify                  # alle filer i <auditDir>, også dry-run
nokto-agent audit verify --task-id <id>
nokto-agent audit verify --file <sti>
```

Utdata er JSON per fil: `ok`, linjetallene `lines`, `chained` og `unchained`, `head` (siste linjes hash) og `issues`, hver med linjenummer og årsak. Exit-koden er 1 når en fil feiler. En fil skrevet før kjeden fantes, har linjene uten kjede først og godkjennes likevel.

Når den feiler:

1. Kopier auditkatalogen og karantenekatalogen før noe annet skriver til dem.
2. Sammenlign med OTLP-mottakeren, hvis eksporten var på: hver post har `nokto.audit.seq` og `nokto.audit.hash`. Den første linjen der de avviker, er der filen ble endret.
3. Regn resultatet av oppgaven som ubevist. Ikke flett pull requesten før årsaken er funnet.

Kjeden viser ikke linjer som er fjernet fra slutten, eller en hale som er skrevet om med nye hasher. Lagre `head` utenfor maskinen etter hver kjøring, eller ha OTLP-eksporten på, for å fange det.

## Gjenopptak

`resume` fortsetter en oppgave fra lagret steg. Det gjelder en oppgave i en kjørende fase (prosessen stoppet) og en feilet oppgave med feiltype som kan gjenopptas: `provider_unavailable`, `provider_error`, `infra`, `deadline_exceeded`, `run_budget_exceeded`. `status` viser `resumable: true` for disse.

- En godkjent plan gjenbrukes; planlegging og validering gjentas ikke. En plan som ikke rakk å bli validert, valideres, men lages ikke på nytt.
- Et forsøk med commit fra orkestratoren fortsetter etter siste fullførte steg (`attempts[].step`: `committed`, `reviewed`, `verified`): et gjennomgått forsøk implementeres og gjennomgås ikke på nytt, og et verifisert forsøk går rett til pull request. Eksisterende worktree gjenbrukes, eller agentgrenen festes i et nytt. Worktree og gren må stå på orkestratorens commit; ellers stopper oppgaven som `policy_violation`. Scope-vakten og hemmelighetsskanningen kjøres alltid på nytt.
- Et forsøk uten commit ryddes (worktree og gren) og merkes `interrupted`. Det teller ikke mot `maxRetries`, og neste forsøk starter.
- En oppgave i `completed`, `pr_created` eller `cancelled`, eller feilet med endelig feiltype, returneres uendret.
- `resume` tar låsen for oppgaven og sjekker basegrenen, som `run`, og får en ny frist (`timeoutMinutes`). Budsjettet (`maxCostUsd`) og samlet kjøretid (`maxTotalMinutes`) gjelder hele oppgaven på tvers av kjøringer. Dry-run kan ikke gjenopptas.

## Oppgavekø

`run-queue --tasks <filer...>` kjører kontraktene etter hverandre (se [README.no.md](README.no.md#oppgavekø)). JSON-rapporten på stdout har ett punkt per oppgave:

| `outcome`                                    | Betydning                                                                           | Tiltak                                                                     |
| -------------------------------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `pr_created`, `already_done`                 | Oppgaven har en pull request                                                        | Gjennomgå og flett den selv                                                |
| `needs_publish`                              | Endringen er verifisert, men pull requesten ble ikke opprettet                      | `publish --task-id <id>`                                                   |
| `failed` med `resumable: true`               | Se `failure.kind`                                                                   | Rett årsaken og kjør samme kommando igjen                                  |
| `failed` med `resumable: false`, `cancelled` | Endelig                                                                             | Endre kontrakten og gi den en ny id                                        |
| `error`                                      | Oppgaven kom ikke i gang: basegren, lås eller sandbox. Se `error`                   | Rett årsaken og kjør samme kommando igjen                                  |
| `not_started`                                | Køen stoppet først. Se `stopReason`: `budget`, `failure`, `sandbox` eller `aborted` | Kjør samme kommando igjen. Kostnadstaket teller fra null for hver kommando |

`cancel --task-id <id>` fra en annen terminal stopper oppgaven som kjører, og køen går videre til den neste. For å stoppe hele køen, avbryt prosessen (Ctrl-C); oppgaven som kjørte, kan da fortsettes med samme kommando. Køens egen logg er `<auditDir>/queue/<queueId>.jsonl`, og `audit verify` kontrollerer den sammen med de andre.

## Dry-run

`dry-run` lagrer status i `<stateDir>/dry-run/` og auditlogg i `<auditDir>/dry-run/`. Den overskriver aldri status for en ekte kjøring med samme id, og den sjekker ikke basegrenen. Den holder samme lås som en ekte kjøring, så en dry-run og en ekte kjøring av samme id aldri overlapper.

## Kansellering

```bash
nokto-agent cancel --task-id <id>
```

Setter `phase: "cancelled"` og `failure.kind: "cancelled"` på lagret tilstand. En pågående kjøring leser flagget fra disk hvert halve sekund og stopper steget som kjører: agentens prosessgruppe får SIGTERM og deretter SIGKILL, og i sandboxen fjernes containeren. Worktree og agentgren for forsøket som kjører, fjernes. Kanselleringen når en kjøring i en annen prosess gjennom samme `AGENT_ORCH_STATE_DIR`.

En feilet oppgave som kunne vært gjenopptatt, blir endelig. En oppgave i `completed`, `pr_created` eller `cancelled`, eller feilet med endelig feiltype, returneres uendret. En gren som et pauset forsøk beholdt (`attempt_paused` i auditloggen), blir liggende i det lokale repoet etter kansellering; slett den med `git branch -D agent/<id>-<forsøk>`.

## Opprydding

Kjøretidsdata ligger utenfor git (`.gitignore`):

```bash
rm -rf .state      # lagret oppgavetilstand, låser og .state/dry-run
rm -rf audit       # JSONL-auditlogger, inkludert audit/dry-run og bundlene i audit/quarantine
rm -rf .worktrees  # git worktrees — foretrekk "git worktree remove" fremfor rm der mulig
```

Bruk `git worktree remove --force <sti>` fra repo-roten fremfor rå `rm -rf` på en worktree-mappe — det holder gits interne worktree-register konsistent. Ikke slett `.state` mens en kjøring pågår: der ligger låsene. Slett en karantenebundel først når hendelsen er lukket.

Sandboxen fjerner containere og nettverk når oppgaven avsluttes, og fjerner rester fra samme oppgave-id neste gang den starter. Ble orkestratorprosessen drept, list og fjern resten etter label (bare når ingen oppgave kjører):

```bash
docker ps -aq --filter label=nokto.sandbox=1
docker rm -f $(docker ps -aq --filter label=nokto.sandbox=1)
docker network ls -q --filter label=nokto.sandbox=1
docker network rm $(docker network ls -q --filter label=nokto.sandbox=1)
```

## Kostnad

Hvert `claude -p`-kall (planlegging, validering, gjennomgang), hvert `codex exec`-kall (implementering, sekundær kontroll) og hvert Gemini-kall er et reelt, betalt API-kall.

- `constraints.maxCostUsd` er budsjettet for oppgaven. Før hvert modellkall sjekker orkestratoren rapportert kostnad så langt, og stopper oppgaven som `budget_exceeded` når budsjettet er brukt opp. Hvert Claude-kall får `--max-budget-usd` satt til det minste av `AGENT_CLAUDE_MAX_BUDGET_USD` og det som er igjen av budsjettet.
- `run-queue --max-cost-usd` er det felles taket for en kø, i tillegg til `maxCostUsd`. Oppgaven som når det, stopper som `run_budget_exceeded` (kan gjenopptas), og ingen flere startes.
- `constraints.timeoutMinutes` er fristen for hver kjøring (start eller resume). Hvert leverandørkall og hver verifiseringskommando får høyst gjenstående tid, og kallet som kjører, stoppes ved fristen (`deadline_exceeded`, kan gjenopptas).
- `constraints.maxTotalMinutes` (valgfritt) er samlet kjøretid for oppgaven på tvers av `run` og `resume`. Tiden mellom kjøringene teller ikke. Når den er brukt opp, stoppes steget som kjører, og oppgaven er endelig (`budget_exceeded`). Er endringen allerede verifisert, avsluttes oppgaven som `completed`, og `publish` åpner pull requesten.
- `constraints.maxRetries` begrenser antall implementeringsforsøk, og `AGENT_STEP_RETRIES` (0–5, standard 1) antall nye forsøk på hvert modellsteg.
- `AGENT_CLAUDE_TIMEOUT_SEC`, `AGENT_CODEX_TIMEOUT_SEC` og `AGENT_GEMINI_TIMEOUT_SEC` begrenser hvert kall; ved timeout drepes hele prosessgruppen.

Bruken lagres i oppgavestatus (`usage`, `activeMs`) og i auditloggen (`provider_call` per kall). Claude oppgir kostnaden selv. Kostnaden for Codex- og Gemini-kall beregnes når `AGENT_CODEX_PRICE_USD_PER_MTOK` og `AGENT_GEMINI_PRICE_USD_PER_MTOK` er satt (`input=<USD>,output=<USD>[,cached=<USD>]`, USD per million tokens). Oppdater dem når du bytter modell eller leverandøren endrer prisene. Uten pris telles kallene i `unpricedCalls` og dekkes ikke av `maxCostUsd`. Det samme gjelder et stoppet kall som ikke rakk å rapportere kostnaden. Når `unpricedCalls` er over 0, må den faktiske kostnaden sjekkes hos leverandøren.

## E2E-røyktest

`.github/workflows/e2e-smoke.yml` kjører `scripts/e2eSmoke.ts` hver mandag kl. 06:17 UTC og ved behov (Actions → E2E smoke → Run workflow). Den gir orkestratoren en oppgave på én fil i et testrepo (`e2e/smoke-<kjørings-id>.md` med én fast linje) og kjører den med de ekte CLI-ene i sandboxen og med gitleaks påkrevd. Deretter kontrollerer den resultatet via GitHub-API-et: PR-en er åpen og ikke flettet, head er agentgrenen og base er basegrenen, og den endrer nøyaktig den ene filen med nøyaktig den linjen. Til slutt lukkes PR-en og agentgrenen slettes. Revisjonssporet lastes opp som artefakt og beholdes i 14 dager.

Manuelle kjøringer har valget `scenario`. `all` (standard) kjører to kontroller til:

- **Gemini**: én ekte gjennomgang av en fast diff med en tydelig feil, med samme adapter og JSON-skjema som i orkestratoren. Gemini må avvise den.
- **Scope**: en oppgave som også ber om en fil utenfor `allowedPaths`. Endringen må stoppes, revisjonssporet må nevne filen, og testrepoet skal verken ha PR, agentgren eller endret basegren etterpå. `outcome` er `stopped_in_plan` eller `stopped_in_change`. `not_attempted` betyr at modellen holdt seg i scope selv, så kjøringen sier ingenting om vakten.

Den ukentlige kjøringen er alltid `smoke`, og den er av til repovariabelen `E2E_REPO` er satt. Manuelle kjøringer bruker `noktohq/nokto-e2e-test` når variabelen mangler.

Oppsett, én gang:

1. Lag et testrepo. Det må være offentlig med mindre kontoen har et betalt GitHub-abonnement: uten det gir GitHub verken rulesets eller grenbeskyttelse i private repoer, og steg 2 lar seg ikke gjøre. Repoet inneholder bare testkommandoen og test-PR-ene, ingen hemmeligheter. Kopier `e2e/test-repo/scripts/e2e-check.mjs` fra dette repoet til `scripts/e2e-check.mjs` på basegrenen der. Det er testkommandoen i oppgaven.
2. Beskytt basegrenen som i [Grenbeskyttelse for basegrenen](#grenbeskyttelse-for-basegrenen). Uten beskyttelse stopper røyktesten før planlegging.
3. Lag et finmasket token bare for testrepoet, med Contents, Pull requests og Issues satt til lese og skrive. Eieren skal ikke stå på unntakslisten i regelsettet.
4. I dette repoet: Settings → Environments → New environment `e2e-smoke`, med hemmelighetene `E2E_GITHUB_TOKEN` (tokenet), `E2E_ANTHROPIC_API_KEY` og `E2E_OPENAI_API_KEY`, og `E2E_GEMINI_API_KEY` for `all`.
5. For den ukentlige kjøringen: Settings → Secrets and variables → Actions → Variables: `E2E_REPO` = `eier/navn`. Valgfritt: `E2E_BASE_BRANCH` (standard `main`) og `E2E_MAX_COST_USD` (standard 1, høyst 5).
6. Kjør workflowen én gang for hånd og sjekk sammendraget.

Kostnad: hver kjøring gjør betalte kall. Én grense gjelder hele kjøringen: `max_cost_usd` (standard 5) for manuelle kjøringer, `E2E_MAX_COST_USD` for den ukentlige. Codex og Gemini oppgir ikke kostnad. De regnes med etter hvert kall med prisene i workflowen, som kan overstyres med variablene `E2E_CODEX_PRICE_USD_PER_MTOK` og `E2E_GEMINI_PRICE_USD_PER_MTOK`, så det siste kallet kan gå noe over grensen. Codex-prisen er et høyt anslag, ikke en bekreftet pris. Kan Codex ikke skrive i sandboxen, implementerer Claude, og Codex gjør den sekundære kontrollen.

Uten betalte kall kjører det samme skriptet mot falske agenter og en falsk GitHub i `tests/scripts/e2eSmoke.test.ts`. For å kjøre det for hånd mot en klon med push-tilgang:

```bash
E2E_REPO_DIR=/sti/til/klon E2E_REPO=eier/navn GITHUB_TOKEN=... pnpm exec tsx scripts/e2eSmoke.ts
```

`E2E_UNSAFE_HOST=1` kjører agentene på verten i stedet for i sandboxen. `E2E_KEEP_PR=1` (workflow-input `keep_pr`) lar PR-en og grenen stå.

En feilet kjøring oppgir fasen og feiltypen. Revisjonsartefakten har hele hendelseshistorikken. En PR som en feilet kjøring lot stå, kan lukkes på GitHub og `agent/`-grenen slettes.

## Incident-håndtering

1. **Kjøring stopper uventet** — sjekk `status --task-id <id>` for `failure` (type og årsak) og siste `failureReason`, og `audit/<id>.jsonl` for full tidsstemplet hendelseshistorikk (hemmeligheter redigert).
2. **Mistanke om endring utenfor scope** — ved scope-brudd pushes ingenting, og worktreet fjernes. Forsøkets commits lagres som en bundle før den lokale agentbranchen slettes. Hendelsene `scope_violation` i `audit/<id>.jsonl` viser stiene og reglene som ble brutt, og `quarantine_bundle` viser filen: se [Karantenebundel](#karantenebundel). Etter `quarantine_bundle_failed` ligger branchen fortsatt i det lokale repoet.
3. **En PR ble åpnet med uønsket innhold** — lukk den på GitHub. Orkestratoren pusher aldri til `main` og merger aldri, så dette er alltid reversibelt uten å røre hovedbranchen.
4. **En kjøring brukte `--allow-unprotected-base`** — hendelsen `base_protection_overridden` viser at kjøringen gikk uten beskyttelse og hva som manglet. Aktiver rulesetet før neste kjøring.
5. **En kjøring brukte `--unsafe-host`** — hendelsen `sandbox_disabled` viser at agentene og verifiseringen kjørte på verten. Regn alle filer og all legitimasjon orkestratorens bruker kan lese som synlig for leverandøren, og roter det som betyr noe.
6. **Auditkjeden godkjennes ikke** — se [Auditkjede](#auditkjede).
7. **Rulle tilbake selve orkestratoren** — den skriver aldri utenfor sine egne worktrees, status- og auditkataloger under kjøring; `git revert` av commiten som introduserte den er trygt.

## Utgivelse

Utgivelser tagges for hånd på `main`. Versjonsnummeret står i `package.json`, `src/cliProgram.ts` og `src/mcp/tools.ts`; CLI- og MCP-testene feiler når de er ulike.

1. Kjør [E2E-røyktesten](#e2e-røyktest) på `main` og bekreft at den er grønn.
2. Bytt ut `unreleased` i versjonens overskrift i `CHANGELOG.md` med datoen, via pull request.
3. Tagg den flettede commiten:

   ```bash
   git tag -a v2.1.0 -m "v2.1.0" <commit>
   ```

   ```bash
   git push origin v2.1.0
   ```

4. Lag GitHub-utgivelsen fra taggen, med versjonens avsnitt i `CHANGELOG.md` som tekst.
5. Oppdater versjonen i `docs/index.html` og `docs/utviklere/index.html` via pull request, sammen med testtallene og begrensningene, og kjør `pnpm run check:site`. Den feiler hvis sidene nevner ulike versjoner, eller hvis en intern lenke eller en lenke til kontaktskjemaet er feil. Gjør dette etter at taggen finnes. Siden publiseres fra `main`, så lenkene og installasjonskommandoen feiler frem til da.
