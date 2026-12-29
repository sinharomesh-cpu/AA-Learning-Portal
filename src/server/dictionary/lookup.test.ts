import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NOT_FOUND, loadDictionaryData, lookupIn, lookupWord, normaliseWord, resetDictionaryCache } from './lookup';

/** E-1 look-up against the synthetic fixture (tests/fixtures/dictionary). */
const DIR = 'tests/fixtures/dictionary';
const data = loadDictionaryData(DIR);
const env = { AA_DICTIONARY_ENABLED: 'true', AA_DICTIONARY_DATA: DIR } as unknown as NodeJS.ProcessEnv;
const found = (w: string) => {
  const r = lookupIn(data, w);
  return r.status === 'found' ? r.entry.word : null;
};

describe('E-1 Dictionary look-up', () => {
  it('finds a word, case and spaces ignored', () => {
    expect(found('happy')).toBe('happy');
    expect(found('  HAPPY ')).toBe('happy');
    expect(found('ice  cream')).toBe('ice cream');
    expect(found('london')).toBe('London');
  });

  it('matches word forms: WordNet forms and regular endings (FR-034.2)', () => {
    expect(found('children')).toBe('child');
    expect(found('ran')).toBe('run');
    expect(found('running')).toBe('run');
    expect(found('runs')).toBe('run');
    expect(found('tries')).toBe('try');
    expect(found('tried')).toBe('try');
    expect(found('hopping')).toBe('hop');
    expect(found('banks')).toBe('bank');
  });

  it('shows at most three senses first, the rest under More meanings', () => {
    const r = lookupIn(data, 'happy');
    if (r.status !== 'found') throw new Error('not found');
    expect(r.entry.main.flatMap((g) => g.senses)).toHaveLength(3);
    expect(r.entry.more.flatMap((g) => g.senses)).toHaveLength(1);
    expect(r.entry.main[0]!.label).toBe('a describing word (adjective)');
  });

  it('SAFE-T01 blocked, held, unknown and invalid input all give the same constant result', () => {
    const inputs = [
      'zzblocked',
      'zzheld',
      'zzcanaryqx',
      '',
      '   ',
      'h@ppy',
      'a'.repeat(41),
      '<script>',
      '12',
      null,
      42,
      {},
    ];
    for (const i of inputs) expect(lookupIn(data, i)).toBe(NOT_FOUND);
    expect(JSON.stringify(NOT_FOUND)).toBe('{"status":"not_found"}');
  });

  it('SAFE-T02 a not-found result never contains the input', () => {
    for (const w of ['zzblocked', 'zzcanaryqx', 'zzheld']) expect(JSON.stringify(lookupIn(data, w))).not.toContain(w);
  });

  it('SAFE-T05 an inflected form of a blocked or held word is not found', () => {
    for (const w of ['zzblockeds', 'zzblockeding', 'zzblockeded', 'zzhelds', 'zzhelding']) {
      expect(lookupIn(data, w)).toBe(NOT_FOUND);
    }
  });

  it('SAFE-T06/T07 the guard list wins even if a guarded word were present in the data', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dict-'));
    writeFileSync(
      join(dir, 'static_data.json'),
      JSON.stringify({ zzblocked: [{ p: 'noun', f: ['zzb'], s: [{ id: 'x', d: 'd', x: [], syn: [], ant: [] }] }] }),
    );
    writeFileSync(join(dir, 'guard_words.json'), JSON.stringify(['zzblocked']));
    const d = loadDictionaryData(dir);
    expect(lookupIn(d, 'zzblocked')).toBe(NOT_FOUND);
    expect(lookupIn(d, 'zzb')).toBe(NOT_FOUND);
    expect(d.entries.zzblocked).toBeUndefined();
  });

  it('accepts only letters, apostrophes, hyphens and spaces, 1 to 40 characters', () => {
    expect(normaliseWord("don't")).toBe("don't");
    expect(normaliseWord('Don’t')).toBe("don't");
    expect(normaliseWord('well-known')).toBe('well-known');
    for (const bad of ['-a', "a'", 'a1', 'a\u0000b', 'ä', '\u202ehappy']) expect(normaliseWord(bad)).toBeNull();
  });

  it('is off unless enabled with a data directory', () => {
    resetDictionaryCache();
    expect(lookupWord('happy', { env: {} as unknown as NodeJS.ProcessEnv })).toBe(NOT_FOUND);
    expect(lookupWord('happy', { env: { AA_DICTIONARY_ENABLED: 'true' } as unknown as NodeJS.ProcessEnv })).toBe(
      NOT_FOUND,
    );
    expect(lookupWord('happy', { env }).status).toBe('found');
  });

  it('SAFE-T14 no log line contains a looked-up word: 50 look-ups, including forced errors', () => {
    const lines: string[] = [];
    const capture = (...a: unknown[]) =>
      lines.push(a.map((x) => (x instanceof Error ? `${x.message} ${x.stack}` : String(x))).join(' '));
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(capture),
    );
    const words: string[] = [];
    try {
      resetDictionaryCache();
      for (let i = 0; i < 40; i++) {
        const w =
          i % 2
            ? `zzcanary${String.fromCharCode(97 + (i % 26))}qx`
            : ['happy', 'running', 'zzblocked', 'children'][i % 4]!;
        words.push(w);
        lookupWord(w, { env });
      }
      // Forced errors: a missing data directory and corrupt data, with the default logger.
      const bad = mkdtempSync(join(tmpdir(), 'dict-bad-'));
      writeFileSync(join(bad, 'static_data.json'), '{not json');
      for (let i = 0; i < 10; i++) {
        const w = `zzerrorcanary${String.fromCharCode(97 + i)}`;
        words.push(w);
        resetDictionaryCache();
        const r = lookupWord(w, { env: { ...env, AA_DICTIONARY_DATA: i % 2 ? bad : join(bad, 'missing') } });
        expect(r.status).toBe('error');
        expect(JSON.stringify(r)).not.toContain(w);
      }
    } finally {
      spies.forEach((s) => s.mockRestore());
      resetDictionaryCache();
    }
    expect(words).toHaveLength(50);
    expect(lines.length).toBeGreaterThan(0); // the forced errors were logged …
    for (const l of lines) expect(l).toBe('[dictionary] lookup_failed'); // … as a fixed code only
    for (const w of words) for (const l of lines) expect(l).not.toContain(w);
  });
});
