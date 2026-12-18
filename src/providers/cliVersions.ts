/**
 * CLI-versjoner som er kontrakttestet: `tests/contract/cli-contract.test.ts` kjører
 * orkestratorens faktiske argv mot nøyaktig disse versjonene i CI-jobben "CLI contract".
 * Oppgrader her, og CI installerer og tester den nye versjonen. `doctor` sier fra når
 * den installerte versjonen avviker.
 */
export const TESTED_CLI_VERSIONS = {
  claude: '2.1.352',
  codex: '0.179.0',
} as const;

/** Første x.y.z i en `--version`-utskrift, f.eks. "codex-cli 0.179.0" → "0.179.0". */
export function extractVersion(text: string | null | undefined): string | null {
  if (!text) return null;
  const match = /(\d+\.\d+\.\d+)/.exec(text);
  return match?.[1] ?? null;
}
