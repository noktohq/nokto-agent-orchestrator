import { z } from 'zod';
import type { ReviewFinding } from '../types.js';

/**
 * Skjemaene for strukturerte svar fra leverandørene. Hvert svar har to former:
 *
 * - JSON Schema som sendes til leverandøren (`claude --json-schema`, `codex exec
 *   --output-schema`, Gemini `responseJsonSchema`). Skjemaene følger OpenAIs strenge
 *   format, som Codex krever: alle felt `required`, `additionalProperties: false`, og
 *   nullbare felt som `["string", "null"]`.
 * - zod, som validerer svaret uansett hva leverandøren lover. Et svar med feil type, for
 *   eksempel `steps: [42]`, avvises (F12).
 */

export const planSchema = z.object({
  summary: z.string().min(1),
  steps: z
    .array(
      z.object({
        order: z.number().int().min(0),
        description: z.string().min(1),
        files: z.array(z.string().min(1)).default([]),
      })
    )
    .min(1),
  risks: z.array(z.string()),
  filesExpectedToChange: z.array(z.string().min(1)),
});

export const PLAN_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'steps', 'risks', 'filesExpectedToChange'],
  properties: {
    summary: { type: 'string', description: 'Kort beskrivelse av løsningen.' },
    steps: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['order', 'description', 'files'],
        properties: {
          order: { type: 'integer' },
          description: { type: 'string' },
          files: { type: 'array', items: { type: 'string' } },
        },
      },
    },
    risks: { type: 'array', items: { type: 'string' } },
    filesExpectedToChange: { type: 'array', items: { type: 'string' } },
  },
};

export const planValidationSchema = z.object({
  approved: z.boolean(),
  reasons: z.array(z.string()),
});

export const PLAN_VALIDATION_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['approved', 'reasons'],
  properties: {
    approved: { type: 'boolean' },
    reasons: { type: 'array', items: { type: 'string' } },
  },
};

const SEVERITY_ALIASES: Readonly<Record<string, ReviewFinding['severity']>> = {
  blocker: 'blocker',
  critical: 'blocker',
  fatal: 'blocker',
  severe: 'blocker',
  major: 'major',
  high: 'major',
  error: 'major',
  medium: 'major',
  moderate: 'major',
  minor: 'minor',
  low: 'minor',
  warning: 'minor',
  info: 'info',
  informational: 'info',
  note: 'info',
  nit: 'info',
  suggestion: 'info',
};

/**
 * Normaliserer alvorlighetsgraden. Ukjente verdier blir `blocker`: et funn revieweren
 * ikke har klassifisert etter skjemaet, regnes ikke som trygt.
 */
export function normalizeSeverity(raw: string): ReviewFinding['severity'] {
  return SEVERITY_ALIASES[raw.trim().toLowerCase()] ?? 'blocker';
}

export const reviewSchema = z.object({
  approved: z.boolean(),
  findings: z.array(
    z.object({
      severity: z.string().min(1).transform(normalizeSeverity),
      file: z
        .string()
        .nullable()
        .optional()
        .transform((f) => f ?? null),
      summary: z.string().min(1),
    })
  ),
});

export const REVIEW_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['approved', 'findings'],
  properties: {
    approved: { type: 'boolean' },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['severity', 'file', 'summary'],
        properties: {
          severity: { type: 'string', enum: ['blocker', 'major', 'minor', 'info'] },
          file: { type: ['string', 'null'] },
          summary: { type: 'string' },
        },
      },
    },
  },
};
