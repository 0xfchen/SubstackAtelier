import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createVocabularyMiddleware } from '../plugins/vocabulary';
import { VOCABULARY_LIMITS } from '../../utils/vocabulary-limits';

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

function makeSampleVocabularyPayload(overrides: Record<string, unknown> = {}) {
  return {
    id: 'voc_initial_1',
    word: 'epistemic',
    surfaceText: 'epistemic',
    phonetic: '/ˌɛpɪˈstɛmɪk/',
    audioUrl: 'https://api.dictionaryapi.dev/media/pronunciations/en/epistemic-us.mp3',
    meanings: [
      {
        partOfSpeech: 'adjective',
        definitions: [
          {
            definition: 'Of or relating to knowledge or the degree of validation of knowledge.',
            example: 'Epistemic humility is essential in complex systems.',
            synonyms: ['cognitive'],
          },
        ],
        synonyms: ['cognitive'],
      },
    ],
    contextSentence: 'This creates an epistemic bottleneck across the organization.',
    contextMatchStart: 16,
    contextMatchEnd: 25,
    prefix: 'This creates an ',
    suffix: ' bottleneck across the organiza',
    ...overrides,
  };
}

describe('vocabulary API middleware', () => {
  const createdTempDirs: string[] = [];

  async function makeTempFilePath(): Promise<string> {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'substack-vocab-api-'));
    createdTempDirs.push(tempDir);
    return path.join(tempDir, 'vocabulary.json');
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
    middleware: ReturnType<typeof createVocabularyMiddleware>,
    method: string,
    url: string,
    body?: unknown
  ): Promise<{ response: FakeHttpResponse; calledNext: boolean }> {
    const request = new FakeHttpRequest(method, url);
    const response = new FakeHttpResponse();
    let calledNext = false;

    const promise = middleware(
      request as unknown as IncomingMessage,
      response as unknown as ServerResponse,
      () => {
        calledNext = true;
      }
    );

    if (body !== undefined) {
      const serialized = typeof body === 'string' ? body : JSON.stringify(body);
      request.pushBodyAndEnd([serialized]);
    }

    await promise;
    return { response, calledNext };
  }

  it('passes through unrelated routes', async () => {
    const filePath = await makeTempFilePath();
    const middleware = createVocabularyMiddleware({ filePath });
    const { calledNext } = await invokeMiddleware(middleware, 'GET', '/api/annotations');
    expect(calledNext).toBe(true);
  });

  it('deduplicates repeated saves of the exact same occurrence to one canonical ID while preserving separate occurrences', async () => {
    const filePath = await makeTempFilePath();
    let tick = 1;
    const middleware = createVocabularyMiddleware({
      filePath,
      now: () => `2026-11-26T20:00:0${tick++}.000Z`,
    });

    const firstCreate = await invokeMiddleware(middleware, 'POST', '/api/vocabulary', {
      slug: 'author/post-dedupe',
      operation: 'create',
      item: makeSampleVocabularyPayload({ id: 'voc_canonical' }),
    });
    expect(firstCreate.response.statusCode).toBe(200);

    // Same surfaceText + prefix + suffix submitted with a different client ID deduplicates
    const duplicateOccurrenceCreate = await invokeMiddleware(
      middleware,
      'POST',
      '/api/vocabulary',
      {
        slug: 'author/post-dedupe',
        operation: 'create',
        item: makeSampleVocabularyPayload({ id: 'voc_tab2_temp' }),
      }
    );
    expect(duplicateOccurrenceCreate.response.statusCode).toBe(200);
    const dedupeBody = duplicateOccurrenceCreate.response.json<{
      item: { id: string; createdAt: string; updatedAt: string };
      items: Array<{ id: string }>;
    }>();
    expect(dedupeBody.item.id).toBe('voc_canonical');
    expect(dedupeBody.items).toHaveLength(1);

    // Second distinct occurrence of the same word stays separate
    const secondOccurrence = await invokeMiddleware(middleware, 'POST', '/api/vocabulary', {
      slug: 'author/post-dedupe',
      operation: 'create',
      item: makeSampleVocabularyPayload({
        id: 'voc_second_occ',
        prefix: 'Later paragraph explores ',
        suffix: ' risk further.',
      }),
    });
    expect(secondOccurrence.response.statusCode).toBe(200);
    expect(secondOccurrence.response.json<{ items: unknown[] }>().items).toHaveLength(2);
  });

  it('serializes concurrent mutations, supports bulk upserts preserving unrelated items, and handles idempotent deletes', async () => {
    const filePath = await makeTempFilePath();
    const middleware = createVocabularyMiddleware({
      filePath,
      now: () => '2026-11-26T20:10:00.000Z',
    });

    await Promise.all([
      invokeMiddleware(middleware, 'POST', '/api/vocabulary', {
        slug: 'author/post-conc',
        operation: 'create',
        item: makeSampleVocabularyPayload({ id: 'voc_1', word: 'alpha', surfaceText: 'alpha' }),
      }),
      invokeMiddleware(middleware, 'POST', '/api/vocabulary', {
        slug: 'author/post-conc',
        operation: 'create',
        item: makeSampleVocabularyPayload({
          id: 'voc_2',
          word: 'beta',
          surfaceText: 'beta',
          prefix: 'second ',
        }),
      }),
      invokeMiddleware(middleware, 'POST', '/api/vocabulary', {
        slug: 'author/post-other',
        operation: 'create',
        item: makeSampleVocabularyPayload({ id: 'voc_3', word: 'gamma', surfaceText: 'gamma' }),
      }),
    ]);

    const bulkRes = await invokeMiddleware(middleware, 'POST', '/api/vocabulary', {
      slug: 'author/post-conc',
      items: [
        makeSampleVocabularyPayload({
          id: 'voc_4',
          word: 'delta',
          surfaceText: 'delta',
          prefix: 'third ',
        }),
      ],
    });
    expect(bulkRes.response.statusCode).toBe(200);
    expect(
      bulkRes.response.json<{ items: Array<{ id: string }> }>().items.map((item) => item.id).sort()
    ).toEqual(['voc_1', 'voc_2', 'voc_4']);

    const del1 = await invokeMiddleware(
      middleware,
      'DELETE',
      '/api/vocabulary?slug=author%2Fpost-conc&id=voc_2'
    );
    expect(del1.response.json()).toMatchObject({ ok: true, deleted: 'voc_2', existed: true });

    const delRepeat = await invokeMiddleware(middleware, 'DELETE', '/api/vocabulary', {
      slug: 'author/post-conc',
      id: 'voc_2',
    });
    expect(delRepeat.response.json()).toMatchObject({ ok: true, deleted: 'voc_2', existed: false });
  });

  it('returns 404 OBSOLETE_UPDATE for updates targeting deleted vocabulary without recreating it', async () => {
    const filePath = await makeTempFilePath();
    const middleware = createVocabularyMiddleware({
      filePath,
      now: () => '2026-11-26T20:20:00.000Z',
    });

    const updateRes = await invokeMiddleware(middleware, 'POST', '/api/vocabulary', {
      slug: 'author/post-obs',
      operation: 'update',
      item: makeSampleVocabularyPayload({ id: 'voc_gone' }),
    });
    expect(updateRes.response.statusCode).toBe(404);
    expect(updateRes.response.json()).toMatchObject({
      ok: false,
      obsolete: true,
      code: 'OBSOLETE_UPDATE',
      items: [],
    });

    const getAfter = await invokeMiddleware(
      middleware,
      'GET',
      '/api/vocabulary?slug=author%2Fpost-obs'
    );
    expect(getAfter.response.json()).toEqual([]);
  });

  it('enforces shared vocabulary limits, URL/shape validation, and request size limits', async () => {
    const filePath = await makeTempFilePath();
    const middleware = createVocabularyMiddleware({
      filePath,
    });

    const badSlug = await invokeMiddleware(middleware, 'GET', '/api/vocabulary?slug=..%2Fbad');
    expect(badSlug.response.statusCode).toBe(400);

    const badAudioUrl = await invokeMiddleware(middleware, 'POST', '/api/vocabulary', {
      slug: 'author/post-val',
      item: makeSampleVocabularyPayload({ audioUrl: 'http://insecure.example/audio.mp3' }),
    });
    expect(badAudioUrl.response.statusCode).toBe(400);

    const outOfRangeOffsets = await invokeMiddleware(middleware, 'POST', '/api/vocabulary', {
      slug: 'author/post-val',
      item: makeSampleVocabularyPayload({ contextMatchStart: 10, contextMatchEnd: 500 }),
    });
    expect(outOfRangeOffsets.response.statusCode).toBe(400);

    const emptyMeanings = await invokeMiddleware(middleware, 'POST', '/api/vocabulary', {
      slug: 'author/post-val',
      item: makeSampleVocabularyPayload({ meanings: [] }),
    });
    expect(emptyMeanings.response.statusCode).toBe(400);

    const smallLimitMiddleware = createVocabularyMiddleware({
      filePath,
      maxBodyBytes: 512,
    });
    const oversizedBody = await invokeMiddleware(smallLimitMiddleware, 'POST', '/api/vocabulary', {
      slug: 'author/post-val',
      item: makeSampleVocabularyPayload({
        contextSentence: 'a'.repeat(VOCABULARY_LIMITS.contextSentence),
      }),
    });
    expect(oversizedBody.response.statusCode).toBe(413);
  });
});
