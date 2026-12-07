/**
 * annotations.ts
 *
 * Vite dev server plugin providing validated, queued, atomic persistence
 * for highlights and notes in content/annotations.json.
 */

import type { Plugin } from 'vite';
import type { Annotation, AnnotationsRecord } from '../../scripts/annotations';
import { ANNOTATION_COLORS, type AnnotationColor } from '../../utils/colors';
import { ANNOTATION_LIMITS } from '../../utils/annotation-limits';
import type { JsonFileSystem } from '../json-file-store';
import { getContentPath } from '../paths';
import {
  createJsonCollectionMiddleware,
  isPlainObject,
  isValidCollectionId,
  isValidCollectionSlug,
  isValidIsoTimestamp,
  type CollectionOperationKind,
  type CollectionUpsertOutcome,
} from '../json-collection-middleware';

export type AnnotationOperationKind = CollectionOperationKind;

export interface AnnotationsPluginOptions {
  filePath?: string;
  maxBodyBytes?: number;
  fileSystem?: Partial<JsonFileSystem>;
  now?: () => string;
}

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const MAX_SLUG_LENGTH = 300;
const MAX_ID_LENGTH = ANNOTATION_LIMITS.id;
const MAX_TEXT_LENGTH = ANNOTATION_LIMITS.text;
const MAX_CONTEXT_LENGTH = ANNOTATION_LIMITS.context;
const MAX_NOTE_LENGTH = ANNOTATION_LIMITS.note;

export { isValidIsoTimestamp };

/**
 * Validates an article slug key.
 */
export function isValidSlug(value: unknown): value is string {
  return isValidCollectionSlug(value, MAX_SLUG_LENGTH);
}

function _isValidAnnotationColor(value: unknown): value is AnnotationColor {
  return (
    typeof value === 'string' && Object.prototype.hasOwnProperty.call(ANNOTATION_COLORS, value)
  );
}

interface ParsedIncomingAnnotation {
  id: string;
  text: string;
  prefix: string;
  suffix: string;
  color: AnnotationColor;
  note?: string;
  createdAt?: string;
  updatedAt?: string;
}

function _validateIncomingOrStoredAnnotation(
  rawValue: unknown,
  requireTimestamps: true
): Annotation;
function _validateIncomingOrStoredAnnotation(
  rawValue: unknown,
  requireTimestamps: false
): ParsedIncomingAnnotation;
function _validateIncomingOrStoredAnnotation(
  rawValue: unknown,
  requireTimestamps: boolean
): Annotation | ParsedIncomingAnnotation {
  if (!isPlainObject(rawValue)) {
    throw new Error('Annotation must be an object');
  }

  const { id, text, prefix, suffix, color, note, createdAt, updatedAt } = rawValue;

  if (!isValidCollectionId(id, MAX_ID_LENGTH)) {
    throw new Error('Invalid annotation id');
  }

  if (typeof text !== 'string' || text.trim().length === 0 || text.length > MAX_TEXT_LENGTH) {
    throw new Error('Invalid annotation text');
  }

  let validatedPrefix = '';
  if (prefix === undefined) {
    if (requireTimestamps) {
      throw new Error('Missing annotation prefix');
    }
  } else if (typeof prefix !== 'string' || prefix.length > MAX_CONTEXT_LENGTH) {
    throw new Error('Invalid annotation prefix');
  } else {
    validatedPrefix = prefix;
  }

  let validatedSuffix = '';
  if (suffix === undefined) {
    if (requireTimestamps) {
      throw new Error('Missing annotation suffix');
    }
  } else if (typeof suffix !== 'string' || suffix.length > MAX_CONTEXT_LENGTH) {
    throw new Error('Invalid annotation suffix');
  } else {
    validatedSuffix = suffix;
  }

  if (!_isValidAnnotationColor(color)) {
    throw new Error('Invalid annotation color');
  }

  let validatedNote: string | undefined;
  if (note !== undefined) {
    if (typeof note !== 'string' || note.length > MAX_NOTE_LENGTH) {
      throw new Error('Invalid annotation note');
    }
    const trimmedNote = note.trim();
    if (trimmedNote.length > 0) {
      validatedNote = trimmedNote;
    }
  }

  if (requireTimestamps) {
    if (!isValidIsoTimestamp(createdAt) || !isValidIsoTimestamp(updatedAt)) {
      throw new Error('Invalid annotation timestamps');
    }
    const storedAnnotation: Annotation = {
      id,
      text,
      prefix: validatedPrefix,
      suffix: validatedSuffix,
      color,
      createdAt,
      updatedAt,
    };
    if (validatedNote !== undefined) {
      storedAnnotation.note = validatedNote;
    }
    return storedAnnotation;
  }

  const normalizedCreatedAt =
    typeof createdAt === 'string' && createdAt.trim().length === 0 ? undefined : createdAt;
  const normalizedUpdatedAt =
    typeof updatedAt === 'string' && updatedAt.trim().length === 0 ? undefined : updatedAt;

  if (normalizedCreatedAt !== undefined && !isValidIsoTimestamp(normalizedCreatedAt)) {
    throw new Error('Invalid annotation createdAt timestamp');
  }
  if (normalizedUpdatedAt !== undefined && !isValidIsoTimestamp(normalizedUpdatedAt)) {
    throw new Error('Invalid annotation updatedAt timestamp');
  }

  const incomingAnnotation: ParsedIncomingAnnotation = {
    id,
    text,
    prefix: validatedPrefix,
    suffix: validatedSuffix,
    color,
  };
  if (validatedNote !== undefined) {
    incomingAnnotation.note = validatedNote;
  }
  if (normalizedCreatedAt !== undefined) {
    incomingAnnotation.createdAt = normalizedCreatedAt;
  }
  if (normalizedUpdatedAt !== undefined) {
    incomingAnnotation.updatedAt = normalizedUpdatedAt;
  }
  return incomingAnnotation;
}

