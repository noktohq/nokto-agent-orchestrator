import type { OrchestratorConfig } from '../config.js';
import {
  getBranchRules,
  getClassicBranchProtection,
  resolveRepoRef,
  type BranchRulesResult,
  type ClassicProtectionResult,
} from '../providers/github.js';

/**
 * Preflight for basegrenen. Orkestratoren pusher agentgrener og åpner PR-er mot
 * basegrenen med et token som har skrivetilgang. Uten grenbeskyttelse kan det samme
 * tokenet (eller en agent som får tak i det) pushe rett til basen eller force-pushe
 * over historikken, og en PR kan flettes uten at et menneske har godkjent den.
 *
 * Krav før en ekte kjøring:
 * - PR kreves, med minst én godkjenning (ruleset-regel `pull_request` eller klassisk
 *   `required_pull_request_reviews`).
 * - Force-push er blokkert (ruleset-regel `non_fast_forward` eller klassisk
 *   beskyttelse med `allow_force_pushes` av).
 *
 * Sjekken feiler lukket: manglende token, ukjent repo eller en beskyttelse som ikke kan
 * leses, gir feil. `--allow-unprotected-base` overstyrer, og overstyringen auditeres.
 */
export class BaseBranchProtectionError extends Error {}

export interface BaseProtectionEvaluation {
  ok: boolean;
  /** Hvilke kilder som oppfyller kravene, f.eks. `ruleset:pull_request`. */
  sources: string[];
  /** Hvorfor kravene ikke er oppfylt. Tom når ok. */
  problems: string[];
  /** Svakheter som ikke stopper kjøringen. */
  warnings: string[];
}

export interface BaseProtectionReport extends BaseProtectionEvaluation {
  branch: string;
  repo: string | null;
}

function approvalCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** Ren evaluering av API-svarene. Ingen nettverk, lett å teste. */
export function evaluateBranchProtection(
  rules: BranchRulesResult,
  classic: ClassicProtectionResult
): BaseProtectionEvaluation {
  const sources: string[] = [];
  const problems: string[] = [];
  const warnings: string[] = [];

  let requiresApproval = false;
  let blocksForcePush = false;

  if (rules.status === 'ok') {
    const prRule = rules.rules.find(
      (r) =>
        r.type === 'pull_request' &&
        approvalCount(r.parameters?.['required_approving_review_count']) >= 1
    );
    if (prRule) {
      requiresApproval = true;
      sources.push('ruleset:pull_request');
    }
    if (rules.rules.some((r) => r.type === 'non_fast_forward')) {
      blocksForcePush = true;
      sources.push('ruleset:non_fast_forward');
    }
    if (rules.rules.length > 0) {
      warnings.push(
        'Rulesets kan ha bypass-lister som ikke kan leses her. Kontroller at ingen token-eier står på dem (Settings → Rules).'
      );
    }
  }

  if (classic.status === 'protected') {
    const p = classic.protection;
    if (approvalCount(p.required_pull_request_reviews?.required_approving_review_count) >= 1) {
      requiresApproval = true;
      sources.push('classic:required_pull_request_reviews');
    }
    if (p.allow_force_pushes?.enabled === false) {
      blocksForcePush = true;
      sources.push('classic:allow_force_pushes=false');
    }
    if (p.enforce_admins?.enabled !== true) {
      warnings.push('Klassisk beskyttelse gjelder ikke administratorer (enforce_admins er av).');
    }
  }

  const unknown: string[] = [];
  if (rules.status === 'unknown') unknown.push(rules.reason);
  if (classic.status === 'unknown') unknown.push(classic.reason);

  if (!requiresApproval) {
    problems.push('PR med minst én godkjenning kreves ikke for basegrenen.');
  }
  if (!blocksForcePush) {
    problems.push('Force-push til basegrenen er ikke blokkert.');
  }
  if (problems.length > 0 && unknown.length > 0) {
    problems.push(`Beskyttelse kunne ikke leses fullt ut: ${unknown.join(' | ')}`);
  }

  return { ok: problems.length === 0, sources, problems, warnings };
}

/** Leser beskyttelsen fra GitHub og evaluerer den. Kaster aldri: feil havner i `problems`. */
export async function checkBaseBranchProtection(
  config: OrchestratorConfig,
  branch: string
): Promise<BaseProtectionReport> {
  if (!config.githubToken) {
    return {
      branch,
      repo: null,
      ok: false,
      sources: [],
      problems: ['GITHUB_TOKEN er ikke satt, så grenbeskyttelsen kan ikke verifiseres.'],
      warnings: [],
    };
  }
  let repo: string;
  let ref: Awaited<ReturnType<typeof resolveRepoRef>>;
  try {
    ref = await resolveRepoRef(config);
    repo = `${ref.owner}/${ref.repo}`;
  } catch (err) {
    return {
      branch,
      repo: null,
      ok: false,
      sources: [],
      problems: [`Fant ikke GitHub-repoet: ${err instanceof Error ? err.message : String(err)}`],
      warnings: [],
    };
  }
  const [rules, classic] = await Promise.all([
    getBranchRules(config, ref, branch),
    getClassicBranchProtection(config, ref, branch),
  ]);
  return { branch, repo, ...evaluateBranchProtection(rules, classic) };
}

/** Kaster BaseBranchProtectionError når kravene ikke er oppfylt. */
export async function assertBaseBranchProtected(
  config: OrchestratorConfig,
  branch: string
): Promise<BaseProtectionReport> {
  const report = await checkBaseBranchProtection(config, branch);
  if (!report.ok) {
    throw new BaseBranchProtectionError(
      `Basegrenen "${branch}"${report.repo ? ` i ${report.repo}` : ''} er ikke tilstrekkelig beskyttet: ` +
        `${report.problems.join(' ')} ` +
        'Aktiver et ruleset (Settings → Rules) som krever PR med godkjenning og blokkerer force-push, ' +
        'eller kjør med --allow-unprotected-base (overstyringen auditeres).'
    );
  }
  return report;
}
