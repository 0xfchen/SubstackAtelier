import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createAnnotationsMiddleware } from '../plugins/annotations';

class FakeHttpRequest extends EventEmitter {
  method: string;
  url: string;

  constructor(method: string, url: string) {
    super();
    this.method = method;
    this.url = url;
  }

  pushBodyAndEnd(chunks: (string | Buffer)[]) {
    queueMicrotask(() => {
      for (const chunk of chunks) {
        this.emit('data', chunk);
      }
      this.emit('end');
    });
  }
}

class FakeHttpResponse {
  statusCode = 200;
  headers = new Map<string, string>();
  bodyText = '';

  setHeader(name: string, value: string) {
    this.headers.set(name.toLowerCase(), value);
  }

  end(chunk?: string | Buffer) {
    if (chunk !== undefined) {
      this.bodyText += Buffer.isBuffer(chunk) ? chunk.toString('utf-8') : chunk;
    }
  }

  json<T = unknown>(): T {
    return JSON.parse(this.bodyText) as T;
  }
}

describe('annotations API middleware', () => {
  const createdTempDirs: string[] = [];

  async function makeTempFilePath(): Promise<string> {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'substack-annotations-api-'));
    createdTempDirs.push(tempDir);
    return path.join(tempDir, 'annotations.json');
  }

  afterEach(async () => {
    while (createdTempDirs.length > 0) {
      const targetDir = createdTempDirs.pop();
      if (targetDir) {
        await fs.rm(targetDir, { recursive: true, force: true });
      }
    }
  });

  async function invokeMiddleware(
    middleware: ReturnType<typeof createAnnotationsMiddleware>,
    method: string,
    url: string,
    body?: unknown,
  ): Promise<{ response: FakeHttpResponse; calledNext: boolean }> {
    const request = new FakeHttpRequest(method, url);
    const response = new FakeHttpResponse();
    let calledNext = false;

    const middlewarePromise = middleware(
      request as unknown as IncomingMessage,
      response as unknown as ServerResponse,
      () => {
        calledNext = true;
      },
    );

    if (body !== undefined) {
      const serialized = typeof body === 'string' ? body : JSON.stringify(body);
      request.pushBodyAndEnd([serialized]);
    }

    await middlewarePromise;
    return { response, calledNext };
  }

  it('passes through non-/api/annotations requests', async () => {
    const filePath = await makeTempFilePath();
    const middleware = createAnnotationsMiddleware({ filePath });
    const { calledNext } = await invokeMiddleware(middleware, 'GET', '/api/reading-status');
    expect(calledNext).toBe(true);
  });

  it('handles simultaneous saves within and across articles without losing updates', async () => {
    const filePath = await makeTempFilePath();
    let tick = 1;
    const middleware = createAnnotationsMiddleware({
      filePath,
      now: () => `2026-11-24T20:00:${String(tick++).padStart(2, '0')}.000Z`,
    });

    const savePromises = [
      invokeMiddleware(middleware, 'POST', '/api/annotations', {
        slug: 'author-a/post-1',
        operation: 'create',
        annotation: {
          id: 'ann_1',
          text: 'First highlight',
          prefix: '',
          suffix: '',
          color: 'yellow',
        },
      }),
      invokeMiddleware(middleware, 'POST', '/api/annotations', {
        slug: 'author-a/post-1',
        operation: 'create',
        annotation: {
          id: 'ann_2',
          text: 'Second highlight',
          prefix: 'pre ',
          suffix: ' suf',
          color: 'green',
          note: 'My note',
        },
      }),
      invokeMiddleware(middleware, 'POST', '/api/annotations', {
        slug: 'author-b/post-2',
        operation: 'create',
        annotation: {
          id: 'ann_3',
          text: 'Other article highlight',
          prefix: '',
          suffix: '',
          color: 'blue',
        },
      }),
    ];

    const results = await Promise.all(savePromises);
    for (const outcome of results) {
      expect(outcome.response.statusCode).toBe(200);
      expect(outcome.response.json<{ ok: boolean }>().ok).toBe(true);
    }

    const post1Get = await invokeMiddleware(
      middleware,
      'GET',
      '/api/annotations?slug=author-a%2Fpost-1',
    );
    expect(post1Get.response.statusCode).toBe(200);
    const post1List = post1Get.response.json<Array<{ id: string }>>();
    expect(post1List.map((item) => item.id).sort()).toEqual(['ann_1', 'ann_2']);

    const fullGet = await invokeMiddleware(middleware, 'GET', '/api/annotations');
    const fullRecord = fullGet.response.json<Record<string, unknown[]>>();
    expect(Object.keys(fullRecord).sort()).toEqual(['author-a/post-1', 'author-b/post-2']);
  });

  it('serializes save and delete races and preserves final operation order', async () => {
    const filePath = await makeTempFilePath();
    let releaseFirstWrite: (() => void) | null = null;
    let markFirstWriteStarted: (() => void) | null = null;
    const firstWriteStarted = new Promise<void>((resolve) => {
      markFirstWriteStarted = resolve;
    });
    let interceptWrite = true;

    const middleware = createAnnotationsMiddleware({
      filePath,
      now: () => '2026-11-24T20:10:00.000Z',
      fileSystem: {
        writeFile: async (targetPath, data, encoding) => {
          if (interceptWrite) {
            interceptWrite = false;
            await new Promise<void>((resolveGate) => {
              releaseFirstWrite = resolveGate;
              markFirstWriteStarted?.();
            });
          }
          await fs.writeFile(targetPath, data, encoding);
        },
      },
    });

    const createPromise = invokeMiddleware(middleware, 'POST', '/api/annotations', {
      slug: 'author/post-race',
      operation: 'create',
      annotation: {
        id: 'ann_race',
        text: 'Race highlight',
        prefix: '',
        suffix: '',
        color: 'pink',
      },
    });

    await firstWriteStarted;

    const deletePromise = invokeMiddleware(
      middleware,
      'DELETE',
      '/api/annotations?slug=author%2Fpost-race&id=ann_race',
    );
    await Promise.resolve();
    releaseFirstWrite?.();

    await Promise.all([createPromise, deletePromise]);

    const afterRaceGet = await invokeMiddleware(
      middleware,
      'GET',
      '/api/annotations?slug=author%2Fpost-race',
    );
    expect(afterRaceGet.response.json()).toEqual([]);
  });

  it('preserves unrelated annotations during bulk upserts and is idempotent on repeated retries', async () => {
    const filePath = await makeTempFilePath();
    let timestampCounter = 1;
    const middleware = createAnnotationsMiddleware({
      filePath,
      now: () => `2026-11-24T20:20:${String(timestampCounter++).padStart(2, '0')}.000Z`,
    });

    await invokeMiddleware(middleware, 'POST', '/api/annotations', {
      slug: 'author/post-bulk',
      operation: 'create',
      annotation: {
        id: 'ann_existing',
        text: 'Existing highlight',
        prefix: '',
        suffix: '',
        color: 'yellow',
      },
    });

    const bulkResponse = await invokeMiddleware(middleware, 'POST', '/api/annotations', {
      slug: 'author/post-bulk',
      annotations: [
        {
          id: 'ann_existing',
          text: 'Existing highlight',
          prefix: '',
          suffix: '',
          color: 'purple',
          note: 'Bulk updated note',
        },
        {
          id: 'ann_new',
          text: 'Brand new bulk highlight',
          prefix: '',
          suffix: '',
          color: 'blue',
        },
      ],
    });
    expect(bulkResponse.response.statusCode).toBe(200);

    // Add unrelated highlight, then send bulk upsert for only ann_new
    await invokeMiddleware(middleware, 'POST', '/api/annotations', {
      slug: 'author/post-bulk',
      operation: 'create',
      annotation: {
        id: 'ann_unrelated',
        text: 'Keep me intact',
        prefix: '',
        suffix: '',
        color: 'green',
      },
    });

    await invokeMiddleware(middleware, 'POST', '/api/annotations', {
      slug: 'author/post-bulk',
      annotations: [
        {
          id: 'ann_new',
          text: 'Brand new bulk highlight',
          prefix: '',
          suffix: '',
          color: 'pink',
        },
      ],
    });

    // Repeated retry of single create & delete are safe
    const retryCreate = await invokeMiddleware(middleware, 'POST', '/api/annotations', {
      slug: 'author/post-bulk',
      operation: 'create',
      annotation: {
        id: 'ann_new',
        text: 'Brand new bulk highlight',
        prefix: '',
        suffix: '',
        color: 'pink',
      },
    });
    expect(retryCreate.response.statusCode).toBe(200);
    const savedPayload = retryCreate.response.json<{
      annotation: { createdAt: string; updatedAt: string };
      annotations: Array<{ id: string }>;
    }>();
    expect(savedPayload.annotation.createdAt).toBeTruthy();
    expect(savedPayload.annotation.updatedAt).toBeTruthy();
    expect(savedPayload.annotations.map((item) => item.id).sort()).toEqual([
      'ann_existing',
      'ann_new',
      'ann_unrelated',
    ]);

    const firstDelete = await invokeMiddleware(
      middleware,
      'DELETE',
      '/api/annotations?slug=author%2Fpost-bulk&id=ann_unrelated',
    );
    const repeatDelete = await invokeMiddleware(middleware, 'DELETE', '/api/annotations', {
      slug: 'author/post-bulk',
      id: 'ann_unrelated',
    });
    expect(firstDelete.response.json<{ existed: boolean }>().existed).toBe(true);
    expect(repeatDelete.response.json<{ ok: boolean; existed: boolean }>()).toMatchObject({
      ok: true,
      existed: false,
    });
  });

  it('returns 404 OBSOLETE_UPDATE when updating an already-deleted annotation without recreating it', async () => {
    const filePath = await makeTempFilePath();
    const middleware = createAnnotationsMiddleware({
      filePath,
      now: () => '2026-11-24T20:30:00.000Z',
    });

    const updateOutcome = await invokeMiddleware(middleware, 'POST', '/api/annotations', {
      slug: 'author/post-obsolete',
      operation: 'update',
      annotation: {
        id: 'ann_deleted',
        text: 'Deleted quote',
        prefix: '',
        suffix: '',
        color: 'blue',
        note: 'Late note edit',
      },
    });

    expect(updateOutcome.response.statusCode).toBe(404);
    expect(updateOutcome.response.json()).toMatchObject({
      ok: false,
      obsolete: true,
      code: 'OBSOLETE_UPDATE',
      annotations: [],
    });

    const afterGet = await invokeMiddleware(
      middleware,
      'GET',
      '/api/annotations?slug=author%2Fpost-obsolete',
    );
    expect(afterGet.response.json()).toEqual([]);
  });

  it('rejects malformed payloads, invalid slugs/colors, oversized bodies, and corrupted files safely', async () => {
    const filePath = await makeTempFilePath();
    const middleware = createAnnotationsMiddleware({
      filePath,
      maxBodyBytes: 200,
    });

    const badSlug = await invokeMiddleware(middleware, 'GET', '/api/annotations?slug=..%2Fsecret');
    expect(badSlug.response.statusCode).toBe(400);

    const badColor = await invokeMiddleware(middleware, 'POST', '/api/annotations', {
      slug: 'author/post-1',
      annotation: {
        id: 'ann_bad',
        text: 'hello',
        prefix: '',
        suffix: '',
        color: 'neon-orange',
      },
    });
    expect(badColor.response.statusCode).toBe(400);

    const malformedJson = await invokeMiddleware(middleware, 'POST', '/api/annotations', '{bad');
    expect(malformedJson.response.statusCode).toBe(400);

    const oversized = await invokeMiddleware(middleware, 'POST', '/api/annotations', {
      slug: 'author/post-1',
      annotation: {
        id: 'ann_big',
        text: 'x'.repeat(300),
        prefix: '',
        suffix: '',
        color: 'yellow',
      },
    });
    expect(oversized.response.statusCode).toBe(413);

    await fs.writeFile(filePath, '{corrupted', 'utf-8');
    const getCorrupted = await invokeMiddleware(middleware, 'GET', '/api/annotations');
    expect(getCorrupted.response.statusCode).toBe(500);
    expect(await fs.readFile(filePath, 'utf-8')).toBe('{corrupted');
  });

  it('treats empty-string createdAt and updatedAt on incoming POST as omitted and assigns canonical timestamps', async () => {
    const filePath = await makeTempFilePath();
    const middleware = createAnnotationsMiddleware({
      filePath,
      now: () => '2026-11-24T21:30:00.000Z',
    });

    const createResponse = await invokeMiddleware(middleware, 'POST', '/api/annotations', {
      slug: 'author/post-empty-ts',
      operation: 'create',
      annotation: {
        id: 'ann_empty_ts',
        text: 'Quote without client timestamps',
        prefix: '',
        suffix: '',
        color: 'yellow',
        createdAt: '',
        updatedAt: '   ',
      },
    });

    expect(createResponse.response.statusCode).toBe(200);
    expect(createResponse.response.json()).toMatchObject({
      ok: true,
      annotation: {
        id: 'ann_empty_ts',
        createdAt: '2026-11-24T21:30:00.000Z',
        updatedAt: '2026-11-24T21:30:00.000Z',
      },
    });

    const storedGet = await invokeMiddleware(
      middleware,
      'GET',
      '/api/annotations?slug=author%2Fpost-empty-ts',
    );
    expect(storedGet.response.statusCode).toBe(200);
    expect(storedGet.response.json()).toMatchObject([
      {
        id: 'ann_empty_ts',
        createdAt: '2026-11-24T21:30:00.000Z',
        updatedAt: '2026-11-24T21:30:00.000Z',
      },
    ]);
  });
});
