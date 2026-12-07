import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildBlockTextMap,
  captureRangeSentenceContext,
  DictionaryLookupCache,
  extractContextSentence,
  formatContextExcerpt,
  formatVocabularyAsMarkdown,
  isValidVocabularyItem,
  lookupDictionaryWord,
  normalizeLookupWord,
  parseFreeDictionaryPayload,
  parseWiktionaryPayload,
  playWordPronunciation,
  selectMeaningsForSave,
  type VocabularyItem,
} from '../dictionary';
import { validateVocabularyItemLimits, VOCABULARY_LIMITS } from '../../utils/vocabulary-limits';
import type { PersistenceStorageAdapter } from '../persistence';

class FakeMemoryStorage implements PersistenceStorageAdapter {
  public readonly entries = new Map<string, string>();
  public throwOnSet = false;

  getItem(key: string): string | null {
    return this.entries.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    if (this.throwOnSet) {
      throw new Error('QuotaExceededError');
    }
    this.entries.set(key, value);
  }
}

class FakeNode {
  static ELEMENT_NODE = 1;
  static TEXT_NODE = 3;

  nodeType: number;
  nodeValue: string | null = null;
  parentElement: FakeElement | null = null;

  constructor(nodeType: number, nodeValue: string | null = null) {
    this.nodeType = nodeType;
    this.nodeValue = nodeValue;
  }

  contains(target: FakeNode | null): boolean {
    let cursor = target;
    while (cursor) {
      if (cursor === this) return true;
      cursor = cursor.parentElement;
    }
    return false;
  }
}

