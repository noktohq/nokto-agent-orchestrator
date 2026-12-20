#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { Command } from 'commander';
import { loadConfig, ConfigError } from './config.js';
import { auditFiles, verifyAuditFile } from './audit.js';
import { existsSync } from 'node:fs';
import { assertValidTaskId } from './orchestrator/taskStore.js';
import { runDoctor } from './providers/detect.js';
import { planTask } from './orchestrator/planner.js';
import { validatePlan } from './orchestrator/validator.js';
import { reviewCode } from './orchestrator/reviewer.js';
import { runVerify } from './orchestrator/verifier.js';
import {
  runTask,
  resumeTask,
  cancelTask,
  publishTask,
  isResumable,
} from './orchestrator/pipeline.js';
import { ProviderCallError, ProviderUnavailableError } from './providers/provider.js';
import type { CallContext } from './orchestrator/modelCall.js';
import type { OrchestratorConfig } from './config.js';
import { TaskStore, TaskStoreError } from './orchestrator/taskStore.js';
import { BaseBranchProtectionError, checkBaseBranchProtection } from './security/baseProtection.js';
import { loadTaskContract } from './orchestrator/contractIo.js';
import { openRunner, SandboxUnavailableError, type Runner } from './sandbox/runner.js';
import { inspectGitleaks } from './security/gitleaks.js';
import { inspectSandbox } from './sandbox/docker.js';
import { describeTelemetry } from './telemetry/otlp.js';
import type { TaskContract, TaskPlan } from './types.js';

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function fail(message: string): never {
  process.stderr.write(`Feil: ${message}\n`);
  process.exit(1);
}

function stubPlan(contract: TaskContract): TaskPlan {
  return {
    summary: `(uten lagret plan) ${contract.goal}`,
    steps: [],
    risks: [],
    filesExpectedToChange: contract.scope.allowedPaths,
  };
}

const UNSAFE_HOST_HELP =
  'kjør agentene og verifisering direkte på verten UTEN sandbox: agenten kan lese alt brukeren kan lese og nå hele nettet (auditeres)';

/**
 * Runner for en frittstående kommando (plan, review, verify) med egen id, så en samtidig
 * "run" av samme oppgave har sin egen sandbox.
 */
async function withRunner<T>(
  config: OrchestratorConfig,
  prefix: string,
  unsafeHost: boolean | undefined,
  fn: (runner: Runner, ctx: CallContext) => Promise<T>
): Promise<T> {
  const taskId = `${prefix}-${randomBytes(3).toString('hex')}`;
  const runner = await openRunner(config, taskId, { unsafeHost: unsafeHost === true });
  try {
    return await fn(runner, { config, runner, taskId });
  } finally {
    await runner.close();
  }
}

const program = new Command();
program
  .name('nokto-agent')
  .description(
    'Nokto multi-agent-orkestrator — Claude Code + OpenAI Codex + Google Gemini + GitHub'
  )
  .version('1.0.0');

program
  .command('doctor')
  .description(
    'Sjekker faktisk tilgjengelighet av claude/codex, GEMINI_API_KEY, GITHUB_TOKEN, Docker-sandboxen og gitleaks, og viser OTLP-oppsettet'
  )
  .option(
    '--base-branch <gren>',
    'sjekk også grenbeskyttelsen til basegrenen (krever GITHUB_TOKEN); gir exit 1 når den ikke holder'
  )
  .action(async (opts: { baseBranch?: string }) => {
    const config = loadConfig();
    const report = await runDoctor(config);
    const sandbox = await inspectSandbox();
    const gitleaks = await inspectGitleaks();
    const telemetry = describeTelemetry(config.otlp);
    if (opts.baseBranch) {
      const baseBranchProtection = await checkBaseBranchProtection(config, opts.baseBranch);
      printJson({ providers: report, sandbox, gitleaks, telemetry, baseBranchProtection });
      if (!baseBranchProtection.ok) {
        process.stderr.write(
          `Advarsel: basegrenen "${opts.baseBranch}" oppfyller ikke kravene: ${baseBranchProtection.problems.join(' ')}\n`
        );
        process.exitCode = 1;
      }
    } else {
      printJson({ providers: report, sandbox, gitleaks, telemetry });
    }
    if (gitleaks.mode === 'required' && !gitleaks.available) {
      process.stderr.write(`Advarsel: ${gitleaks.detail}\n`);
    }
    if (!sandbox.available) {
      process.stderr.write(`Advarsel: sandboxen er utilgjengelig — ${sandbox.detail}\n`);
    }
    // Gemini teller ikke som implementerer — den kan kun brukes til gjennomgangsroller.
    const implementerAvailable = report.some(
      (r) => (r.provider === 'claude' || r.provider === 'codex') && r.available
    );
    if (!implementerAvailable) {
      process.stderr.write(
        'Advarsel: verken claude eller codex er tilgjengelig — implementering vil feile.\n'
      );
    }
  });

