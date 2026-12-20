/**
 * Kjente sikkerhetshull fra revisjonen (desember 2026), skrevet som tester av ØNSKET atferd.
 *
 * `it.fails` betyr at testen forventes å feile i dag. Når et hull lukkes, begynner
 * `it.fails`-testen å feile; flytt den da til en vanlig test i modulens testfil og
 * fjern den herfra. Hver test viser til funn-ID (S/F) og veikart-ID (P0/P1).
 */
import { describe, expect, it } from 'vitest';
import { parsePlan } from '../../src/orchestrator/planner.js';

describe('F12 / P1-1: planen skal valideres på type', () => {
  it.fails('steg og filer med feil type avvises', () => {
    expect(() =>
      parsePlan('{"summary":"s","steps":[42],"risks":[{"x":1}],"filesExpectedToChange":[7,null]}')
    ).toThrow();
  });
});
