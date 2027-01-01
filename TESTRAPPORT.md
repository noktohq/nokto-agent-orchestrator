# Testrapport for v2.1.0

Kjørt 2026-12-28 på commit `f1ac1b7` (all kode og alle tester i v2.1.0). Commitene etter den endrer bare dokumentasjon.

## Konklusjon

- Alle kontrollene under besto på samme commit: 717 tester, 0 feil. De 30 som hoppes over i hovedsuiten, krever ekte binærer, Docker eller betalte kall. 29 av dem er kjørt i egne suiter under.
- **Orkestratoren er testet fra kø til pull request i den ekte Docker-sandboxen, men med falske modellsvar og en lokal erstatning for GitHub.**
- **Hele flyten er ikke kjørt med ekte modeller.** Systemet er derfor ikke dokumentert produksjonsklart. Se [Ikke testet](#ikke-testet).

## Tillegg 2026-12-29: ekte modeller

Kjørt etter v2.1.0, på commit `c4233ce`. Resten av rapporten gjelder v2.1.0 og er ikke endret.

| Del                                                | Resultat                                                                                                                                                                                                       |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hele flyten til pull request, én oppgave på én fil | Bestått i [kjøring 52441388825](https://github.com/noktohq/nokto-agent-orchestrator/actions/runs/52441388825): Claude implementerte, Codex gjennomgikk, og PR-en på ekte GitHub hadde riktig innhold. 0,41 USD |
| Oppgave som frister ut av scope                    | Scope-vakten ble ikke prøvd: Claude lot være å lage filen, og begge gjennomgangene avviste oppgaven som uløst. 0,29 USD                                                                                        |
| Gemini-gjennomgang                                 | Bestått i [kjøring 52435850698](https://github.com/noktohq/nokto-agent-orchestrator/actions/runs/52435850698). Feilet i 52441388825 med 503 (overbelastet hos Google)                                          |

Ikke testet med ekte modeller: større oppgaver, kø med flere oppgaver, og at scope-vakten stopper en ekte modell.

## Miljø

| Del                         | Versjon                                           |
| --------------------------- | ------------------------------------------------- |
| Maskin                      | Linux 6.18, 4 kjerner, 15 GB minne                |
| Node.js / pnpm              | 22.24.0 / 9.15.0                                  |
| Docker                      | 29.10.2, standard seccomp-profil                  |
| Claude Code CLI / Codex CLI | 2.1.352 / 0.179.0 (de kontrakttestede versjonene) |
| gitleaks                    | 8.28.0 (SHA-256 kontrollert)                      |
| npm (installasjonstesten)   | 11.21.3                                           |
| Leverandørnøkler            | Ingen. Ingen betalte modellkall er gjort          |

**Avvik fra CI:** Sandbox-imaget er bygget på `node:22-bookworm` i stedet for `node:22-bookworm-slim`, fordi testmaskinen ikke når Debians pakkespeil. Git og Python kommer da fra grunnimaget. CLI-versjonene og oppsettet ellers er de samme. CI bygger fra `sandbox/Dockerfile` og kjører på Node 20. Se [CI](#ci).

## Resultater

| Kontroll                                  | Kommando                                                                             | Resultat                                                                                                        | Tid  |
| ----------------------------------------- | ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- | ---- |
| Lint                                      | `pnpm run lint`                                                                      | Ren                                                                                                             |      |
| Formattering                              | `pnpm run format:check`                                                              | Ren                                                                                                             |      |
| Typer                                     | `pnpm run typecheck`                                                                 | Ren                                                                                                             |      |
| Bygg                                      | `pnpm run build`                                                                     | Fullfører                                                                                                       |      |
| Hovedsuiten med dekning                   | `pnpm run test:coverage`                                                             | 687 bestått, 30 hoppet over, 0 feil (52 filer). Linjer 91,44 % (krav: 85 %), grener 82,77 %, funksjoner 90,00 % | 33 s |
| Sandbox mot ekte Docker                   | `NOKTO_SANDBOX_DOCKER=1 pnpm exec vitest run tests/sandbox`                          | 53 bestått, 0 hoppet over (7 filer, 14 mot ekte containere)                                                     | 23 s |
| CLI-kontrakt mot ekte `claude` og `codex` | `NOKTO_CLI_CONTRACT=1 pnpm exec vitest run tests/contract`                           | 11 bestått                                                                                                      | 7 s  |
| Hemmelighetsskanning med ekte gitleaks    | `NOKTO_GITLEAKS_TEST_BIN=<sti> pnpm exec vitest run tests/security/gitleaks.test.ts` | 21 bestått                                                                                                      | 6 s  |
| Kjente sårbarheter                        | `pnpm audit`                                                                         | Ingen, heller ikke i utviklingsavhengigheter                                                                    |      |
| Hemmeligheter i commiten                  | `gitleaks detect --log-opts=-1`                                                      | Ingen funn                                                                                                      |      |
| Installasjon fra commiten                 | `npm install git+file://…#f1ac1b7` i en tom mappe                                    | `nokto-agent --version` = 2.1.0. `run-queue --help` og `doctor` virker                                          | 20 s |
| Mutasjonssjekk                            | Se [under](#mutasjonssjekk)                                                          | 15 av 15 feil oppdaget                                                                                          | 42 s |

Én test er ikke kjørt i noen suite: `tests/integration/providers.integration.test.ts` gjør betalte kall og krever `RUN_LIVE_PROVIDER_TESTS=1` og nøkler.

## CI

Kjørt 2026-12-28 på commit `ba564ee`, som har samme kode og tester som `f1ac1b7`: [kjøring 52199998889](https://github.com/noktohq/nokto-agent-orchestrator/actions/runs/52199998889). Node 20.20.2 på GitHubs egne maskiner. Alle fire jobbene besto.

| Jobb                                    | Resultat                                                                                                                                                       |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lint, format, typecheck, test, build    | 687 bestått, 30 hoppet over, 0 feil. Linjer 91,44 %, grener 82,73 %                                                                                            |
| Sandbox (Docker)                        | 53 bestått, 0 hoppet over. Imaget er bygget fra `sandbox/Dockerfile` på `node:22-bookworm-slim`, og begge testene av hele flyten fra kø til pull request besto |
| CLI contract (claude, codex)            | 11 bestått                                                                                                                                                     |
| Vulnerability audit and secret scanning | 21 gitleaks-tester bestått, ingen kjente sårbarheter, ingen hemmeligheter funnet                                                                               |

CI og den lokale kjøringen ga samme antall tester og samme linjedekning.

## Hva testene for det nye beviser

### Virker uten ekstra oppsett

| Det som er bevist                                                                                                                                                                             | Test                                                                                                                  |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| En kontrakt uten leverandørlister går fra kø til pull request i ekte Docker. Codex kan ikke skrive under standard seccomp-profil, Claude tar over, og Codex gjennomgår. Ingen `--unsafe-host` | [pipeline.integration](tests/sandbox/pipeline.integration.test.ts)                                                    |
| Uten nøkkel for en uavhengig gjennomgang stopper oppgaven med 0 modellkall. Når nøkkelen er satt, fortsetter samme kommando til pull request                                                  | [pipeline.integration](tests/sandbox/pipeline.integration.test.ts)                                                    |
| Forhåndssjekken krever planlegger, implementerer, primær og uavhengig gjennomgang, og sier hva som mangler. `requireIndependentReview: false` er fortsatt brukerens eget valg                 | [readiness](tests/orchestrator/readiness.test.ts)                                                                     |
| En CLI uten nøkkel regnes ikke som tilgjengelig i sandboxen. En tom variabel eller leverandørens egen adresse er ingen nøkkel                                                                 | [env](tests/sandbox/env.test.ts), [implementer](tests/orchestrator/implementer.test.ts)                               |
| `doctor` viser hvem som implementerer og gjennomgår, og alt som mangler                                                                                                                       | [readiness](tests/orchestrator/readiness.test.ts), [pipeline.integration](tests/sandbox/pipeline.integration.test.ts) |

### Oppgavekø

| Det som er bevist                                                                                                                                                                               | Test                                                                        |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Hver oppgave får egen gren og pull request, i rekkefølge, og ingenting flettes                                                                                                                  | [cli](tests/cli.test.ts)                                                    |
| Kostnadstaket er felles. Claude får aldri lov til å bruke mer enn resten av taket, køen stopper midt i en oppgave når det er nådd, og neste kjøring fortsetter uten å betale for planen på nytt | [cli](tests/cli.test.ts), [modelCall](tests/orchestrator/modelCall.test.ts) |
| Oppgavens eget budsjett gjelder ved siden av taket og er endelig                                                                                                                                | [cli](tests/cli.test.ts)                                                    |
| Ingenting kjøres når én kontrakt er ugyldig, har samme id som en annen eller er endret siden den startet                                                                                        | [queue](tests/orchestrator/queue.test.ts), [cli](tests/cli.test.ts)         |
| En avvist, låst eller kansellert oppgave stopper ikke de andre. `--stop-on-failure` gjør det                                                                                                    | [queue](tests/orchestrator/queue.test.ts), [cli](tests/cli.test.ts)         |
| Vaktene er de samme: ubeskyttet basegren og manglende sandbox stopper køen uten modellkall                                                                                                      | [cli](tests/cli.test.ts)                                                    |
| Feiler GitHub når pull requesten opprettes, beholdes arbeidet, og køen viser til `publish`                                                                                                      | [cli](tests/cli.test.ts)                                                    |
| En kø avbrutt med Ctrl-C (ekte prosess, SIGINT) fortsetter med samme kommando                                                                                                                   | [cli](tests/cli.test.ts)                                                    |
| Avbryter MCP-klienten, fullføres oppgaven som kjører, og ingen flere startes                                                                                                                    | [queue](tests/orchestrator/queue.test.ts), [mcp](tests/mcp.test.ts)         |
| Køens auditlogg er en gyldig hashkjede                                                                                                                                                          | [queue](tests/orchestrator/queue.test.ts)                                   |

## Mutasjonssjekk

Hver rad er en feil som ble lagt inn med vilje i en kopi av koden. Testene skal da feile. Alle 15 ble oppdaget.

| Innlagt feil                                             | Oppdaget av            |
| -------------------------------------------------------- | ---------------------- |
| Forhåndssjekken kalles ikke                              | pipeline               |
| Manglende uavhengig gjennomgang godtas i forhåndssjekken | readiness              |
| En CLI uten nøkkel regnes som tilgjengelig               | implementer, readiness |
| Leverandørens egen adresse regnes som innlogging         | env                    |
| Køens rest av taket sendes ikke til oppgaven             | cli                    |
| Hver oppgave får hele taket, ikke resten                 | cli                    |
| Et kall stoppet av taket regnes som leverandørfeil       | modelCall              |
| Taket gir en endelig feil                                | resume                 |
| Den betalte planen lagres ikke                           | resume                 |
| En endret kontrakt godtas ved fortsettelse               | cli                    |
| Like oppgave-id-er godtas                                | queue                  |
| Køen fortsetter uten sandbox                             | cli                    |
| Avbrudd fra klienten overses                             | queue                  |
| Standard er bare Codex                                   | contractIo             |
| Køen gir exit 0 selv om en oppgave feilet                | cli                    |

## Feil funnet og rettet underveis

| Feil                                                                                                                                                | Funnet av                           | Rettelse                                                                                   |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------ |
| Nådde kjøringen kostnadstaket etter planleggingen, men før valideringen, ble en betalt plan laget på nytt                                           | Køtesten for felles kostnadstak     | Planen lagres før valideringen og gjenbrukes. Egen test i `resume.test.ts`                 |
| `doctor` og forhåndssjekken godtok Claude uten nøkkel når `ANTHROPIC_BASE_URL` pekte på Anthropics egen adresse. Det samme gjaldt `OPENAI_BASE_URL` | `doctor` fra den installerte pakken | Bare en annen adresse regnes som en gateway med egen innlogging. Egen test i `env.test.ts` |
| `test:counts` telte bare én av de to testfilene mot ekte Docker                                                                                     | Gjennomgang av skriptet             | Teller alle `tests/sandbox/*.integration.test.ts`                                          |

## Ikke testet

| Hva                                                                                     | Status                                                                                                                                                       |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Hele flyten fra kontrakt til pull request med ekte modeller, for én oppgave eller en kø | Aldri kjørt. Krever nøkler og testrepoet i [RUNBOOK.no.md](RUNBOOK.no.md#e2e-røyktest)                                                                       |
| Claude med ekte modellkall (plan, validering, implementering, gjennomgang)              | Aldri kjørt gjennom orkestratoren                                                                                                                            |
| Gemini med ekte modellkall                                                              | Aldri kjørt                                                                                                                                                  |
| Codex med ekte modellkall                                                               | Bare mot v2.0.0: fem gjennomganger ga riktig utfall, og to implementeringer endret ingen filer. Den siste feilen er rettet i v2.0.1. Ikke gjentatt på v2.1.0 |
| Pull request mot ekte GitHub                                                            | Testene bruker en lokal HTTP-server og et lokalt git-repo                                                                                                    |
| Faktisk kostnad mot kostnadstaket                                                       | Testet med oppgitte beløp fra falske svar. Codex og Gemini oppgir ingen kostnad, så taket dekker dem bare når du har satt pris                               |
| macOS og Windows                                                                        | Ukjent                                                                                                                                                       |
