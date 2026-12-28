import { readFileSync } from 'node:fs';
import { CORE_SCHEMA, load, mergeTag } from 'js-yaml';
import { taskContractSchema } from '../types.js';
import type { TaskContract } from '../types.js';

export class ContractParseError extends Error {}

/**
 * YAML 1.2 med merge-nøkler (`<<`), som js-yaml 5 ikke har på som standard. Uten mergeTag blir
 * `<<` en ukjent nøkkel som zod fjerner, og flettede grenser som maxCostUsd forsvinner stille.
 */
const CONTRACT_SCHEMA = CORE_SCHEMA.withTags(mergeTag);

/** Leser og strengt validerer en oppgavekontrakt fra en YAML- eller JSON-fil. */
export function loadTaskContract(path: string): TaskContract {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    throw new ContractParseError(
      `Kunne ikke lese oppgavefil "${path}": ${err instanceof Error ? err.message : String(err)}`
    );
  }

  let parsed: unknown;
  try {
    parsed = load(raw, { schema: CONTRACT_SCHEMA });
  } catch (err) {
    throw new ContractParseError(
      `Ugyldig YAML/JSON i "${path}": ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const result = taskContractSchema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new ContractParseError(`Oppgavekontrakt "${path}" er ugyldig: ${issues}`);
  }
  return result.data;
}
