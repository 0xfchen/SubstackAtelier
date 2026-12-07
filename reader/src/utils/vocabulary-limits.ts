/** Shared vocabulary types, validation limits, and shape validators across browser and server. */
export const VOCABULARY_LIMITS = {
  slug: 300,
  id: 128,
  word: 64,
  surfaceText: 128,
  phonetic: 128,
  audioUrl: 2048,
  context: 256,
  contextSentence: 4000,
  meanings: 20,
  partOfSpeech: 64,
  definitionsPerMeaning: 40,
  definition: 2000,
  example: 2000,
  synonymsPerDefinition: 30,
  synonymsPerMeaning: 50,
  synonym: 100,
  maxBodyBytes: 1024 * 1024,
} as const;

export interface DictionaryDefinition {
  definition: string;
  example?: string;
  synonyms?: string[];
}

export interface DictionaryMeaning {
  partOfSpeech: string;
  definitions: DictionaryDefinition[];
  synonyms?: string[];
}

export interface DictionaryEntry {
  word: string;
  phonetic?: string;
  audioUrl?: string;
  meanings: DictionaryMeaning[];
  sourceUrl?: string;
}

export interface VocabularyItem {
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
  createdAt: string;
  updatedAt: string;
}

export type VocabularyRecord = Record<string, VocabularyItem[]>;

export interface VocabularyLimitCheckInput {
  id: string;
  word: string;
  surfaceText: string;
  phonetic?: string;
  audioUrl?: string;
  meanings: ReadonlyArray<{
    partOfSpeech: string;
    definitions: ReadonlyArray<{
      definition: string;
      example?: string;
      synonyms?: ReadonlyArray<string>;
    }>;
    synonyms?: ReadonlyArray<string>;
  }>;
  contextSentence: string;
  contextMatchStart: number;
  contextMatchEnd: number;
  prefix: string;
  suffix: string;
}

function _isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Validates an HTTPS URL (optionally normalizing protocol-relative // URLs). */
export function isValidHttpsUrl(
  value: unknown,
  options?: { allowProtocolRelative?: boolean; maxLength?: number }
): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (options?.maxLength !== undefined && trimmed.length > options.maxLength) return false;
  const candidate =
    options?.allowProtocolRelative && trimmed.startsWith('//') ? `https:${trimmed}` : trimmed;
  try {
    const parsedUrl = new URL(candidate);
    return parsedUrl.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Validates and deduplicates a synonym string array. */
export function deduplicateSynonyms(
  candidates: unknown,
  maxCount?: number,
  options?: { caseInsensitive?: boolean; strict?: boolean; label?: string }
): string[] {
  const strict = options?.strict ?? false;
  const label = options?.label ?? 'synonyms';
  if (!Array.isArray(candidates)) {
    if (strict) throw new Error(`${label} must be an array`);
    return [];
  }

  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of candidates) {
    if (typeof item !== 'string') {
      if (strict) throw new Error(`Invalid entry in ${label}`);
      continue;
    }
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > VOCABULARY_LIMITS.synonym) {
      if (strict) throw new Error(`Invalid entry in ${label}`);
      continue;
    }
    const dedupeKey = options?.caseInsensitive ? trimmed.toLowerCase() : trimmed;
    if (!seen.has(dedupeKey)) {
      seen.add(dedupeKey);
      result.push(trimmed);
      if (maxCount !== undefined && result.length >= maxCount) {
        break;
      }
    }
  }
  return result;
}

