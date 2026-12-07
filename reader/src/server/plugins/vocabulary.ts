/**
 * vocabulary.ts
 *
 * Vite dev server plugin providing validated, queued, atomic persistence
 * for saved dictionary words in content/vocabulary.json.
 */

import type { Plugin } from 'vite';
import {
  isValidHttpsUrl,
  validateMeanings,
  validateVocabularyItemLimits,
  VOCABULARY_LIMITS,
  type DictionaryMeaning,
  type VocabularyItem,
  type VocabularyRecord,
} from '../../utils/vocabulary-limits';
import type { JsonFileSystem } from '../json-file-store';
import { getContentPath } from '../paths';
import {
  createJsonCollectionMiddleware,
  hasControlCharacter,
  isPlainObject,
  isValidCollectionId,
  isValidCollectionSlug,
  isValidIsoTimestamp,
  type CollectionOperationKind,
  type CollectionUpsertOutcome,
} from '../json-collection-middleware';

export type VocabularyOperationKind = CollectionOperationKind;

export interface VocabularyPluginOptions {
  filePath?: string;
  maxBodyBytes?: number;
  fileSystem?: Partial<JsonFileSystem>;
  now?: () => string;
}

interface ParsedIncomingVocabularyItem {
  id: string;
  word: string;
  surfaceText: string;
  phonetic?: string;
  audioUrl?: string;
  meanings: DictionaryMeaning[];
  contextSentence: string;
  contextMatchStart: number;
  contextMatchEnd: number;
  prefix: string;
  suffix: string;
  createdAt?: string;
  updatedAt?: string;
}

/** Validates an article slug key for the vocabulary store. */
export function isValidVocabularySlug(value: unknown): value is string {
  return isValidCollectionSlug(value, VOCABULARY_LIMITS.slug);
}

/** Validates that a value is a non-empty parseable ISO timestamp string. */
export function isValidVocabularyTimestamp(value: unknown): value is string {
  return isValidIsoTimestamp(value);
}

