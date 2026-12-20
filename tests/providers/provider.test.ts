import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  jsonCandidates,
  looksUnavailable,
  parseStructured,
  StructuredOutputError,
} from '../../src/providers/provider.js';

const schema = z.object({ approved: z.boolean() });

describe('jsonCandidates', () => {
  it('finner hele teksten, kodeblokker og balanserte objekter uten grådig regex', () => {
    const text = 'Her: {"a": "} ikke slutt", "b": {"c": 1}} og ```json\n{"d": 2}\n``` ferdig';
    const c = jsonCandidates(text);
    expect(c).toContain('{"a": "} ikke slutt", "b": {"c": 1}}');
    expect(c).toContain('{"d": 2}');
    expect(c).not.toContain(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
  });
});

describe('parseStructured', () => {
  it('bruker leverandørens strukturerte felt først', () => {
    expect(parseStructured(schema, { structured: { approved: true }, text: 'tull' })).toEqual({
      approved: true,
    });
  });

  it('faller tilbake til teksten når det strukturerte feltet har feil form', () => {
    expect(
      parseStructured(schema, { structured: { approved: 'ja' }, text: '{"approved": false}' })
    ).toEqual({ approved: false });
  });

  it('avviser feil type (F12) med avvikene i meldingen', () => {
    expect(() =>
      parseStructured(schema, { structured: undefined, text: '{"approved": 1}' })
    ).toThrow(/approved/);
  });

  it('avviser tvetydige svar', () => {
    expect(() =>
      parseStructured(schema, {
        structured: undefined,
        text: '{"approved": false} men egentlig {"approved": true}',
      })
    ).toThrow(StructuredOutputError);
  });

  it('godtar samme svar to ganger (hele teksten og kodeblokk)', () => {
    expect(
      parseStructured(schema, { structured: undefined, text: '```json\n{"approved": true}\n```' })
    ).toEqual({ approved: true });
  });

  it('ingen JSON gir StructuredOutputError', () => {
    expect(() => parseStructured(schema, { structured: undefined, text: 'beklager' })).toThrow(
      /Fant ingen gyldig JSON/
    );
  });
});

describe('looksUnavailable', () => {
  it('kjenner igjen manglende binær på verten og i containeren', () => {
    expect(looksUnavailable(127, '')).toBe(true);
    expect(looksUnavailable(null, 'Error: spawn claude ENOENT')).toBe(true);
    expect(looksUnavailable(125, 'exec: "codex": executable file not found in $PATH')).toBe(true);
    expect(looksUnavailable(1, 'noe annet')).toBe(false);
  });
});
