/**
 * json-file-store.ts
 *
 * Shared per-file serialized JSON store with schema validation, temporary-file writes,
 * and atomic replacement for single-process Vite dev server persistence.
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export type JsonFileStoreErrorCode =
  | 'MALFORMED_JSON'
  | 'INVALID_RECORD'
  | 'READ_ERROR'
  | 'WRITE_ERROR';

/**
 * Typed persistence error preserving machine-readable cause codes and HTTP status hints.
 */
export class JsonFileStoreError extends Error {
  readonly code: JsonFileStoreErrorCode;
  readonly statusCode: number;

  constructor(
    code: JsonFileStoreErrorCode,
    message: string,
    options?: { cause?: unknown; statusCode?: number },
  ) {
    super(message, { cause: options?.cause });
    this.name = 'JsonFileStoreError';
    this.code = code;
    this.statusCode = options?.statusCode ?? 500;
  }
}

export interface JsonFileSystem {
  readFile(filePath: string, encoding: BufferEncoding): Promise<string>;
  writeFile(filePath: string, data: string, encoding: BufferEncoding): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  unlink(filePath: string): Promise<void>;
  mkdir(dirPath: string, options?: { recursive?: boolean }): Promise<string | undefined | void>;
}

export interface JsonFileMutationDecision<TRecord, TResult = void> {
  next: TRecord;
  result: TResult;
  shouldWrite?: boolean;
}

export interface CreateJsonFileStoreOptions<TRecord> {
  filePath: string;
  createEmpty: () => TRecord;
  validate: (parsed: unknown) => TRecord;
  fileSystem?: Partial<JsonFileSystem>;
  space?: number;
}

export interface JsonFileStore<TRecord> {
  readonly filePath: string;
  read(): Promise<TRecord>;
  mutate<TResult>(
    mutator: (
      currentRecord: TRecord,
    ) =>
      | Promise<JsonFileMutationDecision<TRecord, TResult>>
      | JsonFileMutationDecision<TRecord, TResult>,
  ): Promise<TResult>;
}

const fileMutationQueues = new Map<string, Promise<void>>();

function _getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Serializes asynchronous tasks targeting the same resolved filesystem path.
 * A rejected task still allows subsequent queued mutations on that file to run.
 */
export function enqueueFileMutation<T>(filePath: string, task: () => Promise<T>): Promise<T> {
  const resolvedPath = path.resolve(filePath);
  const previousTail = fileMutationQueues.get(resolvedPath) ?? Promise.resolve();

  const currentTask = previousTail.then(
    () => task(),
    () => task(),
  );

  const settledTail = currentTask.then(
    () => undefined,
    () => undefined,
  );

  const trackedTail = settledTail.finally(() => {
    if (fileMutationQueues.get(resolvedPath) === trackedTail) {
      fileMutationQueues.delete(resolvedPath);
    }
  });

  fileMutationQueues.set(resolvedPath, trackedTail);
  return currentTask;
}

/**
 * Creates a file store that validates reads/writes and serializes atomic file replacements.
 */
export function createJsonFileStore<TRecord>(
  options: CreateJsonFileStoreOptions<TRecord>,
): JsonFileStore<TRecord> {
  const resolvedPath = path.resolve(options.filePath);
  const indentSpaces = options.space ?? 2;
  const fileSystem: JsonFileSystem = {
    readFile:
      options.fileSystem?.readFile ?? ((targetPath, encoding) => fs.readFile(targetPath, encoding)),
    writeFile:
      options.fileSystem?.writeFile ??
      ((targetPath, data, encoding) => fs.writeFile(targetPath, data, encoding)),
    rename: options.fileSystem?.rename ?? ((oldPath, newPath) => fs.rename(oldPath, newPath)),
    unlink: options.fileSystem?.unlink ?? ((targetPath) => fs.unlink(targetPath)),
    mkdir: options.fileSystem?.mkdir ?? ((dirPath, mkdirOptions) => fs.mkdir(dirPath, mkdirOptions)),
  };

  const read = async (): Promise<TRecord> => {
    let rawJson: string;
    try {
      rawJson = await fileSystem.readFile(resolvedPath, 'utf-8');
    } catch (readError) {
      const errorCode = (readError as NodeJS.ErrnoException | undefined)?.code;
      if (errorCode === 'ENOENT') {
        return options.createEmpty();
      }
      throw new JsonFileStoreError(
        'READ_ERROR',
        `Failed to read JSON file ${resolvedPath}: ${_getErrorMessage(readError)}`,
        { cause: readError, statusCode: 500 },
      );
    }

    if (rawJson.trim().length === 0) {
      throw new JsonFileStoreError(
        'MALFORMED_JSON',
        `Malformed empty JSON file at ${resolvedPath}`,
        { statusCode: 500 },
      );
    }

    let parsedValue: unknown;
    try {
      parsedValue = JSON.parse(rawJson) as unknown;
    } catch (parseError) {
      throw new JsonFileStoreError(
        'MALFORMED_JSON',
        `Malformed JSON in ${resolvedPath}: ${_getErrorMessage(parseError)}`,
        { cause: parseError, statusCode: 500 },
      );
    }

    try {
      return options.validate(parsedValue);
    } catch (validationError) {
      throw new JsonFileStoreError(
        'INVALID_RECORD',
        `Invalid record structure in ${resolvedPath}: ${_getErrorMessage(validationError)}`,
        { cause: validationError, statusCode: 500 },
      );
    }
  };

  const mutate = async <TResult>(
    mutator: (
      currentRecord: TRecord,
    ) =>
      | Promise<JsonFileMutationDecision<TRecord, TResult>>
      | JsonFileMutationDecision<TRecord, TResult>,
  ): Promise<TResult> => {
    return enqueueFileMutation(resolvedPath, async () => {
      const currentRecord = await read();
      const decision = await mutator(currentRecord);

      if (decision.shouldWrite === false) {
        return decision.result;
      }

      let validatedNextRecord: TRecord;
      try {
        validatedNextRecord = options.validate(decision.next);
      } catch (validationError) {
        throw new JsonFileStoreError(
          'INVALID_RECORD',
          `Mutation produced invalid record for ${resolvedPath}: ${_getErrorMessage(validationError)}`,
          { cause: validationError, statusCode: 500 },
        );
      }

      const serializedPayload = JSON.stringify(validatedNextRecord, null, indentSpaces);
      const targetDirectory = path.dirname(resolvedPath);
      const tempFileName = `.${path.basename(resolvedPath)}.${process.pid}.${Date.now()}.${crypto
        .randomBytes(6)
        .toString('hex')}.tmp`;
      const tempFilePath = path.join(targetDirectory, tempFileName);

      try {
        await fileSystem.mkdir(targetDirectory, { recursive: true });
        await fileSystem.writeFile(tempFilePath, serializedPayload, 'utf-8');
        await fileSystem.rename(tempFilePath, resolvedPath);
      } catch (writeError) {
        try {
          await fileSystem.unlink(tempFilePath);
        } catch {
          // Ignore temporary file cleanup failures when write or rename already failed.
        }
        throw new JsonFileStoreError(
          'WRITE_ERROR',
          `Failed to atomically persist ${resolvedPath}: ${_getErrorMessage(writeError)}`,
          { cause: writeError, statusCode: 500 },
        );
      }

      return decision.result;
    });
  };

  return {
    filePath: resolvedPath,
    read,
    mutate,
  };
}