function _validateDefinitions(
  rawDefinitions: unknown,
  strict: boolean
): DictionaryDefinition[] | null {
  if (!Array.isArray(rawDefinitions) || rawDefinitions.length === 0) {
    if (strict) throw new Error('Vocabulary meaning must contain at least one definition');
    return null;
  }

  const validatedDefinitions: DictionaryDefinition[] = [];
  for (const rawDefinition of rawDefinitions) {
    if (!_isPlainObject(rawDefinition)) {
      if (strict) throw new Error('Vocabulary definition must be an object');
      return null;
    }
    const { definition, example, synonyms } = rawDefinition;
    if (typeof definition !== 'string' || !definition.trim()) {
      if (strict) throw new Error('Invalid vocabulary definition text');
      return null;
    }

    const normalizedDefinition: DictionaryDefinition = {
      definition: definition.trim(),
    };

    if (example !== undefined) {
      if (typeof example !== 'string') {
        if (strict) throw new Error('Invalid vocabulary definition example');
        return null;
      }
      const trimmedExample = example.trim();
      if (trimmedExample.length > 0) {
        normalizedDefinition.example = trimmedExample;
      }
    }

    if (synonyms !== undefined) {
      if (!Array.isArray(synonyms)) {
        if (strict) throw new Error('definition synonyms must be an array');
        return null;
      }
      const normalizedSynonyms = deduplicateSynonyms(synonyms, undefined, {
        caseInsensitive: !strict,
        strict,
        label: 'definition synonyms',
      });
      if (normalizedSynonyms.length > 0) {
        normalizedDefinition.synonyms = normalizedSynonyms;
      }
    }

    validatedDefinitions.push(normalizedDefinition);
  }
  return validatedDefinitions;
}

/** Validates and normalizes an array of DictionaryMeaning entries for client or strict server use. */
export function validateMeanings(
  rawMeanings: unknown,
  options?: { strict?: boolean }
): DictionaryMeaning[] | null {
  const strict = options?.strict ?? false;
  if (!Array.isArray(rawMeanings) || rawMeanings.length === 0) {
    if (strict) throw new Error('Vocabulary item must include at least one meaning');
    return null;
  }

  const validatedMeanings: DictionaryMeaning[] = [];
  for (const rawMeaning of rawMeanings) {
    if (!_isPlainObject(rawMeaning)) {
      if (strict) throw new Error('Vocabulary meaning must be an object');
      return null;
    }
    const { partOfSpeech, definitions, synonyms } = rawMeaning;
    if (typeof partOfSpeech !== 'string' || !partOfSpeech.trim()) {
      if (strict) throw new Error('Invalid vocabulary part of speech');
      return null;
    }

    const validatedDefs = _validateDefinitions(definitions, strict);
    if (!validatedDefs) {
      return null;
    }

    const normalizedMeaning: DictionaryMeaning = {
      partOfSpeech: partOfSpeech.trim(),
      definitions: validatedDefs,
    };

    if (synonyms !== undefined) {
      if (!Array.isArray(synonyms)) {
        if (strict) throw new Error('meaning synonyms must be an array');
        return null;
      }
      const normalizedSynonyms = deduplicateSynonyms(synonyms, undefined, {
        caseInsensitive: !strict,
        strict,
        label: 'meaning synonyms',
      });
      if (normalizedSynonyms.length > 0) {
        normalizedMeaning.synonyms = normalizedSynonyms;
      }
    }

    validatedMeanings.push(normalizedMeaning);
  }

  return validatedMeanings;
}

/**
 * Validates vocabulary item sizes and structural bounds without truncating user context or definitions.
 */