program
  .command('plan')
  .description('Genererer og skriver ut en implementeringsplan uten å endre noe')
  .requiredOption('--task <fil>', 'sti til oppgavekontrakt (YAML/JSON)')
  .option('--unsafe-host', UNSAFE_HOST_HELP)
  .action(async (opts: { task: string; unsafeHost?: boolean }) => {
    const config = loadConfig();
    const contract = loadTaskContract(opts.task);
    await withRunner(config, 'plan', opts.unsafeHost, async (_runner, ctx) => {
      const plan = await planTask(ctx, contract);
      const validation = await validatePlan(ctx, contract, plan);
      printJson({ plan, validation });
    });
  });

program
  .command('run')
  .description(
    'Kjører hele arbeidsflyten: plan → valider → implementer → gjennomgå → verifiser → PR'
  )
  .requiredOption('--task <fil>', 'sti til oppgavekontrakt (YAML/JSON)')
  .option(
    '--allow-unprotected-base',
    'kjør selv om basegrenen ikke krever PR med godkjenning og blokkerer force-push (auditeres)'
  )
  .option('--unsafe-host', UNSAFE_HOST_HELP)
  .action(async (opts: { task: string; allowUnprotectedBase?: boolean; unsafeHost?: boolean }) => {
    const config = loadConfig();
    const contract = loadTaskContract(opts.task);
    const store = new TaskStore(config.stateDir);
    const state = await runTask({ config, store }, contract, {
      allowUnprotectedBase: opts.allowUnprotectedBase === true,
      unsafeHost: opts.unsafeHost === true,
    });
    printJson(state);
    if (state.phase === 'failed') process.exitCode = 1;
  });

program
  .command('dry-run')
  .description(
    'Kjører plan/valider/worktree-oppsett uten å implementere, gjennomgå eller opprette PR'
  )
  .requiredOption('--task <fil>', 'sti til oppgavekontrakt (YAML/JSON)')
  .option('--unsafe-host', UNSAFE_HOST_HELP)
  .action(async (opts: { task: string; unsafeHost?: boolean }) => {
    const config = loadConfig();
    const contract = loadTaskContract(opts.task);
    const store = new TaskStore(config.stateDir);
    const state = await runTask({ config, store }, contract, {
      dryRun: true,
      unsafeHost: opts.unsafeHost === true,
    });
    printJson(state);
    if (state.phase === 'failed') process.exitCode = 1;
  });

program
  .command('review')
  .description(
    'Kjører en frittstående kodegjennomgang av en gitt worktree/mappe mot en oppgavekontrakt'
  )
  .requiredOption('--task <fil>', 'sti til oppgavekontrakt (YAML/JSON)')
  .requiredOption('--worktree <sti>', 'sti til arbeidskatalogen som skal gjennomgås')
  .option('--unsafe-host', UNSAFE_HOST_HELP)
  .action(async (opts: { task: string; worktree: string; unsafeHost?: boolean }) => {
    const config = loadConfig();
    const contract = loadTaskContract(opts.task);
    await withRunner(config, 'review', opts.unsafeHost, async (_runner, ctx) => {
      const result = await reviewCode(ctx, contract, stubPlan(contract), resolve(opts.worktree));
      printJson(result);
      if (!result.approved) process.exitCode = 1;
    });
  });

program
  .command('verify')
  .description('Kjører testRequirements.commands fra oppgavekontrakten i en gitt mappe')
  .requiredOption('--task <fil>', 'sti til oppgavekontrakt (YAML/JSON)')
  .requiredOption('--worktree <sti>', 'sti til arbeidskatalogen som skal verifiseres')
  .option('--unsafe-host', UNSAFE_HOST_HELP)
  .action(async (opts: { task: string; worktree: string; unsafeHost?: boolean }) => {
    const config = loadConfig();
    const contract = loadTaskContract(opts.task);
    await withRunner(config, 'verify', opts.unsafeHost, async (runner) => {
      const result = await runVerify(config, contract, resolve(opts.worktree), runner);
      printJson(result);
      if (!result.passed) process.exitCode = 1;
    });
  });