function _validateIncomingOrStoredItem(
  rawValue: unknown,
  requireTimestamps: true
): VocabularyItem;
function _validateIncomingOrStoredItem(
  rawValue: unknown,
  requireTimestamps: false
): ParsedIncomingVocabularyItem;
function _validateIncomingOrStoredItem(
  rawValue: unknown,
  requireTimestamps: boolean
): VocabularyItem | ParsedIncomingVocabularyItem {
  if (!isPlainObject(rawValue)) {
    throw new Error('Vocabulary item must be an object');
  }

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

  if (!isValidCollectionId(id, VOCABULARY_LIMITS.id)) {
    throw new Error('Invalid vocabulary id');
  }
  if (typeof word !== 'string' || !word.trim() || hasControlCharacter(word)) {
    throw new Error('Invalid vocabulary word');
  }
  if (
    typeof surfaceText !== 'string' ||
    !surfaceText.trim() ||
    hasControlCharacter(surfaceText)
  ) {
    throw new Error('Invalid vocabulary surfaceText');
  }

  let validatedPhonetic: string | undefined;
  if (phonetic !== undefined) {
    if (typeof phonetic !== 'string') {
      throw new Error('Invalid vocabulary phonetic text');
    }
    const trimmedPhonetic = phonetic.trim();
    if (trimmedPhonetic.length > 0) {
      validatedPhonetic = trimmedPhonetic;
    }
  }

  let validatedAudioUrl: string | undefined;
  if (audioUrl !== undefined) {
    if (typeof audioUrl !== 'string') {
      throw new Error('Invalid vocabulary audioUrl');
    }
    const trimmedAudioUrl = audioUrl.trim();
    if (trimmedAudioUrl.length > 0) {
      if (!isValidHttpsUrl(trimmedAudioUrl)) {
        throw new Error('Vocabulary audioUrl must be a valid HTTPS URL');
      }
      validatedAudioUrl = trimmedAudioUrl;
    }
  }

  if (typeof contextSentence !== 'string' || !contextSentence.trim()) {
    throw new Error('Invalid vocabulary contextSentence');
  }
  if (
    typeof contextMatchStart !== 'number' ||
    typeof contextMatchEnd !== 'number' ||
    !Number.isInteger(contextMatchStart) ||
    !Number.isInteger(contextMatchEnd)
  ) {
    throw new Error('Invalid vocabulary context offsets');
  }

  let validatedPrefix = '';
  if (prefix === undefined) {
    if (requireTimestamps) {
      throw new Error('Missing vocabulary prefix');
    }
  } else if (typeof prefix !== 'string') {
    throw new Error('Invalid vocabulary prefix');
  } else {
    validatedPrefix = prefix;
  }

  let validatedSuffix = '';
  if (suffix === undefined) {
    if (requireTimestamps) {
      throw new Error('Missing vocabulary suffix');
    }
  } else if (typeof suffix !== 'string') {
    throw new Error('Invalid vocabulary suffix');
  } else {
    validatedSuffix = suffix;
  }

  const validatedMeanings = validateMeanings(meanings, { strict: true })!;
  const limitViolation = validateVocabularyItemLimits({
    id,
    word: word.trim(),
    surfaceText,
    phonetic: validatedPhonetic,
    audioUrl: validatedAudioUrl,
    meanings: validatedMeanings,
    contextSentence,
    contextMatchStart,
    contextMatchEnd,
    prefix: validatedPrefix,
    suffix: validatedSuffix,
  });
  if (limitViolation) {
    throw new Error(limitViolation);
  }

  if (requireTimestamps) {
    if (!isValidVocabularyTimestamp(createdAt) || !isValidVocabularyTimestamp(updatedAt)) {
      throw new Error('Invalid vocabulary timestamps');
    }
    const storedItem: VocabularyItem = {
      id,
      word: word.trim(),
      surfaceText,
      meanings: validatedMeanings,
      contextSentence,
      contextMatchStart,
      contextMatchEnd,
      prefix: validatedPrefix,
      suffix: validatedSuffix,
      createdAt,
      updatedAt,
    };
    if (validatedPhonetic !== undefined) storedItem.phonetic = validatedPhonetic;
    if (validatedAudioUrl !== undefined) storedItem.audioUrl = validatedAudioUrl;
    return storedItem;
  }

  const normalizedCreatedAt =
    typeof createdAt === 'string' && createdAt.trim().length === 0 ? undefined : createdAt;
  const normalizedUpdatedAt =
    typeof updatedAt === 'string' && updatedAt.trim().length === 0 ? undefined : updatedAt;

  if (normalizedCreatedAt !== undefined && !isValidVocabularyTimestamp(normalizedCreatedAt)) {
    throw new Error('Invalid vocabulary createdAt timestamp');
  }
  if (normalizedUpdatedAt !== undefined && !isValidVocabularyTimestamp(normalizedUpdatedAt)) {
    throw new Error('Invalid vocabulary updatedAt timestamp');
  }

  const incomingItem: ParsedIncomingVocabularyItem = {
    id,
    word: word.trim(),
    surfaceText,
    meanings: validatedMeanings,
    contextSentence,
    contextMatchStart,
    contextMatchEnd,
    prefix: validatedPrefix,
    suffix: validatedSuffix,
  };
  if (validatedPhonetic !== undefined) incomingItem.phonetic = validatedPhonetic;
  if (validatedAudioUrl !== undefined) incomingItem.audioUrl = validatedAudioUrl;
  if (normalizedCreatedAt !== undefined) incomingItem.createdAt = normalizedCreatedAt;
  if (normalizedUpdatedAt !== undefined) incomingItem.updatedAt = normalizedUpdatedAt;
  return incomingItem;
}

