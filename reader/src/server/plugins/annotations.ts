/**
 * annotations.ts
 *
 * Vite dev server plugin providing validated, queued, atomic persistence
 * for highlights and notes in content/annotations.json.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Plugin } from 'vite';
import type { Annotation, AnnotationsRecord } from '../../scripts/annotations';
import { ANNOTATION_COLORS, type AnnotationColor } from '../../utils/colors';
import { ANNOTATION_LIMITS } from '../../utils/annotation-limits';
import { createJsonFileStore, JsonFileStoreError, type JsonFileSystem } from '../json-file-store';
import { getContentPath } from '../paths';

export type AnnotationOperationKind = 'create' | 'update' | 'upsert';

export interface AnnotationsPluginOptions {
  filePath?: string;
  maxBodyBytes?: number;
  fs?: Partial<JsonFileSystem>;
  now?: () => string;
}

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const MAX_SLUG_LENGTH = 300;
const MAX_ID_LENGTH = ANNOTATION_LIMITS.id;
const MAX_TEXT_LENGTH = ANNOTATION_LIMITS.text;
const MAX_CONTEXT_LENGTH = ANNOTATION_LIMITS.context;
const MAX_NOTE_LENGTH = ANNOTATION_LIMITS.note;

function _hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const charCode = value.charCodeAt(index);
    if (charCode <= 0x1f || charCode === 0x7f) {
      return true;
    }
  }
  return false;
}

class HttpPayloadError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'HttpPayloadError';
    this.statusCode = statusCode;
  }
}

function _isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Validates an article slug key.
 */
export function isValidSlug(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value !== value.trim()) return false;
  if (value.length === 0 || value.length > MAX_SLUG_LENGTH) return false;
  if (value.includes('..') || value.includes('\\')) return false;
  if (_hasControlCharacter(value)) return false;
  return true;
}

/**
 * Validates that a value is a non-empty parseable ISO-like timestamp string.
 */
export function isValidIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !Number.isNaN(Date.parse(value));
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
  if (!_isPlainObject(rawValue)) {
    throw new Error('Annotation must be an object');
  }

  const { id, text, prefix, suffix, color, note, createdAt, updatedAt } = rawValue;

  if (
    typeof id !== 'string' ||
    id.length === 0 ||
    id.length > MAX_ID_LENGTH ||
    /\s/.test(id) ||
    _hasControlCharacter(id)
  ) {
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
  if (!_isPlainObject(parsedValue)) {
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

function _buildStoredAnnotation(
  incoming: ParsedIncomingAnnotation,
  createdAt: string,
  updatedAt: string
): Annotation {
  const storedAnnotation: Annotation = {
    id: incoming.id,
    text: incoming.text,
    prefix: incoming.prefix,
    suffix: incoming.suffix,
    color: incoming.color,
    createdAt,
    updatedAt,
  };
  if (incoming.note !== undefined) {
    storedAnnotation.note = incoming.note;
  }
  return storedAnnotation;
}

function _sendJson(response: ServerResponse, statusCode: number, body: unknown): void {
  response.statusCode = statusCode;
  response.setHeader('Content-Type', 'application/json');
  response.end(JSON.stringify(body));
}

async function _readJsonRequestBody(
  request: IncomingMessage,
  maxBodyBytes: number
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    request.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const chunkBuffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf-8');
      totalBytes += chunkBuffer.byteLength;
      if (totalBytes > maxBodyBytes) {
        settled = true;
        reject(new HttpPayloadError(413, 'Request body too large'));
        return;
      }
      chunks.push(chunkBuffer);
    });
    request.on('end', () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    });
    request.on('error', (streamError) => {
      if (!settled) {
        settled = true;
        reject(streamError);
      }
    });
  });

  const rawBody = Buffer.concat(chunks).toString('utf-8');
  if (rawBody.trim().length === 0) {
    return {};
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(rawBody) as unknown;
  } catch {
    throw new HttpPayloadError(400, 'Invalid JSON payload');
  }

  if (!_isPlainObject(parsedBody)) {
    throw new HttpPayloadError(400, 'JSON payload must be an object');
  }
  return parsedBody;
}

function _cloneRecord(record: AnnotationsRecord): AnnotationsRecord {
  const copy: AnnotationsRecord = {};
  for (const [slug, list] of Object.entries(record)) {
    copy[slug] = list.map((item) => ({ ...item }));
  }
  return copy;
}

/**
 * Creates Connect/Vite middleware handling /api/annotations GET, POST, and DELETE requests.
 */