program
  .command('status')
  .description('Viser status for én oppgave (--task-id) eller alle lagrede oppgaver')
  .option('--task-id <id>', 'oppgave-id')
  .action((opts: { taskId?: string }) => {
    const config = loadConfig();
    const store = new TaskStore(config.stateDir);
    if (opts.taskId) {
      if (!store.exists(opts.taskId)) fail(`Ingen lagret oppgave med id "${opts.taskId}".`);
      printJson(store.load(opts.taskId));
      return;
    }
    printJson(
      store.list().map((s) => ({
        id: s.contract.id,
        title: s.contract.title,
        phase: s.phase,
        attempts: s.attempts.length,
        updatedAt: s.updatedAt,
        prUrl: s.prUrl,
        failure: s.failure ?? null,
        resumable: s.phase === 'failed' ? isResumable(s) : null,
        usage: s.usage ?? null,
      }))
    );
  });

program
  .command('resume')
  .description(
    'Gjenopptar en avbrutt oppgave fra lagret steg, også en feilet oppgave med gjenopptakbar feiltype (leverandør, infrastruktur, tidsfrist)'
  )
  .requiredOption('--task-id <id>', 'oppgave-id')
  .option(
    '--allow-unprotected-base',
    'kjør selv om basegrenen ikke krever PR med godkjenning og blokkerer force-push (auditeres)'
  )
  .option('--unsafe-host', UNSAFE_HOST_HELP)
  .action(
    async (opts: { taskId: string; allowUnprotectedBase?: boolean; unsafeHost?: boolean }) => {
      const config = loadConfig();
      const store = new TaskStore(config.stateDir);
      if (!store.exists(opts.taskId)) fail(`Ingen lagret oppgave med id "${opts.taskId}".`);
      const state = await resumeTask({ config, store }, opts.taskId, {
        allowUnprotectedBase: opts.allowUnprotectedBase === true,
        unsafeHost: opts.unsafeHost === true,
      });
      printJson(state);
      if (state.phase === 'failed') process.exitCode = 1;
    }
  );

program
  .command('cancel')
  .description(
    'Kansellerer en oppgave. En kjøring som pågår, stopper steget som kjører (agentprosess eller container)'
  )
  .requiredOption('--task-id <id>', 'oppgave-id')
  .action((opts: { taskId: string }) => {
    const config = loadConfig();
    const store = new TaskStore(config.stateDir);
    if (!store.exists(opts.taskId)) fail(`Ingen lagret oppgave med id "${opts.taskId}".`);
    const state = cancelTask(store, opts.taskId);
    printJson(state);
  });

program
  .command('publish')
  .description(
    'Oppretter PR for en fullført oppgave der PR-opprettelsen feilet (pr_creation_skipped). Samme vakter som ved run'
  )
  .requiredOption('--task-id <id>', 'oppgave-id')
  .option(
    '--allow-unprotected-base',
    'kjør selv om basegrenen ikke krever PR med godkjenning og blokkerer force-push (auditeres)'
  )
  .action(async (opts: { taskId: string; allowUnprotectedBase?: boolean }) => {
    const config = loadConfig();
    const store = new TaskStore(config.stateDir);
    if (!store.exists(opts.taskId)) fail(`Ingen lagret oppgave med id "${opts.taskId}".`);
    const state = await publishTask({ config, store }, opts.taskId, {
      allowUnprotectedBase: opts.allowUnprotectedBase === true,
    });
    printJson(state);
    if (state.phase !== 'pr_created') process.exitCode = 1;
  });

const auditCommand = program.command('audit').description('Auditloggen');
auditCommand
  .command('verify')
  .description(
    'Kontrollerer hashkjeden i auditloggen: en endret, fjernet, satt inn eller flyttet linje gir exit-kode 1'
  )
  .option('--task-id <id>', 'én oppgave; uten denne kontrolleres alle auditfilene')
  .option('--file <path>', 'en bestemt auditfil')
  .action((opts: { taskId?: string; file?: string }) => {
    let files: string[];
    if (opts.file !== undefined) {
      files = [resolve(opts.file)];
    } else {
      const config = loadConfig();
      if (opts.taskId !== undefined) assertValidTaskId(opts.taskId);
      files = auditFiles(config.auditDir, opts.taskId);
    }
    if (files.length === 0) fail('Fant ingen auditfiler.');
    const missing = files.filter((f) => !existsSync(f));
    if (missing.length > 0) fail(`Auditfilen finnes ikke: ${missing.join(', ')}`);
    const results = files.map((f) => verifyAuditFile(f));
    printJson(results);
    if (results.some((r) => !r.ok)) process.exitCode = 1;
  });

try {
  await program.parseAsync(process.argv);
} catch (err) {
  // Forventede feil med meldinger til operatøren: ingen stack trace.
  if (
    err instanceof ConfigError ||
    err instanceof TaskStoreError ||
    err instanceof BaseBranchProtectionError ||
    err instanceof SandboxUnavailableError ||
    err instanceof ProviderUnavailableError ||
    err instanceof ProviderCallError
  ) {
    fail(err.message);
  }
  fail(err instanceof Error ? (err.stack ?? err.message) : String(err));
}
