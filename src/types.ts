import { z } from 'zod';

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
  id: z
    .string()
    .min(1)
    .regex(/^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$/, 'id må være lowercase kebab-case, 2-63 tegn'),
  title: z.string().min(1),
  goal: z.string().min(1),
  scope: z.object({
    description: z.string().min(1),
    allowedPaths: z.array(z.string().min(1)).min(1),
    disallowedPaths: z.array(z.string().min(1)).default([]),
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