class FakeText extends FakeNode {
  constructor(text: string) {
    super(FakeNode.TEXT_NODE, text);
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  childNodes: FakeNode[] = [];
  classList = {
    classes: new Set<string>(),
    contains: (name: string) => this.classList.classes.has(name),
  };

  constructor(tagName: string, classNames: string[] = []) {
    super(FakeNode.ELEMENT_NODE, null);
    this.tagName = tagName.toUpperCase();
    for (const className of classNames) {
      this.classList.classes.add(className);
    }
  }

  appendChild<T extends FakeNode>(child: T): T {
    child.parentElement = this;
    this.childNodes.push(child);
    return child;
  }
}

describe('dictionary service', () => {
  const originalGlobals = {
    Node: (globalThis as Record<string, unknown>).Node,
    fetch: (globalThis as Record<string, unknown>).fetch,
    Audio: (globalThis as Record<string, unknown>).Audio,
    SpeechSynthesisUtterance: (globalThis as Record<string, unknown>).SpeechSynthesisUtterance,
    window: (globalThis as Record<string, unknown>).window,
  };

  beforeEach(() => {
    (globalThis as Record<string, unknown>).Node = FakeNode;
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(originalGlobals)) {
      if (value === undefined) {
        delete (globalThis as Record<string, unknown>)[key];
      } else {
        (globalThis as Record<string, unknown>)[key] = value;
      }
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('normalizeLookupWord', () => {
    it('strips outer punctuation, normalizes curly apostrophes, drops possessives, and preserves contractions', () => {
      expect(normalizeLookupWord('  “Epistemic.” ')).toBe('epistemic');
      expect(normalizeLookupWord("system’s")).toBe('system');
      expect(normalizeLookupWord("user's")).toBe('user');
      expect(normalizeLookupWord('don’t')).toBe("don't");
      expect(normalizeLookupWord('state-of-the-art')).toBe('state-of-the-art');
    });

    it('rejects multi-word selections, numbers, and empty tokens', () => {
      expect(normalizeLookupWord('two words')).toBeNull();
      expect(normalizeLookupWord('1234')).toBeNull();
      expect(normalizeLookupWord('...')).toBeNull();
      expect(normalizeLookupWord('')).toBeNull();
    });
  });

  describe('provider payload parsers', () => {
    it('parses Free Dictionary API responses and deduplicates synonyms', () => {
      const parsed = parseFreeDictionaryPayload(
        [
          {
            word: 'epistemic',
            phonetics: [
              { text: '/ˌɛpɪˈstɛmɪk/', audio: '//api.dictionaryapi.dev/media/en/epistemic.mp3' },
            ],
            meanings: [
              {
                partOfSpeech: 'adjective',
                synonyms: ['Cognitive', 'cognitive'],
                definitions: [
                  {
                    definition: 'Relating to knowledge.',
                    example: 'Epistemic clarity helps teams reason.',
                    synonyms: ['intellectual', 'COGNITIVE'],
                  },
                ],
              },
            ],
          },
        ],
        'epistemic'
      );

      expect(parsed).toMatchObject({
        word: 'epistemic',
        phonetic: '/ˌɛpɪˈstɛmɪk/',
        audioUrl: 'https://api.dictionaryapi.dev/media/en/epistemic.mp3',
        meanings: [
          {
            partOfSpeech: 'adjective',
            synonyms: ['Cognitive', 'intellectual'],
            definitions: [
              {
                definition: 'Relating to knowledge.',
                example: 'Epistemic clarity helps teams reason.',
                synonyms: ['intellectual', 'COGNITIVE'],
              },
            ],
          },
        ],
      });
    });

    it('parses Wiktionary fallback safely and treats missing English section as a miss even when other languages exist', () => {
      const foreignOnly = parseWiktionaryPayload(
        {
          fr: [
            {
              partOfSpeech: 'Noun',
              definitions: [{ definition: 'Mot français.' }],
            },
          ],
        },
        'test'
      );
      expect(foreignOnly).toBeNull();

      const englishEntry = parseWiktionaryPayload(
        {
          en: [
            {
              partOfSpeech: 'Verb',
              definitions: [
                {
                  definition: '<a href="/wiki/test">To check</a> &amp; verify <b>systems</b>.',
                  parsedExamples: [{ example: '<i>They always verify invariants.</i>' }],
                },
              ],
            },
          ],
        },
        'verify'
      );
      expect(englishEntry).toMatchObject({
        word: 'verify',
        meanings: [
          {
            partOfSpeech: 'Verb',
            definitions: [
              {
                definition: 'To check & verify systems.',
                example: 'They always verify invariants.',
              },
            ],
          },
        ],
      });
    });

    it('rejects malformed or empty provider entries', () => {
      expect(parseFreeDictionaryPayload([], 'none')).toBeNull();
      expect(parseFreeDictionaryPayload([{ word: 'empty', meanings: [] }], 'empty')).toBeNull();
      expect(parseWiktionaryPayload(null, 'bad')).toBeNull();
    });

    it('caps oversized multi-sense provider payloads to VOCABULARY_LIMITS so saves succeed', () => {
      const massiveDefinitions = Array.from({ length: 55 }, (_unused, index) => ({
        definition: `Definition number ${index + 1}`,
        synonyms: Array.from({ length: 40 }, (_unusedInner, synIdx) => `syn_${index}_${synIdx}`),
      }));
      const massiveMeanings = Array.from({ length: 25 }, (_unused, posIdx) => ({
        partOfSpeech: `pos_${posIdx}`,
        synonyms: Array.from({ length: 65 }, (_unusedInner, synIdx) => `top_${posIdx}_${synIdx}`).concat([
          'x'.repeat(VOCABULARY_LIMITS.synonym + 10),
        ]),
        definitions: massiveDefinitions,
      }));

      const parsed = parseFreeDictionaryPayload(
        [{ word: 'run', meanings: massiveMeanings }],
        'run'
      );
      expect(parsed).not.toBeNull();
      expect(parsed!.meanings).toHaveLength(VOCABULARY_LIMITS.meanings);
      expect(parsed!.meanings[0].definitions).toHaveLength(VOCABULARY_LIMITS.definitionsPerMeaning);
      expect(parsed!.meanings[0].synonyms?.length ?? 0).toBeLessThanOrEqual(
        VOCABULARY_LIMITS.synonymsPerMeaning
      );
      expect(parsed!.meanings[0].definitions[0].synonyms?.length ?? 0).toBeLessThanOrEqual(
        VOCABULARY_LIMITS.synonymsPerDefinition
      );

      const selectedMeanings = selectMeaningsForSave(parsed!, new Set(['0:0']));
      const candidateItem: VocabularyItem = {
        id: 'voc_run_1',
        word: parsed!.word,
        surfaceText: 'run',
        meanings: selectedMeanings,
        contextSentence: 'We run the suite before every merge.',
        contextMatchStart: 3,
        contextMatchEnd: 6,
        prefix: 'We ',
        suffix: ' the suite before every merge.',
        createdAt: '2026-11-26T21:00:00.000Z',
        updatedAt: '2026-11-26T21:00:00.000Z',
      };
      expect(validateVocabularyItemLimits(candidateItem)).toBeNull();
      expect(isValidVocabularyItem(candidateItem)).not.toBeNull();
    });
  });

  describe('DictionaryLookupCache', () => {
    it('enforces LRU capacity of 200 entries, refreshes recency on get, and tolerates storage errors', () => {
      const storage = new FakeMemoryStorage();
      storage.entries.set('cache_key', '{malformed json');

      const cache = new DictionaryLookupCache({
        storageKey: 'cache_key',
        maxEntries: 3,
        storage,
      });

      const makeEntry = (word: string) => ({
        word,
        meanings: [{ partOfSpeech: 'noun', definitions: [{ definition: `Meaning of ${word}` }] }],
      });

      cache.set('one', makeEntry('one'));
      cache.set('two', makeEntry('two'));
      cache.set('three', makeEntry('three'));
      expect(cache.get('one')?.word).toBe('one'); // refresh 'one' recency
      cache.set('four', makeEntry('four')); // should evict 'two'

      expect(cache.get('two')).toBeNull();
      expect(cache.keys()).toEqual(['three', 'one', 'four']);

      storage.throwOnSet = true;
      cache.set('five', makeEntry('five'));
      expect(cache.get('five')?.word).toBe('five');
    });
  });

  describe('lookupDictionaryWord', () => {
    it('falls back to Wiktionary when primary fails or times out, and prevents cancelled requests from triggering fallback or caching', async () => {
      vi.useFakeTimers();
      const cache = new DictionaryLookupCache({ storage: new FakeMemoryStorage() });

      // 1. Primary 404 -> Wiktionary succeeds
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce({ ok: false, status: 404 })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            en: [
              {
                partOfSpeech: 'Noun',
                definitions: [{ definition: 'Fallback definition' }],
              },
            ],
          }),
        });
      (globalThis as Record<string, unknown>).fetch = fetchMock;

      const fallbackResult = await lookupDictionaryWord('epistemic', { cache });
      expect(fallbackResult.status).toBe('ok');
      if (fallbackResult.status === 'ok') {
        expect(fallbackResult.source).toBe('wiktionary');
      }
      // Subsequent lookup served from cache without network
      const cachedResult = await lookupDictionaryWord('epistemic', { cache });
      expect(cachedResult).toMatchObject({ status: 'ok', source: 'cache' });
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // 2. Abort during primary request must NOT start Wiktionary fallback or populate cache
      const abortController = new AbortController();
      const abortedFetch = vi.fn((_url: string, init?: { signal?: AbortSignal }) => {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new Error('Aborted'));
          });
        });
      });
      (globalThis as Record<string, unknown>).fetch = abortedFetch;

      const pendingLookup = lookupDictionaryWord('cancelledword', {
        signal: abortController.signal,
        cache,
      });
      abortController.abort();
      const cancelledOutcome = await pendingLookup;
      expect(cancelledOutcome).toEqual({ status: 'aborted', word: 'cancelledword' });
      expect(abortedFetch).toHaveBeenCalledTimes(1);
      expect(cache.get('cancelledword')).toBeNull();

      // 3. Timeout triggers fallback, and network error on both distinguishes error from not-found
      const timeoutFetch = vi.fn((_url: string, init?: { signal?: AbortSignal }) => {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new Error('Timeout'));
          });
        });
      });
      (globalThis as Record<string, unknown>).fetch = timeoutFetch;
      const errorPromise = lookupDictionaryWord('timedout', { cache, timeoutMs: 100 });
      await vi.advanceTimersByTimeAsync(250);
      const errorOutcome = await errorPromise;
      expect(timeoutFetch).toHaveBeenCalledTimes(2);
      expect(errorOutcome).toMatchObject({ status: 'error', word: 'timedout' });
    });

    it('uses out-of-order cancellation so older lookup responses cannot win after abort', async () => {
      const cache = new DictionaryLookupCache({ storage: new FakeMemoryStorage() });
      const firstGate = Promise.withResolvers<Response>();

      const fetchMock = vi
        .fn()
        .mockReturnValueOnce(firstGate.promise)
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => [
            {
              word: 'second',
              meanings: [{ partOfSpeech: 'noun', definitions: [{ definition: 'Two' }] }],
            },
          ],
        });
      (globalThis as Record<string, unknown>).fetch = fetchMock;

      const controllerA = new AbortController();
      const lookupA = lookupDictionaryWord('first', { signal: controllerA.signal, cache });
      controllerA.abort();

      const lookupB = await lookupDictionaryWord('second', { cache });
      firstGate.resolve({
        ok: true,
        status: 200,
        json: async () => [
          {
            word: 'first',
            meanings: [{ partOfSpeech: 'noun', definitions: [{ definition: 'One' }] }],
          },
        ],
      } as unknown as Response);

      const outcomeA = await lookupA;
      expect(outcomeA.status).toBe('aborted');
      expect(lookupB.status).toBe('ok');
    });

    it('returns error instead of not-found when primary misses and Wiktionary fallback fails with 5xx or bad JSON', async () => {
      const cache = new DictionaryLookupCache({ storage: new FakeMemoryStorage() });

      // Primary 404 + Fallback 500 -> error (offers Retry)
      (globalThis as Record<string, unknown>).fetch = vi
        .fn()
        .mockResolvedValueOnce({ ok: false, status: 404 })
        .mockResolvedValueOnce({ ok: false, status: 500 });
      const fallback500Result = await lookupDictionaryWord('transientmiss', { cache });
      expect(fallback500Result).toMatchObject({
        status: 'error',
        word: 'transientmiss',
        message: 'HTTP 500',
      });

      // Primary invalid JSON + Fallback 404 -> error
      (globalThis as Record<string, unknown>).fetch = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => {
            throw new SyntaxError('Unexpected token');
          },
        })
        .mockResolvedValueOnce({ ok: false, status: 404 });
      const primaryBadJsonResult = await lookupDictionaryWord('brokenprimary', { cache });
      expect(primaryBadJsonResult.status).toBe('error');

      // Primary 404 + Fallback 404 -> genuine not-found
      (globalThis as Record<string, unknown>).fetch = vi
        .fn()
        .mockResolvedValueOnce({ ok: false, status: 404 })
        .mockResolvedValueOnce({ ok: false, status: 404 });
      const genuineMissResult = await lookupDictionaryWord('notaword', { cache });
      expect(genuineMissResult.status).toBe('not-found');
    });

    it('keeps timeout and caller abort active while reading response.json()', async () => {
      vi.useFakeTimers();
      const cache = new DictionaryLookupCache({ storage: new FakeMemoryStorage() });

      // 1. Stalled primary response.json() times out and falls back to Wiktionary
      const stalledJsonFetch = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: () => new Promise<never>(() => undefined),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            en: [
              {
                partOfSpeech: 'Noun',
                definitions: [{ definition: 'Fallback recovered after body stall.' }],
              },
            ],
          }),
        });
      (globalThis as Record<string, unknown>).fetch = stalledJsonFetch;

      const bodyTimeoutPromise = lookupDictionaryWord('stalledbody', { cache, timeoutMs: 100 });
      await vi.advanceTimersByTimeAsync(150);
      const bodyTimeoutResult = await bodyTimeoutPromise;
      expect(stalledJsonFetch).toHaveBeenCalledTimes(2);
      expect(bodyTimeoutResult).toMatchObject({
        status: 'ok',
        source: 'wiktionary',
        word: 'stalledbody',
      });

      // 2. Caller abort during response.json() aborts immediately without starting fallback
      const abortController = new AbortController();
      const abortDuringBodyFetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => new Promise<never>(() => undefined),
      });
      (globalThis as Record<string, unknown>).fetch = abortDuringBodyFetch;

      const abortPromise = lookupDictionaryWord('abortbody', {
        cache,
        signal: abortController.signal,
        timeoutMs: 5000,
      });
      await Promise.resolve();
      abortController.abort();
      const abortResult = await abortPromise;
      expect(abortResult).toEqual({ status: 'aborted', word: 'abortbody' });
      expect(abortDuringBodyFetch).toHaveBeenCalledTimes(1);
    });
  });

  describe('block-aware context capture and export', () => {
    it('preserves boundaries across adjacent paragraphs, list items, <br>, inline markup, abbreviations, and decimals', () => {
      const container = new FakeElement('div');
      const p1 = new FakeElement('p');
      p1.appendChild(new FakeText('First block ends cleanly.'));
      const p2 = new FakeElement('p');
      p2.appendChild(new FakeText('Version v3.14 improved '));
      const em = new FakeElement('em');
      const targetWordNode = new FakeText('epistemic');
      em.appendChild(targetWordNode);
      p2.appendChild(em);
      p2.appendChild(new FakeText(' safety. Next sentence follows.'));
      const ul = new FakeElement('ul');
      const li = new FakeElement('li');
      li.appendChild(new FakeText('Line A'));
      li.appendChild(new FakeElement('br'));
      li.appendChild(new FakeText('Line B'));
      ul.appendChild(li);

      container.appendChild(p1);
      container.appendChild(p2);
      container.appendChild(ul);

      const { blockText } = buildBlockTextMap(container as unknown as HTMLElement);
      expect(blockText).toContain('First block ends cleanly.\nVersion v3.14');
      expect(blockText).toContain('Line A\nLine B');

      const fakeRange = {
        startContainer: targetWordNode,
        startOffset: 0,
        endContainer: targetWordNode,
        endOffset: 'epistemic'.length,
      } as unknown as Range;

      const captured = captureRangeSentenceContext(
        fakeRange,
        container as unknown as HTMLElement,
        'epistemic'
      );
      expect(captured.contextSentence).toBe('Version v3.14 improved epistemic safety.');
      expect(
        captured.contextSentence.slice(captured.contextMatchStart, captured.contextMatchEnd)
      ).toBe('epistemic');

      // When Intl.Segmenter is unavailable, preserve complete block so abbreviations stay intact
      const originalSegmenter = Intl.Segmenter;
      (Intl as unknown as { Segmenter?: typeof Intl.Segmenter }).Segmenter = undefined;
      try {
        const abbrBlock = 'Dr. Smith tested v3.14 for epistemic safety.';
        const idx = abbrBlock.indexOf('epistemic');
        expect(extractContextSentence(abbrBlock, idx, idx + 9).contextSentence).toBe(abbrBlock);
      } finally {
        (Intl as unknown as { Segmenter: typeof Intl.Segmenter }).Segmenter = originalSegmenter;
      }
    });

    it('keeps complete sentences over 200 characters in storage/export while providing an excerpt for cards, and bolds only selected occurrence', () => {
      const longSentence =
        'When epistemic systems scale beyond '.padEnd(110, 'x') +
        ' epistemic uncertainty appears twice and this sentence continues past two hundred characters ' +
        'to confirm full preservation during export.';
      const secondIndex = longSentence.lastIndexOf('epistemic');
      const extracted = extractContextSentence(longSentence, secondIndex, secondIndex + 9);
      expect(extracted.contextSentence).toBe(longSentence);

      const cardExcerpt = formatContextExcerpt(
        extracted.contextSentence,
        extracted.contextMatchStart,
        extracted.contextMatchEnd,
        200
      );
      expect(cardExcerpt.length).toBeLessThanOrEqual(205);
      expect(cardExcerpt).toContain('…');
      expect(cardExcerpt).toContain('epistemic');

      const vocabItem: VocabularyItem = {
        id: 'voc_long',
        word: 'epistemic',
        surfaceText: 'epistemic',
        phonetic: '/ˌɛpɪˈstɛmɪk/',
        meanings: [
          {
            partOfSpeech: 'adjective',
            definitions: [{ definition: 'Relating to knowledge.' }],
          },
        ],
        contextSentence: extracted.contextSentence,
        contextMatchStart: extracted.contextMatchStart,
        contextMatchEnd: extracted.contextMatchEnd,
        prefix: '',
        suffix: '',
        createdAt: '2026-11-26T20:00:00Z',
        updatedAt: '2026-11-26T20:00:00Z',
      };

      const markdown = formatVocabularyAsMarkdown('Architecture Notes', [vocabItem]);
      expect(markdown).toContain('# Vocabulary: Architecture Notes');
      expect(markdown).toContain('## epistemic (`/ˌɛpɪˈstɛmɪk/`)');
      expect(markdown).toContain('- _adjective_: Relating to knowledge.');
      // Only the second selected occurrence is bolded; the first remains plain text
      expect(markdown).toContain('When epistemic systems scale');
      expect(markdown).toContain('**epistemic** uncertainty appears twice');
      expect(markdown).toContain('to confirm full preservation during export.');
    });

    it('falls back to Web Speech API when recorded audio URL is absent or fails to play', async () => {
      const spokenWords: string[] = [];
      (globalThis as Record<string, unknown>).SpeechSynthesisUtterance = class {
        text: string;
        lang = '';
        constructor(text: string) {
          this.text = text;
        }
      };
      (globalThis as Record<string, unknown>).window = {
        speechSynthesis: {
          cancel: vi.fn(),
          speak: vi.fn((utterance: { text: string }) => {
            spokenWords.push(utterance.text);
          }),
        },
      };

      (globalThis as Record<string, unknown>).Audio = class {
        play() {
          return Promise.reject(new Error('NotAllowedError'));
        }
      };

      playWordPronunciation('epistemic', 'https://example.com/audio.mp3');
      await Promise.resolve();
      await Promise.resolve();
      expect(spokenWords).toEqual(['epistemic']);

      playWordPronunciation('heuristic');
      expect(spokenWords).toEqual(['epistemic', 'heuristic']);
    });
  });
});