/** Validates the persisted vocabulary record keyed by article slug. */
export function validateVocabularyRecord(parsedValue: unknown): VocabularyRecord {
  if (!isPlainObject(parsedValue)) {
    throw new Error('Vocabulary store must be a JSON object keyed by slug');
  }

  const validatedRecord: VocabularyRecord = {};
  for (const [slug, slugItems] of Object.entries(parsedValue)) {
    if (!isValidVocabularySlug(slug)) {
      throw new Error(`Invalid slug key "${slug}" in vocabulary store`);
    }
    if (!Array.isArray(slugItems)) {
      throw new Error(`Vocabulary entries for "${slug}" must be an array`);
    }
    validatedRecord[slug] = slugItems.map((entry) => _validateIncomingOrStoredItem(entry, true));
  }
  return validatedRecord;
}

function _isSameOccurrence(existing: VocabularyItem, incoming: ParsedIncomingVocabularyItem): boolean {
  return (
    existing.surfaceText === incoming.surfaceText &&
    existing.prefix === incoming.prefix &&
    existing.suffix === incoming.suffix
  );
}

function _upsertVocabularyItem(
  postItems: VocabularyItem[],
  incoming: ParsedIncomingVocabularyItem,
  serverNow: string,
  operationKind: VocabularyOperationKind
): CollectionUpsertOutcome<VocabularyItem> {
  const idMatchIndex = postItems.findIndex((existing) => existing.id === incoming.id);
  if (operationKind === 'update' && idMatchIndex < 0) {
    return { obsolete: true };
  }

  const existingIndex =
    idMatchIndex >= 0
      ? idMatchIndex
      : postItems.findIndex((existing) => _isSameOccurrence(existing, incoming));
  const existingItem = existingIndex >= 0 ? postItems[existingIndex] : undefined;
  const canonicalId = existingItem ? existingItem.id : incoming.id;
  const canonicalCreatedAt = existingItem
    ? existingItem.createdAt
    : incoming.createdAt || serverNow;

  const savedItem: VocabularyItem = {
    id: canonicalId,
    word: incoming.word,
    surfaceText: incoming.surfaceText,
    meanings: incoming.meanings,
    contextSentence: incoming.contextSentence,
    contextMatchStart: incoming.contextMatchStart,
    contextMatchEnd: incoming.contextMatchEnd,
    prefix: incoming.prefix,
    suffix: incoming.suffix,
    createdAt: canonicalCreatedAt,
    updatedAt: serverNow,
  };
  if (incoming.phonetic !== undefined) savedItem.phonetic = incoming.phonetic;
  if (incoming.audioUrl !== undefined) savedItem.audioUrl = incoming.audioUrl;

  if (existingIndex >= 0) {
    postItems[existingIndex] = savedItem;
  } else {
    postItems.push(savedItem);
  }
  return { obsolete: false, item: savedItem };
}

/**
 * Creates Connect/Vite middleware handling /api/vocabulary GET, POST, and DELETE requests.
 */
export function createVocabularyMiddleware(options: VocabularyPluginOptions = {}) {
  return createJsonCollectionMiddleware<VocabularyItem, ParsedIncomingVocabularyItem>({
    endpoint: '/api/vocabulary',
    filePath: options.filePath ?? getContentPath('vocabulary.json'),
    maxBodyBytes: options.maxBodyBytes ?? VOCABULARY_LIMITS.maxBodyBytes,
    maxSlugLength: VOCABULARY_LIMITS.slug,
    maxIdLength: VOCABULARY_LIMITS.id,
    fileSystem: options.fileSystem,
    now: options.now ?? (() => new Date().toISOString()),
    itemField: 'item',
    listField: 'items',
    entityLabel: 'vocabulary item',
    notFoundMessage: 'Vocabulary item not found',
    validateRecord: validateVocabularyRecord,
    validateIncoming: (raw) => _validateIncomingOrStoredItem(raw, false),
    upsertItem: _upsertVocabularyItem,
  });
}

/** Vite dev server plugin providing vocabulary persistence to content/vocabulary.json. */
export function vocabularyApiPlugin(options: VocabularyPluginOptions = {}): Plugin {
  return {
    name: 'vocabulary-api',
    configureServer(server) {
      server.middlewares.use(createVocabularyMiddleware(options));
    },
  };
}
