[🇬🇧 English](./README.md)

# nokto-agent-orchestrator

**AI som skriver kode, kan endre feil filer, lekke en hemmelighet eller godkjenne sitt eget arbeid. Systemet setter grensene: én AI skriver, en annen kontrollerer, testene må bestå, og et menneske avgjør.**

[![CI](https://github.com/noktohq/nokto-agent-orchestrator/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/noktohq/nokto-agent-orchestrator/actions/workflows/ci.yml)

Orkestrerer Claude Code og OpenAI Codex i en kontrollert leveranseflyt for kodeendringer via pull request.

Hver oppgave planlegges, valideres, implementeres i en isolert Git-worktree, gjennomgås uavhengig og verifiseres mot oppgavens egne testkommandoer. Endringer merges aldri automatisk.

Manglende leverandører rapporteres som utilgjengelige, feilende tester stopper kjøringen når `testRequirements.mustPass` er `true` (standard), og modelloutput som ikke kan parses, behandles som feil.

## Garantier og ikke-garantier

Hver garanti viser til testene som beviser den. CI kjører dem på hver pull request og hver push til `main`, og feiler når testtallene i denne README-en avviker fra kjøringen (`scripts/testCounts.ts`).

| Garanti                                                                                                                                                                                          | Bevist av                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Push går bare til grener under agentprefikset, aldri til `main`, `master`, basegrenen eller repoets standardgren, og aldri med force                                                             | [allowlist](tests/security/allowlist.test.ts), [push-policy](tests/security/pushPolicy.test.ts)                                                              |
| `run` og `resume` stopper før planlegging med mindre basegrenen krever pull request med godkjenning og blokkerer force-push. Manglende token eller beskyttelse som ikke kan leses, feiler lukket | [grenbeskyttelse](tests/security/baseProtection.test.ts), [pipeline](tests/orchestrator/pipeline.test.ts)                                                    |
| En oppgave som ikke kan få en implementerer og en uavhengig gjennomgang, stopper før første modellkall                                                                                           | [forhåndssjekk](tests/orchestrator/readiness.test.ts), [hele flyten i Docker](tests/sandbox/pipeline.integration.test.ts)                                    |
| En kø kjører én oppgave om gangen med ett felles kostnadstak, og gir hver oppgave egen gren og pull request                                                                                      | [kø](tests/orchestrator/queue.test.ts), [CLI](tests/cli.test.ts)                                                                                             |
| Bare filer innenfor kontraktens scope når en pull request. Hver commit og arbeidskopien sjekkes før gjennomgang og igjen før push                                                                | [scope](tests/security/scope.test.ts), [scope med git](tests/security/scope.git.test.ts), [push mot lokal remote](tests/orchestrator/pr.integration.test.ts) |
| Commiten som pushes, er nøyaktig den som ble sjekket. En endring etter sjekken, endret Git-konfigurasjon eller en base som mangler i remote, stopper pushen                                      | [push mot lokal remote](tests/orchestrator/pr.integration.test.ts), [Git-integritet](tests/security/gitIntegrity.test.ts)                                    |
| Tekst som matcher et kjent hemmelighetsformat i planen, en commit (patch, melding, forfatter) eller teksten i pull requesten, stopper oppgaven før push                                          | [hemmelighetsskanning](tests/security/secretScan.test.ts), [gitleaks-laget](tests/security/gitleaks.test.ts), [pull request](tests/orchestrator/pr.test.ts)  |
| Agentene kjører i en container uten vertens legitimasjon og uten orkestratorens miljø, når bare verter i allowlisten via egress-proxyen, og kan verken committe eller pushe                      | [Docker-integrasjon](tests/sandbox/docker.integration.test.ts), [egress-proxy](tests/sandbox/egressProxy.test.ts), [miljø](tests/sandbox/env.test.ts)        |
| Uten Docker stopper oppgaven med mindre `--unsafe-host` er gitt, og valget auditeres                                                                                                             | [runner](tests/sandbox/runner.test.ts)                                                                                                                       |
| Verifisering kjører bare binærer i allowlisten, med allowlist-miljø og uten orkestratorens hemmeligheter                                                                                         | [verifisering](tests/orchestrator/verifier.test.ts), [allowlist](tests/security/allowlist.test.ts)                                                           |
| En gjennomgang godkjenner bare med gyldig strukturert output. Et critical- eller major-funn blokkerer; et manglende, ugyldig eller tvetydig svar avviser                                         | [gjennomgang](tests/orchestrator/reviewer.test.ts), [strukturert output](tests/providers/provider.test.ts)                                                   |
| Når implementereren også gjennomgår, kreves en uavhengig sekundær gjennomgang. Uten tilgjengelig gjennomgåer stopper oppgaven; den godkjennes aldri som standard                                 | [sekundær gjennomgang](tests/orchestrator/secondaryReviewer.test.ts), [pipeline](tests/orchestrator/pipeline.test.ts)                                        |
| Oppgavens frist og `cancel` stopper kallet som kjører og hele prosessgruppen. Et brukt budsjett stopper neste modellkall                                                                         | [modellkall](tests/orchestrator/modelCall.test.ts), [prosesskontroll](tests/providers/exec.test.ts), [resume og cancel](tests/orchestrator/resume.test.ts)   |
| `resume` fortsetter fra lagret steg. Et avbrutt forsøk bruker ikke opp et implementeringsforsøk                                                                                                  | [resume og cancel](tests/orchestrator/resume.test.ts)                                                                                                        |
| `doctor` rapporterer det den finner og antar ingenting. GitHub regnes som tilgjengelig bare med `GITHUB_TOKEN`                                                                                   | [doctor](tests/integration/providers.integration.test.ts)                                                                                                    |
| Orkestratoren arbeider bare i et repo den er pekt mot. Uten `AGENT_ORCH_REPO_ROOT` stopper alle kommandoer                                                                                       | [konfigurasjon](tests/config.test.ts)                                                                                                                        |
| Hver linje i auditloggen har `seq`, `prevHash` og `hash` (en SHA-256-kjede). `audit verify` finner en endret, fjernet, innsatt eller flyttet linje og gir exit-kode 1                            | [auditkjede](tests/audit.test.ts)                                                                                                                            |
| Etter et scope-brudd eller en flyttet gren lagres forsøkets commits som en verifiserbar `git bundle` i karantene før grenen slettes, og hendelsen står i kjeden                                  | [karantene med Git](tests/orchestrator/quarantine.integration.test.ts), [bundle](tests/security/quarantine.test.ts)                                          |
| Hvert modellkall auditeres som `provider_call` med rolle, leverandør, modell og CLI-versjonen som kjørte det                                                                                     | [modellkall](tests/orchestrator/modelCall.test.ts)                                                                                                           |
| Med `OTEL_EXPORTER_OTLP_ENDPOINT` satt eksporteres hver auditlinje som en OTLP-loggpost med hashen sin, og hvert modellkall som en span. En mottaker som feiler, stopper ingenting og auditeres  | [OTLP](tests/telemetry/otlp.test.ts), [pipeline](tests/orchestrator/quarantine.integration.test.ts)                                                          |

Ikke garantert:

- **At endringen er riktig.** Bestått verifisering beviser bare det oppgavens egne testkommandoer dekker. Gjennomganger er modellvurderinger.
- **At alle hemmeligheter blir funnet.** Begge skannelagene kjenner bare sine regler. En hemmelighet i et ukjent format, eller delt over linjer eller filer, slipper gjennom.
- **At ingenting forlater sandboxen via tillatte verter.** Leverandørnøkkelen kan leses av agenten, og leverandørenes API-er står i allowlisten. DNS fra containeren som kanal er ukjent.
- **En fullstendig kostnadsgrense.** Kall til Codex og Gemini regnes med i budsjettet bare når du setter prisen deres, og da som et anslag. Et kall som stoppes av timeout, frist eller kansellering, telles, men kostnaden er ukjent hvis leverandøren ikke rakk å oppgi den. `unpricedCalls` viser hvor mange kall som mangler fullstendig kostnad.
- **En auditlogg som ikke kan manipuleres.** Hashkjeden viser en endret, fjernet, innsatt eller flyttet linje. Den som har skrivetilgang til auditkatalogen, kan likevel skrive om hele halen med nye hasher, eller kutte linjer fra slutten. Bare en kopi utenfor maskinen viser det: OTLP-eksporten, eller `head` fra `audit verify` lagret et annet sted.
- **Isolasjon med `--unsafe-host`.** Agentene kjører da som orkestratorens OS-bruker, med dens filer og nettverk.
- **Atferd mot ekte modeller.** Testsuiten kjører mot mocker, stubber og de ekte CLI-ene uten legitimasjon. En ende-til-ende-kjøring med ekte modellkall er ikke verifisert.

Se [SECURITY.md](SECURITY.md#known-limitations) for hele listen.

## Arbeidsflyt

1. **Planlegging**
   Claude utarbeider en implementeringsplan i Docker-sandboxen, med repo-roten montert skrivebeskyttet, i plan-modus og med bare verktøyene `Read`, `Glob` og `Grep`. Svaret må følge et JSON-skjema (`claude --json-schema`) og valideres med zod: en plan med feil typer eller uten steg avvises.

2. **Validering**
   Planen kontrolleres med statiske sjekker for tillatte filstier, hardblokkerte områder, beskyttede filer og hemmeligheter. Den kan i tillegg vurderes av en språkmodell mot egendefinerte kvalitetsprofiler via `AGENT_PROFILE_FILES`, i sandboxen som planleggingen. En plan godkjennes aldri uten et gyldig svar.

3. **Isolering**
   Det opprettes en separat Git-worktree fra en ny branch med navneformatet `agent/<id>-<forsøk>`. Agentene arbeider aldri direkte i hovedarbeidskopien.

4. **Implementering**
   Første leverandør i `allowedImplementers` (standard `codex`, deretter `claude`) som kan brukes i sandboxen, brukes. En leverandør som ikke er installert i imaget, ikke har nøkkel i miljøet eller ikke kan endre filer der, hoppes over og registreres som `implementer_unavailable`. Det gjelder Codex under Dockers standard seccomp-profil, så da implementerer Claude, og Codex gjennomgår. Før de betalte planleggingskallene sjekker `run` at oppgaven kan nå en pull request med leverandørene som finnes: planlegging, implementerer, primær gjennomgang og uavhengig gjennomgang. Ellers stopper den som `provider_unavailable`; et kall som feiler, er et mislykket forsøk og prøves ikke på nytt med en annen leverandør. Prompten går til CLI-en på stdin, aldri som argument.
   Implementereren kjører i Docker-sandboxen (se [Sikkerhet](#sikkerhet)): bare worktreet er skrivbart, HOME er tom, Git-metadata er skrivebeskyttet uten remotes eller legitimasjon, og all nettverkstrafikk går gjennom en egress-proxy med allowlist for verter. Agenten committer ikke. Orkestratoren kontrollerer at Git-konfigurasjonen er uendret og committer deretter alle endringer i worktreet med fast identitet (`AGENT_COMMIT_NAME`/`AGENT_COMMIT_EMAIL`, standard `nokto-agent`). `--unsafe-host` kjører agentene på verten uten isolasjon og auditeres.

5. **Kodegjennomgang**
   Diffen gjennomgås av første tilgjengelige leverandør i oppgavens `reviewers`-liste – Claude som standard, med Gemini (via Google GenAI SDK) som reserve når Claude-CLI-en ikke er tilgjengelig. Claude og Codex gjennomgår i sandboxen med worktreet montert skrivebeskyttet; Gemini får bare diffteksten. Gjennomgangen får nøyaktig base-til-head-diffen som besto scope-vakten og hemmelighetsskanningen, ikke implementererens egen oppsummering. Svaret må følge et JSON-skjema og valideres med zod. Gjennomgangen feiler lukket: et `blocker`- eller `major`-funn, ukjent alvorlighetsgrad (behandles som `blocker`) eller en mislykket lesing av diffen avviser endringen. En tom diff eller en diff over 100 000 tegn avvises, den kuttes aldri. Et kall som feiler, eller et svar med feil form, godkjenner aldri: steget prøves på nytt (`AGENT_STEP_RETRIES`, standard 1), og deretter stopper oppgaven som `provider_error` og kan gjenopptas.

6. **Sekundær kontroll**
   En ekstra kontroll kjøres når implementereren også står i `reviewers` (den kan ha gjennomgått sin egen endring), eller når den primære gjennomgangen fant et `major`-funn. Leverandøren er første tilgjengelige i `secondaryReviewers` – Codex i en skrivebeskyttet sandbox som standard, med Gemini som reserve når Codex-CLI-en ikke er installert. Minst én gjennomgang må komme fra en annen leverandør enn implementereren. Gjør ingen det, feiler oppgaven før verifisering, og ingenting pushes (`constraints.requireIndependentReview`, standard `true`). Settes den til `false`, fortsetter oppgaven, og `independent_review_waived` registreres i auditloggen.

7. **Verifisering**
   Kommandoene i `testRequirements.commands` kjøres i worktreet gjennom en eksplisitt kommando-allowlist, i samme sandbox som implementereren. Med `--unsafe-host` kjører de på verten med allowlistet miljø og tom HOME.

8. **Korrigering**
   Verifiseringsfeil og gjennomgangsfunn sendes tilbake til implementereren som konkrete korrigeringspunkter.

9. **Ny gjennomgang og verifisering**
   Steg 4–7 gjentas etter korrigering. Antall nye forsøk begrenses av `maxRetries`.

10. **Pull request**
    Hver commit (patch, melding og forfatter) hemmelighetsskannes på nytt, og det samme gjør tittel, tekst og etiketter for pull requesten. Først da pushes grenen og åpnes som pull request med en full rapport som inkluderer implementeringsplan, gjennomgangsfunn og verifiseringsresultater. Endringen må merges av et menneske.

Tilstanden lagres atomisk etter hvert steg og valideres mot et skjema når den lastes. `resume` fortsetter fra lagret steg. En godkjent plan gjenbrukes. Et forsøk med commit fra orkestratoren fortsetter etter siste fullførte steg (`committed`, `reviewed`, `verified`), i sitt eksisterende worktree eller i et nytt worktree festet til grenen. Worktree og gren må fortsatt stå på den commiten; ellers stopper oppgaven. Scope-vakten og hemmelighetsskanningen kjøres alltid på nytt. Et forsøk uten commit ryddes (worktree og gren) og teller ikke mot `maxRetries`. En feilet oppgave kan gjenopptas når feiltypen kan gjenopptas (se [Feiltyper](#feiltyper)).

`constraints.timeoutMinutes` er fristen for hver kjøring, fra start eller resume til pull request, `constraints.maxTotalMinutes` begrenser samlet kjøretid på tvers av kjøringer, og `constraints.maxCostUsd` er budsjettet for oppgavens modellkostnad. `cancel`, fristen og budsjettet stopper steget som kjører: agentens prosessgruppe eller containeren stoppes.

Hver oppgave-id har en eksklusiv lås mens den kjører, så CLI og MCP-serveren aldri kjører samme oppgave samtidig. En ny `run` for en id som allerede har lagret status, avvises; bruk `resume`.

Før en ekte kjøring må basegrenen kreve pull request med minst én godkjenning og blokkere force-push. Sjekken leser GitHub-rulesets og klassisk grenbeskyttelse, og feiler lukket når beskyttelsen ikke kan leses.

Alle hendelser lagres i en append-only JSONL-auditlogg, `<auditDir>/<id>.jsonl`. Hemmeligheter redigeres før de skrives til loggen. Hver linje har `seq` (linjenummeret fra 0), `prevHash` (forrige linjes `hash`, 64 nuller på første linje) og `hash` (SHA-256 av linjen uten `hash`); `nokto-agent audit verify` kontrollerer kjeden. Hvert modellkall registreres som `provider_call` med rolle, leverandør, modell, CLI-versjon (`null` for Gemini, som ikke har noen CLI), varighet, tokens og kostnad når leverandøren rapporterer dem. Med `OTEL_EXPORTER_OTLP_ENDPOINT` satt eksporteres hendelsene også over OTLP/HTTP (se [Innstillinger for audit og telemetri](#innstillinger-for-audit-og-telemetri)).

Når scope-vakten, Git-integritetskontrollen eller en flyttet gren stopper et forsøk, skrives commitene fra basen først til en `git bundle` i `<auditDir>/quarantine` (`AGENT_ORCH_QUARANTINE_DIR`), og hendelsen `quarantine_bundle` registrerer sti, SHA-256, gren, head og base. Først da slettes grenen. Kan bundelen ikke skrives, beholdes grenen lokalt (`quarantine_bundle_failed`). Et hemmelighetsfunn skrives aldri til fil: grenen beholdes lokalt i karantene.

### Oppgavekø

`run-queue` kjører flere kontrakter etter hverandre, i rekkefølgen de er oppgitt. Hver oppgave går gjennom den samme flyten som `run`, med egen sandbox, auditlogg, gren og pull request. Ingenting flettes.

```bash
nokto-agent run-queue --max-cost-usd 10 --tasks tasks/a.yaml tasks/b.yaml tasks/c.yaml
```

- Alle kontraktene leses og kontrolleres før den første oppgaven starter. En ugyldig fil eller to kontrakter med samme id stopper køen.
- `--max-cost-usd` er ett tak for hele køen, i tillegg til `constraints.maxCostUsd` i hver oppgave. En oppgave får det som er igjen, og det gjør også hvert Claude-kall (`--max-budget-usd`). Når taket er nådd, stopper oppgaven som kjører, som `run_budget_exceeded` (kan gjenopptas), og resten startes ikke. Taket har de samme hullene som `maxCostUsd` (se [Kostnadskontroll](#kostnadskontroll)); køen advarer om dem før første kall. Taket teller fra null hver gang du kjører kommandoen.
- En oppgave som feiler, stopper ikke de andre, med mindre `--stop-on-failure` er satt. Køen stopper også når sandboxen ikke kan startes.
- Kjør samme kommando igjen for å fortsette: oppgaver med pull request hoppes over, og avbrutte oppgaver fortsetter fra lagret steg. En oppgave med endelig feil trenger ny id. En kontrakt som er endret etter at oppgaven startet, avvises.
- Framdriften skrives til stderr og en JSON-rapport til stdout, med utfall, pull request, feil og kostnad per oppgave. Exit-koden er 0 bare når alle oppgavene har en pull request. Køen har sin egen hashkjedede auditlogg i `<auditDir>/queue`.
- Alle oppgavene starter fra basegrenen. En oppgave kan ikke bygge på endringen fra en annen før du har flettet den.

### Feiltyper

En oppgave som stopper, lagrer `failure: { kind, reason, at }`. `status` viser den sammen med `resumable`.

| Type                   | Årsak                                                                                   | Kan gjenopptas | Teller mot `maxRetries` |
| ---------------------- | --------------------------------------------------------------------------------------- | -------------- | ----------------------- |
| `impl_failed`          | Implementereren ble ferdig uten å lykkes                                                | Nei            | Ja                      |
| `review_rejected`      | Gjennomgang eller sekundær kontroll avviste endringen                                   | Nei            | Ja                      |
| `verify_failed`        | En verifiseringskommando feilet                                                         | Nei            | Ja                      |
| `provider_unavailable` | Ingen tillatt leverandør kan startes                                                    | Ja             | Nei                     |
| `provider_error`       | Et leverandørkall feilet eller ga svar med feil form, etter nye forsøk                  | Ja             | Nei                     |
| `infra`                | Worktree, Git eller annen infrastruktur feilet                                          | Ja             | Nei                     |
| `deadline_exceeded`    | `timeoutMinutes` passert                                                                | Ja             | Nei                     |
| `budget_exceeded`      | `maxCostUsd` eller `maxTotalMinutes` nådd                                               | Nei            | Nei                     |
| `run_budget_exceeded`  | Køens felles kostnadstak (`run-queue --max-cost-usd`) nådd                              | Ja             | Nei                     |
| `cancelled`            | `cancel`                                                                                | Nei            | Nei                     |
| `policy_violation`     | Scope-vakt, hemmelighetsport, Git-integritet, flyttet gren, ingen uavhengig gjennomgang | Nei            | Nei                     |
| `plan_rejected`        | Planvalideringen avviste planen                                                         | Nei            | Nei                     |

De tre første er mislykkede forsøk: neste forsøk får begrunnelsen som tilbakemelding, og oppgaven feiler med den siste når `maxRetries` er brukt opp. Et forsøk som stoppes av en feiltype som kan gjenopptas, beholder grenen når det har en commit, og fortsetter fra lagret steg ved `resume`; uten commit merkes det `interrupted` og teller ikke.

## Sikkerhet

Se [SECURITY.md](SECURITY.md) (engelsk) for rapporteringskanal og kjente
begrensninger, og for hvordan scope- og push-vakten virker.

| Kontroll                                      | Beskyttelse                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Argv-basert prosesskjøring uten `shell: true` | Hindrer kommandoinjeksjon strukturelt, uten å være avhengig av tekstsanitering                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Binær-allowlist                               | Begrenser binærfilene orkestratoren selv kjører (verifiseringskommandoer og Git). Den begrenser ikke agentene, som kjører med egne verktøytillatelser. Innebygd kode blokkeres (`node -e`/`-p`, `python3 -c`, skript fra stdin, `npx` uten `--no`, `pnpm dlx`). Skript i worktreet kjører fortsatt: isolasjonen kommer fra sandboxen                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Git-subkommandoregler                         | Blokkerer destruktive eller risikable Git-operasjoner. I repo-roten kjører bare lesende subkommandoer; orkestratorens egne `worktree`-, `branch`- og `fetch`-kall og `bundle create` for karantene er eksplisitt merket                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Force-push-blokkering                         | Nekter `--force` og `--force-with-lease`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Beskyttelse av hovedbranch                    | Push går bare til eksplisitte grener under agentprefikset; `main`, `master`, `baseBranch` og `origin/HEAD` er blokkert                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Preflight for basegren                        | `run` og `resume` stopper med mindre basegrenen krever pull request med minst én godkjenning og blokkerer force-push. Manglende token eller uleselig beskyttelse feiler lukket. `--allow-unprotected-base` overstyrer og logges i auditloggen                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Scope-vakt på faktisk diff                    | Endrede, slettede, flyttede og usporede filer, og hver commit for seg, sjekkes før gjennomgang og før push mot hardblokken, `allowedPaths`/`disallowedPaths`, beskyttede filer og `immutablePaths`. Et brudd lagrer commitene som en `git bundle` i karantene før grenen slettes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Worktree-krav                                 | Nekter muterende Git-operasjoner utenfor en isolert worktree                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Sandbox (Docker)                              | Alle agentroller (planlegging, validering, implementering, gjennomgang, sekundær kontroll) og verifisering kjører i én container per kall. Planlegging og gjennomgang monterer arbeidskatalogen skrivebeskyttet: skrivebeskyttet rotfilsystem, tom tmpfs-HOME, `--cap-drop ALL`, `no-new-privileges`, PID-grense og brukerens uid:gid. Bare worktreet er skrivbart; Git-metadata er skrivebeskyttet med sanert konfigurasjon (ingen remotes, legitimasjon, filtre eller includes). Containeren står på et internt nett der eneste utgang er en egress-proxy som slipper gjennom eksakte verter: `api.anthropic.com`, `api.openai.com`, `registry.npmjs.org` og `AGENT_SANDBOX_ALLOW_HOSTS`. Agenten får bare leverandørnøklene; verifisering får ingen. Mangler Docker eller image, feiler kjøringen lukket. `--unsafe-host` overstyrer og auditeres som `sandbox_disabled` |
| Orkestrator-commit                            | Agenten committer ikke. Orkestratoren committer worktreet med hooks av, uten signering, uten global konfigurasjon og med fast identitet, etter å ha kontrollert at Git-konfigurasjonen er uendret. Scope-vakt, hemmelighetsskanning, gjennomgang og push ser samme commit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Hemmelighetsskanning                          | Skanner planen, hver commit før gjennomgang og igjen før push (patch, melding, forfatter), og teksten i pull requesten. Et treff feiler oppgaven og beholder grenen lokalt i karantene. To lag på commitene: orkestratorens egne mønstre (de 11 formatene i `tests/security/secretScan.test.ts`) og gitleaks med standardreglene, uten repoets egen gitleaks-konfigurasjon og uten å respektere `gitleaks:allow`-kommentarer (`AGENT_GITLEAKS`)                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Auditlogg                                     | Fjerner hemmeligheter før hendelser lagres. Hver linje lenkes til forrige med SHA-256 (`seq`, `prevHash`, `hash`) og kontrolleres av `audit verify`. Valgfri eksport over OTLP/HTTP                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Codex-sandbox-hardblokkering                  | Avviser Codex-konfigurasjonen `danger-full-access` ved innlasting, uavhengig av miljøvariabler                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Reell miljøkontroll                           | `doctor` kontrollerer de faktiske binærfilene og antar aldri at en leverandør eller avhengighet er tilgjengelig. Den viser også om installerte `claude`- og `codex`-versjoner er kontrakttestet, og om Docker, sandbox-imaget og CLI-ene i det er tilgjengelige                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Prosesskontroll                               | Claude, Codex og verifiseringskommandoer kjører i egen prosessgruppe. Ved timeout, `cancel` eller oppgavens frist får gruppen SIGTERM og deretter SIGKILL etter 5 sekunder, så underprosesser overlever ikke. I sandboxen fjernes containeren etter hvert kall, også ved timeout og kansellering                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Integritet i oppgavestatus                    | Oppgave-id valideres før den blir en filsti, lagret status valideres mot skjema, én lås per oppgave, og dry-run skriver til et eget navnerom                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

Hullene fra revisjonen i desember 2026 ble skrevet som tester som forventes å feile (`it.fails`). Alle er lukket og kjører som vanlige tester: A3–A6 i `tests/orchestrator/resume.test.ts` og F12 i `tests/orchestrator/planner.test.ts`. Hver test oppgir funnet og veikartpunktet som lukket det.

Følgende Git-operasjoner er alltid blokkert:

```text
git reset
git clean
git filter-branch
git filter-repo
git checkout -- <sti>
```

Tillatte binærfiler inkluderer:

```text
git
pnpm
npm
npx
node
tsc
vitest
eslint
prettier
python3
pytest
```

## Krav

- Node.js 20 eller nyere
- pnpm 9
- `AGENT_ORCH_REPO_ROOT`: roten av git-repoet orkestratoren arbeider i. En relativ sti tolkes fra arbeidskatalogen. Den har ingen standardverdi: uten den stopper alle kommandoer, også `doctor`
- Docker, med daemonen på samme vert som orkestratoren, og sandbox-imaget med [`claude`](https://docs.claude.com/claude-code) og [`codex`](https://developers.openai.com/codex) for alle agentroller og verifisering:
  ```bash
  docker build -t nokto-agent-sandbox:latest sandbox/
  ```
  I sandboxen autentiserer CLI-ene seg bare via miljøvariabler: `ANTHROPIC_API_KEY` eller `CLAUDE_CODE_OAUTH_TOKEN` (fra `claude setup-token`) for Claude, `CODEX_API_KEY` eller `OPENAI_API_KEY` for Codex. `~/.claude` og `~/.codex` på verten monteres ikke. Uten Docker krever `run`, `resume`, `plan`, `dry-run`, `review` og `verify` `--unsafe-host`, og da må CLI-ene være installert og innlogget på verten
- [gitleaks](https://github.com/gitleaks/gitleaks) 8 på `PATH` (eller `AGENT_GITLEAKS_BIN`) for det andre laget i hemmelighetsskanningen. Uten den hoppes laget over (`AGENT_GITLEAKS=auto`, standard); `AGENT_GITLEAKS=required` stopper oppgaven i stedet. Testet med 8.28.0
- `GITHUB_TOKEN` for `run` og `resume`: brukes til å verifisere grenbeskyttelsen til basegrenen (lesetilgang til repoet; klassisk grenbeskyttelse krever i tillegg Administration: read) og til å opprette pull requests. Uten token stopper `run` med mindre `--allow-unprotected-base` er gitt. `gh` CLI brukes ikke: `doctor` melder GitHub som tilgjengelig bare når `GITHUB_TOKEN` er satt
- `GEMINI_API_KEY` hvis Google Gemini skal være tilgjengelig for kodegjennomgang og sekundær gjennomgang. Gemini kalles direkte via det offisielle [Google GenAI SDK](https://github.com/googleapis/js-genai) (`@google/genai`), og modellen settes med `GEMINI_MODEL` (standard `gemini-3.6-flash`)

En nøkkel for Claude og én for Codex eller Gemini er nok: Codex kan ikke endre filer i sandboxen under Dockers standard seccomp-profil, så Claude implementerer, og den andre gjennomgår uavhengig. Med bare Claude stopper `run` før første modellkall (`requireIndependentReview`). Claude kan settes som eneste implementerer:

```yaml
allowedImplementers:
  - claude
```

Sandbox- og pipeline-innstillinger:

| Variabel                                   | Formål                                                                                       |
| ------------------------------------------ | -------------------------------------------------------------------------------------------- |
| `AGENT_SANDBOX_IMAGE`                      | Image for agentene, verifisering og egress-proxy, standard `nokto-agent-sandbox:latest`      |
| `AGENT_SANDBOX_ALLOW_HOSTS`                | Ekstra eksakte verter, kommaseparert (`vert` = port 443, eller `vert:port`); ingen jokertegn |
| `AGENT_SANDBOX_EGRESS_UPSTREAM`            | Bedriftsproxy som egress-proxyen kjeder til (`http://vert:port`)                             |
| `AGENT_SANDBOX_DOCKER_BIN`                 | Docker-CLI, standard `docker`                                                                |
| `AGENT_SANDBOX_USER`                       | `uid:gid` i containeren, standard orkestratorens egen (`0:0` med rootless Docker)            |
| `AGENT_SANDBOX_PIDS_LIMIT`                 | PID-grense per container, standard 1024                                                      |
| `AGENT_COMMIT_NAME` / `AGENT_COMMIT_EMAIL` | Identitet for orkestratorens commit, standard `nokto-agent` / `nokto-agent@noreply.invalid`  |
| `AGENT_STEP_RETRIES`                       | Nye forsøk for planlegging, validering, gjennomgang og sekundær kontroll, 0–5, standard 1    |
| `AGENT_GITLEAKS`                           | `auto` (standard: brukes når installert), `required` eller `off`                             |
| `AGENT_GITLEAKS_BIN`                       | gitleaks-binær, standard `gitleaks` fra `PATH`                                               |

### Innstillinger for audit og telemetri

| Variabel                                                                  | Formål                                                                                                               |
| ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `AGENT_ORCH_QUARANTINE_DIR`                                               | Katalog for karantenebundler, standard `<auditDir>/quarantine`                                                       |
| `OTEL_EXPORTER_OTLP_ENDPOINT`                                             | Basis-URL for OTLP/HTTP; `/v1/logs` og `/v1/traces` legges til. Ikke satt: ingenting eksporteres                     |
| `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` / `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | Full URL for ett signal, brukt som den er. Et signal uten endepunkt eksporteres ikke                                 |
| `OTEL_EXPORTER_OTLP_HEADERS`                                              | `nøkkel=verdi,...`, URL-kodet, for eksempel mottakerens API-nøkkel-header. Brukernavn eller passord i URL-en avvises |
| `OTEL_EXPORTER_OTLP_PROTOCOL`                                             | Bare `http/json`. Enhver annen verdi stopper alle kommandoer                                                         |
| `OTEL_EXPORTER_OTLP_TIMEOUT`                                              | Millisekunder per batch, med nye forsøk, standard 10000                                                              |
| `OTEL_SERVICE_NAME`                                                       | `service.name` for eksporten, standard `nokto-agent-orchestrator`                                                    |

Hver auditlinje blir en loggpost med linjen som body og `nokto.audit.seq`, `nokto.audit.hash` og `nokto.audit.prev_hash` som attributter. Hvert `provider_call` blir en span med leverandør, rolle, modell, CLI-versjon, kostnad og tokens, under én trace per `run`, `resume` eller `publish` (rotspan `task <id>`). Trace-ID-en står i hendelsen `telemetry_export`. Eksporten sender de redigerte hendelsene, med filstier, grennavn, årsaker og kostnader, til mottakeren. En mottaker som feiler, stopper ingenting: når kjøringen avsluttes, skrives feilen i auditfilen som `telemetry_export_failed`. En nettfeil eller status 429, 502, 503 eller 504 prøves på nytt med økende ventetid, eller etter `Retry-After`, så lenge `OTEL_EXPORTER_OTLP_TIMEOUT` tillater. Et nytt forsøk kan gi mottakeren samme post to ganger; `nokto.audit.seq` og `nokto.audit.hash` identifiserer den. `doctor` viser endepunktene uten spørrestreng og navnene på headerne, aldri verdiene.

Kontroller hvilke leverandører, binærfiler og sandbox-komponenter som faktisk er tilgjengelige i miljøet:

```bash
nokto-agent doctor
```

`doctor` undersøker de reelle binærfilene og rapporterer manglende avhengigheter uten å anta tilgjengelighet.

## Installasjon

### Lokal utvikling

```bash
pnpm install
cp .env.example .env
pnpm run build
```

`.env.example` viser alle variabler med trygge standardverdier. Orkestratoren leser ikke `.env` selv. Last den eksplisitt, eller eksporter variablene:

```bash
node --env-file=.env dist/cli.js doctor
pnpm exec tsx --env-file=.env src/cli.ts doctor
```

### Installasjon fra GitHub med npm

```bash
npm install github:noktohq/nokto-agent-orchestrator
```

Dette krever npm 11 (`npm install -g npm@11`). npm 10, som følger med Node.js 20 og 22, stopper med `Cannot read properties of null (reading 'edgesOut')`.

`prepare`-scriptet bygger pakken automatisk ved installasjon direkte fra Git.

### Installasjon fra GitHub med pnpm

```bash
pnpm add github:noktohq/nokto-agent-orchestrator
```

pnpm blokkerer byggescript for Git-avhengigheter som standard. Dette er et sikkerhetstiltak i pnpm og må godkjennes eksplisitt.

Legg pakken til i `pnpm-workspace.yaml`:

```yaml
onlyBuiltDependencies:
  - nokto-agent-orchestrator
```

Godkjenn deretter byggescriptet:

```bash
pnpm approve-builds
```

Repoet er offentlig på GitHub. Innstillingen `"private": true` i `package.json` hindrer kun utilsiktet publisering til npm og påvirker ikke repoets synlighet.

## CLI

```bash
nokto-agent doctor
nokto-agent doctor --base-branch main
nokto-agent plan --task tasks/example.yaml
nokto-agent plan --task tasks/example.yaml --unsafe-host
nokto-agent dry-run --task tasks/example.yaml
nokto-agent run --task tasks/example.yaml
nokto-agent run --task tasks/example.yaml --allow-unprotected-base
nokto-agent run --task tasks/example.yaml --unsafe-host
nokto-agent status
nokto-agent status --task-id <id>
nokto-agent resume --task-id <id>
nokto-agent cancel --task-id <id>
nokto-agent publish --task-id <id>
nokto-agent review --task <fil> --worktree <dir>
nokto-agent verify --task <fil> --worktree <dir>
nokto-agent audit verify
nokto-agent audit verify --task-id <id>
```

Kommandoene brukes slik:

| Kommando                      | Formål                                                                                                                                                                                                            |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `doctor`                      | Kontrollerer hvilke leverandører, binærfiler, sandbox-komponenter og om gitleaks er tilgjengelige, og viser telemetrieksporten                                                                                    |
| `doctor --base-branch <gren>` | Sjekker også grenbeskyttelsen til basegrenen; gir exit-kode 1 når kravene ikke er oppfylt                                                                                                                         |
| `plan`                        | Oppretter en implementeringsplan i sandboxen uten filendringer                                                                                                                                                    |
| `dry-run`                     | Planlegger, validerer og oppretter worktree uten implementering eller pull request. Status lagres i `<stateDir>/dry-run` og overskriver aldri status for en ekte kjøring                                          |
| `run`                         | Kjører hele leveranseflyten. `--allow-unprotected-base` hopper over kravet til basegrenen og auditeres                                                                                                            |
| `run-queue`                   | Kjører flere oppgaver etter hverandre med felles kostnadstak og én pull request per oppgave (se [Oppgavekø](#oppgavekø))                                                                                          |
| `status`                      | Viser alle lagrede oppgaver                                                                                                                                                                                       |
| `status --task-id <id>`       | Viser full historikk for én oppgave, med feiltype, `resumable` og modellbruk                                                                                                                                      |
| `resume`                      | Fortsetter en avbrutt oppgave, eller en feilet oppgave med feiltype som kan gjenopptas, fra lagret steg. Tar de samme flaggene som `run`                                                                          |
| `cancel`                      | Kansellerer en oppgave. Et steg som kjører, stopper innen omtrent ett sekund; en feilet oppgave som kunne vært gjenopptatt, blir endelig                                                                          |
| `publish`                     | Oppretter pull request for en fullført oppgave der PR-opprettelsen feilet (`pr_creation_skipped`), med samme vakter som `run`                                                                                     |
| `review`                      | Utfører en frittstående kodegjennomgang i sandboxen                                                                                                                                                               |
| `verify`                      | Utfører en frittstående verifisering i sandboxen                                                                                                                                                                  |
| `audit verify`                | Kontrollerer hashkjeden i alle auditfiler, i én oppgave (`--task-id <id>`) eller i én fil (`--file <sti>`). Skriver JSON per fil med `ok`, `head` og problemene som ble funnet; gir exit-kode 1 når en fil feiler |

`plan`, `dry-run`, `run`, `run-queue`, `resume`, `review` og `verify` tar `--unsafe-host`: agentene og verifiseringen kjører da på verten uten sandbox, og det auditeres som `sandbox_disabled`.

Kjør CLI direkte fra kildekoden under utvikling:

```bash
pnpm run cli -- <kommando>
```

## MCP-server

Følgende ni operasjoner eksponeres som MCP-verktøy over stdio:

```text
agent_doctor
agent_plan_task
agent_run_task
agent_run_queue
agent_review_task
agent_get_status
agent_resume_task
agent_cancel_task
agent_publish_task
```

`agent_run_task`, `agent_run_queue` og `agent_resume_task` tar `allowUnprotectedBase` og `unsafeHost`, `agent_run_queue` tar også `maxCostUsd` og `stopOnFailure`, `agent_plan_task` og `agent_review_task` tar `unsafeHost`, `agent_publish_task` tar `allowUnprotectedBase`, og `agent_doctor` tar `baseBranch`, med samme betydning som CLI-flaggene. `agent_doctor` returnerer `{ providers, sandbox, readiness, gitleaks, telemetry }`. Avbryter klienten `agent_run_queue`, fullføres oppgaven som kjører, og ingen flere startes. `doctor` viser under `readiness` om en kontrakt med standardverdier kan kjøre fra plan til pull request, hvem som implementerer og gjennomgår, og hva som mangler.

Start den bygde MCP-serveren med:

```bash
node dist/mcp/server.js
```

Start MCP-serveren direkte fra kildekoden under utvikling:

```bash
pnpm run mcp
```

## Oppgavekontrakt

Oppgaver defineres som YAML- eller JSON-filer og valideres mot et strengt Zod-skjema i `src/types.ts`.

Se `tasks/example.yaml` for et komplett eksempel.

| Felt                                   | Formål                                                                                          |
| -------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `scope.allowedPaths`                   | Glob-mønstre for filer og kataloger agentene har tillatelse til å endre                         |
| `scope.disallowedPaths`                | Glob-mønstre for filer og kataloger som alltid er blokkert                                      |
| `scope.allowProtectedPaths`            | Eksakte relative stier til beskyttede filer oppgaven kan endre (ingen glob)                     |
| `scope.immutablePaths`                 | Glob-mønstre for eksisterende filer som ikke kan endres, slettes eller få endret modus          |
| `acceptanceCriteria`                   | Krav implementeringsplanen, gjennomgangen og resultatet vurderes mot                            |
| `testRequirements.commands`            | Kommandoer som kjøres gjennom allowlisten under verifisering                                    |
| `constraints.maxRetries`               | Maksimalt antall korrigeringsforsøk                                                             |
| `constraints.timeoutMinutes`           | Frist for hver kjøring, fra start eller resume til pull request (standard 30)                   |
| `constraints.maxTotalMinutes`          | Samlet kjøretid for oppgaven på tvers av `run` og `resume` (1–1440); valgfritt                  |
| `constraints.maxCostUsd`               | Budsjett for oppgavens modellkostnad, oppgitt eller beregnet; valgfritt                         |
| `constraints.allowedImplementers`      | Implementeringsagenter i prioritert rekkefølge (standard `codex`, deretter `claude`)            |
| `constraints.reviewers`                | Gjennomgangsleverandører i prioritert rekkefølge (`claude`, `gemini`)                           |
| `constraints.secondaryReviewers`       | Leverandører for sekundær kontroll i prioritert rekkefølge (`codex`, `gemini`)                  |
| `constraints.requireIndependentReview` | Feil når ingen gjennomgang kommer fra en annen leverandør enn implementereren (standard `true`) |
| `git.baseBranch`                       | Branchen worktreet opprettes fra                                                                |
| `git.branchPrefix`                     | Prefiks for oppgavebrancher                                                                     |

Planer utenfor tillatt scope avvises. Samme path-policy håndheves mot implementererens faktiske diff etter hvert forsøk og rett før push; et brudd feiler oppgaven, og ingenting pushes.

Path-policyen har tre nivåer. Hardblokkerte stier (CI-konfigurasjon, agentinstruksjoner og agentkonfigurasjon, IDE- og dev-container-innstillinger, Git-hooks, pakkebehandlerkonfigurasjon, konfigurasjon for hemmelighetsskannere, nøkkel- og hemmelighetsfiler og Git-metadata) kan ikke åpnes av noe kontraktfelt. Beskyttede filer (pakkemanifester og låsefiler, bygg-, test- og lint-konfigurasjon, Dockerfiler og compose-filer) er blokkert med mindre den eksakte stien står i `scope.allowProtectedPaths`. Filer som matcher `scope.immutablePaths` og finnes på basebranchen, må være uendret i nettodiffen; nye filer er tillatt.

## Testing

Kjør kontrollene separat:

```bash
pnpm run lint
pnpm run format:check
pnpm run typecheck
pnpm run test
pnpm run build
```

Kjør hele kontrollkjeden samlet:

```bash
pnpm run lint && pnpm run format:check && pnpm run typecheck && pnpm run test && pnpm run build
```

Testsuiten har 717 tester i 52 filer: 687 består, og 30 hoppes over fordi de krever ekte leverandør-binærfiler, Docker, en ekte gitleaks-binær eller betalte kall. [TESTRAPPORT.md](TESTRAPPORT.md) dokumenterer testingen av v2.1.0: kommandoer, miljø, hva hver test beviser, og hva som ikke er testet.

Testene for worktree-isolasjon og verifisering bruker ekte Git-repositorier i midlertidige kataloger, ikke mocks.

CLI-en (`tests/cli.test.ts`) og MCP-serveren (`tests/mcp.test.ts`) testes ende til ende uten nett og nøkler: hver kommando og hvert verktøy kjører den ekte pipelinen mot et Git-repo med lokal bare-remote, falske `claude`- og `codex`-binærer (`tests/fixtures/fake-agent.mjs`) og en lokal falsk GitHub-API. MCP-testene bruker SDK-klienten, i samme prosess og over stdio. `tests/auditProbes.test.ts` kjører probene fra den tekniske revisjonen med de opprinnelige inndataene.

Linjedekningen i `src/` skal være minst 85 % (`vitest.config.ts`). CI kjører suiten med dekning og feiler under kravet:

```bash
pnpm run test:coverage
```

Provider-adapterne testes med mocket prosesskjøring, og Gemini-adapteren med mocket SDK. Den ordinære testsuiten utfører derfor ingen betalte API-kall. gitleaks-laget testes med en falsk binær; med `NOKTO_GITLEAKS_TEST_BIN` satt til en ekte gitleaks kjører de samme testene også mot den (CI-jobben `security` laster ned 8.28.0 og kontrollerer SHA-256).

En reell integrasjonstest mot `claude -p` med JSON-skjema finnes bak eksplisitt aktivering. Den koster penger og kjøres aldri i CI:

```bash
RUN_LIVE_PROVIDER_TESTS=1
```

CLI-kontrakttesten kjører orkestratorens eksakte argv mot installerte `claude`- og `codex`-binærfiler, med prompten på stdin. Den gjør ingen betalte kall: Claude pekes mot en lokal stub-server, og Codex stopper ved autentisering. Argumentfeil får testen til å feile. Stubben kontrollerer også at prompten kommer fra stdin, og at `--json-schema` havner uendret i API-forespørselen (claude 2.1.352 sender det som input-skjema for verktøyet `StructuredOutput`). Codex kjøres med `--output-schema` for plan- og gjennomgangsskjemaet.

```bash
NOKTO_CLI_CONTRACT=1 pnpm exec vitest run tests/contract
```

Testede versjoner er låst i `src/providers/cliVersions.ts` (claude 2.1.352, codex 0.179.0). `doctor` advarer når installert versjon avviker. `sandbox/Dockerfile` installerer de samme versjonene; `tests/sandbox/dockerfile.test.ts` kontrollerer det.

Akseptansetestene for sandboxen kjører mot ekte Docker: legitimasjon fra verten er usynlig, verter og porter som ikke står på listen avvises, en tillatt vert nås bare gjennom proxyen, `AWS_*`, `DATABASE_URL` og `*_API_KEY` finnes ikke, Git kan verken committe eller pushe, bare worktreet er skrivbart, et skrivebeskyttet kall (planlegging, gjennomgang) kan ikke skrive i worktreet eller repo-roten, input over 128 KiB når agenten på stdin, og kansellering fjerner containeren:

```bash
docker build -t nokto-agent-sandbox:latest sandbox/
NOKTO_SANDBOX_DOCKER=1 pnpm exec vitest run tests/sandbox
```

## Dokumentert bevis

Observert direkte ved å kjøre kommandoene mot dette repoet:

| Kontroll                                                                   | Resultat                                                 |
| -------------------------------------------------------------------------- | -------------------------------------------------------- |
| `pnpm run lint`                                                            | Ren (ESLint)                                             |
| `pnpm run format:check`                                                    | Ren (Prettier)                                           |
| `pnpm run typecheck`                                                       | Ren (`tsc --noEmit`)                                     |
| `pnpm run test`                                                            | 687 bestått, 30 hoppet over (52 testfiler)               |
| `pnpm run test:coverage`                                                   | 91,44 % linjedekning i `src/` (krav: 85 %)               |
| CLI-kontrakttest (claude 2.1.352, codex 0.179.0)                           | 11 bestått                                               |
| Sandbox-tester med Docker 29.10.2                                          | 53 bestått (7 filer, 14 mot ekte Docker)                 |
| gitleaks-tester mot gitleaks 8.28.0                                        | 21 bestått                                               |
| OTLP-eksport til OpenTelemetry Collector contrib 0.167.0 (manuelt, Docker) | Loggposter og spans mottatt under én trace-ID            |
| `pnpm run build`                                                           | Fullfører                                                |
| `pnpm audit --prod --audit-level=high`                                     | Ingen kjente sårbarheter (se [SECURITY.md](SECURITY.md)) |

CI (`.github/workflows/ci.yml`) kjører fire jobber på hver push til `main` og
hver pull request: `validate` (lint, formattering, typecheck, test med
dekningskravet, bygg),
`cli-contract` (installerer låste `claude`- og `codex`-versjoner og kjører
CLI-kontrakttesten), `sandbox` (bygger `sandbox/Dockerfile`, starter begge
CLI-ene under containerbegrensningene og kjører akseptansetestene for
sandboxen) og `security` (`pnpm audit --prod --audit-level=high`,
gitleaks-testene mot en låst gitleaks-versjon, deretter hemmelighetsskanning
med `gitleaks`).

`.github/workflows/e2e-smoke.yml` kjører hver mandag og ved behov: en oppgave
på én fil fra kontrakt til pull request i et testrepo, med de ekte CLI-ene i
sandboxen, kontrollert via GitHub-API-et og ryddet etterpå. Den gjør betalte
modellkall og kjører først når et testrepo og hemmelighetene er satt opp (se
[RUNBOOK.no.md](RUNBOOK.no.md#e2e-røyktest)). Den har ikke kjørt ennå.

## Kostnadskontroll

Hvert kall til `claude -p`, `codex exec` og Gemini-API-et er et reelt kall som kan medføre kostnader.

Følgende innstillinger begrenser ressursbruk:

- `constraints.maxCostUsd` er budsjettet for oppgaven. Før hvert modellkall sjekker orkestratoren rapportert kostnad så langt, og stopper oppgaven som `budget_exceeded` når budsjettet er brukt opp. Hvert Claude-kall får `--max-budget-usd` satt til det minste av `AGENT_CLAUDE_MAX_BUDGET_USD` og det som er igjen av budsjettet.
- `run-queue --max-cost-usd` er et felles tak for alle oppgavene i en kø. Det sjekkes på samme måte og gjelder i tillegg til `maxCostUsd`. Oppgaven som når taket, stopper som `run_budget_exceeded` og kan gjenopptas.
- `constraints.timeoutMinutes` er fristen for hver kjøring (start eller resume). Hvert leverandørkall og hver verifiseringskommando får høyst gjenstående tid, og kallet som kjører, stoppes når fristen passeres (`deadline_exceeded`, kan gjenopptas).
- `constraints.maxTotalMinutes` (valgfritt) er samlet kjøretid for oppgaven på tvers av `run` og `resume`. Tiden mellom kjøringene teller ikke. Når den er brukt opp, stoppes steget som kjører, og oppgaven er endelig (`budget_exceeded`). Er endringen allerede verifisert, avsluttes oppgaven som `completed`, og `publish` åpner pull requesten.
- `constraints.maxRetries` begrenser antall implementeringsforsøk, og `AGENT_STEP_RETRIES` antall nye forsøk på hvert modellsteg.
- `AGENT_CLAUDE_TIMEOUT_SEC` (standard 900), `AGENT_CODEX_TIMEOUT_SEC` (standard 1800) og `AGENT_GEMINI_TIMEOUT_SEC` (standard 600) begrenser hvert leverandørkall.

Bruken lagres i oppgavestatus (`usage`: kostnad, kall, kall uten fullstendig pris, input- og output-tokens; `activeMs`: kjøretid) og i auditloggen (`provider_call`). Claude oppgir kostnaden selv (`total_cost_usd`). Codex og Gemini oppgir tokens, men ikke kostnad:

- Sett prisen for modellen du bruker, i USD per million tokens, så beregnes kostnaden og regnes med i `maxCostUsd`: `AGENT_CODEX_PRICE_USD_PER_MTOK` og `AGENT_GEMINI_PRICE_USD_PER_MTOK`, på formen `input=<USD>,output=<USD>[,cached=<USD>]`. Uten `cached` koster cachede input-tokens det samme som andre. Orkestratoren har ingen innebygde priser. Resultatet er et anslag (`costEstimated: true` i `provider_call`): én flat pris, uten trinn eller rabatter. Ingen av de to kan stoppe et kall ved en kostnadsgrense, så ett kall kan gå over budsjettet; det neste startes ikke.
- Uten pris telles kallene i `unpricedCalls` og dekkes ikke av `maxCostUsd`.

Et kall som stoppes av timeout, frist eller kansellering, telles og auditeres (`timedOut` eller `aborted`) med kostnaden det rakk å rapportere. Rapporterte det ingen, telles det i `unpricedCalls`. For Claude viser `maxBudgetUsd` i `provider_call` grensen kallet fikk. Når `unpricedCalls` er over 0, kan oppgaven ha kostet mer enn `costUsd` viser, og budsjettet kan overskrides av de kallene.

## Drift

Se [RUNBOOK.no.md](RUNBOOK.no.md) for:

- helsesjekk
- vanlige feil
- feilsøking
- kansellering
- opprydding
- auditkjeden og karantenebundler
- feil ved telemetrieksport
- hendelseshåndtering
- utgivelser

Endringer per versjon, med oppgraderingssteg, står i [CHANGELOG.md](CHANGELOG.md) (engelsk).

## Trenger bedriften din dette?

Jeg bygger AI-systemer, integrasjoner og skreddersydd programvare for bedrifter. [Edin Nokto](https://github.com/noktohq), Founder | Systems Architect & AI Engineer.

**[Fortell meg hva du vil automatisere →](https://nokto.no/kontakt/?fra=github-agent-orchestrator#kontaktForm)** Svar innen én virkedag. Fast pris før oppstart.

## Lisens

MIT © 2026 Nokto — [nokto.no](https://nokto.no)
