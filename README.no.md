[🇬🇧 English](./README.md)

# nokto-agent-orchestrator

Orkestrerer Claude Code og OpenAI Codex i en kontrollert leveranseflyt for kodeendringer via pull request.

Hver oppgave planlegges, valideres, implementeres i en isolert Git-worktree, gjennomgås uavhengig og verifiseres mot oppgavens egne testkommandoer. Endringer merges aldri automatisk.

Løsningen er bygget og brukt i produksjon av [Nokto](https://nokto.no). Manglende leverandører rapporteres som utilgjengelige, feilende tester stopper kjøringen når `testRequirements.mustPass` er `true` (standard), og modelloutput som ikke kan parses, behandles som feil.

## Arbeidsflyt

1. **Planlegging**
   Claude utarbeider en implementeringsplan med kun lesetilgang og uten å endre filer.

2. **Validering**
   Planen kontrolleres med statiske sjekker for tillatte filstier, hardblokkerte områder, beskyttede filer og hemmeligheter. Den kan i tillegg vurderes av en språkmodell mot egendefinerte kvalitetsprofiler via `AGENT_PROFILE_FILES`.

3. **Isolering**
   Det opprettes en separat Git-worktree fra en ny branch med navneformatet `agent/<id>-<forsøk>`. Agentene arbeider aldri direkte i hovedarbeidskopien.

4. **Implementering**
   Codex er primær implementerer. Claude brukes når Codex-CLI-en ikke er installert; et Codex-kall som feiler, prøves ikke på nytt med Claude. Tillatte implementeringsagenter styres av `allowedImplementers` i oppgavekontrakten.
   Implementereren kjører i Docker-sandboxen (se [Sikkerhet](#sikkerhet)): bare worktreet er skrivbart, HOME er tom, Git-metadata er skrivebeskyttet uten remotes eller legitimasjon, og all nettverkstrafikk går gjennom en egress-proxy med allowlist for verter. Agenten committer ikke. Orkestratoren kontrollerer at Git-konfigurasjonen er uendret og committer deretter alle endringer i worktreet med fast identitet (`AGENT_COMMIT_NAME`/`AGENT_COMMIT_EMAIL`, standard `nokto-agent`). `--unsafe-host` kjører implementereren på verten uten isolasjon og auditeres.

5. **Kodegjennomgang**
   Diffen gjennomgås av første tilgjengelige leverandør i oppgavens `reviewers`-liste – Claude som standard, med Gemini (via Google GenAI SDK) som reserve når Claude-CLI-en ikke er tilgjengelig. Gjennomgangen får nøyaktig base-til-head-diffen som besto scope-vakten og hemmelighetsskanningen, ikke implementererens egen oppsummering. Gjennomgangen feiler lukket: output som ikke kan parses eller har feil form, ukjent alvorlighetsgrad, et `blocker`- eller `major`-funn eller en mislykket lesing av diffen avviser endringen. En tom diff eller en diff over 100 000 tegn avvises, den kuttes aldri.

6. **Sekundær kontroll**
   En ekstra kontroll kjøres når Claude har implementert endringen, eller når den primære gjennomgangen har avdekket vesentlige funn. Leverandøren er første tilgjengelige i `secondaryReviewers` – Codex i en skrivebeskyttet sandbox som standard, med Gemini som reserve når Codex-CLI-en ikke er installert. Minst én gjennomgang må komme fra en annen leverandør enn implementereren. Gjør ingen det, feiler oppgaven før verifisering, og ingenting pushes (`constraints.requireIndependentReview`, standard `true`). Settes den til `false`, fortsetter oppgaven, og `independent_review_waived` registreres i auditloggen.

7. **Verifisering**
   Kommandoene i `testRequirements.commands` kjøres i worktreet gjennom en eksplisitt kommando-allowlist, i samme sandbox som implementereren. Med `--unsafe-host` kjører de på verten med allowlistet miljø og tom HOME.

8. **Korrigering**
   Verifiseringsfeil og gjennomgangsfunn sendes tilbake til implementereren som konkrete korrigeringspunkter.

9. **Ny gjennomgang og verifisering**
   Steg 4–7 gjentas etter korrigering. Antall nye forsøk begrenses av `maxRetries`.

10. **Pull request**
    Hver commit (patch, melding og forfatter) hemmelighetsskannes på nytt, og det samme gjør tittel, tekst og etiketter for pull requesten. Først da pushes grenen og åpnes som pull request med en full rapport som inkluderer implementeringsplan, gjennomgangsfunn og verifiseringsresultater. Endringen må merges av et menneske.

Tilstanden lagres atomisk etter hvert steg og valideres mot et skjema når den lastes. `resume` gjenbruker en godkjent plan og starter et nytt implementeringsforsøk. Den fortsetter ikke fra nøyaktig steget der kjøringen stoppet, og worktreet fra det avbrutte forsøket fjernes ikke automatisk (se [RUNBOOK.no.md](RUNBOOK.no.md)).

Hver oppgave-id har en eksklusiv lås mens den kjører, så CLI og MCP-serveren aldri kjører samme oppgave samtidig. En ny `run` for en id som allerede har lagret status, avvises; bruk `resume`.

Før en ekte kjøring må basegrenen kreve pull request med minst én godkjenning og blokkere force-push. Sjekken leser GitHub-rulesets og klassisk grenbeskyttelse, og feiler lukket når beskyttelsen ikke kan leses.

Alle hendelser lagres i en append-only JSONL-auditlogg. Hemmeligheter redigeres før de skrives til loggen.

## Sikkerhet

Se [SECURITY.md](SECURITY.md) (engelsk) for rapporteringskanal og kjente
begrensninger, og for hvordan scope- og push-vakten virker.

| Kontroll                                      | Beskyttelse                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Argv-basert prosesskjøring uten `shell: true` | Hindrer kommandoinjeksjon strukturelt, uten å være avhengig av tekstsanitering                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Binær-allowlist                               | Begrenser binærfilene orkestratoren selv kjører (verifiseringskommandoer og Git). Den begrenser ikke agentene, som kjører med egne verktøytillatelser. Innebygd kode blokkeres (`node -e`/`-p`, `python3 -c`, skript fra stdin, `npx` uten `--no`, `pnpm dlx`). Skript i worktreet kjører fortsatt: isolasjonen kommer fra sandboxen                                                                                                                                                                                                                                                                                                                                                                                     |
| Git-subkommandoregler                         | Blokkerer destruktive eller risikable Git-operasjoner. I repo-roten kjører bare lesende subkommandoer; orkestratorens egne `worktree`-, `branch`- og `fetch`-kall er eksplisitt merket                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Force-push-blokkering                         | Nekter `--force` og `--force-with-lease`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Beskyttelse av hovedbranch                    | Push går bare til eksplisitte grener under agentprefikset; `main`, `master`, `baseBranch` og `origin/HEAD` er blokkert                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Preflight for basegren                        | `run` og `resume` stopper med mindre basegrenen krever pull request med minst én godkjenning og blokkerer force-push. Manglende token eller uleselig beskyttelse feiler lukket. `--allow-unprotected-base` overstyrer og logges i auditloggen                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Scope-vakt på faktisk diff                    | Endrede, slettede, flyttede og usporede filer, og hver commit for seg, sjekkes før gjennomgang og før push mot hardblokken, `allowedPaths`/`disallowedPaths`, beskyttede filer og `immutablePaths`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Worktree-krav                                 | Nekter muterende Git-operasjoner utenfor en isolert worktree                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Sandbox (Docker)                              | Implementerer og verifisering kjører i én container per kall: skrivebeskyttet rotfilsystem, tom tmpfs-HOME, `--cap-drop ALL`, `no-new-privileges`, PID-grense og brukerens uid:gid. Bare worktreet er skrivbart; Git-metadata er skrivebeskyttet med sanert konfigurasjon (ingen remotes, legitimasjon, filtre eller includes). Containeren står på et internt nett der eneste utgang er en egress-proxy som slipper gjennom eksakte verter: `api.anthropic.com`, `api.openai.com`, `registry.npmjs.org` og `AGENT_SANDBOX_ALLOW_HOSTS`. Agenten får bare leverandørnøklene; verifisering får ingen. Mangler Docker eller image, feiler kjøringen lukket. `--unsafe-host` overstyrer og auditeres som `sandbox_disabled` |
| Orkestrator-commit                            | Agenten committer ikke. Orkestratoren committer worktreet med hooks av, uten signering, uten global konfigurasjon og med fast identitet, etter å ha kontrollert at Git-konfigurasjonen er uendret. Scope-vakt, hemmelighetsskanning, gjennomgang og push ser samme commit                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Hemmelighetsskanning                          | Skanner planen, hver commit før gjennomgang og igjen før push (patch, melding, forfatter), og teksten i pull requesten. Et treff feiler oppgaven og beholder grenen lokalt i karantene. Oppdager de 11 formatene i `tests/security/secretScan.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Redigering av auditlogger                     | Fjerner hemmeligheter før hendelser lagres                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Codex-sandbox-hardblokkering                  | Avviser Codex-konfigurasjonen `danger-full-access` ved innlasting, uavhengig av miljøvariabler                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Reell miljøkontroll                           | `doctor` kontrollerer de faktiske binærfilene og antar aldri at en leverandør eller avhengighet er tilgjengelig. Den viser også om installerte `claude`- og `codex`-versjoner er kontrakttestet, og om Docker, sandbox-imaget og CLI-ene i det er tilgjengelige                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Prosesskontroll                               | Claude, Codex og verifiseringskommandoer kjører i egen prosessgruppe. Ved timeout får gruppen SIGTERM og deretter SIGKILL etter 5 sekunder, så underprosesser overlever ikke. I sandboxen fjernes containeren etter hvert kall, også ved timeout                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Integritet i oppgavestatus                    | Oppgave-id valideres før den blir en filsti, lagret status valideres mot skjema, én lås per oppgave, og dry-run skriver til et eget navnerom                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

Kjente hull er skrevet som tester som forventes å feile (`it.fails`) i `tests/security/knownGaps.test.ts` og `tests/orchestrator/knownGaps.test.ts`. Hver test oppgir funnet og veikartpunktet som lukker det. Når et hull lukkes, begynner testen å feile og må flyttes til en vanlig test.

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
- [`claude` CLI](https://docs.claude.com/claude-code), installert og innlogget på verten for planlegging og kodegjennomgang
- [`codex` CLI](https://developers.openai.com/codex), installert på verten for sekundær kontroll
- Docker, med daemonen på samme vert som orkestratoren, og sandbox-imaget med `claude` og `codex` for implementering og verifisering:
  ```bash
  docker build -t nokto-agent-sandbox:latest sandbox/
  ```
  I sandboxen autentiserer CLI-ene seg bare via miljøvariabler: `ANTHROPIC_API_KEY` eller `CLAUDE_CODE_OAUTH_TOKEN` (fra `claude setup-token`) for Claude, `CODEX_API_KEY` eller `OPENAI_API_KEY` for Codex. `~/.claude` og `~/.codex` på verten monteres ikke. Uten Docker krever `run`, `resume` og `verify` `--unsafe-host`
- `GITHUB_TOKEN` for `run` og `resume`: brukes til å verifisere grenbeskyttelsen til basegrenen (lesetilgang til repoet; klassisk grenbeskyttelse krever i tillegg Administration: read) og til å opprette pull requests. Uten token stopper `run` med mindre `--allow-unprotected-base` er gitt

Codex er valgfritt. Claude kan brukes som eneste implementerer ved å angi:

```yaml
allowedImplementers:
  - claude
```

Sandbox-innstillinger:

| Variabel                                   | Formål                                                                                       |
| ------------------------------------------ | -------------------------------------------------------------------------------------------- |
| `AGENT_SANDBOX_IMAGE`                      | Image for implementerer, verifisering og egress-proxy, standard `nokto-agent-sandbox:latest` |
| `AGENT_SANDBOX_ALLOW_HOSTS`                | Ekstra eksakte verter, kommaseparert (`vert` = port 443, eller `vert:port`); ingen jokertegn |
| `AGENT_SANDBOX_EGRESS_UPSTREAM`            | Bedriftsproxy som egress-proxyen kjeder til (`http://vert:port`)                             |
| `AGENT_SANDBOX_DOCKER_BIN`                 | Docker-CLI, standard `docker`                                                                |
| `AGENT_SANDBOX_USER`                       | `uid:gid` i containeren, standard orkestratorens egen (`0:0` med rootless Docker)            |
| `AGENT_SANDBOX_PIDS_LIMIT`                 | PID-grense per container, standard 1024                                                      |
| `AGENT_COMMIT_NAME` / `AGENT_COMMIT_EMAIL` | Identitet for orkestratorens commit, standard `nokto-agent` / `nokto-agent@noreply.invalid`  |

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

`.env.example` inneholder trygge standardverdier.

### Installasjon fra GitHub med npm

```bash
npm install github:noktohq/nokto-agent-orchestrator
```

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
nokto-agent dry-run --task tasks/example.yaml
nokto-agent run --task tasks/example.yaml
nokto-agent run --task tasks/example.yaml --allow-unprotected-base
nokto-agent run --task tasks/example.yaml --unsafe-host
nokto-agent status
nokto-agent status --task-id <id>
nokto-agent resume --task-id <id>
nokto-agent cancel --task-id <id>
nokto-agent review --task <fil> --worktree <dir>
nokto-agent verify --task <fil> --worktree <dir>
```

Kommandoene brukes slik:

| Kommando                      | Formål                                                                                                                                                                                           |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `doctor`                      | Kontrollerer hvilke leverandører, binærfiler og sandbox-komponenter som er tilgjengelige                                                                                                         |
| `doctor --base-branch <gren>` | Sjekker også grenbeskyttelsen til basegrenen; gir exit-kode 1 når kravene ikke er oppfylt                                                                                                        |
| `plan`                        | Oppretter en implementeringsplan uten filendringer                                                                                                                                               |
| `dry-run`                     | Planlegger, validerer og oppretter worktree uten implementering eller pull request. Status lagres i `<stateDir>/dry-run` og overskriver aldri status for en ekte kjøring                         |
| `run`                         | Kjører hele leveranseflyten. `--allow-unprotected-base` hopper over kravet til basegrenen og auditeres. `--unsafe-host` kjører implementerer og verifisering på verten uten sandbox og auditeres |
| `status`                      | Viser alle lagrede oppgaver                                                                                                                                                                      |
| `status --task-id <id>`       | Viser full historikk for én oppgave                                                                                                                                                              |
| `resume`                      | Gjenopptar en avbrutt oppgave. Tar de samme flaggene som `run`                                                                                                                                   |
| `cancel`                      | Kansellerer en pågående oppgave                                                                                                                                                                  |
| `review`                      | Utfører en frittstående kodegjennomgang                                                                                                                                                          |
| `verify`                      | Utfører en frittstående verifisering i sandboxen (`--unsafe-host`: på verten)                                                                                                                    |

Kjør CLI direkte fra kildekoden under utvikling:

```bash
pnpm run cli -- <kommando>
```

## MCP-server

Følgende sju operasjoner eksponeres som MCP-verktøy over stdio:

```text
agent_doctor
agent_plan_task
agent_run_task
agent_review_task
agent_get_status
agent_resume_task
agent_cancel_task
```

`agent_run_task` og `agent_resume_task` tar `allowUnprotectedBase` og `unsafeHost`, og `agent_doctor` tar `baseBranch`, med samme betydning som CLI-flaggene. `agent_doctor` returnerer `{ providers, sandbox }`.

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
| `constraints.timeoutMinutes`           | Brukes i dag kun som timeout per verifiseringskommando (minst 60 s)                             |
| `constraints.allowedImplementers`      | Implementeringsagenter som kan brukes                                                           |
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

Testsuiten har 400 tester i 34 filer: 378 består, 5 er forventede feil som dokumenterer kjente hull (`it.fails`), og 17 hoppes over fordi de krever ekte leverandør-binærfiler, betalte kall eller Docker.

Testene for worktree-isolasjon og verifisering bruker ekte Git-repositorier i midlertidige kataloger, ikke mocks.

Provider-adapterne testes med mocket prosesskjøring. Den ordinære testsuiten utfører derfor ingen betalte API-kall.

En reell integrasjonstest mot `claude -p` finnes bak eksplisitt aktivering:

```bash
RUN_LIVE_PROVIDER_TESTS=1
```

CLI-kontrakttesten kjører orkestratorens eksakte argv mot installerte `claude`- og `codex`-binærfiler. Den gjør ingen betalte kall: Claude pekes mot en lokal stub-server, og Codex stopper ved autentisering. Argumentfeil får testen til å feile.

```bash
NOKTO_CLI_CONTRACT=1 pnpm exec vitest run tests/contract
```

Testede versjoner er låst i `src/providers/cliVersions.ts` (claude 2.1.352, codex 0.179.0). `doctor` advarer når installert versjon avviker. `sandbox/Dockerfile` installerer de samme versjonene; `tests/sandbox/dockerfile.test.ts` kontrollerer det.

Akseptansetestene for sandboxen kjører mot ekte Docker: legitimasjon fra verten er usynlig, verter og porter som ikke står på listen avvises, en tillatt vert nås bare gjennom proxyen, `AWS_*`, `DATABASE_URL` og `*_API_KEY` finnes ikke, Git kan verken committe eller pushe, og bare worktreet er skrivbart:

```bash
docker build -t nokto-agent-sandbox:latest sandbox/
NOKTO_SANDBOX_DOCKER=1 pnpm exec vitest run tests/sandbox
```

## Dokumentert bevis

Observert direkte ved å kjøre kommandoene mot dette repoet:

| Kontroll                                         | Resultat                                                      |
| ------------------------------------------------ | ------------------------------------------------------------- |
| `pnpm run lint`                                  | Ren (ESLint)                                                  |
| `pnpm run format:check`                          | Ren (Prettier)                                                |
| `pnpm run typecheck`                             | Ren (`tsc --noEmit`)                                          |
| `pnpm run test`                                  | 378 bestått, 5 forventede feil, 17 hoppet over (34 testfiler) |
| CLI-kontrakttest (claude 2.1.352, codex 0.179.0) | 8 bestått                                                     |
| Sandbox-akseptanse (Docker 29.9.3)               | 8 bestått                                                     |
| `pnpm run build`                                 | Fullfører                                                     |
| `pnpm audit --prod --audit-level=high`           | Ingen kjente sårbarheter (se [SECURITY.md](SECURITY.md))      |

CI (`.github/workflows/ci.yml`) kjører fire jobber på hver push til `main` og
hver pull request: `validate` (lint, formattering, typecheck, test, bygg),
`cli-contract` (installerer låste `claude`- og `codex`-versjoner og kjører
CLI-kontrakttesten), `sandbox` (bygger `sandbox/Dockerfile`, starter begge
CLI-ene under containerbegrensningene og kjører akseptansetestene for
sandboxen) og `security` (`pnpm audit --prod --audit-level=high`, deretter
hemmelighetsskanning med `gitleaks`).

## Kostnadskontroll

Hvert kall til `claude -p` og `codex exec` er et reelt kall som kan medføre kostnader.

Følgende innstillinger begrenser ressursbruk:

- `AGENT_CLAUDE_MAX_BUDGET_USD` sendes til `claude --max-budget-usd` og begrenser hvert Claude-kall. Totalkostnaden for en oppgave begrenses ikke.
- `constraints.maxRetries` begrenser antall implementeringsforsøk.
- `AGENT_CLAUDE_TIMEOUT_SEC` (standard 900), `AGENT_CODEX_TIMEOUT_SEC` (standard 1800) og `AGENT_GEMINI_TIMEOUT_SEC` (standard 600) begrenser hvert leverandørkall.
- `constraints.timeoutMinutes` brukes i dag kun som timeout per verifiseringskommando (minst 60 sekunder). Total kjøretid for en oppgave håndheves ikke.

Claude CLI rapporterer `total_cost_usd`. Orkestratoren leser verdien, men lagrer den ennå ikke i oppgavestatus eller auditlogg. Kostnad for Codex og Gemini måles ikke.

## Drift

Se [RUNBOOK.no.md](RUNBOOK.no.md) for:

- helsesjekk
- vanlige feil
- feilsøking
- kansellering
- opprydding
- hendelseshåndtering

## Lisens

MIT © 2026 Nokto — [nokto.no](https://nokto.no)