export function createAnnotationsMiddleware(options: AnnotationsPluginOptions = {}) {
  const targetFilePath = options.filePath ?? getContentPath('annotations.json');
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const getNowIso = options.now ?? (() => new Date().toISOString());

  const store = createJsonFileStore<AnnotationsRecord>({
    filePath: targetFilePath,
    createEmpty: () => ({}),
    validate: validateAnnotationsRecord,
    fs: options.fs,
  });

  return async function annotationsMiddleware(
    request: IncomingMessage,
    response: ServerResponse,
    next: () => void
  ): Promise<void> {
    const parsedUrl = request.url ? new URL(request.url, 'http://localhost') : null;
    const pathname = parsedUrl ? parsedUrl.pathname : '';
    if (pathname !== '/api/annotations') {
      next();
      return;
    }

    if (request.method === 'GET') {
      const slugParam = parsedUrl ? parsedUrl.searchParams.get('slug') : null;
      if (slugParam !== null && !isValidSlug(slugParam)) {
        _sendJson(response, 400, { error: 'Invalid slug' });
        return;
      }

      try {
        const storedData = await store.read();
        if (slugParam !== null) {
          _sendJson(response, 200, storedData[slugParam] ?? []);
        } else {
          _sendJson(response, 200, storedData);
        }
      } catch (error) {
        if (error instanceof JsonFileStoreError) {
          _sendJson(response, error.statusCode, { error: error.message, code: error.code });
        } else {
          _sendJson(response, 500, { error: String(error) });
        }
      }
      return;
    }

    if (request.method === 'POST') {
      let bodyPayload: Record<string, unknown>;
      try {
        bodyPayload = await _readJsonRequestBody(request, maxBodyBytes);
      } catch (error) {
        if (error instanceof HttpPayloadError) {
          _sendJson(response, error.statusCode, { error: error.message });
        } else {
          _sendJson(response, 500, { error: String(error) });
        }
        return;
      }

      const { slug, annotation, annotations, operation } = bodyPayload;
      if (!isValidSlug(slug)) {
        _sendJson(response, 400, { error: 'Missing or invalid slug' });
        return;
      }

      let operationKind: AnnotationOperationKind = 'upsert';
      if (operation !== undefined) {
        if (operation !== 'create' && operation !== 'update' && operation !== 'upsert') {
          _sendJson(response, 400, { error: 'Invalid operation' });
          return;
        }
        operationKind = operation;
      }

      if (annotation !== undefined) {
        let validatedIncoming: ParsedIncomingAnnotation;
        try {
          validatedIncoming = _validateIncomingOrStoredAnnotation(annotation, false);
        } catch (validationError) {
          _sendJson(response, 400, {
            error:
              validationError instanceof Error ? validationError.message : 'Invalid annotation',
          });
          return;
        }

        try {
          const outcome = await store.mutate<{ statusCode: number; body: unknown }>(
            (currentRecord) => {
              const nextRecord = _cloneRecord(currentRecord);
              const postAnnotations = nextRecord[slug] ? [...nextRecord[slug]] : [];
              const existingIndex = postAnnotations.findIndex(
                (existing) => existing.id === validatedIncoming.id
              );
              const serverNow = getNowIso();

              if (operationKind === 'update' && existingIndex < 0) {
                return {
                  next: currentRecord,
                  shouldWrite: false,
                  result: {
                    statusCode: 404,
                    body: {
                      ok: false,
                      obsolete: true,
                      code: 'OBSOLETE_UPDATE',
                      error: 'Annotation not found',
                      annotations: postAnnotations,
                    },
                  },
                };
              }

              const canonicalCreatedAt =
                existingIndex >= 0
                  ? postAnnotations[existingIndex].createdAt
                  : validatedIncoming.createdAt || serverNow;
              const savedAnnotation = _buildStoredAnnotation(
                validatedIncoming,
                canonicalCreatedAt,
                serverNow
              );

              if (existingIndex >= 0) {
                postAnnotations[existingIndex] = savedAnnotation;
              } else {
                postAnnotations.push(savedAnnotation);
              }
              nextRecord[slug] = postAnnotations;

              return {
                next: nextRecord,
                shouldWrite: true,
                result: {
                  statusCode: 200,
                  body: {
                    ok: true,
                    annotation: savedAnnotation,
                    annotations: postAnnotations,
                  },
                },
              };
            }
          );

          _sendJson(response, outcome.statusCode, outcome.body);
        } catch (error) {
          if (error instanceof JsonFileStoreError) {
            _sendJson(response, error.statusCode, { error: error.message, code: error.code });
          } else {
            _sendJson(response, 500, { error: String(error) });
          }
        }
        return;
      }

      if (Array.isArray(annotations)) {
        let validatedBulkList: ParsedIncomingAnnotation[];
        try {
          validatedBulkList = annotations.map((entry) =>
            _validateIncomingOrStoredAnnotation(entry, false)
          );
        } catch (validationError) {
          _sendJson(response, 400, {
            error:
              validationError instanceof Error
                ? validationError.message
                : 'Invalid annotations array',
          });
          return;
        }

        try {
          const updatedList = await store.mutate((currentRecord) => {
            const nextRecord = _cloneRecord(currentRecord);
            const postAnnotations = nextRecord[slug] ? [...nextRecord[slug]] : [];
            const serverNow = getNowIso();

            for (const incomingItem of validatedBulkList) {
              const existingIndex = postAnnotations.findIndex(
                (existing) => existing.id === incomingItem.id
              );
              const canonicalCreatedAt =
                existingIndex >= 0
                  ? postAnnotations[existingIndex].createdAt
                  : incomingItem.createdAt || serverNow;
              const savedAnnotation = _buildStoredAnnotation(
                incomingItem,
                canonicalCreatedAt,
                serverNow
              );
              if (existingIndex >= 0) {
                postAnnotations[existingIndex] = savedAnnotation;
              } else {
                postAnnotations.push(savedAnnotation);
              }
            }

            if (postAnnotations.length > 0) {
              nextRecord[slug] = postAnnotations;
            } else {
              delete nextRecord[slug];
            }

            return {
              next: nextRecord,
              shouldWrite: validatedBulkList.length > 0,
              result: postAnnotations,
            };
          });

          _sendJson(response, 200, { ok: true, annotations: updatedList });
        } catch (error) {
          if (error instanceof JsonFileStoreError) {
            _sendJson(response, error.statusCode, { error: error.message, code: error.code });
          } else {
            _sendJson(response, 500, { error: String(error) });
          }
        }
        return;
      }

      _sendJson(response, 400, { error: 'Missing annotation or annotations payload' });
      return;
    }

    if (request.method === 'DELETE') {
      const querySlug = parsedUrl ? parsedUrl.searchParams.get('slug') : null;
      const queryId = parsedUrl ? parsedUrl.searchParams.get('id') : null;

      let targetSlug: unknown = querySlug;
      let targetId: unknown = queryId;

      if (querySlug === null || queryId === null) {
        try {
          const bodyPayload = await _readJsonRequestBody(request, maxBodyBytes);
          if (targetSlug === null) targetSlug = bodyPayload.slug;
          if (targetId === null) targetId = bodyPayload.id;
        } catch (error) {
          if (error instanceof HttpPayloadError) {
            _sendJson(response, error.statusCode, { error: error.message });
          } else {
            _sendJson(response, 500, { error: String(error) });
          }
          return;
        }
      }

      if (
        !isValidSlug(targetSlug) ||
        typeof targetId !== 'string' ||
        targetId.length === 0 ||
        targetId.length > MAX_ID_LENGTH ||
        /\s/.test(targetId) ||
        _hasControlCharacter(targetId)
      ) {
        _sendJson(response, 400, { error: 'Missing or invalid slug or id' });
        return;
      }

      const validatedSlug = targetSlug;
      const validatedId = targetId;

      try {
        const deleteOutcome = await store.mutate((currentRecord) => {
          const existingList = currentRecord[validatedSlug] ?? [];
          const existed = existingList.some((entry) => entry.id === validatedId);
          if (!existed) {
            return {
              next: currentRecord,
              shouldWrite: false,
              result: {
                existed: false,
                annotations: existingList,
              },
            };
          }

          const nextRecord = _cloneRecord(currentRecord);
          const remainingList = (nextRecord[validatedSlug] ?? []).filter(
            (entry) => entry.id !== validatedId
          );
          if (remainingList.length === 0) {
            delete nextRecord[validatedSlug];
          } else {
            nextRecord[validatedSlug] = remainingList;
          }

          return {
            next: nextRecord,
            shouldWrite: true,
            result: {
              existed: true,
              annotations: remainingList,
            },
          };
        });

        _sendJson(response, 200, {
          ok: true,
          deleted: validatedId,
          existed: deleteOutcome.existed,
          annotations: deleteOutcome.annotations,
        });
      } catch (error) {
        if (error instanceof JsonFileStoreError) {
          _sendJson(response, error.statusCode, { error: error.message, code: error.code });
        } else {
          _sendJson(response, 500, { error: String(error) });
        }
      }
      return;
    }

    next();
  };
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
