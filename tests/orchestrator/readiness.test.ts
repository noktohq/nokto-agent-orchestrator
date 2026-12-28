import { describe, expect, it } from 'vitest';
import { fakeConfig } from '../helpers/config.js';
import { NoImplementerAvailableError } from '../../src/orchestrator/implementer.js';
import { assertTaskReady, describeReadiness } from '../../src/orchestrator/readiness.js';
import { ProviderUnavailableError } from '../../src/providers/provider.js';
import type { SandboxReport } from '../../src/sandbox/docker.js';
import type { AgentCli, Runner } from '../../src/sandbox/runner.js';
import { taskContractSchema, type TaskContract } from '../../src/types.js';

/**
 * v2.1.0: sjekken før den betalte planleggingen. Runneren er en stub som bare svarer på hva som
 * finnes; `exec` avviser, så et modellkall ville gjort testen rød.
 */

/** En kontrakt uten egne leverandørlister, slik en bruker skriver den. */
function contract(constraints: Partial<TaskContract['constraints']> = {}): TaskContract {
  return taskContractSchema.parse({
    id: 'ready-test',
    title: 't',
    goal: 'g',
    scope: { description: 'd', allowedPaths: ['a/**'] },
    acceptanceCriteria: ['a'],
    testRequirements: { commands: ['pnpm run lint'] },
    constraints,
  });
}

const BWRAP = 'bwrap: No permissions to create a new namespace';

function runner(opts: {
  agents?: AgentCli[];
  noKey?: AgentCli[];
  codexBlocked?: boolean;
  kind?: Runner['kind'];
}): Runner {
  return {
    kind: opts.kind ?? 'docker',
    agentBin: (cli) => cli,
    availableAgents: () => Promise.resolve(new Set(opts.agents ?? ['claude', 'codex'])),
    credentialBlocker: (cli) => (opts.noKey?.includes(cli) ? `Ingen nøkkel for ${cli}` : null),
    writeBlocker: (cli) => Promise.resolve(cli === 'codex' && opts.codexBlocked ? BWRAP : null),
    exec: () => Promise.reject(new Error('modellkall i forhåndssjekken')),
    close: () => Promise.resolve(),
  };
}

function check(
  r: Runner,
  constraints: Partial<TaskContract['constraints']> = {},
  gemini = false
): Promise<unknown> {
  const config = fakeConfig(gemini ? { geminiApiKey: 'falsk' } : {});
  return assertTaskReady({ config, runner: r, taskId: 't' }, contract(constraints)).then(
    () => null,
    (err: unknown) => err
  );
}

describe('assertTaskReady', () => {
  it('standardkontrakten godtas når Codex ikke kan skrive: Claude tar over, Codex gjennomgår', async () => {
    expect(await check(runner({ codexBlocked: true }))).toBeNull();
  });

  it('standardkontrakten godtas når begge kan skrive', async () => {
    expect(await check(runner({}))).toBeNull();
  });

  it('bare Claude: stopper fordi ingen andre kan gjennomgå, og sier hva som mangler', async () => {
    const err = await check(runner({ noKey: ['codex'] }));
    expect(err).toBeInstanceOf(ProviderUnavailableError);
    expect((err as Error).message).toMatch(/Ingen uavhengig gjennomgang er mulig/);
    expect((err as Error).message).toMatch(/Ingen modellkall er gjort/);
  });

  it('Claude og Gemini holder: Gemini er den uavhengige gjennomgangen', async () => {
    expect(await check(runner({ agents: ['claude'] }), {}, true)).toBeNull();
    // Gemini som primær gjennomgang er uavhengig uten sekundær kontroll.
    expect(
      await check(
        runner({ agents: ['claude'] }),
        { reviewers: ['gemini'], secondaryReviewers: ['codex'] },
        true
      )
    ).toBeNull();
  });

  it('requireIndependentReview: false er fortsatt brukerens valg', async () => {
    expect(
      await check(runner({ agents: ['claude'] }), { requireIndependentReview: false })
    ).toBeNull();
  });

  it('uten Claude stopper den fordi planleggingen krever Claude, med årsaken', async () => {
    const err = await check(runner({ noKey: ['claude'] }));
    expect(err).toBeInstanceOf(ProviderUnavailableError);
    expect((err as Error).message).toMatch(/Planleggingen krever claude.*Ingen nøkkel for claude/);
  });

  it('bare Codex tillatt, men blokkert: stopper med årsaken', async () => {
    const err = await check(runner({ codexBlocked: true }), { allowedImplementers: ['codex'] });
    expect(err).toBeInstanceOf(NoImplementerAvailableError);
    expect((err as Error).message).toContain(BWRAP);
  });

  it('Codex uten nøkkel: årsaken er nøkkelen, ikke at CLI-en mangler', async () => {
    const err = await check(runner({ noKey: ['codex'] }), { allowedImplementers: ['codex'] });
    expect((err as Error).message).toContain('codex: Ingen nøkkel for codex');
  });

  it('ingen tillatt gjennomgang tilgjengelig stopper', async () => {
    const err = await check(runner({}), { reviewers: ['gemini'] });
    expect(err).toBeInstanceOf(ProviderUnavailableError);
    expect((err as Error).message).toMatch(/gjennomgangsleverandørene \(gemini\)/);
  });
});

describe('describeReadiness (doctor)', () => {
  const sandbox = (over: Partial<SandboxReport> = {}): SandboxReport => ({
    available: true,
    dockerVersion: '29',
    image: 'x',
    imagePresent: true,
    allowHosts: [],
    agents: { claude: '2', codex: '0.1' },
    credentialBlocker: { claude: null, codex: null },
    codexWriteBlocker: null,
    detail: 'ok',
    ...over,
  });
  const keys = { githubToken: 'falsk', geminiApiKey: undefined };

  it('viser hvem som implementerer og hvem som gjennomgår uavhengig', () => {
    expect(describeReadiness(keys, sandbox())).toEqual({
      ready: true,
      implementer: 'codex',
      independentReviewer: 'claude',
      problems: [],
    });
    expect(describeReadiness(keys, sandbox({ codexWriteBlocker: BWRAP }))).toMatchObject({
      ready: true,
      implementer: 'claude',
      independentReviewer: 'codex',
    });
    const noCodexKey = sandbox({ credentialBlocker: { claude: null, codex: 'Ingen nøkkel' } });
    expect(describeReadiness({ ...keys, geminiApiKey: 'falsk' }, noCodexKey)).toMatchObject({
      ready: true,
      implementer: 'claude',
      independentReviewer: 'gemini',
    });
  });

  it('melder alt som mangler', () => {
    const noCodex = sandbox({ agents: { claude: '2', codex: null } });
    const report = describeReadiness({ githubToken: undefined, geminiApiKey: undefined }, noCodex);
    expect(report.ready).toBe(false);
    expect(report.independentReviewer).toBeNull();
    expect(report.problems).toHaveLength(2);
    expect(report.problems[0]).toMatch(/uavhengig gjennomgang/);
    expect(report.problems[1]).toMatch(/GITHUB_TOKEN/);

    const noClaude = sandbox({ credentialBlocker: { claude: 'Ingen nøkkel', codex: null } });
    expect(describeReadiness(keys, noClaude)).toMatchObject({ ready: false, implementer: null });
    expect(describeReadiness(keys, sandbox({ available: false, detail: 'nede' }))).toMatchObject({
      ready: false,
      problems: [expect.stringContaining('nede')],
    });
  });
});
