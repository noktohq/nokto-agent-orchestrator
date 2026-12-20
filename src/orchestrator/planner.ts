import { callStructured, type CallContext } from './modelCall.js';
import { PLAN_JSON_SCHEMA, planSchema } from './schemas.js';
import { parseStructured, StructuredOutputError } from '../providers/provider.js';
import type { TaskContract, TaskPlan } from '../types.js';

/** Leverandøren som planlegger og validerer. Bare Claude er tatt i bruk til dette. */
export const PLANNER_PROVIDER = 'claude' as const;

/** Planen fulgte ikke skjemaet. */
export class PlanParseError extends StructuredOutputError {
  constructor(message: string) {
    super(message);
    this.name = 'PlanParseError';
  }
}

function buildPlanPrompt(contract: TaskContract): string {
  return [
    `Du er planleggingsagenten i et multi-agent-system. Lag en implementeringsplan for denne oppgaven.`,
    `Du har bare lesetilgang til repoet i arbeidskatalogen.`,
    ``,
    `Tittel: ${contract.title}`,
    `Mål: ${contract.goal}`,
    `Scope: ${contract.scope.description}`,
    `Tillatte filstier (glob): ${contract.scope.allowedPaths.join(', ')}`,
    contract.scope.disallowedPaths.length > 0
      ? `Forbudte filstier: ${contract.scope.disallowedPaths.join(', ')}`
      : '',
    contract.scope.immutablePaths.length > 0
      ? `Uforanderlige filer (eksisterende filer kan ikke endres, nye kan legges til): ${contract.scope.immutablePaths.join(', ')}`
      : '',
    `Beskyttede filer som kan endres (manifester, låsefiler, bygg-/test-/lintkonfig): ${
      contract.scope.allowProtectedPaths.length > 0
        ? contract.scope.allowProtectedPaths.join(', ')
        : 'ingen'
    }`,
    `Akseptansekriterier: ${contract.acceptanceCriteria.join('; ')}`,
    `Testkommandoer som må bestå: ${contract.testRequirements.commands.join('; ')}`,
    ``,
    `Planen skal KUN referere filer innenfor tillatte stier. Ikke foreslå endringer`,
    `utenfor scope. CI-, agent-, IDE- og hook-konfigurasjon (.github/, .gitlab-ci.yml,`,
    `CLAUDE.md, AGENTS.md, .claude/, .vscode/ o.l.) og hemmelighetsfiler kan aldri endres.`,
    ``,
    `Svar med JSON etter skjemaet: summary (kort beskrivelse av løsningen), steps (order,`,
    `description, files), risks (kjente risikoer eller antakelser) og filesExpectedToChange`,
    `(relative stier). Ingen annen tekst.`,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Planlegging, steg 1. Kjøres i runneren med repo-roten montert skrivebeskyttet, i
 * plan-modus. Svaret valideres med zod (planSchema). Kaster ProviderUnavailableError,
 * ProviderCallError eller StructuredOutputError; pipelinen avgjør om steget prøves på nytt.
 */
export async function planTask(ctx: CallContext, contract: TaskContract): Promise<TaskPlan> {
  const { value } = await callStructured(
    ctx,
    PLANNER_PROVIDER,
    {
      role: 'plan',
      prompt: buildPlanPrompt(contract),
      cwd: ctx.config.repoRoot,
      jsonSchema: PLAN_JSON_SCHEMA,
    },
    planSchema
  );
  return value;
}

/** Tolker en plan fra tekst. Kaster PlanParseError når svaret ikke følger skjemaet. */
export function parsePlan(resultText: string): TaskPlan {
  try {
    return parseStructured(planSchema, { text: resultText, structured: undefined });
  } catch (err) {
    if (err instanceof StructuredOutputError) throw new PlanParseError(err.message);
    throw err;
  }
}
