/**
 * dictionary.ts
 *
 * Double-click dictionary lookup service, word normalization, block-aware sentence
 * context capture, dual-provider API adapters (Free Dictionary + Wiktionary),
 * LRU lookup cache, Web Speech / audio playback, Markdown vocabulary export,
 * and reliable browser persistence wiring.
 */

import {
  deduplicateSynonyms,
  isValidHttpsUrl,
  validateMeanings,
  validateVocabularyItemLimits,
  VOCABULARY_LIMITS,
  type DictionaryDefinition,
  type DictionaryEntry,
  type DictionaryMeaning,
  type VocabularyItem,
  type VocabularyRecord,
} from '../utils/vocabulary-limits';
import {
  createJsonPersistenceApiAdapter,
  PersistenceController,
  type PersistenceApiAdapter,
  type PersistenceControllerOptions,
  type PersistenceStatus,
  type PersistenceStorageAdapter,
} from './persistence';

export type {
  DictionaryDefinition,
  DictionaryEntry,
  DictionaryMeaning,
  VocabularyItem,
  VocabularyRecord,
};

export const VOCABULARY_CACHE_STORAGE_KEY = 'substack_vocabulary_cache_v1';
export const VOCABULARY_PENDING_STORAGE_KEY = 'substack_vocabulary_pending_v1';
export const DICTIONARY_CACHE_STORAGE_KEY = 'substack_dictionary_cache_v1';
export const DICTIONARY_CACHE_MAX_ENTRIES = 200;
export const DICTIONARY_FETCH_TIMEOUT_MS = 5000;

export interface VocabularyAnchor {
  slug: string;
  surfaceText: string;
  word: string;
  prefix: string;
  suffix: string;
  contextSentence: string;
  contextMatchStart: number;
  contextMatchEnd: number;
}

export type DictionaryLookupResult =
  | { status: 'ok'; word: string; entry: DictionaryEntry; source: 'cache' | 'free-dictionary' | 'wiktionary' }
  | { status: 'not-found'; word: string; wiktionaryUrl: string }
  | { status: 'error'; word: string; message: string; wiktionaryUrl: string }
  | { status: 'aborted'; word: string };

export interface BlockTextNodeMapping {
  node: Text;
  start: number;
  end: number;
}

export interface BlockTextMap {
  blockText: string;
  textNodes: BlockTextNodeMapping[];
}

