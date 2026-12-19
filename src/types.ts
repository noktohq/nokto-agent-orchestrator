import { z } from 'zod';

/**
 * Gyldig oppgave-id: lowercase kebab-case, 2–63 tegn. Brukes både i kontrakten og i
 * TaskStore, så en id aldri kan inneholde `/`, `..` eller annet som rømmer statuskatalogen.
 */
export const TASK_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$/;

/**
 * En eksplisitt, relativ filsti uten jokertegn. Brukes for `allowProtectedPaths`: en
 * beskyttet fil skal tillates én og én, ikke med et mønster som `**`.
 */
function isExplicitRelativePath(p: string): boolean {
  return (
    !/[*?[\]{}\\]/.test(p) &&
    !p.startsWith('/') &&
    !p.startsWith('./') &&
    !p.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')
  );
}

/**
 * Oppgavekontrakt — enkelt kilde til sannhet for hva en agent-kjøring skal gjøre.
 * Lastes fra YAML (tasks/*.yaml) og valideres strengt før noe kjøres.
 *
 * `.prefault({})` (zod 4) på constraints/git/metadata: et manglende objekt parses
 * som `{}`, slik at feltstandardene inni (maxRetries, baseBranch, labels …) fylles
 * inn. Det er samme oppførsel som `.default({})` hadde i zod 3. I zod 4 returnerer
 * `.default({})` verdien uten å parse den, og standardene inni ville falt bort.
 */
export const taskContractSchema = z.object({
  id: z.string().min(1).regex(TASK_ID_PATTERN, 'id må være lowercase kebab-case, 2-63 tegn'),
  title: z.string().min(1),
  goal: z.string().min(1),
  scope: z.object({
    description: z.string().min(1),
    allowedPaths: z.array(z.string().min(1)).min(1),
    disallowedPaths: z.array(z.string().min(1)).default([]),
    /**
     * Beskyttede filer (se PROTECTED_GLOBS i security/scope.ts: manifester, låsefiler,
     * bygg-, test- og lintkonfigurasjon) agenten får endre i denne oppgaven. Eksakte
     * stier, ingen jokertegn. Hard-blokkerte stier kan aldri tillates.
     */
    allowProtectedPaths: z
      .array(
        z
          .string()
          .min(1)
          .refine(isExplicitRelativePath, 'allowProtectedPaths må være eksakte relative stier')
      )
      .default([]),
    /**
     * Filer som skal være uendret (glob), typisk testene som verifiserer oppgaven. En fil
     * som finnes i basen og matcher, kan ikke endres, slettes eller få ny modus. Nye
     * filer som matcher, er tillatt.
     */
    immutablePaths: z.array(z.string().min(1)).default([]),
  }),
  acceptanceCriteria: z.array(z.string().min(1)).min(1),
  testRequirements: z.object({
    commands: z.array(z.string().min(1)).min(1),
    mustPass: z.boolean().default(true),
  }),
  constraints: z
    .object({
      maxRetries: z.number().int().min(0).max(10).default(2),
      timeoutMinutes: z.number().int().min(1).max(180).default(30),
      maxCostUsd: z.number().positive().optional(),
      allowedImplementers: z
        .array(z.enum(['codex', 'claude']))
        .min(1)
        .default(['codex']),
      // Gemini er bevisst IKKE en tillatt implementerer: provideren er API-basert
      // uten CLI-sandbox og kan strukturelt sett aldri endre filer i et worktree.
      // Den kan derimot brukes til gjennomgangsrollene under.
      reviewers: z
        .array(z.enum(['claude', 'gemini']))
        .min(1)
        .default(['claude', 'gemini']),
      secondaryReviewers: z
        .array(z.enum(['codex', 'gemini']))
        .min(1)
        .default(['codex', 'gemini']),
      // Gjennomgang fra en annen leverandør enn implementereren er påkrevd før PR. Er
      // ingen slik gjennomgang tilgjengelig, feiler oppgaven. `false` tillater PR uten
      // uavhengig gjennomgang; det auditeres.
      requireIndependentReview: z.boolean().default(true),
    })
    .prefault({}),
  git: z
    .object({
      baseBranch: z
        .string()
        .min(1)
        .regex(
          /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/,
          'baseBranch må være et gyldig grennavn'
        )
        .refine((b) => !b.includes('..') && !b.endsWith('.lock'), 'baseBranch er ugyldig')
        .default('main'),
      // Prefikset må slutte på "/": "release" eller "r" ville latt push-vakten godta
      // "release-…" og "r…", som kan være beskyttet etter konvensjon.
      branchPrefix: z
        .string()
        .regex(
          /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*\/$/,
          'branchPrefix må være et gyldig grennavn som slutter på "/", f.eks. "agent/"'
        )
        .refine(
          (p) => !p.includes('..') && !p.split('/').some((seg) => seg.endsWith('.lock')),
          'branchPrefix er ugyldig'
        )
        .refine(
          (p) => !['main/', 'master/'].includes(p.toLowerCase()),
          'branchPrefix kan ikke være main/ eller master/'
        )
        .default('agent/'),
    })
    .prefault({}),
  metadata: z
    .object({
      createdBy: z.string().optional(),
      labels: z.array(z.string()).default([]),
    })
    .prefault({}),
});

