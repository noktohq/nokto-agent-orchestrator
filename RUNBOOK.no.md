[🇬🇧 English](./RUNBOOK.md)

# RUNBOOK — nokto-agent-orchestrator

## Helsesjekk

```bash
nokto-agent doctor
nokto-agent doctor --base-branch main
```

`doctor` rapporterer faktisk (ikke antatt) tilgjengelighet av `claude`, `codex` og GitHub-tilgang (`gh` CLI eller `GITHUB_TOKEN`). For `claude` og `codex` viser den også om installert versjon er kontrakttestet. Kjør denne først ved enhver uventet feil — de fleste driftsproblemer er en manglende eller feilkonfigurert leverandør, ikke en bug i orkestratoren.

GitHub rapporteres som tilgjengelig når bare `gh` CLI er installert, men opprettelse av pull request og sjekken av basegrenen krever `GITHUB_TOKEN`. `--base-branch` sjekker grenbeskyttelsen og gir exit-kode 1 når kravene ikke er oppfylt.

```bash
nokto-agent status                 # alle lagrede oppgaver og deres fase
nokto-agent status --task-id <id>  # full historikk: hvert forsøk, gjennomgang, feilårsak
```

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

## Vanlige feil

| Symptom                                                                                      | Sannsynlig årsak                                                                                                                                                         | Tiltak                                                                                                                                                                                                                  |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `doctor` viser `claude`/`codex` som `available: false`                                       | CLI ikke installert, eller ikke i `PATH`                                                                                                                                 | Installer CLI-en, eller sett `AGENT_CLAUDE_BIN`/`AGENT_CODEX_BIN` til full sti                                                                                                                                          |
| `doctor` advarer om at versjonen ikke er kontrakttestet                                      | Installert CLI avviker fra `src/providers/cliVersions.ts`                                                                                                                | Kjør `NOKTO_CLI_CONTRACT=1 pnpm exec vitest run tests/contract`. Består den, oppdater den låste versjonen                                                                                                               |
| `Basegrenen "<b>" er ikke tilstrekkelig beskyttet`                                           | Ingen ruleset eller grenbeskyttelse, `GITHUB_TOKEN` mangler, eller beskyttelsen kan ikke leses                                                                           | Se [Grenbeskyttelse for basegrenen](#grenbeskyttelse-for-basegrenen)                                                                                                                                                    |
| `Oppgave "<id>" kjøres allerede`                                                             | En annen prosess holder låsen for oppgaven (`<stateDir>/<id>.lock`)                                                                                                      | Vent til den er ferdig. En lås etter en død prosess på samme vert tas over automatisk. Fjern filen bare når prosessen er borte                                                                                          |
| `Oppgave "<id>" har allerede lagret status`                                                  | `run` ble startet for en id som allerede har status                                                                                                                      | Bruk `resume --task-id <id>`, eller gi kontrakten en ny id                                                                                                                                                              |
| `Statusfilen for "<id>" ...` (korrupt status)                                                | Statusfilen er ikke gyldig JSON, har feil form eller tilhører en annen id                                                                                                | Undersøk `<stateDir>/<id>.json`. Orkestratoren reparerer den ikke                                                                                                                                                       |
| `NoImplementerAvailableError`                                                                | Ingen leverandør i kontraktens `allowedImplementers` er tilgjengelig                                                                                                     | Kjør `doctor`, installer manglende CLI, eller juster `allowedImplementers`                                                                                                                                              |
| `phase: "failed"` rett etter planlegging                                                     | Plan avvist av statisk sjekk eller LLM-validering                                                                                                                        | Se `attempts[0].planValidation.reasons` i `status`-output                                                                                                                                                               |
| `phase: "completed"` men `prUrl: null`                                                       | Opprettelse av PR ble hoppet over; årsaken står i hendelsen `pr_creation_skipped` i `audit/<id>.jsonl`                                                                   | `resume` prøver ikke på nytt, fordi `completed` er en terminal fase. Push `agent/<id>-<forsøk>` og opprett PR-en manuelt, eller kjør kontrakten på nytt med ny id. Hemmelighetsfunn ender aldri her; de feiler oppgaven |
| `Mulig hemmelighet funnet <steg> ...` (auditlogg: `secret_detected`)                         | En commit-patch, commit-melding, forfatterlinje eller teksten i pull requesten traff et hemmelighetsmønster. Steg: før gjennomgang, før push eller før opprettelse av PR | `phase: "failed"`, ingenting pushet, ingen PR. Agentbranchen beholdes lokalt i karantene (`quarantinedBranch` i hendelsen). Se [Hemmelighet i karantene](#hemmelighet-i-karantene) — overstyr aldri skanningen          |
| `Filsti "<p>" er alltid blokkert (...)` (auditlogg: `scope_violation`, regel `hard_blocked`) | Agenten endret CI-, agent-, IDE-, hook-, pakkebehandler- eller skannerkonfigurasjon, en nøkkel- eller hemmelighetsfil eller Git-metadata                                 | Ingen kontraktfelt åpner disse stiene. Gjør endringen manuelt i en vanlig pull request                                                                                                                                  |
| `Filsti "<p>" er beskyttet (...)` (regel `protected`)                                        | Agenten endret et manifest, en låsefil eller bygg-, test-, lint- eller containerkonfigurasjon som ikke står i `scope.allowProtectedPaths`                                | Er endringen tilsiktet, legg den eksakte stien i `scope.allowProtectedPaths` og kjør kontrakten med ny id. Ellers snevr inn oppgaven                                                                                    |
| `Filsti "<p>" er uforanderlig i kontrakten (...)` (regel `immutable`)                        | Nettodiffen endrer, sletter eller endrer modus på en fil som matcher `scope.immutablePaths` og finnes på basebranchen                                                    | Fjern stien fra `immutablePaths` bare hvis endringen er tilsiktet; ellers snevr inn oppgaven                                                                                                                            |
| `Ingen uavhengig gjennomgang: ...` (auditlogg: `independent_review_missing`)                 | Bare implementererens egen leverandør gjennomgikk endringen, for eksempel implementerte og gjennomgikk Claude, og verken Codex eller Gemini var tilgjengelig             | Kjør `doctor`. Installer `codex`-CLI-en eller sett `GEMINI_API_KEY`, og kjør med ny id. `constraints.requireIndependentReview: false` lar oppgaven fortsette og registreres som `independent_review_waived`             |
| Gjennomgang avvist: `Diffen er for stor til å gjennomgås i sin helhet`                       | Diffen er over 100 000 tegn. Den kuttes aldri                                                                                                                            | Del oppgaven eller snevr inn `allowedPaths`                                                                                                                                                                             |
| Gjennomgang avvist: `Gjennomgangsresultatet har feil form` eller `Fant ingen gyldig JSON`    | Gjennomgangens output samsvarte ikke med gjennomgangsskjemaet                                                                                                            | Teller som avvist gjennomgang og bruker opp forsøk innenfor `maxRetries`. Gjentar det seg, kjør CLI-kontrakttesten mot installert versjon                                                                               |
| `CommandNotAllowedError` i verifiseringssteget                                               | En kommando i `testRequirements.commands` bruker en ikke-allowlistet binær eller en destruktiv git-operasjon                                                             | Bruk kun binærer fra `ALLOWED_BINARIES` i `src/security/allowlist.ts`                                                                                                                                                   |
| `WorktreeError: ... finnes allerede`                                                         | En tidligere kjøring krasjet midt i et forsøk og etterlot et worktree                                                                                                    | `git worktree list`, `git worktree remove --force <sti>`, `git worktree prune`                                                                                                                                          |
| Oppgave sitter fast i `retry_pending`                                                        | Ingen prosess har kalt `resume` etter den avbrutte kjøringen                                                                                                             | `nokto-agent resume --task-id <id>`                                                                                                                                                                                     |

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

## Gjenopptak

`resume` gjenbruker den godkjente planen og starter neste implementeringsforsøk. Den fortsetter ikke fra steget der kjøringen stoppet:

- Det avbrutte forsøket regnes som brukt. Med `maxRetries: 0` feiler en gjenopptatt oppgave med en gang.
- Worktreet fra det avbrutte forsøket fjernes ikke. Fjern det med `git worktree remove --force <sti>`.
- En oppgave i `completed`, `failed`, `cancelled` eller `pr_created` returneres uendret.
- `resume` tar låsen for oppgaven og sjekker basegrenen, som `run`. Dry-run kan ikke gjenopptas.

## Dry-run

`dry-run` lagrer status i `<stateDir>/dry-run/` og auditlogg i `<auditDir>/dry-run/`. Den overskriver aldri status for en ekte kjøring med samme id, og den sjekker ikke basegrenen. Den holder samme lås som en ekte kjøring, så en dry-run og en ekte kjøring av samme id aldri overlapper.

## Kansellering

```bash
nokto-agent cancel --task-id <id>
```

Setter `cancelled: true` på lagret tilstand. En pågående kjøring sjekker flagget mellom hvert steg (før hvert forsøk, før gjennomgang, før sekundær kontroll, før verifisering) og stopper med `phase: "cancelled"`. Et steg som allerede kjører (et kall til implementerer eller gjennomgang), avbrytes ikke; kanselleringen virker når det returnerer. CLI-en er ikke en daemon — kansellering når kun en kjøring som aktivt poller samme `AGENT_ORCH_STATE_DIR` fra en annen prosess.

## Opprydding

Kjøretidsdata ligger utenfor git (`.gitignore`):

```bash
rm -rf .state      # lagret oppgavetilstand, låser og .state/dry-run
rm -rf audit       # JSONL-auditlogger, inkludert audit/dry-run
rm -rf .worktrees  # git worktrees — foretrekk "git worktree remove" fremfor rm der mulig
```

Bruk `git worktree remove --force <sti>` fra repo-roten fremfor rå `rm -rf` på en worktree-mappe — det holder gits interne worktree-register konsistent. Ikke slett `.state` mens en kjøring pågår: der ligger låsene.

## Kostnad

Hvert `claude -p`-kall (planlegging, validering, gjennomgang) og hvert `codex exec`-kall (implementering, sekundær kontroll) er et reelt, betalt API-kall. `AGENT_CLAUDE_MAX_BUDGET_USD` begrenser hvert Claude-kall; totalkostnaden for en oppgave begrenses ikke. `constraints.maxRetries` begrenser antall implementeringsforsøk. Hvert leverandørkall har egen timeout (`AGENT_CLAUDE_TIMEOUT_SEC`, `AGENT_CODEX_TIMEOUT_SEC`, `AGENT_GEMINI_TIMEOUT_SEC`); ved timeout drepes hele prosessgruppen. `constraints.timeoutMinutes` brukes kun som timeout per verifiseringskommando; total kjøretid for en oppgave håndheves ikke. Kostnad per kall lagres ennå ikke i status eller auditlogg.

## Incident-håndtering

1. **Kjøring stopper uventet** — sjekk `status --task-id <id>` for siste `failureReason`, og `audit/<id>.jsonl` for full tidsstemplet hendelseshistorikk (hemmeligheter redigert).
2. **Mistanke om endring utenfor scope** — ved scope-brudd slettes både worktreet og den lokale agentbranchen, og ingenting pushes. Hendelsene `scope_violation` i `audit/<id>.jsonl` viser stiene og reglene som ble brutt. Commitene ligger igjen som uoppnåelige objekter til `git gc` rydder dem; `git fsck --unreachable --no-reflogs` finner dem som regel.
3. **En PR ble åpnet med uønsket innhold** — lukk den på GitHub. Orkestratoren pusher aldri til `main` og merger aldri, så dette er alltid reversibelt uten å røre hovedbranchen.
4. **En kjøring brukte `--allow-unprotected-base`** — hendelsen `base_protection_overridden` viser at kjøringen gikk uten beskyttelse og hva som manglet. Aktiver rulesetet før neste kjøring.
5. **Rulle tilbake selve orkestratoren** — den skriver aldri utenfor sine egne worktrees, status- og auditkataloger under kjøring; `git revert` av commiten som introduserte den er trygt.
