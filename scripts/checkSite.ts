/**
 * Kontrollerer nettsiden i docs/ uten nettverk:
 *
 *   tsx scripts/checkSite.ts
 *
 * - interne lenker, ankere og filer finnes, og hver id er unik
 * - siden laster ingenting fra andre domener
 * - tekst i flex-beholdere ligger i ett element, så mellomrommene ikke forsvinner
 * - hver «Be om demo» går til kontaktskjemaet på nokto.no med en kilde som begynner med `nao-`
 * - sidene nevner én og samme versjon, og den står i CHANGELOG.md
 * - `?v=` på lokale filer er de åtte første tegnene av filens SHA-256, så en endret fil
 *   ikke hentes fra nettleserens mellomlager
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DOCS = join(ROOT, 'docs');
const BASE = 'https://noktohq.github.io/nokto-agent-orchestrator/';
const PAGES = ['index.html', 'utviklere/index.html'];
const SERVICES = ['ai-automatisering', 'integrasjoner'];

const errors: string[] = [];
const html = new Map(PAGES.map((p) => [p, readFileSync(join(DOCS, p), 'utf8')]));

/** Gruppene fra hvert treff, uten hele treffet. */
const groups = (source: string, pattern: RegExp): string[][] =>
  [...source.matchAll(pattern)].map((m) => m.slice(1).map((g) => g ?? ''));
const idsOf = (page: string): string[] => groups(html.get(page) ?? '', /\sid="([^"]+)"/g).flat();

/** Kontrollerer en adresse på siden selv, og returnerer false når den peker ut av siden. */
function checkLocal(page: string, url: string): boolean {
  const target = new URL(url.replaceAll('&amp;', '&'), BASE + page);
  if (!target.href.startsWith(BASE)) return false;
  let file = target.pathname.slice(new URL(BASE).pathname.length);
  if (file === '' || file.endsWith('/')) file += 'index.html';
  const path = join(DOCS, file);
  if (!existsSync(path) || !statSync(path).isFile()) {
    errors.push(`${page}: ${url} finnes ikke (${relative(ROOT, path)})`);
    return true;
  }
  const anchor = target.hash.slice(1);
  if (anchor && !idsOf(file).includes(anchor)) {
    errors.push(`${page}: ankeret i ${url} finnes ikke`);
  }
  const version = target.searchParams.get('v');
  if (version !== null) {
    const hash = createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, 8);
    if (version !== hash) errors.push(`${page}: ${url} skal ha ?v=${hash}`);
  }
  return true;
}

const versions = new Set<string>();
for (const [page, source] of html) {
  const ids = idsOf(page);
  for (const id of new Set(ids)) {
    if (ids.filter((other) => other === id).length > 1) {
      errors.push(`${page}: id="${id}" er brukt flere ganger`);
    }
  }

  for (const [name = '', attributes = ''] of groups(source, /<([a-z]+)\s([^>]*)>/g)) {
    for (const [attribute, url = ''] of groups(attributes, /\b(href|src|content)="([^"]*)"/g)) {
      if (attribute === 'content' && !url.startsWith(BASE)) continue;
      if (/^(tel|mailto):/.test(url)) continue;
      const loads = attribute === 'src' || (name === 'link' && !attributes.includes('canonical'));
      if (!checkLocal(page, url) && loads)
        errors.push(`${page}: laster ${url} fra et annet domene`);
    }
  }

  // Disse elementene er flex-beholdere. Et <span> midt i teksten blir et eget flex-element, og
  // mellomrommene rundt det forsvinner. Hele teksten må ligge i ett element.
  const split =
    /<(?:a|summary|label|p class="stopplinje")(?=[\s>])[^>]*>(?:\s*<input[^>]*>)?([^<]*)<span class="hel"/g;
  for (const [before = ''] of groups(source, split)) {
    errors.push(
      `${page}: teksten «${before.trim()} …» må ligge i ett element for å beholde mellomrommene`
    );
  }

  const sources: string[] = [];
  for (const [attributes = '', body = ''] of groups(source, /<a\s([^>]*)>([\s\S]*?)<\/a\s*>/g)) {
    const href = (/href="([^"]*)"/.exec(attributes)?.[1] ?? '').replaceAll('&amp;', '&');
    const isDemo = body.includes('Be om demo');
    if (isDemo !== href.startsWith('https://nokto.no/kontakt/')) {
      errors.push(`${page}: «Be om demo» og kontaktskjemaet hører sammen, men fant ${href}`);
    }
    if (!isDemo) continue;
    const url = new URL(href);
    const from = url.searchParams.get('fra') ?? '';
    sources.push(from);
    if (
      !SERVICES.includes(url.searchParams.get('tjeneste') ?? '') ||
      !/^nao-[a-z]+$/.test(from) ||
      url.hash !== '#kontaktForm'
    ) {
      errors.push(`${page}: feil i demo-lenken ${href}`);
    }
  }
  if (sources.length === 0) errors.push(`${page}: mangler «Be om demo»`);
  if (new Set(sources).size !== sources.length) {
    errors.push(`${page}: to demo-lenker har samme kilde (${sources.join(', ')})`);
  }

  for (const [json = ''] of groups(
    source,
    /<script type="application\/ld\+json">([\s\S]*?)<\/script>/g
  )) {
    try {
      JSON.parse(json);
    } catch (e) {
      errors.push(`${page}: ugyldig JSON-LD (${(e as Error).message})`);
    }
  }
  for (const version of groups(source, /\bv?(\d+\.\d+\.\d+)\b/g).flat()) versions.add(version);
}

if (versions.size !== 1) {
  errors.push(`Sidene skal nevne én versjon, men nevner ${[...versions].join(', ') || 'ingen'}`);
}
const changelog = readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8');
for (const version of versions) {
  if (!changelog.includes(`\n## ${version} `)) errors.push(`${version} står ikke i CHANGELOG.md`);
}

if (errors.length > 0) {
  console.error(errors.map((e) => `✗ ${e}`).join('\n'));
  process.exit(1);
}
console.log(`✓ Nettsiden er i orden: ${PAGES.length} sider, versjon ${[...versions][0]}`);