export function validateVocabularyItemLimits(item: VocabularyLimitCheckInput): string | null {
  if (!item.id || item.id.length > VOCABULARY_LIMITS.id) {
    return `Vocabulary ID must be between 1 and ${VOCABULARY_LIMITS.id} characters.`;
  }
  if (!item.word.trim() || item.word.length > VOCABULARY_LIMITS.word) {
    return `Headword must be within ${VOCABULARY_LIMITS.word} characters.`;
  }
  if (!item.surfaceText.trim() || item.surfaceText.length > VOCABULARY_LIMITS.surfaceText) {
    return `Selected word must be within ${VOCABULARY_LIMITS.surfaceText} characters.`;
  }
  if (item.phonetic !== undefined && item.phonetic.length > VOCABULARY_LIMITS.phonetic) {
    return `Phonetic text must be within ${VOCABULARY_LIMITS.phonetic} characters.`;
  }
  if (item.audioUrl !== undefined && item.audioUrl.length > VOCABULARY_LIMITS.audioUrl) {
    return `Audio URL must be within ${VOCABULARY_LIMITS.audioUrl} characters.`;
  }
  if (item.prefix.length > VOCABULARY_LIMITS.context || item.suffix.length > VOCABULARY_LIMITS.context) {
    return `Anchor context must be within ${VOCABULARY_LIMITS.context} characters.`;
  }
  if (
    !item.contextSentence.trim() ||
    item.contextSentence.length > VOCABULARY_LIMITS.contextSentence
  ) {
    return `Context sentence must be within ${VOCABULARY_LIMITS.contextSentence.toLocaleString()} characters.`;
  }
  if (
    !Number.isInteger(item.contextMatchStart) ||
    !Number.isInteger(item.contextMatchEnd) ||
    item.contextMatchStart < 0 ||
    item.contextMatchEnd < item.contextMatchStart ||
    item.contextMatchEnd > item.contextSentence.length
  ) {
    return 'Vocabulary context match offsets are out of range.';
  }
  if (!Array.isArray(item.meanings) || item.meanings.length === 0) {
    return 'At least one dictionary meaning is required.';
  }
  if (item.meanings.length > VOCABULARY_LIMITS.meanings) {
    return `Save at most ${VOCABULARY_LIMITS.meanings} parts of speech per word.`;
  }

  for (const meaning of item.meanings) {
    if (
      !meaning.partOfSpeech.trim() ||
      meaning.partOfSpeech.length > VOCABULARY_LIMITS.partOfSpeech
    ) {
      return `Part of speech must be within ${VOCABULARY_LIMITS.partOfSpeech} characters.`;
    }
    if (
      !Array.isArray(meaning.definitions) ||
      meaning.definitions.length === 0 ||
      meaning.definitions.length > VOCABULARY_LIMITS.definitionsPerMeaning
    ) {
      return `Save between 1 and ${VOCABULARY_LIMITS.definitionsPerMeaning} definitions per meaning.`;
    }
    if (meaning.synonyms && meaning.synonyms.length > VOCABULARY_LIMITS.synonymsPerMeaning) {
      return `Include at most ${VOCABULARY_LIMITS.synonymsPerMeaning} synonyms per meaning.`;
    }
    for (const synonym of meaning.synonyms ?? []) {
      if (!synonym.trim() || synonym.length > VOCABULARY_LIMITS.synonym) {
        return `Synonyms must be within ${VOCABULARY_LIMITS.synonym} characters.`;
      }
    }
    for (const definitionItem of meaning.definitions) {
      if (
        !definitionItem.definition.trim() ||
        definitionItem.definition.length > VOCABULARY_LIMITS.definition
      ) {
        return `Definitions must be within ${VOCABULARY_LIMITS.definition.toLocaleString()} characters.`;
      }
      if (
        definitionItem.example !== undefined &&
        definitionItem.example.length > VOCABULARY_LIMITS.example
      ) {
        return `Examples must be within ${VOCABULARY_LIMITS.example.toLocaleString()} characters.`;
      }
      if (
        definitionItem.synonyms &&
        definitionItem.synonyms.length > VOCABULARY_LIMITS.synonymsPerDefinition
      ) {
        return `Include at most ${VOCABULARY_LIMITS.synonymsPerDefinition} synonyms per definition.`;
      }
      for (const synonym of definitionItem.synonyms ?? []) {
        if (!synonym.trim() || synonym.length > VOCABULARY_LIMITS.synonym) {
          return `Synonyms must be within ${VOCABULARY_LIMITS.synonym} characters.`;
        }
      }
    }
  }

  return null;
}
