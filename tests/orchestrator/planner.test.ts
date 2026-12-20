import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeConfig } from '../helpers/config.js';
import type { ProviderRequest, ProviderResponse } from '../../src/providers/provider.js';
import type { TaskContract } from '../../src/types.js';

const runMock = vi.fn<(req: ProviderRequest) => Promise<ProviderResponse>>();
vi.mock('../../src/providers/registry.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/providers/registry.js')>()),
  getProvider: (name: string) => ({ name, canWrite: true, run: runMock }),
}));

const { parsePlan, planTask, PlanParseError, PLANNER_PROVIDER } =
  await import('../../src/orchestrator/planner.js');
const { emptyResponse, ProviderCallError, ProviderUnavailableError } =
  await import('../../src/providers/provider.js');
const { PLAN_JSON_SCHEMA } = await import('../../src/orchestrator/schemas.js');

const validPlan = {
  summary: 's',
  steps: [{ order: 1, description: 'gjør x', files: ['a/x.ts'] }],
  risks: [],
  filesExpectedToChange: ['a/x.ts'],
};

function contract(): TaskContract {
  return {
    id: 'planner-test',
    title: 'Planner',
    goal: 'mål',
    scope: {
      description: 'x',
      allowedPaths: ['a/**'],
      disallowedPaths: [],
      allowProtectedPaths: [],
      immutablePaths: [],
    },
    acceptanceCriteria: ['x'],
    testRequirements: { commands: ['pnpm run lint'], mustPass: true },
    constraints: {
      maxRetries: 0,
      timeoutMinutes: 10,
      allowedImplementers: ['claude'],
      reviewers: ['claude', 'gemini'],
      secondaryReviewers: ['codex', 'gemini'],
      requireIndependentReview: true,
    },
    git: { baseBranch: 'main', branchPrefix: 'agent/' },
    metadata: { labels: [] },
  };
}

afterEach(() => {
  runMock.mockReset();
});

describe('parsePlan (F12 / P1-1)', () => {
  it('steg og filer med feil type avvises', () => {
    expect(() =>
      parsePlan('{"summary":"s","steps":[42],"risks":[{"x":1}],"filesExpectedToChange":[7,null]}')
    ).toThrow(PlanParseError);
  });

  it('en plan uten steg avvises', () => {
    expect(() =>
      parsePlan('{"summary":"s","steps":[],"risks":[],"filesExpectedToChange":["a"]}')
    ).toThrow(PlanParseError);
  });

  it('en gyldig plan tolkes, også i en kodeblokk, og files får standardverdi', () => {
    const text =
      'Her er planen:\n```json\n' +
      JSON.stringify({ ...validPlan, steps: [{ order: 0, description: 'd' }] }) +
      '\n```';
    expect(parsePlan(text).steps).toEqual([{ order: 0, description: 'd', files: [] }]);
  });
});

describe('planTask', () => {
  it('kaller planleggeren med prompt, skjema og repo-roten, i plan-rollen', async () => {
    runMock.mockResolvedValue(emptyResponse('claude', { ok: true, structured: validPlan }));
    const plan = await planTask({ config: fakeConfig(), taskId: 't' }, contract());
    expect(plan).toEqual(validPlan);
    const req = runMock.mock.calls[0]?.[0];
    expect(req).toMatchObject({ role: 'plan', cwd: '/repo', jsonSchema: PLAN_JSON_SCHEMA });
    expect(req?.prompt).toContain('Mål: mål');
    expect(PLANNER_PROVIDER).toBe('claude');
  });

  it('feil form gir StructuredOutputError, ikke en plan', async () => {
    runMock.mockResolvedValue(
      emptyResponse('claude', { ok: true, text: '{"summary":"s","steps":[42]}' })
    );
    await expect(planTask({ config: fakeConfig(), taskId: 't' }, contract())).rejects.toThrow(
      /feil form|gyldig JSON/
    );
  });

  it('mislykket og utilgjengelig kall kaster hver sin feiltype', async () => {
    runMock.mockResolvedValueOnce(emptyResponse('claude', { errorTail: 'boom' }));
    await expect(
      planTask({ config: fakeConfig(), taskId: 't' }, contract())
    ).rejects.toBeInstanceOf(ProviderCallError);
    runMock.mockResolvedValueOnce(emptyResponse('claude', { unavailable: true }));
    await expect(
      planTask({ config: fakeConfig(), taskId: 't' }, contract())
    ).rejects.toBeInstanceOf(ProviderUnavailableError);
  });
});
