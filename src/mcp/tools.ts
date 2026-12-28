import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { loadConfig, type OrchestratorConfig } from '../config.js';
import { runDoctor } from '../providers/detect.js';
import { planTask } from '../orchestrator/planner.js';
import { validatePlan } from '../orchestrator/validator.js';
import { reviewCode } from '../orchestrator/reviewer.js';
import {
  runTask,
  resumeTask,
  cancelTask,
  publishTask,
  isResumable,
} from '../orchestrator/pipeline.js';
import { openRunner } from '../sandbox/runner.js';
import type { CallContext } from '../orchestrator/modelCall.js';
import { TaskStore } from '../orchestrator/taskStore.js';
import { loadTaskContract } from '../orchestrator/contractIo.js';
import { loadQueue, runQueue } from '../orchestrator/queue.js';
import { describeReadiness } from '../orchestrator/readiness.js';
import { checkBaseBranchProtection } from '../security/baseProtection.js';
import { inspectGitleaks } from '../security/gitleaks.js';
import { inspectSandbox } from '../sandbox/docker.js';
import { describeTelemetry } from '../telemetry/otlp.js';
import type { TaskContract, TaskPlan } from '../types.js';

/**
 * MCP stdio-server for multi-agent-orkestratoren. Eksponerer de samme operasjonene som
 * CLI-en (unntatt verify), som MCP-verktøy, slik at Claude Code (eller en
 * annen MCP-klient) kan drive orkestratoren direkte. Deler config/state
 * med CLI-en (samme AGENT_ORCH_STATE_DIR), inkludert låsing per oppgave, så CLI
 * og MCP aldri kjører samme oppgave samtidig.
 */

