import { describe, expect, it } from 'vitest';
import {
  MAX_REVIEW_DIFF_CHARS,
  normalizeSeverity,
  parseReviewResult,
  pickReviewer,
  rejectUnreviewableDiff,
  reviewHasBlockers,
  reviewPassed,
} from '../../src/orchestrator/reviewer.js';
import type { ProviderName } from '../../src/types.js';

describe('parseReviewResult', () => {
  it('parser gyldig JSON', () => {
    const result = parseReviewResult(
      'claude',
      'Her er vurderingen:\n{"approved": true, "findings": [{"severity": "minor", "file": "a.ts", "summary": "ok"}]}'
    );
    expect(result.approved).toBe(true);
    expect(result.findings).toHaveLength(1);
    expect(result.reviewer).toBe('claude');
  });

  it('parser rene JSON-svar fra Gemini (responseMimeType application/json)', () => {
    const result = parseReviewResult('gemini', '{"approved": false, "findings": []}');
    expect(result.approved).toBe(false);
    expect(result.reviewer).toBe('gemini');
  });

  it('avviser (approved: false) når det ikke finnes gyldig JSON', () => {
    const result = parseReviewResult('codex', 'jeg klarte ikke å gjennomgå dette');
    expect(result.approved).toBe(false);
    expect(result.findings[0]?.severity).toBe('blocker');
  });

  it('avviser når JSON mangler påkrevde felt', () => {
    const result = parseReviewResult('claude', '{"foo": "bar"}');
    expect(result.approved).toBe(false);
    expect(result.findings[0]?.summary).toMatch(/feil form/);
  });

  it('F13 / P0-6: approved: true med et critical-funn blokkerer (critical → blocker)', () => {
    const review = parseReviewResult(
      'claude',
      '{"approved":true,"findings":[{"severity":"critical","file":"a.ts","summary":"SQL injection"}]}'
    );
    expect(review.findings[0]?.severity).toBe('blocker');
    expect(reviewPassed(review)).toBe(false);
  });

  it('F13 / P0-6: approved: true med et major-funn blokkerer', () => {
    const review = parseReviewResult(
      'claude',
      '{"approved":true,"findings":[{"severity":"major","file":"a.ts","summary":"auth bypass"}]}'
    );
    expect(review.approved).toBe(true);
    expect(reviewPassed(review)).toBe(false);
  });

  it('F13 / P0-6: funn som ikke er objekter avvises', () => {
    const review = parseReviewResult('claude', '{"approved":true,"findings":["fritekst"]}');
    expect(review.approved).toBe(false);
    expect(review.findings).toEqual([expect.objectContaining({ severity: 'blocker', file: null })]);
  });

  it('F13 / P0-6: approved som ikke er boolean avvises', () => {
    expect(parseReviewResult('claude', '{"approved":"yes","findings":[]}').approved).toBe(false);
  });

  it('tolker svar i en kodeblokk', () => {
    const review = parseReviewResult(
      'codex',
      'Vurdering:\n```json\n{"approved": true, "findings": []}\n```\nFerdig.'
    );
    expect(reviewPassed(review)).toBe(true);
  });

  it('to motstridende JSON-objekter gir avvisning, ikke det første', () => {
    const review = parseReviewResult(
      'claude',
      '{"approved": true, "findings": []}\nVent, jeg tok feil:\n{"approved": false, "findings": []}'
    );
    expect(review.approved).toBe(false);
  });

  it('manglende file blir null', () => {
    const review = parseReviewResult(
      'gemini',
      '{"approved":true,"findings":[{"severity":"info","summary":"ok"}]}'
    );
    expect(review.findings[0]).toEqual({ severity: 'info', file: null, summary: 'ok' });
  });
});

describe('normalizeSeverity', () => {
  it('normaliserer kjente navn og gjør ukjente til blocker', () => {
    expect(normalizeSeverity('Critical')).toBe('blocker');
    expect(normalizeSeverity('HIGH')).toBe('major');
    expect(normalizeSeverity('medium')).toBe('major');
    expect(normalizeSeverity(' minor ')).toBe('minor');
    expect(normalizeSeverity('low')).toBe('minor');
    expect(normalizeSeverity('nit')).toBe('info');
    expect(normalizeSeverity('kanskje')).toBe('blocker');
  });
});

describe('rejectUnreviewableDiff — S7 / P0-6: diff over grensen avvises', () => {
  it('avviser tom diff', () => {
    expect(rejectUnreviewableDiff('claude', '  \n')?.findings[0]?.severity).toBe('blocker');
  });

  it('avviser en diff på 200 000 tegn i stedet for å kutte den', () => {
    const review = rejectUnreviewableDiff('claude', 'x'.repeat(200_000));
    expect(review?.approved).toBe(false);
    expect(review?.findings[0]?.summary).toMatch(/for stor/);
  });

  it('slipper gjennom en diff på grensen', () => {
    expect(rejectUnreviewableDiff('gemini', 'x'.repeat(MAX_REVIEW_DIFF_CHARS))).toBeNull();
  });
});

describe('pickReviewer', () => {
  const available = (...names: ProviderName[]) => new Set<ProviderName>(names);

  it('velger første tilgjengelige leverandør i prioritert rekkefølge', () => {
    expect(pickReviewer(['claude', 'gemini'] as const, available('claude', 'gemini'))).toBe(
      'claude'
    );
    expect(pickReviewer(['codex', 'gemini'] as const, available('codex', 'gemini'))).toBe('codex');
  });

  it('faller tilbake til Gemini når den foretrukne CLI-en ikke er tilgjengelig', () => {
    expect(pickReviewer(['claude', 'gemini'] as const, available('gemini'))).toBe('gemini');
    expect(pickReviewer(['codex', 'gemini'] as const, available('claude', 'gemini'))).toBe(
      'gemini'
    );
  });

  it('returnerer null (aldri en antatt leverandør) når ingen er tilgjengelig', () => {
    expect(pickReviewer(['claude', 'gemini'] as const, available())).toBeNull();
    expect(pickReviewer(['codex', 'gemini'] as const, available('github'))).toBeNull();
  });
});

describe('reviewHasBlockers', () => {
  it('er true når minst ett funn har severity blocker', () => {
    expect(
      reviewHasBlockers({
        reviewer: 'claude',
        approved: false,
        findings: [{ severity: 'blocker', file: null, summary: 'x' }],
        raw: '',
      })
    ).toBe(true);
  });

  it('er true når minst ett funn er major', () => {
    expect(
      reviewHasBlockers({
        reviewer: 'claude',
        approved: true,
        findings: [{ severity: 'major', file: null, summary: 'x' }],
        raw: '',
      })
    ).toBe(true);
  });

  it('er false når ingen funn er blocker eller major', () => {
    expect(
      reviewHasBlockers({
        reviewer: 'claude',
        approved: true,
        findings: [{ severity: 'minor', file: null, summary: 'x' }],
        raw: '',
      })
    ).toBe(false);
  });
});
