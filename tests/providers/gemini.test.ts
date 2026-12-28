import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeConfig } from '../helpers/config.js';

interface GenerateContentRequest {
  model: string;
  contents: string;
  config?: {
    abortSignal?: AbortSignal;
    responseMimeType?: string;
    responseJsonSchema?: unknown;
    automaticContinuation?: boolean;
  };
}

interface FakeResponse {
  text: string | undefined;
  usageMetadata?: {
    promptTokenCount?: number;
    cachedContentTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
  };
  modelVersion?: string;
}

const generateContentMock = vi.fn<(req: GenerateContentRequest) => Promise<FakeResponse>>();
const constructorOptions: Array<{ apiKey?: string; apiVersion?: string }> = [];

vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    readonly models = { generateContent: generateContentMock };
    constructor(options: { apiKey?: string; apiVersion?: string }) {
      constructorOptions.push(options);
    }
  },
}));

const { GeminiProvider } = await import('../../src/providers/gemini.js');

const KEY = 'test-gemini-key-not-a-real-secret';
const config = (o: Parameters<typeof fakeConfig>[0] = {}) =>
  fakeConfig({ geminiApiKey: KEY, geminiModel: 'gemini-test', ...o });

describe('GeminiProvider', () => {
  afterEach(() => {
    generateContentMock.mockReset();
    constructorOptions.length = 0;
  });

  it('sender skjemaet som responseJsonSchema og leser tekst, tokens og modell', async () => {
    generateContentMock.mockResolvedValue({
      text: '{"approved": true, "findings": []}',
      usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 4 },
      modelVersion: 'gemini-test-001',
    });
    const schema = { type: 'object' };
    const res = await new GeminiProvider(config()).run({
      role: 'review',
      prompt: 'se over diffen',
      cwd: '/wt',
      jsonSchema: schema,
      timeoutMs: 1000,
    });
    expect(res.ok).toBe(true);
    expect(res.text).toBe('{"approved": true, "findings": []}');
    expect(res.inputTokens).toBe(11);
    expect(res.outputTokens).toBe(4);
    expect(res.model).toBe('gemini-test-001');
    expect(res.costUsd).toBeNull();
    expect(constructorOptions[0]?.apiKey).toBe(KEY);
    expect(constructorOptions[0]?.apiVersion).toBe('v1beta');
    const req = generateContentMock.mock.calls[0]?.[0];
    expect(req?.model).toBe('gemini-test');
    expect(req?.contents).toBe('se over diffen');
    expect(req?.config?.responseMimeType).toBe('application/json');
    expect(req?.config?.responseJsonSchema).toBe(schema);
    expect(req?.config?.automaticContinuation).toBe(false);
  });

  it('P1-2: tankene er output, og med pris beregnes kostnaden', async () => {
    generateContentMock.mockResolvedValue({
      text: 'ok',
      usageMetadata: {
        promptTokenCount: 100,
        cachedContentTokenCount: 40,
        candidatesTokenCount: 4,
        thoughtsTokenCount: 6,
      },
    });
    const res = await new GeminiProvider(
      config({ geminiPrice: { input: 1, output: 4, cached: 0.1 } })
    ).run({ role: 'review', prompt: 'p', cwd: '/', timeoutMs: 1000 });
    expect(res.outputTokens).toBe(10);
    expect(res.cachedInputTokens).toBe(40);
    expect(res.costUsd).toBeCloseTo((60 * 1 + 40 * 0.1 + 10 * 4) / 1e6, 10);
    expect(res.costEstimated).toBe(true);
  });

  it('uten skjema: ingen responseMimeType', async () => {
    generateContentMock.mockResolvedValue({ text: 'ok' });
    await new GeminiProvider(config()).run({
      role: 'review',
      prompt: 'p',
      cwd: '/',
      timeoutMs: 1000,
    });
    expect(generateContentMock.mock.calls[0]?.[0].config?.responseMimeType).toBeUndefined();
  });

  it('uten nøkkel: unavailable, og ingen kall', async () => {
    const res = await new GeminiProvider(fakeConfig()).run({
      role: 'review',
      prompt: 'p',
      cwd: '/',
      timeoutMs: 1000,
    });
    expect(res.ok).toBe(false);
    expect(res.unavailable).toBe(true);
    expect(res.errorTail).toContain('GEMINI_API_KEY');
    expect(generateContentMock).not.toHaveBeenCalled();
  });

  it('kan aldri implementere', async () => {
    await expect(
      new GeminiProvider(config()).run({ role: 'implement', prompt: 'p', cwd: '/', timeoutMs: 1 })
    ).rejects.toThrow(/implementerer/);
  });

  it('tom respons er ikke suksess', async () => {
    generateContentMock.mockResolvedValue({ text: undefined });
    const res = await new GeminiProvider(config()).run({
      role: 'review',
      prompt: 'p',
      cwd: '/',
      timeoutMs: 1000,
    });
    expect(res.ok).toBe(false);
    expect(res.errorTail).toContain('tom respons');
  });

  it('API-feil: ok=false, og nøkkelen lekker aldri', async () => {
    generateContentMock.mockRejectedValue(new Error(`401 Unauthorized for key ${KEY}`));
    const res = await new GeminiProvider(config()).run({
      role: 'review',
      prompt: 'p',
      cwd: '/',
      timeoutMs: 1000,
    });
    expect(res.ok).toBe(false);
    expect(res.errorTail).not.toContain(KEY);
    expect(res.errorTail).toContain('[GEMINI_API_KEY]');
  });

  function hangs(): void {
    generateContentMock.mockImplementation(
      ({ config: c }) =>
        new Promise((_, reject) => {
          c?.abortSignal?.addEventListener('abort', () => reject(new Error('aborted')));
        })
    );
  }

  it('timeout gir timedOut', async () => {
    hangs();
    const res = await new GeminiProvider(config()).run({
      role: 'review',
      prompt: 'p',
      cwd: '/',
      timeoutMs: 20,
    });
    expect(res.timedOut).toBe(true);
    expect(res.aborted).toBe(false);
  });

  it('signalet avbryter kallet og gir aborted', async () => {
    hangs();
    const controller = new AbortController();
    const pending = new GeminiProvider(config()).run({
      role: 'review',
      prompt: 'p',
      cwd: '/',
      timeoutMs: 10_000,
      signal: controller.signal,
    });
    controller.abort();
    const res = await pending;
    expect(res.aborted).toBe(true);
    expect(res.timedOut).toBe(false);
  });
});
