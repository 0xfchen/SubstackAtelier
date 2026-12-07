/**
 * json-collection-middleware.ts
 *
 * Shared Connect/Vite HTTP middleware factory and validation primitives for
 * slug-keyed JSON collection file stores (/api/annotations, /api/vocabulary).
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { createJsonFileStore, JsonFileStoreError, type JsonFileSystem } from './json-file-store';

export type CollectionOperationKind = 'create' | 'update' | 'upsert';

export class HttpPayloadError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'HttpPayloadError';
    this.statusCode = statusCode;
  }
}

export function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const charCode = value.charCodeAt(index);
    if (charCode <= 0x1f || charCode === 0x7f) {
      return true;
    }
  }
  return false;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Validates an article slug key for JSON collection stores. */
export function isValidCollectionSlug(value: unknown, maxLength: number): value is string {
  if (typeof value !== 'string') return false;
  if (value !== value.trim()) return false;
  if (value.length === 0 || value.length > maxLength) return false;
  if (value.includes('..') || value.includes('\\')) return false;
  if (hasControlCharacter(value)) return false;
  return true;
}

/** Validates that a value is a non-empty parseable ISO-like timestamp string. */
export function isValidIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !Number.isNaN(Date.parse(value));
}

/** Validates a collection item identifier (non-empty, bounded, no whitespace or control characters). */
export function isValidCollectionId(value: unknown, maxLength: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maxLength &&
    !/\s/.test(value) &&
    !hasControlCharacter(value)
  );
}

export function sendJson(response: ServerResponse, statusCode: number, body: unknown): void {
  response.statusCode = statusCode;
  response.setHeader('Content-Type', 'application/json');
  response.end(JSON.stringify(body));
}

export async function readJsonRequestBody(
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

  if (!isPlainObject(parsedBody)) {
    throw new HttpPayloadError(400, 'JSON payload must be an object');
  }
  return parsedBody;
}

export function cloneCollectionRecord<TItem>(record: Record<string, TItem[]>): Record<string, TItem[]> {
  const copy: Record<string, TItem[]> = {};
  for (const [slug, list] of Object.entries(record)) {
    copy[slug] = list.map((item) => ({ ...item }));
  }
  return copy;
}

function _sendStoreOrServerError(response: ServerResponse, error: unknown): void {
  if (error instanceof JsonFileStoreError) {
    sendJson(response, error.statusCode, { error: error.message, code: error.code });
  } else {
    sendJson(response, 500, { error: String(error) });
  }
}

export type CollectionUpsertOutcome<TItem> = { obsolete: true } | { obsolete: false; item: TItem };

export interface JsonCollectionMiddlewareConfig<TItem extends { id: string }, TIncoming> {
  endpoint: string;
  filePath: string;
  maxBodyBytes: number;
  maxSlugLength: number;
  maxIdLength: number;
  fileSystem?: Partial<JsonFileSystem>;
  now: () => string;
  itemField: string;
  listField: string;
  entityLabel: string;
  notFoundMessage: string;
  validateRecord: (parsed: unknown) => Record<string, TItem[]>;
  validateIncoming: (raw: unknown) => TIncoming;
  upsertItem: (
    postItems: TItem[],
    incoming: TIncoming,
    serverNow: string,
    operationKind: CollectionOperationKind
  ) => CollectionUpsertOutcome<TItem>;
}

/**
 * Creates Connect/Vite middleware handling GET, POST, and DELETE for a slug-keyed JSON collection store.
 */