const EDGE_PUNCTUATION_REGEX = /^[.,!?;:"'“”‘’()[\]{}—–-]+|[.,!?;:"'“”‘’()[\]{}—–-]+$/g;
const LEXICAL_TOKEN_REGEX = /^[a-zA-Z][a-zA-Z'-]{0,48}$/;
const BLOCK_ELEMENT_TAGS = new Set([
  'ADDRESS',
  'ARTICLE',
  'ASIDE',
  'BLOCKQUOTE',
  'DD',
  'DETAILS',
  'DIV',
  'DL',
  'DT',
  'FIGCAPTION',
  'FIGURE',
  'FOOTER',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HEADER',
  'HR',
  'LI',
  'MAIN',
  'NAV',
  'OL',
  'P',
  'PRE',
  'SECTION',
  'TABLE',
  'TBODY',
  'TD',
  'TH',
  'THEAD',
  'TR',
  'UL',
]);

function _isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function _isValidHttpsAudioUrl(value: unknown): value is string {
  return isValidHttpsUrl(value, {
    allowProtocolRelative: true,
    maxLength: VOCABULARY_LIMITS.audioUrl,
  });
}

function _normalizeHttpsUrl(value: unknown): string | undefined {
  if (!_isValidHttpsAudioUrl(value)) return undefined;
  const trimmed = value.trim();
  return trimmed.startsWith('//') ? `https:${trimmed}` : trimmed;
}

/** Builds a Wiktionary reference URL for a normalized word. */
export function buildWiktionaryUrl(word: string): string {
  return `https://en.wiktionary.org/wiki/${encodeURIComponent(word)}`;
}

/** Generates a collision-resistant identifier for a vocabulary item. */
export function generateVocabularyId(): string {
  const timestamp = Date.now().toString(36);
  const randomSuffix = Math.random().toString(36).slice(2, 7);
  return `voc_${timestamp}_${randomSuffix}`;
}

/**
 * Normalizes a selected raw word for dictionary lookup while returning null
 * for multi-word selections, punctuation-only tokens, numbers, or oversized text.
 */
export function normalizeLookupWord(rawSelectionText: string): string | null {
  if (typeof rawSelectionText !== 'string') return null;
  let candidate = rawSelectionText.trim().replace(EDGE_PUNCTUATION_REGEX, '');
  if (!candidate) return null;

  candidate = candidate.replace(/[’‘]/g, "'");
  if (/[']s$/i.test(candidate)) {
    candidate = candidate.slice(0, -2);
  }
  candidate = candidate.replace(EDGE_PUNCTUATION_REGEX, '');
  if (!candidate || !LEXICAL_TOKEN_REGEX.test(candidate)) {
    return null;
  }
  return candidate.toLowerCase();
}

/** Returns true for elements whose text content should be excluded from prose quote/context mapping. */
export function isIgnoredProseElement(element: Element): boolean {
  const tag = element.tagName?.toUpperCase?.() ?? '';
  if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'SVG') {
    return true;
  }
  const classList = element.classList;
  if (
    classList &&
    (classList.contains('heading-anchor') ||
      classList.contains('annotation-toolbar') ||
      classList.contains('annotations-drawer') ||
      classList.contains('dictionary-popover') ||
      classList.contains('vocabulary-circle-svg'))
  ) {
    return true;
  }
  return false;
}

/**
 * Builds a block-aware text string and node offset mapping for extracting full context sentences.
 */
export function buildBlockTextMap(container: HTMLElement): BlockTextMap {
  const textNodes: BlockTextNodeMapping[] = [];
  let blockText = '';

  const appendNewlineIfNeeded = () => {
    if (blockText.length > 0 && !blockText.endsWith('\n')) {
      blockText += '\n';
    }
  };

  const walkNode = (currentNode: Node, isRoot: boolean) => {
    if (currentNode.nodeType === Node.TEXT_NODE) {
      const textNode = currentNode as Text;
      const textContent = textNode.nodeValue || '';
      const start = blockText.length;
      const end = start + textContent.length;
      textNodes.push({ node: textNode, start, end });
      blockText += textContent;
      return;
    }

    if (currentNode.nodeType !== Node.ELEMENT_NODE) {
      return;
    }

    const element = currentNode as Element;
    if (!isRoot && isIgnoredProseElement(element)) {
      return;
    }

    const upperTag = element.tagName?.toUpperCase?.() ?? '';
    if (!isRoot && (upperTag === 'BR' || upperTag === 'HR')) {
      appendNewlineIfNeeded();
      return;
    }

    const isBlockBoundary = !isRoot && BLOCK_ELEMENT_TAGS.has(upperTag);
    if (isBlockBoundary) {
      appendNewlineIfNeeded();
    }

    for (const childNode of Array.from(element.childNodes ?? [])) {
      walkNode(childNode, false);
    }

    if (isBlockBoundary) {
      appendNewlineIfNeeded();
    }
  };

  walkNode(container, true);
  return { blockText, textNodes };
}

/** Computes the character offset in a mapped text string corresponding to a DOM node and local offset. */
export function getTextMapOffset(
  textNodes: readonly { node: Text; start: number }[],
  targetNode: Node,
  targetOffset: number
): number {
  for (const mapping of textNodes) {
    if (mapping.node === targetNode) {
      return mapping.start + targetOffset;
    }
  }
  if (targetNode.nodeType === Node.ELEMENT_NODE) {
    const child = targetNode.childNodes[targetOffset];
    if (child) {
      for (const mapping of textNodes) {
        if (mapping.node === child || child.contains(mapping.node)) {
          return mapping.start;
        }
      }
    }
  }
  return -1;
}

/**
 * Extracts the complete containing sentence (or containing block fallback) around [matchStart, matchEnd)
 * and computes exact UTF-16 match offsets within the returned contextSentence.
 */
export function extractContextSentence(
  blockText: string,
  matchStart: number,
  matchEnd: number
): { contextSentence: string; contextMatchStart: number; contextMatchEnd: number } {
  if (!blockText) {
    return { contextSentence: '', contextMatchStart: 0, contextMatchEnd: 0 };
  }

  const clampedStart = Math.max(0, Math.min(matchStart, blockText.length));
  const clampedEnd = Math.max(clampedStart, Math.min(matchEnd, blockText.length));

  const previousNewlineIndex = blockText.lastIndexOf('\n', Math.max(0, clampedStart - 1));
  const blockStart = previousNewlineIndex === -1 ? 0 : previousNewlineIndex + 1;
  const nextNewlineIndex = blockText.indexOf('\n', clampedEnd);
  const blockEnd = nextNewlineIndex === -1 ? blockText.length : nextNewlineIndex;

  const blockSlice = blockText.slice(blockStart, blockEnd);
  const localMatchStart = clampedStart - blockStart;
  const localMatchEnd = clampedEnd - blockStart;

  let rawSentenceStart = 0;
  let rawSentenceEnd = blockSlice.length;

  const SegmenterCtor = (Intl as { Segmenter?: typeof Intl.Segmenter }).Segmenter;
  if (typeof SegmenterCtor === 'function') {
    const segmenter = new SegmenterCtor('en', { granularity: 'sentence' });
    let matchedFirstStart: number | null = null;
    let matchedLastEnd: number | null = null;

    for (const segmentData of segmenter.segment(blockSlice)) {
      const segStart = segmentData.index;
      const segEnd = segStart + segmentData.segment.length;
      const overlapsSelection =
        localMatchEnd > localMatchStart
          ? segEnd > localMatchStart && segStart < localMatchEnd
          : segStart <= localMatchStart && localMatchStart < segEnd;

      if (overlapsSelection) {
        if (matchedFirstStart === null) {
          matchedFirstStart = segStart;
        }
        matchedLastEnd = segEnd;
      }
    }

    if (matchedFirstStart !== null && matchedLastEnd !== null) {
      rawSentenceStart = matchedFirstStart;
      rawSentenceEnd = matchedLastEnd;
    }
  }

  const rawSentence = blockSlice.slice(rawSentenceStart, rawSentenceEnd);
  const leadingWhitespaceLength = rawSentence.length - rawSentence.trimStart().length;
  const trailingWhitespaceLength = rawSentence.length - rawSentence.trimEnd().length;

  const trimmedStart = rawSentenceStart + leadingWhitespaceLength;
  const trimmedEnd = Math.max(trimmedStart, rawSentenceEnd - trailingWhitespaceLength);
  const contextSentence = blockSlice.slice(trimmedStart, trimmedEnd);

  const contextMatchStart = Math.max(0, Math.min(localMatchStart - trimmedStart, contextSentence.length));
  const contextMatchEnd = Math.max(
    contextMatchStart,
    Math.min(localMatchEnd - trimmedStart, contextSentence.length)
  );

  return {
    contextSentence,
    contextMatchStart,
    contextMatchEnd,
  };
}

/**
 * Captures block-aware sentence context and offsets for a live DOM Range.
 */
export function captureRangeSentenceContext(
  range: Range,
  container: HTMLElement,
  fallbackText: string
): { contextSentence: string; contextMatchStart: number; contextMatchEnd: number } {
  const { blockText, textNodes } = buildBlockTextMap(container);
  const matchStart = getTextMapOffset(textNodes, range.startContainer, range.startOffset);
  const matchEnd = getTextMapOffset(textNodes, range.endContainer, range.endOffset);

  if (matchStart !== -1 && matchEnd !== -1 && matchStart < matchEnd) {
    return extractContextSentence(blockText, matchStart, matchEnd);
  }

  const fallbackIndex = blockText.indexOf(fallbackText);
  if (fallbackIndex !== -1) {
    return extractContextSentence(blockText, fallbackIndex, fallbackIndex + fallbackText.length);
  }

  return {
    contextSentence: fallbackText,
    contextMatchStart: 0,
    contextMatchEnd: fallbackText.length,
  };
}

/**
 * Formats a compact (~200 char) excerpt around the target occurrence for drawer cards,
 * adding ellipses when truncated while keeping stored/exported sentences complete.
 */
export function formatContextExcerpt(
  contextSentence: string,
  matchStart: number,
  matchEnd: number,
  maxLength = 200
): string {
  if (contextSentence.length <= maxLength) {
    return contextSentence;
  }

  const safeStart = Math.max(0, Math.min(matchStart, contextSentence.length));
  const safeEnd = Math.max(safeStart, Math.min(matchEnd, contextSentence.length));
  const matchMidpoint = Math.floor((safeStart + safeEnd) / 2);

  let windowStart = Math.max(0, matchMidpoint - Math.floor(maxLength / 2));
  let windowEnd = windowStart + maxLength;
  if (windowEnd > contextSentence.length) {
    windowEnd = contextSentence.length;
    windowStart = Math.max(0, windowEnd - maxLength);
  }

  if (windowStart > 0 && safeStart > windowStart) {
    const nextSpace = contextSentence.indexOf(' ', windowStart);
    if (nextSpace !== -1 && nextSpace < safeStart && windowEnd - nextSpace > 40) {
      windowStart = nextSpace + 1;
    }
  }
  if (windowEnd < contextSentence.length && safeEnd < windowEnd) {
    const prevSpace = contextSentence.lastIndexOf(' ', windowEnd);
    if (prevSpace > safeEnd && prevSpace - windowStart > 40) {
      windowEnd = prevSpace;
    }
  }

  const slice = contextSentence.slice(windowStart, windowEnd).trim();
  const prefixEllipsis = windowStart > 0 ? '…' : '';
  const suffixEllipsis = windowEnd < contextSentence.length ? '…' : '';
  return `${prefixEllipsis}${slice}${suffixEllipsis}`;
}

function _deduplicateSynonyms(candidates: unknown[], maxCount?: number): string[] {
  return deduplicateSynonyms(candidates, maxCount, { caseInsensitive: true });
}

/** Strips HTML tags returned by dictionary providers into plain normalized text without DOM insertion. */
export function stripProviderHtmlToText(rawHtml: string): string {
  if (!rawHtml) return '';
  if (typeof DOMParser !== 'undefined') {
    try {
      const parser = new DOMParser();
      const parsedDoc = parser.parseFromString(rawHtml, 'text/html');
      return (parsedDoc.body?.textContent ?? '').replace(/\s+/g, ' ').trim();
    } catch {
      // Fall through to character/entity sanitizer below.
    }
  }
  return rawHtml
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_match, dec) => String.fromCharCode(Number(dec)))
    .replace(/\s+([.,!?;:])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Parses Free Dictionary API array JSON into a unified DictionaryEntry. */
export function parseFreeDictionaryPayload(
  payload: unknown,
  requestedWord: string
): DictionaryEntry | null {
  if (!Array.isArray(payload) || payload.length === 0) {
    return null;
  }

  let headword = requestedWord;
  let phonetic: string | undefined;
  let audioUrl: string | undefined;
  const meaningsByPos = new Map<string, { definitions: DictionaryDefinition[]; synonyms: string[] }>();

  for (const rawEntry of payload) {
    if (!_isPlainObject(rawEntry)) continue;
    if (typeof rawEntry.word === 'string' && rawEntry.word.trim() && headword === requestedWord) {
      headword = rawEntry.word.trim();
    }
    if (!phonetic && typeof rawEntry.phonetic === 'string' && rawEntry.phonetic.trim()) {
      phonetic = rawEntry.phonetic.trim();
    }

    if (Array.isArray(rawEntry.phonetics)) {
      for (const rawPhonetic of rawEntry.phonetics) {
        if (!_isPlainObject(rawPhonetic)) continue;
        if (!phonetic && typeof rawPhonetic.text === 'string' && rawPhonetic.text.trim()) {
          phonetic = rawPhonetic.text.trim();
        }
        if (!audioUrl) {
          audioUrl = _normalizeHttpsUrl(rawPhonetic.audio);
        }
      }
    }

    if (!Array.isArray(rawEntry.meanings)) continue;
    for (const rawMeaning of rawEntry.meanings) {
      if (!_isPlainObject(rawMeaning)) continue;
      const partOfSpeech =
        typeof rawMeaning.partOfSpeech === 'string' ? rawMeaning.partOfSpeech.trim() : '';
      if (
        !partOfSpeech ||
        partOfSpeech.length > VOCABULARY_LIMITS.partOfSpeech ||
        !Array.isArray(rawMeaning.definitions)
      ) {
        continue;
      }

      let group = meaningsByPos.get(partOfSpeech);
      if (!group) {
        if (meaningsByPos.size >= VOCABULARY_LIMITS.meanings) continue;
        group = { definitions: [], synonyms: [] };
        meaningsByPos.set(partOfSpeech, group);
      }

      if (Array.isArray(rawMeaning.synonyms)) {
        group.synonyms.push(
          ..._deduplicateSynonyms(rawMeaning.synonyms, VOCABULARY_LIMITS.synonymsPerMeaning)
        );
      }

      for (const rawDefinition of rawMeaning.definitions) {
        if (group.definitions.length >= VOCABULARY_LIMITS.definitionsPerMeaning) break;
        if (!_isPlainObject(rawDefinition)) continue;
        const definitionText =
          typeof rawDefinition.definition === 'string' ? rawDefinition.definition.trim() : '';
        if (!definitionText || definitionText.length > VOCABULARY_LIMITS.definition) continue;

        const parsedDefinition: DictionaryDefinition = { definition: definitionText };
        if (typeof rawDefinition.example === 'string') {
          const trimmedExample = rawDefinition.example.trim();
          if (trimmedExample && trimmedExample.length <= VOCABULARY_LIMITS.example) {
            parsedDefinition.example = trimmedExample;
          }
        }
        if (Array.isArray(rawDefinition.synonyms)) {
          const defSynonyms = _deduplicateSynonyms(
            rawDefinition.synonyms,
            VOCABULARY_LIMITS.synonymsPerDefinition
          );
          if (defSynonyms.length > 0) {
            parsedDefinition.synonyms = defSynonyms;
            group.synonyms.push(...defSynonyms);
          }
        }
        group.definitions.push(parsedDefinition);
      }
    }
  }

  const meanings: DictionaryMeaning[] = [];
  for (const [partOfSpeech, group] of meaningsByPos.entries()) {
    if (group.definitions.length === 0) continue;
    if (meanings.length >= VOCABULARY_LIMITS.meanings) break;
    const dedupedGroupSynonyms = _deduplicateSynonyms(
      group.synonyms,
      VOCABULARY_LIMITS.synonymsPerMeaning
    );
    const meaning: DictionaryMeaning = {
      partOfSpeech,
      definitions: group.definitions.slice(0, VOCABULARY_LIMITS.definitionsPerMeaning),
    };
    if (dedupedGroupSynonyms.length > 0) {
      meaning.synonyms = dedupedGroupSynonyms;
    }
    meanings.push(meaning);
  }

  if (meanings.length === 0) {
    return null;
  }

  const entry: DictionaryEntry = {
    word: headword,
    meanings,
    sourceUrl: `https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(requestedWord)}`,
  };
  if (phonetic) entry.phonetic = phonetic;
  if (audioUrl) entry.audioUrl = audioUrl;
  return entry;
}

/**
 * Parses Wiktionary REST API definition JSON into a unified DictionaryEntry.
 * Returns null if the required English (`data.en`) section is absent or empty.
 */
export function parseWiktionaryPayload(
  payload: unknown,
  requestedWord: string
): DictionaryEntry | null {
  if (!_isPlainObject(payload) || !Array.isArray(payload.en) || payload.en.length === 0) {
    return null;
  }

  const meanings: DictionaryMeaning[] = [];

  for (const rawSection of payload.en) {
    if (meanings.length >= VOCABULARY_LIMITS.meanings) break;
    if (!_isPlainObject(rawSection)) continue;
    const partOfSpeech =
      typeof rawSection.partOfSpeech === 'string' ? rawSection.partOfSpeech.trim() : '';
    if (
      !partOfSpeech ||
      partOfSpeech.length > VOCABULARY_LIMITS.partOfSpeech ||
      !Array.isArray(rawSection.definitions)
    ) {
      continue;
    }

    const definitions: DictionaryDefinition[] = [];
    for (const rawDefinition of rawSection.definitions) {
      if (definitions.length >= VOCABULARY_LIMITS.definitionsPerMeaning) break;
      if (!_isPlainObject(rawDefinition)) continue;
      const rawDefHtml =
        typeof rawDefinition.definition === 'string' ? rawDefinition.definition : '';
      const cleanDefinition = stripProviderHtmlToText(rawDefHtml);
      if (!cleanDefinition || cleanDefinition.length > VOCABULARY_LIMITS.definition) continue;

      const parsedDefinition: DictionaryDefinition = { definition: cleanDefinition };
      const rawExamples = Array.isArray(rawDefinition.parsedExamples)
        ? rawDefinition.parsedExamples
        : Array.isArray(rawDefinition.examples)
          ? rawDefinition.examples
          : [];
      for (const exampleCandidate of rawExamples) {
        let rawExampleHtml = '';
        if (typeof exampleCandidate === 'string') {
          rawExampleHtml = exampleCandidate;
        } else if (_isPlainObject(exampleCandidate) && typeof exampleCandidate.example === 'string') {
          rawExampleHtml = exampleCandidate.example;
        }
        const cleanExample = stripProviderHtmlToText(rawExampleHtml);
        if (cleanExample && cleanExample.length <= VOCABULARY_LIMITS.example) {
          parsedDefinition.example = cleanExample;
          break;
        }
      }
      definitions.push(parsedDefinition);
    }

    if (definitions.length > 0) {
      meanings.push({
        partOfSpeech,
        definitions,
      });
    }
  }

  if (meanings.length === 0) {
    return null;
  }

  return {
    word: requestedWord,
    meanings,
    sourceUrl: buildWiktionaryUrl(requestedWord),
  };
}

/** Validates a DictionaryEntry shape before accepting it from cache or network. */
export function isValidDictionaryEntry(rawValue: unknown): DictionaryEntry | null {
  if (!_isPlainObject(rawValue)) return null;
  const { word, phonetic, audioUrl, meanings, sourceUrl } = rawValue;
  if (typeof word !== 'string' || !word.trim()) return null;
  if (phonetic !== undefined && typeof phonetic !== 'string') return null;
  if (audioUrl !== undefined && !_isValidHttpsAudioUrl(audioUrl)) return null;
  if (sourceUrl !== undefined && typeof sourceUrl !== 'string') return null;

  const validatedMeanings = validateMeanings(meanings, { strict: false });
  if (!validatedMeanings) return null;

  const entry: DictionaryEntry = {
    word: word.trim(),
    meanings: validatedMeanings,
  };
  if (typeof phonetic === 'string' && phonetic.trim()) entry.phonetic = phonetic.trim();
  if (typeof audioUrl === 'string') entry.audioUrl = audioUrl.trim();
  if (typeof sourceUrl === 'string' && sourceUrl.trim()) entry.sourceUrl = sourceUrl.trim();
  return entry;
}

/**
 * Bounded LRU lookup cache backed by localStorage (substack_dictionary_cache_v1)
 * and an in-memory Map fallback.
 */
export class DictionaryLookupCache {
  private readonly storageKey: string;
  private readonly maxEntries: number;
  private readonly storage: PersistenceStorageAdapter | null;
  private readonly memoryCache = new Map<string, DictionaryEntry>();
  private hydrated = false;

  constructor(options?: {
    storageKey?: string;
    maxEntries?: number;
    storage?: PersistenceStorageAdapter | null;
  }) {
    this.storageKey = options?.storageKey ?? DICTIONARY_CACHE_STORAGE_KEY;
    this.maxEntries = options?.maxEntries ?? DICTIONARY_CACHE_MAX_ENTRIES;
    this.storage =
      options?.storage !== undefined
        ? options.storage
        : typeof window !== 'undefined' && window.localStorage
          ? window.localStorage
          : null;
  }

  private _hydrateOnce(): void {
    if (this.hydrated) return;
    this.hydrated = true;
    if (!this.storage) return;

    try {
      const rawJson = this.storage.getItem(this.storageKey);
      if (!rawJson) return;
      const parsed = JSON.parse(rawJson) as unknown;
      if (!_isPlainObject(parsed)) return;

      for (const [key, rawEntry] of Object.entries(parsed)) {
        const validEntry = isValidDictionaryEntry(rawEntry);
        if (validEntry) {
          this.memoryCache.set(key.toLowerCase(), validEntry);
        }
      }
      this._evictOverflow();
    } catch {
      // Ignore malformed JSON or blocked storage and continue cleanly in memory.
    }
  }

  private _evictOverflow(): void {
    while (this.memoryCache.size > this.maxEntries) {
      const oldestKey = this.memoryCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.memoryCache.delete(oldestKey);
    }
  }

  private _persistBestEffort(): void {
    if (!this.storage) return;
    try {
      const serializedRecord: Record<string, DictionaryEntry> = {};
      for (const [key, entry] of this.memoryCache.entries()) {
        serializedRecord[key] = entry;
      }
      this.storage.setItem(this.storageKey, JSON.stringify(serializedRecord));
    } catch {
      // Tolerate quota or security errors by keeping in-memory cache intact.
    }
  }

  public get(word: string): DictionaryEntry | null {
    this._hydrateOnce();
    const key = word.trim().toLowerCase();
    const hit = this.memoryCache.get(key);
    if (!hit) return null;

    // Refresh LRU recency on hit
    this.memoryCache.delete(key);
    this.memoryCache.set(key, hit);
    this._persistBestEffort();
    return hit;
  }

  public set(word: string, entry: DictionaryEntry): void {
    this._hydrateOnce();
    const key = word.trim().toLowerCase();
    if (!key) return;

    this.memoryCache.delete(key);
    this.memoryCache.set(key, entry);
    this._evictOverflow();
    this._persistBestEffort();
  }

  public keys(): string[] {
    this._hydrateOnce();
    return Array.from(this.memoryCache.keys());
  }
}

export const sharedDictionaryLookupCache = new DictionaryLookupCache();

async function _readJsonWithAbort(response: Response, signal: AbortSignal): Promise<unknown> {
  if (signal.aborted) {
    throw new Error('Aborted');
  }
  return new Promise<unknown>((resolve, reject) => {
    const onAbort = () => {
      reject(new Error('Aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(response.json()).then(
      (payload) => {
        signal.removeEventListener('abort', onAbort);
        resolve(payload);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

async function _fetchJsonWithTimeout(
  url: string,
  timeoutMs: number,
  outerSignal?: AbortSignal
): Promise<{
  statusCode?: number;
  ok: boolean;
  payload?: unknown;
  parseError?: string;
  timedOut: boolean;
  abortedByCaller: boolean;
  networkError?: string;
}> {
  if (outerSignal?.aborted) {
    return { ok: false, timedOut: false, abortedByCaller: true };
  }

  const controller = new AbortController();
  let timedOut = false;
  const timeoutHandle = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const onOuterAbort = () => {
    controller.abort();
  };
  outerSignal?.addEventListener('abort', onOuterAbort, { once: true });

  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) {
      return {
        statusCode: response.status,
        ok: false,
        timedOut: false,
        abortedByCaller: Boolean(outerSignal?.aborted),
      };
    }

    try {
      const payload = await _readJsonWithAbort(response, controller.signal);
      if (outerSignal?.aborted) {
        return { ok: false, timedOut: false, abortedByCaller: true };
      }
      return {
        statusCode: response.status,
        ok: true,
        payload,
        timedOut: false,
        abortedByCaller: false,
      };
    } catch (parseError) {
      if (outerSignal?.aborted) {
        return { ok: false, timedOut: false, abortedByCaller: true };
      }
      if (timedOut) {
        return { ok: false, timedOut: true, abortedByCaller: false, networkError: 'Lookup timed out' };
      }
      return {
        statusCode: response.status,
        ok: false,
        parseError: parseError instanceof Error ? parseError.message : 'Invalid JSON response',
        timedOut: false,
        abortedByCaller: false,
      };
    }
  } catch (error) {
    if (outerSignal?.aborted) {
      return { ok: false, timedOut: false, abortedByCaller: true };
    }
    if (timedOut) {
      return { ok: false, timedOut: true, abortedByCaller: false, networkError: 'Lookup timed out' };
    }
    return {
      ok: false,
      timedOut: false,
      abortedByCaller: false,
      networkError: error instanceof Error ? error.message : 'Network error',
    };
  } finally {
    clearTimeout(timeoutHandle);
    outerSignal?.removeEventListener('abort', onOuterAbort);
  }
}

/**
 * Looks up a word using local LRU cache, Free Dictionary API primary provider,
 * and Wiktionary REST fallback, respecting cancellation and 5-second provider timeouts.
 */
export async function lookupDictionaryWord(
  rawWord: string,
  options?: {
    signal?: AbortSignal;
    cache?: DictionaryLookupCache;
    timeoutMs?: number;
  }
): Promise<DictionaryLookupResult> {
  const normalizedWord = normalizeLookupWord(rawWord) ?? rawWord.trim().toLowerCase();
  const wiktionaryUrl = buildWiktionaryUrl(normalizedWord);
  const signal = options?.signal;
  const cache = options?.cache ?? sharedDictionaryLookupCache;
  const timeoutMs = options?.timeoutMs ?? DICTIONARY_FETCH_TIMEOUT_MS;

  if (!normalizedWord) {
    return { status: 'not-found', word: normalizedWord, wiktionaryUrl };
  }

  if (signal?.aborted) {
    return { status: 'aborted', word: normalizedWord };
  }

  const cachedEntry = cache.get(normalizedWord);
  if (cachedEntry) {
    return { status: 'ok', word: normalizedWord, entry: cachedEntry, source: 'cache' };
  }

  const encodedWord = encodeURIComponent(normalizedWord);
  const providers = [
    {
      source: 'free-dictionary' as const,
      url: `https://api.dictionaryapi.dev/api/v2/entries/en/${encodedWord}`,
      parse: parseFreeDictionaryPayload,
    },
    {
      source: 'wiktionary' as const,
      url: `https://en.wiktionary.org/api/rest_v1/page/definition/${encodedWord}`,
      parse: parseWiktionaryPayload,
    },
  ];

  let missCount = 0;
  let lastErrorMessage = 'Dictionary lookup failed';

  for (const provider of providers) {
    const attempt = await _fetchJsonWithTimeout(provider.url, timeoutMs, signal);
    if (attempt.abortedByCaller || signal?.aborted) {
      return { status: 'aborted', word: normalizedWord };
    }

    if (attempt.ok) {
      const parsedEntry = provider.parse(attempt.payload, normalizedWord);
      if (parsedEntry) {
        cache.set(normalizedWord, parsedEntry);
        return {
          status: 'ok',
          word: normalizedWord,
          entry: parsedEntry,
          source: provider.source,
        };
      }
      missCount += 1;
    } else if (attempt.statusCode === 404) {
      missCount += 1;
    } else if (attempt.parseError) {
      lastErrorMessage = attempt.parseError;
    } else if (attempt.networkError) {
      lastErrorMessage = attempt.networkError;
    } else if (attempt.statusCode !== undefined) {
      lastErrorMessage = `HTTP ${attempt.statusCode}`;
    }

    if (signal?.aborted) {
      return { status: 'aborted', word: normalizedWord };
    }
  }

  if (missCount === providers.length) {
    return { status: 'not-found', word: normalizedWord, wiktionaryUrl };
  }
  return { status: 'error', word: normalizedWord, message: lastErrorMessage, wiktionaryUrl };
}

/**
 * Plays recorded audio when available, falling back to browser SpeechSynthesis.
 */
export function playWordPronunciation(word: string, audioUrl?: string): void {
  const speakFallback = () => {
    if (
      typeof window !== 'undefined' &&
      'speechSynthesis' in window &&
      typeof window.speechSynthesis?.speak === 'function' &&
      typeof SpeechSynthesisUtterance === 'function'
    ) {
      try {
        window.speechSynthesis.cancel?.();
        const utterance = new SpeechSynthesisUtterance(word);
        utterance.lang = 'en-US';
        window.speechSynthesis.speak(utterance);
      } catch {
        // Ignore unavailable speech synthesis errors.
      }
    }
  };

  if (audioUrl && _isValidHttpsAudioUrl(audioUrl) && typeof Audio === 'function') {
    try {
      const audioElement = new Audio(audioUrl);
      const playPromise = audioElement.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        void playPromise.catch(() => {
          speakFallback();
        });
      }
      return;
    } catch {
      speakFallback();
      return;
    }
  }

  speakFallback();
}

function _cloneDefinitionWithLimits(definitionItem: DictionaryDefinition): DictionaryDefinition {
  return {
    ...definitionItem,
    ...(definitionItem.synonyms
      ? { synonyms: definitionItem.synonyms.slice(0, VOCABULARY_LIMITS.synonymsPerDefinition) }
      : {}),
  };
}

/**
 * Selects either all meanings or only user-checked definitions when creating a VocabularyItem.
 */
export function selectMeaningsForSave(
  entry: DictionaryEntry,
  selectedKeys: ReadonlySet<string>
): DictionaryMeaning[] {
  const mapMeanings = (filterSelected: boolean): DictionaryMeaning[] => {
    const mappedMeanings: DictionaryMeaning[] = [];
    entry.meanings.slice(0, VOCABULARY_LIMITS.meanings).forEach((meaning, meaningIndex) => {
      const definitions = (
        filterSelected
          ? meaning.definitions.filter((_definitionItem, definitionIndex) =>
              selectedKeys.has(`${meaningIndex}:${definitionIndex}`)
            )
          : meaning.definitions
      )
        .slice(0, VOCABULARY_LIMITS.definitionsPerMeaning)
        .map(_cloneDefinitionWithLimits);

      if (definitions.length > 0) {
        mappedMeanings.push({
          partOfSpeech: meaning.partOfSpeech,
          definitions,
          ...(meaning.synonyms
            ? { synonyms: meaning.synonyms.slice(0, VOCABULARY_LIMITS.synonymsPerMeaning) }
            : {}),
        });
      }
    });
    return mappedMeanings;
  };

  if (selectedKeys.size > 0) {
    const selected = mapMeanings(true);
    if (selected.length > 0) {
      return selected;
    }
  }
  return mapMeanings(false);
}

/**
 * Formats saved vocabulary entries and complete context sentences into a standalone Markdown sheet,
 * bolding only the selected occurrence within its context sentence.
 */
export function formatVocabularyAsMarkdown(
  title: string,
  vocabularyItems: readonly VocabularyItem[]
): string {
  const lines: string[] = [`# Vocabulary: ${title}`, ''];

  for (const item of vocabularyItems) {
    const heading = item.phonetic ? `## ${item.word} (\`${item.phonetic}\`)` : `## ${item.word}`;
    lines.push(heading);
    lines.push('');

    for (const meaning of item.meanings) {
      for (const definitionItem of meaning.definitions) {
        lines.push(`- _${meaning.partOfSpeech}_: ${definitionItem.definition}`);
      }
    }

    lines.push('');
    const sentence = item.contextSentence;
    const matchStart = Math.max(0, Math.min(item.contextMatchStart, sentence.length));
    const matchEnd = Math.max(matchStart, Math.min(item.contextMatchEnd, sentence.length));
    const renderedContext =
      matchStart < matchEnd
        ? `${sentence.slice(0, matchStart)}**${sentence.slice(matchStart, matchEnd)}**${sentence.slice(matchEnd)}`
        : sentence;
    lines.push(`> **Context:** "${renderedContext}"`);
    lines.push('');
  }

  return lines.join('\n').trim();
}

/** Validates and normalizes a stored or incoming VocabularyItem from storage/API payloads. */
export function isValidVocabularyItem(rawValue: unknown): VocabularyItem | null {
  if (!_isPlainObject(rawValue)) return null;

  const {
    id,
    word,
    surfaceText,
    phonetic,
    audioUrl,
    meanings,
    contextSentence,
    contextMatchStart,
    contextMatchEnd,
    prefix,
    suffix,
    createdAt,
    updatedAt,
  } = rawValue;

  if (typeof id !== 'string' || !id.trim()) return null;
  if (typeof word !== 'string' || !word.trim()) return null;
  if (typeof surfaceText !== 'string' || !surfaceText.trim()) return null;
  if (phonetic !== undefined && typeof phonetic !== 'string') return null;
  if (audioUrl !== undefined && !_isValidHttpsAudioUrl(audioUrl)) return null;
  if (typeof contextSentence !== 'string' || !contextSentence.trim()) return null;
  if (
    typeof contextMatchStart !== 'number' ||
    typeof contextMatchEnd !== 'number' ||
    !Number.isInteger(contextMatchStart) ||
    !Number.isInteger(contextMatchEnd)
  ) {
    return null;
  }
  if (prefix !== undefined && typeof prefix !== 'string') return null;
  if (suffix !== undefined && typeof suffix !== 'string') return null;
  if (createdAt !== undefined && typeof createdAt !== 'string') return null;
  if (updatedAt !== undefined && typeof updatedAt !== 'string') return null;

  const parsedEntry = isValidDictionaryEntry({ word, phonetic, audioUrl, meanings });
  if (!parsedEntry) return null;

  const normalizedPrefix = prefix ?? '';
  const normalizedSuffix = suffix ?? '';
  const normalizedItem: VocabularyItem = {
    id,
    word: parsedEntry.word,
    surfaceText,
    meanings: parsedEntry.meanings,
    contextSentence,
    contextMatchStart,
    contextMatchEnd,
    prefix: normalizedPrefix,
    suffix: normalizedSuffix,
    createdAt: createdAt ?? '',
    updatedAt: updatedAt ?? '',
  };
  if (parsedEntry.phonetic) normalizedItem.phonetic = parsedEntry.phonetic;
  if (parsedEntry.audioUrl) normalizedItem.audioUrl = parsedEntry.audioUrl;

  if (validateVocabularyItemLimits(normalizedItem) !== null) {
    return null;
  }

  return normalizedItem;
}

/** Validates vocabulary item sizes before inserting into the browser durable pending queue. */
export function validateVocabularyMutation(item: VocabularyItem): string | null {
  return validateVocabularyItemLimits(item);
}

/** Checks whether two vocabulary records represent the exact same article occurrence. */
export function isSameVocabularyOccurrence(
  leftItem: Pick<VocabularyItem, 'surfaceText' | 'prefix' | 'suffix'>,
  rightItem: Pick<VocabularyItem, 'surfaceText' | 'prefix' | 'suffix'>
): boolean {
  return (
    leftItem.surfaceText === rightItem.surfaceText &&
    leftItem.prefix === rightItem.prefix &&
    leftItem.suffix === rightItem.suffix
  );
}

/** Creates the server persistence adapter for /api/vocabulary. */
export function createVocabularyApiAdapter(): PersistenceApiAdapter<VocabularyItem> {
  return createJsonPersistenceApiAdapter<VocabularyItem>({
    endpoint: '/api/vocabulary',
    itemField: 'item',
    listField: 'items',
    validateItem: isValidVocabularyItem,
    missingItemMessage: 'Missing vocabulary item payload',
  });
}

export type VocabularyControllerOverrides = Partial<
  Pick<
    PersistenceControllerOptions<VocabularyItem>,
    | 'api'
    | 'storage'
    | 'eventTarget'
    | 'lockManager'
    | 'onStateChange'
    | 'onItemIdReconciled'
    | 'baseRetryDelayMs'
    | 'maxRetryDelayMs'
    | 'maxAutoRetries'
    | 'generateOpId'
    | 'now'
  >
>;

/** Builds a configured PersistenceController for article vocabulary storage. */
export function createVocabularyPersistenceController(
  slug: string,
  options: VocabularyControllerOverrides = {}
): PersistenceController<VocabularyItem> {
  return new PersistenceController<VocabularyItem>({
    scopeKey: slug,
    cacheStorageKey: VOCABULARY_CACHE_STORAGE_KEY,
    pendingStorageKey: VOCABULARY_PENDING_STORAGE_KEY,
    getItemId: (item) => item.id,
    validateItem: isValidVocabularyItem,
    validateMutationItem: validateVocabularyMutation,
    withItemId: (item, id) => ({ ...item, id }),
    findCanonicalItem: (operationItem, confirmedItems) =>
      confirmedItems.find((candidate) => isSameVocabularyOccurrence(candidate, operationItem)),
    api: options.api ?? createVocabularyApiAdapter(),
    storage: options.storage,
    eventTarget: options.eventTarget,
    lockManager: options.lockManager,
    baseRetryDelayMs: options.baseRetryDelayMs,
    maxRetryDelayMs: options.maxRetryDelayMs,
    maxAutoRetries: options.maxAutoRetries,
    generateOpId: options.generateOpId,
    now: options.now,
    onItemIdReconciled: options.onItemIdReconciled,
    onStateChange: options.onStateChange,
  });
}

export type { PersistenceStatus };