/**
 * Validates the persisted annotations record keyed by article slug.
 */
export function validateAnnotationsRecord(parsedValue: unknown): AnnotationsRecord {
  if (!isPlainObject(parsedValue)) {
    throw new Error('Annotations store must be a JSON object keyed by slug');
  }

  const validatedRecord: AnnotationsRecord = {};
  for (const [slug, slugAnnotations] of Object.entries(parsedValue)) {
    if (!isValidSlug(slug)) {
      throw new Error(`Invalid slug key "${slug}" in annotations store`);
    }
    if (!Array.isArray(slugAnnotations)) {
      throw new Error(`Annotations for "${slug}" must be an array`);
    }
    validatedRecord[slug] = slugAnnotations.map((entry) =>
      _validateIncomingOrStoredAnnotation(entry, true)
    );
  }
  return validatedRecord;
}

function _upsertAnnotation(
  postAnnotations: Annotation[],
  incoming: ParsedIncomingAnnotation,
  serverNow: string,
  operationKind: AnnotationOperationKind
): CollectionUpsertOutcome<Annotation> {
  const existingIndex = postAnnotations.findIndex((existing) => existing.id === incoming.id);
  if (operationKind === 'update' && existingIndex < 0) {
    return { obsolete: true };
  }

  const canonicalCreatedAt =
    existingIndex >= 0
      ? postAnnotations[existingIndex].createdAt
      : incoming.createdAt || serverNow;
  const savedAnnotation: Annotation = {
    id: incoming.id,
    text: incoming.text,
    prefix: incoming.prefix,
    suffix: incoming.suffix,
    color: incoming.color,
    createdAt: canonicalCreatedAt,
    updatedAt: serverNow,
  };
  if (incoming.note !== undefined) {
    savedAnnotation.note = incoming.note;
  }

  if (existingIndex >= 0) {
    postAnnotations[existingIndex] = savedAnnotation;
  } else {
    postAnnotations.push(savedAnnotation);
  }
  return { obsolete: false, item: savedAnnotation };
}

/**
 * Creates Connect/Vite middleware handling /api/annotations GET, POST, and DELETE requests.
 */
export function createAnnotationsMiddleware(options: AnnotationsPluginOptions = {}) {
  return createJsonCollectionMiddleware<Annotation, ParsedIncomingAnnotation>({
    endpoint: '/api/annotations',
    filePath: options.filePath ?? getContentPath('annotations.json'),
    maxBodyBytes: options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES,
    maxSlugLength: MAX_SLUG_LENGTH,
    maxIdLength: MAX_ID_LENGTH,
    fileSystem: options.fileSystem,
    now: options.now ?? (() => new Date().toISOString()),
    itemField: 'annotation',
    listField: 'annotations',
    entityLabel: 'annotation',
    notFoundMessage: 'Annotation not found',
    validateRecord: validateAnnotationsRecord,
    validateIncoming: (raw) => _validateIncomingOrStoredAnnotation(raw, false),
    upsertItem: _upsertAnnotation,
  });
}

/**
 * Vite dev server plugin providing annotations persistence to content/annotations.json.
 */
export function annotationsApiPlugin(options: AnnotationsPluginOptions = {}): Plugin {
  return {
    name: 'annotations-api',
    configureServer(server) {
      server.middlewares.use(createAnnotationsMiddleware(options));
    },
  };
}
