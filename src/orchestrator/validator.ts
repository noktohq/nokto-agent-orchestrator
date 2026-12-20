import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { callStructured, type CallContext } from './modelCall.js';
import { PLANNER_PROVIDER } from './planner.js';
import { PLAN_VALIDATION_JSON_SCHEMA, planValidationSchema } from './schemas.js';
import { checkPathAgainstScope } from '../security/scope.js';
import { scanForSecrets } from '../security/secretScan.js';
import type { TaskContract, TaskPlan } from '../types.js';

export interface PlanValidation {
  approved: boolean;
  reasons: string[];
}

/**
 * Kvalitets-/sikkerhetsprofiler LLM-valideringen vurderer planen mot.
 * Konfigurerbar via AGENT_PROFILE_FILES (kommaseparerte stier relative til
 * repo-roten). Uten profiler kjøres kun den statiske valideringen.
 */
function profileFiles(): string[] {
  return (process.env.AGENT_PROFILE_FILES ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function staticValidate(contract: TaskContract, plan: TaskPlan): PlanValidation {
  const reasons: string[] = [];

  // Samme path-policy som håndheves mot den faktiske diffen (src/security/scope.ts).
  // Planer kan oppgi "./sti"; git rapporterer aldri det, så det fjernes før sjekken.
  for (const file of plan.filesExpectedToChange) {
    const normalized = file.startsWith('./') ? file.slice(2) : file;
    for (const v of checkPathAgainstScope(normalized, contract.scope)) {
      reasons.push(v.reason);
    }
  }

  const planSecretHits = scanForSecrets(JSON.stringify(plan));
  if (planSecretHits.length > 0) {
    reasons.push(
      `Planen inneholder noe som ligner en hemmelighet (${planSecretHits.map((m) => m.patternName).join(', ')}).`
    );
  }

  return { approved: reasons.length === 0, reasons };
}

function readProfiles(repoRoot: string): string {
  return profileFiles()
    .map((f) => {
      try {
        return `## ${f}\n${readFileSync(resolve(repoRoot, f), 'utf8')}`;
      } catch {
        return '';
      }
    })
    .filter(Boolean)
    .join('\n\n');
}

/**
 * Validerer planen, steg 2. Statisk sjekk (scope, hard-blokkerte stier, hemmeligheter)
 * kjøres alltid. Med profilfiler (AGENT_PROFILE_FILES) vurderer planleggeren i tillegg
 * planen mot dem, i runneren med repo-roten skrivebeskyttet. Svaret valideres med zod.
 * Et kall som feiler, kaster (ProviderCallError, ProviderUnavailableError): planen
 * godkjennes aldri uten svar.
 */
export async function validatePlan(
  ctx: CallContext,
  contract: TaskContract,
  plan: TaskPlan
): Promise<PlanValidation> {
  const staticResult = staticValidate(contract, plan);
  if (!staticResult.approved) {
    return staticResult;
  }

  const profiles = readProfiles(ctx.config.repoRoot);
  if (!profiles) {
    return {
      approved: true,
      reasons: ['Ingen profilfiler funnet — kun statisk validering kjørt.'],
    };
  }

  const prompt = [
    'Du validerer en implementeringsplan mot dette repoets kodekontrakt og sikkerhetsregler.',
    'Svar med JSON etter skjemaet: approved (boolean) og reasons (liste med begrunnelser).',
    'Avvis planen (approved: false) hvis den bryter en eksplisitt regel i profilene under,',
    'eller hvis den er tydelig ufullstendig for målet den skal oppnå.',
    '',
    `Mål: ${contract.goal}`,
    `Plan: ${JSON.stringify(plan)}`,
    '',
    profiles.slice(0, 20_000),
  ].join('\n');

  const { value } = await callStructured(
    ctx,
    PLANNER_PROVIDER,
    {
      role: 'validate',
      prompt,
      cwd: ctx.config.repoRoot,
      jsonSchema: PLAN_VALIDATION_JSON_SCHEMA,
    },
    planValidationSchema
  );
  return value;
}