export function createJsonCollectionMiddleware<TItem extends { id: string }, TIncoming>(
  config: JsonCollectionMiddlewareConfig<TItem, TIncoming>
) {
  const store = createJsonFileStore<Record<string, TItem[]>>({
    filePath: config.filePath,
    createEmpty: () => ({}),
    validate: config.validateRecord,
    fileSystem: config.fileSystem,
  });

  return async function jsonCollectionMiddleware(
    request: IncomingMessage,
    response: ServerResponse,
    next: () => void
  ): Promise<void> {
    const parsedUrl = request.url ? new URL(request.url, 'http://localhost') : null;
    const pathName = parsedUrl ? parsedUrl.pathname : '';
    if (pathName !== config.endpoint) {
      next();
      return;
    }

    if (request.method === 'GET') {
      const slugParam = parsedUrl ? parsedUrl.searchParams.get('slug') : null;
      if (slugParam !== null && !isValidCollectionSlug(slugParam, config.maxSlugLength)) {
        sendJson(response, 400, { error: 'Invalid slug' });
        return;
      }

      try {
        const storedData = await store.read();
        if (slugParam !== null) {
          sendJson(response, 200, storedData[slugParam] ?? []);
        } else {
          sendJson(response, 200, storedData);
        }
      } catch (error) {
        _sendStoreOrServerError(response, error);
      }
      return;
    }

    if (request.method === 'POST') {
      let bodyPayload: Record<string, unknown>;
      try {
        bodyPayload = await readJsonRequestBody(request, config.maxBodyBytes);
      } catch (error) {
        if (error instanceof HttpPayloadError) {
          sendJson(response, error.statusCode, { error: error.message });
        } else {
          sendJson(response, 500, { error: String(error) });
        }
        return;
      }

      const { slug, operation } = bodyPayload;
      const singlePayload = bodyPayload[config.itemField];
      const bulkPayload = bodyPayload[config.listField];

      if (!isValidCollectionSlug(slug, config.maxSlugLength)) {
        sendJson(response, 400, { error: 'Missing or invalid slug' });
        return;
      }

      let operationKind: CollectionOperationKind = 'upsert';
      if (operation !== undefined) {
        if (operation !== 'create' && operation !== 'update' && operation !== 'upsert') {
          sendJson(response, 400, { error: 'Invalid operation' });
          return;
        }
        operationKind = operation;
      }

      if (singlePayload !== undefined) {
        let validatedIncoming: TIncoming;
        try {
          validatedIncoming = config.validateIncoming(singlePayload);
        } catch (validationError) {
          sendJson(response, 400, {
            error:
              validationError instanceof Error
                ? validationError.message
                : `Invalid ${config.entityLabel}`,
          });
          return;
        }

        try {
          const outcome = await store.mutate<{ statusCode: number; body: Record<string, unknown> }>(
            (currentRecord) => {
              const nextRecord = cloneCollectionRecord(currentRecord);
              const postItems = nextRecord[slug] ? [...nextRecord[slug]] : [];
              const upsertOutcome = config.upsertItem(
                postItems,
                validatedIncoming,
                config.now(),
                operationKind
              );

              if (upsertOutcome.obsolete) {
                return {
                  next: currentRecord,
                  shouldWrite: false,
                  result: {
                    statusCode: 404,
                    body: {
                      ok: false,
                      obsolete: true,
                      code: 'OBSOLETE_UPDATE',
                      error: config.notFoundMessage,
                      [config.listField]: postItems,
                    },
                  },
                };
              }

              nextRecord[slug] = postItems;
              return {
                next: nextRecord,
                shouldWrite: true,
                result: {
                  statusCode: 200,
                  body: {
                    ok: true,
                    [config.itemField]: upsertOutcome.item,
                    [config.listField]: postItems,
                  },
                },
              };
            }
          );

          sendJson(response, outcome.statusCode, outcome.body);
        } catch (error) {
          _sendStoreOrServerError(response, error);
        }
        return;
      }

      if (Array.isArray(bulkPayload)) {
        let validatedBulkList: TIncoming[];
        try {
          validatedBulkList = bulkPayload.map((entry) => config.validateIncoming(entry));
        } catch (validationError) {
          sendJson(response, 400, {
            error:
              validationError instanceof Error
                ? validationError.message
                : `Invalid ${config.listField} array`,
          });
          return;
        }

        try {
          const updatedList = await store.mutate((currentRecord) => {
            const nextRecord = cloneCollectionRecord(currentRecord);
            const postItems = nextRecord[slug] ? [...nextRecord[slug]] : [];
            const serverNow = config.now();

            for (const incomingItem of validatedBulkList) {
              config.upsertItem(postItems, incomingItem, serverNow, 'upsert');
            }

            if (postItems.length > 0) {
              nextRecord[slug] = postItems;
            } else {
              delete nextRecord[slug];
            }

            return {
              next: nextRecord,
              shouldWrite: validatedBulkList.length > 0,
              result: postItems,
            };
          });

          sendJson(response, 200, { ok: true, [config.listField]: updatedList });
        } catch (error) {
          _sendStoreOrServerError(response, error);
        }
        return;
      }

      sendJson(response, 400, {
        error: `Missing ${config.itemField} or ${config.listField} payload`,
      });
      return;
    }

    if (request.method === 'DELETE') {
      const querySlug = parsedUrl ? parsedUrl.searchParams.get('slug') : null;
      const queryId = parsedUrl ? parsedUrl.searchParams.get('id') : null;

      let targetSlug: unknown = querySlug;
      let targetId: unknown = queryId;

      if (querySlug === null || queryId === null) {
        try {
          const bodyPayload = await readJsonRequestBody(request, config.maxBodyBytes);
          if (targetSlug === null) targetSlug = bodyPayload.slug;
          if (targetId === null) targetId = bodyPayload.id;
        } catch (error) {
          if (error instanceof HttpPayloadError) {
            sendJson(response, error.statusCode, { error: error.message });
          } else {
            sendJson(response, 500, { error: String(error) });
          }
          return;
        }
      }

      if (
        !isValidCollectionSlug(targetSlug, config.maxSlugLength) ||
        !isValidCollectionId(targetId, config.maxIdLength)
      ) {
        sendJson(response, 400, { error: 'Missing or invalid slug or id' });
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
                items: existingList,
              },
            };
          }

          const nextRecord = cloneCollectionRecord(currentRecord);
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
              items: remainingList,
            },
          };
        });

        sendJson(response, 200, {
          ok: true,
          deleted: validatedId,
          existed: deleteOutcome.existed,
          [config.listField]: deleteOutcome.items,
        });
      } catch (error) {
        _sendStoreOrServerError(response, error);
      }
      return;
    }

    next();
  };
}
