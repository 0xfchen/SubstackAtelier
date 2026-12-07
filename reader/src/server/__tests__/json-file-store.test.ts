import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createJsonFileStore,
  enqueueFileMutation,
  JsonFileStoreError,
  type JsonFileSystem,
} from '../json-file-store';

interface SampleStoreRecord {
  entries: Record<string, string[]>;
}

function validateSampleRecord(parsed: unknown): SampleStoreRecord {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Record must be an object');
  }
  const candidate = parsed as Record<string, unknown>;
  const rawEntries = candidate.entries;
  if (!rawEntries || typeof rawEntries !== 'object' || Array.isArray(rawEntries)) {
    throw new Error('Missing entries map');
  }
  const validatedEntries: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(rawEntries)) {
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
      throw new Error(`Invalid entry list for ${key}`);
    }
    validatedEntries[key] = [...value];
  }
  return { entries: validatedEntries };
}

describe('json-file-store', () => {
  const createdTempDirs: string[] = [];

  async function makeTempDir(): Promise<string> {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'substack-store-test-'));
    createdTempDirs.push(tempDir);
    return tempDir;
  }

  afterEach(async () => {
    while (createdTempDirs.length > 0) {
      const targetDir = createdTempDirs.pop();
      if (targetDir) {
        await fs.rm(targetDir, { recursive: true, force: true });
      }
    }
  });

  it('treats a missing file as an empty record', async () => {
    const tempDir = await makeTempDir();
    const targetPath = path.join(tempDir, 'nested', 'store.json');
    const store = createJsonFileStore<SampleStoreRecord>({
      filePath: targetPath,
      createEmpty: () => ({ entries: {} }),
      validate: validateSampleRecord,
    });

    const loaded = await store.read();
    expect(loaded).toEqual({ entries: {} });
  });

  it('serializes concurrent mutations targeting the same file path without lost updates', async () => {
    const tempDir = await makeTempDir();
    const targetPath = path.join(tempDir, 'shared.json');
    const store = createJsonFileStore<SampleStoreRecord>({
      filePath: targetPath,
      createEmpty: () => ({ entries: {} }),
      validate: validateSampleRecord,
    });

    await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        store.mutate(async (current) => {
          const articleKey = `article-${index % 3}`;
          await new Promise((resolve) => setTimeout(resolve, (index % 4) * 3));
          const existingList = current.entries[articleKey] ?? [];
          const nextEntries = {
            ...current.entries,
            [articleKey]: [...existingList, `item-${index}`],
          };
          return {
            next: { entries: nextEntries },
            result: index,
          };
        }),
      ),
    );

    const finalRecord = await store.read();
    const allItems = Object.values(finalRecord.entries).flat();
    expect(allItems).toHaveLength(12);
    for (let index = 0; index < 12; index++) {
      expect(allItems).toContain(`item-${index}`);
    }
  });

  it('allows independent file paths to progress on separate mutation queues', async () => {
    const tempDir = await makeTempDir();
    const slowFilePath = path.join(tempDir, 'slow.json');
    const fastFilePath = path.join(tempDir, 'fast.json');
    const completionOrder: string[] = [];

    let releaseSlowTask: (() => void) | null = null;
    const slowBarrier = new Promise<void>((resolve) => {
      releaseSlowTask = resolve;
    });

    const slowTask = enqueueFileMutation(slowFilePath, async () => {
      await slowBarrier;
      completionOrder.push('slow');
    });

    const fastTask = enqueueFileMutation(fastFilePath, async () => {
      completionOrder.push('fast');
    });

    await fastTask;
    expect(completionOrder).toEqual(['fast']);

    releaseSlowTask?.();
    await slowTask;
    expect(completionOrder).toEqual(['fast', 'slow']);
  });

  it('fails loudly on malformed JSON or invalid record schema and leaves the file untouched', async () => {
    const tempDir = await makeTempDir();
    const malformedPath = path.join(tempDir, 'malformed.json');
    await fs.writeFile(malformedPath, '{not valid json', 'utf-8');

    const malformedStore = createJsonFileStore<SampleStoreRecord>({
      filePath: malformedPath,
      createEmpty: () => ({ entries: {} }),
      validate: validateSampleRecord,
    });

    await expect(malformedStore.read()).rejects.toMatchObject({
      name: 'JsonFileStoreError',
      code: 'MALFORMED_JSON',
    });

    await expect(
      malformedStore.mutate((current) => ({ next: current, result: null })),
    ).rejects.toBeInstanceOf(JsonFileStoreError);

    expect(await fs.readFile(malformedPath, 'utf-8')).toBe('{not valid json');

    const invalidSchemaPath = path.join(tempDir, 'invalid-schema.json');
    await fs.writeFile(invalidSchemaPath, JSON.stringify({ wrong: true }), 'utf-8');
    const invalidSchemaStore = createJsonFileStore<SampleStoreRecord>({
      filePath: invalidSchemaPath,
      createEmpty: () => ({ entries: {} }),
      validate: validateSampleRecord,
    });

    await expect(invalidSchemaStore.read()).rejects.toMatchObject({
      code: 'INVALID_RECORD',
    });
  });

  it('preserves non-ENOENT read errors without treating them as empty', async () => {
    const tempDir = await makeTempDir();
    const targetPath = path.join(tempDir, 'unreadable.json');

    const fakeFs: Partial<JsonFileSystem> = {
      readFile: async () => {
        const permissionError = new Error('EACCES: permission denied') as NodeJS.ErrnoException;
        permissionError.code = 'EACCES';
        throw permissionError;
      },
    };

    const store = createJsonFileStore<SampleStoreRecord>({
      filePath: targetPath,
      createEmpty: () => ({ entries: {} }),
      validate: validateSampleRecord,
      fileSystem: fakeFs,
    });

    await expect(store.read()).rejects.toMatchObject({
      code: 'READ_ERROR',
    });
  });

  it('cleans up temporary files, preserves previous file on write/rename failure, and keeps queue alive', async () => {
    const tempDir = await makeTempDir();
    const targetPath = path.join(tempDir, 'atomic.json');
    const initialData: SampleStoreRecord = { entries: { a: ['initial'] } };
    await fs.writeFile(targetPath, JSON.stringify(initialData, null, 2), 'utf-8');

    let shouldFailRename = true;
    const faultInjectingFs: Partial<JsonFileSystem> = {
      rename: async (oldPath, newPath) => {
        if (shouldFailRename) {
          throw new Error('EXDEV: simulated rename failure');
        }
        await fs.rename(oldPath, newPath);
      },
    };

    const store = createJsonFileStore<SampleStoreRecord>({
      filePath: targetPath,
      createEmpty: () => ({ entries: {} }),
      validate: validateSampleRecord,
      fileSystem: faultInjectingFs,
    });

    await expect(
      store.mutate((current) => ({
        next: { entries: { ...current.entries, b: ['failed-write'] } },
        result: false,
      })),
    ).rejects.toMatchObject({
      code: 'WRITE_ERROR',
    });

    const filesAfterFailure = await fs.readdir(tempDir);
    expect(filesAfterFailure).toEqual(['atomic.json']);
    expect(await store.read()).toEqual(initialData);

    shouldFailRename = false;
    await store.mutate((current) => ({
      next: { entries: { ...current.entries, c: ['recovered'] } },
      result: true,
    }));

    expect(await store.read()).toEqual({
      entries: {
        a: ['initial'],
        c: ['recovered'],
      },
    });
  });

  it('cleans up temp file if writeFile fails mid-write', async () => {
    const tempDir = await makeTempDir();
    const targetPath = path.join(tempDir, 'write-fail.json');
    const unlinkedPaths: string[] = [];

    const faultInjectingFs: Partial<JsonFileSystem> = {
      writeFile: async () => {
        throw new Error('ENOSPC: disk full');
      },
      unlink: async (target) => {
        unlinkedPaths.push(target);
      },
    };

    const store = createJsonFileStore<SampleStoreRecord>({
      filePath: targetPath,
      createEmpty: () => ({ entries: {} }),
      validate: validateSampleRecord,
      fileSystem: faultInjectingFs,
    });

    await expect(
      store.mutate((current) => ({
        next: { entries: { ...current.entries, a: ['x'] } },
        result: null,
      })),
    ).rejects.toMatchObject({ code: 'WRITE_ERROR' });

    expect(unlinkedPaths).toHaveLength(1);
    expect(unlinkedPaths[0]).toContain('.write-fail.json.');
    expect(unlinkedPaths[0].endsWith('.tmp')).toBe(true);
  });
});