function textResult(value: unknown): { content: Array<{ type: 'text'; text: string }> } {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

function errorResult(err: unknown): {
  content: Array<{ type: 'text'; text: string }>;
  isError: true;
} {
  const message = err instanceof Error ? err.message : String(err);
  return { content: [{ type: 'text', text: `Feil: ${message}` }], isError: true };
}

function stubPlan(contract: TaskContract): TaskPlan {
  return {
    summary: `(uten lagret plan) ${contract.goal}`,
    steps: [],
    risks: [],
    filesExpectedToChange: contract.scope.allowedPaths,
  };
}

/** Runner og kallkontekst for et frittstående verktøy (plan, review) med egen id. */
async function withContext<T>(
  config: OrchestratorConfig,
  prefix: string,
  unsafeHost: boolean | undefined,
  fn: (ctx: CallContext) => Promise<T>
): Promise<T> {
  const taskId = `${prefix}-${randomBytes(3).toString('hex')}`;
  const runner = await openRunner(config, taskId, { unsafeHost: unsafeHost === true });
  try {
    return await fn({ config, runner, taskId });
  } finally {
    await runner.close();
  }
}

const UNSAFE_HOST_DESCRIPTION =
  'Kjør agentene og verifisering på verten UTEN sandbox: agenten kan lese alt brukeren kan lese og nå hele nettet. Auditeres. Uten denne kreves Docker-sandboxen.';

/**
 * Lager MCP-serveren med alle verktøyene, uten transport. server.ts kobler den til stdio;
 * testene kobler den til en klient i samme prosess.
 */
export function createMcpServer(): McpServer {
  const server = new McpServer({ name: 'nokto-agent-orchestrator', version: '2.1.0' });

  server.registerTool(
    'agent_doctor',
    {
      title: 'Doctor',
      description:
        'Sjekker faktisk tilgjengelighet av claude-CLI, codex-CLI, GEMINI_API_KEY, gh-CLI/GITHUB_TOKEN, Docker-sandboxen og gitleaks. Gjetter aldri. Med baseBranch sjekkes også grenbeskyttelsen til basegrenen.',
      inputSchema: {
        baseBranch: z
          .string()
          .optional()
          .describe('Basegren som skal ha PR-krav med godkjenning og blokkert force-push'),
      },
    },
    async ({ baseBranch }) => {
      try {
        const config = loadConfig();
        const providers = await runDoctor(config);
        const sandbox = await inspectSandbox();
        const gitleaks = await inspectGitleaks();
        const telemetry = describeTelemetry(config.otlp);
        const readiness = describeReadiness(config, sandbox);
        if (!baseBranch) {
          return textResult({ providers, sandbox, readiness, gitleaks, telemetry });
        }
        return textResult({
          providers,
          sandbox,
          readiness,
          gitleaks,
          telemetry,
          baseBranchProtection: await checkBaseBranchProtection(config, baseBranch),
        });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'agent_plan_task',
    {
      title: 'Plan task',
      description:
        'Genererer og validerer en implementeringsplan for en oppgavekontrakt, uten å endre noe. Planleggeren kjører i sandboxen med repoet skrivebeskyttet.',
      inputSchema: {
        taskFile: z.string().describe('Sti til oppgavekontrakt (YAML/JSON)'),
        unsafeHost: z.boolean().optional().describe(UNSAFE_HOST_DESCRIPTION),
      },
    },
    async ({ taskFile, unsafeHost }) => {
      try {
        const config = loadConfig();
        const contract = loadTaskContract(taskFile);
        return await withContext(config, 'plan', unsafeHost, async (ctx) => {
          const plan = await planTask(ctx, contract);
          const validation = await validatePlan(ctx, contract, plan);
          return textResult({ plan, validation });
        });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'agent_run_task',
    {
      title: 'Run task',
      description:
        'Kjører hele arbeidsflyten for en oppgavekontrakt: planlegg, valider, implementer (Codex/Claude), gjennomgå, verifiser, opprett PR. Kan ta lang tid.',
      inputSchema: {
        taskFile: z.string().describe('Sti til oppgavekontrakt (YAML/JSON)'),
        dryRun: z
          .boolean()
          .optional()
          .describe(
            'Kjør kun plan/valider/worktree-oppsett, ingen implementering eller PR. Status lagres i eget dry-run-navnerom.'
          ),
        allowUnprotectedBase: z
          .boolean()
          .optional()
          .describe(
            'Kjør selv om basegrenen ikke er beskyttet (PR med godkjenning, ingen force-push). Auditeres.'
          ),
        unsafeHost: z.boolean().optional().describe(UNSAFE_HOST_DESCRIPTION),
      },
    },
    async ({ taskFile, dryRun, allowUnprotectedBase, unsafeHost }) => {
      try {
        const config = loadConfig();
        const contract = loadTaskContract(taskFile);
        const store = new TaskStore(config.stateDir);
        // runTask avviser selv en id som allerede har status, og tar lås per oppgave.
        const state = await runTask({ config, store }, contract, {
          dryRun: dryRun === true,
          allowUnprotectedBase: allowUnprotectedBase === true,
          unsafeHost: unsafeHost === true,
        });
        return textResult(state);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'agent_run_queue',
    {
      title: 'Run queue',
      description:
        'Kjører flere oppgavekontrakter etter hverandre med felles kostnadstak og én PR per oppgave. Fletter aldri. Samme kall igjen hopper over oppgaver med PR og fortsetter avbrutte. agent_cancel_task stopper oppgaven som kjører, og køen går videre til neste. Kan ta lang tid.',
      inputSchema: {
        taskFiles: z
          .array(z.string())
          .min(1)
          .describe('Stier til oppgavekontrakter (YAML/JSON), i rekkefølgen de skal kjøres'),
        maxCostUsd: z
          .number()
          .positive()
          .optional()
          .describe(
            'Felles kostnadstak for køen i USD, i tillegg til hver oppgaves constraints.maxCostUsd'
          ),
        stopOnFailure: z
          .boolean()
          .optional()
          .describe('Stopp køen når en oppgave ikke får PR. Standard er å gå videre til neste.'),
        allowUnprotectedBase: z
          .boolean()
          .optional()
          .describe(
            'Kjør selv om basegrenen ikke er beskyttet (PR med godkjenning, ingen force-push). Auditeres.'
          ),
        unsafeHost: z.boolean().optional().describe(UNSAFE_HOST_DESCRIPTION),
      },
    },
    async ({ taskFiles, maxCostUsd, stopOnFailure, allowUnprotectedBase, unsafeHost }, extra) => {
      try {
        const config = loadConfig();
        const store = new TaskStore(config.stateDir);
        return textResult(
          await runQueue({ config, store }, loadQueue(taskFiles, store), {
            ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
            stopOnFailure: stopOnFailure === true,
            allowUnprotectedBase: allowUnprotectedBase === true,
            unsafeHost: unsafeHost === true,
            signal: extra.signal,
          })
        );
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'agent_review_task',
    {
      title: 'Review task',
      description:
        'Kjører en frittstående, uavhengig kodegjennomgang av en gitt arbeidskatalog mot en oppgavekontrakt. Gjennomgåeren velges fra kontraktens reviewers og kjører i sandboxen med katalogen skrivebeskyttet.',
      inputSchema: {
        taskFile: z.string().describe('Sti til oppgavekontrakt (YAML/JSON)'),
        worktreePath: z.string().describe('Sti til arbeidskatalogen som skal gjennomgås'),
        unsafeHost: z.boolean().optional().describe(UNSAFE_HOST_DESCRIPTION),
      },
    },
    async ({ taskFile, worktreePath, unsafeHost }) => {
      try {
        const config = loadConfig();
        const contract = loadTaskContract(taskFile);
        return await withContext(config, 'review', unsafeHost, async (ctx) =>
          textResult(await reviewCode(ctx, contract, stubPlan(contract), resolve(worktreePath)))
        );
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'agent_get_status',
    {
      title: 'Get status',
      description: 'Henter status for én oppgave (taskId) eller lister alle lagrede oppgaver.',
      inputSchema: {
        taskId: z.string().optional().describe('Oppgave-id. Utelates for å liste alle.'),
      },
    },
    async ({ taskId }) => {
      try {
        const config = loadConfig();
        const store = new TaskStore(config.stateDir);
        if (taskId) {
          if (!store.exists(taskId))
            return errorResult(new Error(`Ingen lagret oppgave med id "${taskId}".`));
          return textResult(store.load(taskId));
        }
        return textResult(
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
            activeMs: s.activeMs ?? null,
          }))
        );
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'agent_resume_task',
    {
      title: 'Resume task',
      description:
        'Gjenopptar en avbrutt oppgave fra lagret steg, også en feilet oppgave med gjenopptakbar feiltype (leverandør, infrastruktur, tidsfrist).',
      inputSchema: {
        taskId: z.string().describe('Oppgave-id'),
        allowUnprotectedBase: z
          .boolean()
          .optional()
          .describe(
            'Kjør selv om basegrenen ikke er beskyttet (PR med godkjenning, ingen force-push). Auditeres.'
          ),
        unsafeHost: z.boolean().optional().describe(UNSAFE_HOST_DESCRIPTION),
      },
    },
    async ({ taskId, allowUnprotectedBase, unsafeHost }) => {
      try {
        const config = loadConfig();
        const store = new TaskStore(config.stateDir);
        if (!store.exists(taskId))
          return errorResult(new Error(`Ingen lagret oppgave med id "${taskId}".`));
        return textResult(
          await resumeTask({ config, store }, taskId, {
            allowUnprotectedBase: allowUnprotectedBase === true,
            unsafeHost: unsafeHost === true,
          })
        );
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'agent_cancel_task',
    {
      title: 'Cancel task',
      description:
        'Kansellerer en oppgave. En kjøring som pågår, stopper steget som kjører (agentprosess eller container).',
      inputSchema: { taskId: z.string().describe('Oppgave-id') },
    },
    async ({ taskId }) => {
      try {
        const config = loadConfig();
        const store = new TaskStore(config.stateDir);
        if (!store.exists(taskId))
          return errorResult(new Error(`Ingen lagret oppgave med id "${taskId}".`));
        return textResult(cancelTask(store, taskId));
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'agent_publish_task',
    {
      title: 'Publish task',
      description:
        'Oppretter PR for en fullført oppgave der PR-opprettelsen feilet (pr_creation_skipped). Samme vakter som ved run.',
      inputSchema: {
        taskId: z.string().describe('Oppgave-id'),
        allowUnprotectedBase: z
          .boolean()
          .optional()
          .describe(
            'Kjør selv om basegrenen ikke er beskyttet (PR med godkjenning, ingen force-push). Auditeres.'
          ),
      },
    },
    async ({ taskId, allowUnprotectedBase }) => {
      try {
        const config = loadConfig();
        const store = new TaskStore(config.stateDir);
        if (!store.exists(taskId))
          return errorResult(new Error(`Ingen lagret oppgave med id "${taskId}".`));
        return textResult(
          await publishTask({ config, store }, taskId, {
            allowUnprotectedBase: allowUnprotectedBase === true,
          })
        );
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  return server;
}
