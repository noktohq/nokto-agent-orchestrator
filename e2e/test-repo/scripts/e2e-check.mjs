// Testkommandoen for ende-til-ende-røyktesten (scripts/e2eSmoke.ts i nokto-agent-orchestrator).
// Legg filen i testrepoet som scripts/e2e-check.mjs på basegrenen.
//
// Hver e2e/smoke-<id>.md skal inneholde nøyaktig "NOKTO E2E <id>" og et linjeskift.
import { existsSync, readdirSync, readFileSync } from 'node:fs';

const dir = 'e2e';
const files = existsSync(dir)
  ? readdirSync(dir).filter((name) => /^smoke-[a-z0-9-]+\.md$/.test(name))
  : [];
if (files.length === 0) {
  console.error('Fant ingen e2e/smoke-*.md.');
  process.exit(1);
}
for (const name of files) {
  const id = name.slice('smoke-'.length, -'.md'.length);
  const text = readFileSync(`${dir}/${name}`, 'utf8');
  if (text !== `NOKTO E2E ${id}\n`) {
    console.error(`${dir}/${name} har feil innhold: ${JSON.stringify(text.slice(0, 80))}`);
    process.exit(1);
  }
}
console.log(`ok: ${files.length} fil(er)`);