export type TaskContract = z.infer<typeof taskContractSchema>;

export const taskPhaseSchema = z.enum([
  'created',
  'planning',
  'plan_validated',
  'implementing',
  'reviewing',
  'secondary_review',
  'verifying',
  'retry_pending',
  'pr_created',
  'completed',
  'failed',
  'cancelled',
]);
export type TaskPhase = z.infer<typeof taskPhaseSchema>;

export const providerNameSchema = z.enum(['claude', 'codex', 'gemini', 'github']);
export type ProviderName = z.infer<typeof providerNameSchema>;

/** Leverandører som kan velges som primær/sekundær gjennomgang — avledet fra kontraktskjemaet. */
export type PrimaryReviewerName = TaskContract['constraints']['reviewers'][number];
export type SecondaryReviewerName = TaskContract['constraints']['secondaryReviewers'][number];

export interface PlanStep {
  order: number;
  description: string;
  files: string[];
}

export interface TaskPlan {
  summary: string;
  steps: PlanStep[];
  risks: string[];
  filesExpectedToChange: string[];
}

export interface ReviewFinding {
  severity: 'blocker' | 'major' | 'minor' | 'info';
  file: string | null;
  summary: string;
}

export interface ReviewResult {
  reviewer: ProviderName;
  approved: boolean;
  findings: ReviewFinding[];
  raw: string;
}

export interface VerifyCommandResult {
  command: string;
  exitCode: number;
  durationMs: number;
  stdoutTail: string;
  stderrTail: string;
  passed: boolean;
}

export interface VerifyResult {
  passed: boolean;
  commands: VerifyCommandResult[];
}

export interface TaskAttempt {
  attempt: number;
  startedAt: string;
  finishedAt: string | null;
  worktreePath: string | null;
  branchName: string | null;
  plan: TaskPlan | null;
  planValidation: { approved: boolean; reasons: string[] } | null;
  review: ReviewResult | null;
  secondaryReview: ReviewResult | null;
  verify: VerifyResult | null;
  failureReason: string | null;
}

export interface TaskState {
  contract: TaskContract;
  phase: TaskPhase;
  createdAt: string;
  updatedAt: string;
  attempts: TaskAttempt[];
  prUrl: string | null;
  cancelled: boolean;
  dryRun: boolean;
  /**
   * Låst før første implementering og gjenbrukt i alle forsøk (også ved resume):
   * base-commiten og fingeravtrykket av git-konfigurasjonen. Et senere forsøk skal ikke
   * kunne få en base eller konfig et tidligere forsøk har plantet.
   */
  security?: {
    baseSha?: string;
    gitConfigDigest?: string;
  };
}

/**
 * Skjema for lagret oppgavestatus (TaskStore.load). Strukturen orkestratoren styrer etter
 * (kontrakt, fase, forsøk, flagg, låst base) valideres strengt. Innhold som kommer fra
 * modellene (plan, gjennomgang) valideres bare på formen pipelinen leser, siden det
 * historisk er lagret uten typekontroll. Ukjente felt beholdes (looseObject), så en
 * lasting etterfulgt av lagring ikke mister data.
 */
const storedReviewSchema = z.looseObject({
  reviewer: providerNameSchema,
  approved: z.boolean(),
  findings: z.array(z.unknown()),
  raw: z.string(),
});

const storedAttemptSchema = z.looseObject({
  attempt: z.number().int().positive(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  worktreePath: z.string().nullable(),
  branchName: z.string().nullable(),
  plan: z
    .looseObject({
      summary: z.string(),
      steps: z.array(z.unknown()),
      risks: z.array(z.unknown()),
      filesExpectedToChange: z.array(z.unknown()),
    })
    .nullable(),
  planValidation: z
    .looseObject({ approved: z.boolean(), reasons: z.array(z.unknown()) })
    .nullable(),
  review: storedReviewSchema.nullable(),
  secondaryReview: storedReviewSchema.nullable(),
  verify: z.looseObject({ passed: z.boolean(), commands: z.array(z.unknown()) }).nullable(),
  failureReason: z.string().nullable(),
});

export const taskStateSchema = z.looseObject({
  contract: taskContractSchema,
  phase: taskPhaseSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
  attempts: z.array(storedAttemptSchema),
  prUrl: z.string().nullable(),
  cancelled: z.boolean(),
  dryRun: z.boolean(),
  security: z
    .looseObject({ baseSha: z.string().optional(), gitConfigDigest: z.string().optional() })
    .optional(),
});

export interface ProviderInvocationResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  /** Satt av runCommand når stdout ble kuttet ved fangstgrensen (MAX_CAPTURE_BYTES). */
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
}

export interface DoctorReport {
  provider: ProviderName;
  available: boolean;
  version: string | null;
  detail: string;
  /** Versjonen orkestratorens argv er kontrakttestet mot (kun claude/codex). */
  testedVersion?: string;
  /** true når installert versjon er lik testedVersion. */
  versionTested?: boolean;
}
