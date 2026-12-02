import { afterEach, describe, expect, expectTypeOf, test, vi } from 'vitest';

import { FetchException } from '../fetch-exception/index.js';
import type { IRequestResult } from '../shared/index.js';
import { request } from './request.js';

// a URL the stubbed fetch answers for
const URL_WITH_TOKEN = 'https://api.example.com/users?key=secret-token';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('request result types', () => {
  test('narrow the data by parseAs and the schema', () => {
    expectTypeOf(request('x')).toEqualTypeOf<Promise<IRequestResult<unknown>>>();
    expectTypeOf(request<{ id: number }>('x', { parseAs: 'envelope' })).toEqualTypeOf<
      Promise<IRequestResult<{ id: number }>>
    >();
    expectTypeOf(request('x', { parseAs: 'json' })).toEqualTypeOf<
      Promise<IRequestResult<unknown>>
    >();
    expectTypeOf(request('x', { parseAs: 'text' })).toEqualTypeOf<
      Promise<IRequestResult<string>>
    >();
    expectTypeOf(request('x', { parseAs: 'bytes' })).toEqualTypeOf<
      Promise<IRequestResult<Uint8Array>>
    >();
    expectTypeOf(request('x', { parseAs: 'blob' })).toEqualTypeOf<Promise<IRequestResult<Blob>>>();
    expectTypeOf(request('x', { parseAs: 'response' })).toEqualTypeOf<
      Promise<IRequestResult<Response>>
    >();
    expectTypeOf(request('x', { parseAs: 'none' })).toEqualTypeOf<
      Promise<IRequestResult<undefined>>
    >();
    expectTypeOf(
      request('x', { schema: { parse: (value: unknown): number => Number(value) } }),
    ).toEqualTypeOf<Promise<IRequestResult<number>>>();
  });

  test('narrow data and error together', () => {
    const result = {} as IRequestResult<string>;
    if (result.error === null) {
      expectTypeOf(result.data).toEqualTypeOf<string>();
    } else {
      expectTypeOf(result.data).toEqualTypeOf<null>();
      expectTypeOf(result.error).toEqualTypeOf<FetchException>();
    }
  });
});

describe('request', () => {
  test.each([
    ['fetch', 'TIMEOUT'],
    ['fetch', 'ABORTED'],
    ['body', 'TIMEOUT'],
    ['body', 'ABORTED'],
  ] as const)('settles an uncooperative %s as %s', async (stage, kind) => {
    const stopped = new AbortController();
    if (kind === 'TIMEOUT') {
      vi.spyOn(AbortSignal, 'timeout').mockReturnValue(stopped.signal);
    }
    let finishFetch!: (response: Response) => void;
    const pendingFetch = new Promise<Response>((resolve) => {
      finishFetch = resolve;
    });
    let finishCancellation!: () => void;
    const pendingCancellation = new Promise<void>((resolve) => {
      finishCancellation = resolve;
    });
    const cancel = vi.fn(() => pendingCancellation);
    let bodyController!: ReadableStreamDefaultController<Uint8Array>;
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          bodyController = controller;
          controller.enqueue(
            new TextEncoder().encode('{"success":true,"data":{"ok":true},"error":null}'),
          );
        },
        cancel,
      }),
    );
    const fetchSpy = vi.fn(() => (stage === 'fetch' ? pendingFetch : Promise.resolve(response)));
    vi.stubGlobal('fetch', fetchSpy);
    const operation = request(URL_WITH_TOKEN, {
      parseAs: 'envelope',
      retryDelaysSeconds: [],
      ...(kind === 'ABORTED' ? { signal: stopped.signal } : {}),
    });
    const settled = vi.fn();
    void operation.then(settled);
    try {
      await vi.waitFor(() => {
        expect(fetchSpy).toHaveBeenCalledOnce();
        if (stage === 'body') {
          expect(response.body?.locked).toBe(true);
        }
      });
      stopped.abort(
        kind === 'TIMEOUT'
          ? new DOMException('The deadline expired.', 'TimeoutError')
          : new DOMException('Cancelled.', 'AbortError'),
      );
      await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce());
      const result = await operation;
      expect(result.data).toBeNull();
      expect(result.error).toMatchObject({ kind, attempts: 1 });
      expect(result.error?.message).toBe(
        kind === 'TIMEOUT' ? 'The request timed out.' : 'The request was aborted.',
      );
      if (stage === 'body') {
        await vi.waitFor(() => expect(response.body?.locked).toBe(false));
        expect(cancel).toHaveBeenCalledOnce();
      }
    } finally {
      finishFetch(response);
      if (cancel.mock.calls.length === 0) {
        bodyController.close();
      }
      finishCancellation();
      await operation;
    }
  });

  test('ignores a late timed-out response while a retry is running', async () => {
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, 'timeout')
      .mockReturnValueOnce(new AbortController().signal)
      .mockReturnValueOnce(deadline.signal)
      .mockReturnValue(new AbortController().signal);
    let finishFirst!: (response: Response) => void;
    let finishSecond!: (response: Response) => void;
    const first = new Promise<Response>((resolve) => {
      finishFirst = resolve;
    });
    const second = new Promise<Response>((resolve) => {
      finishSecond = resolve;
    });
    const fetchSpy = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
    vi.stubGlobal('fetch', fetchSpy);
    const cancel = vi.fn();
    let lateBodyController!: ReadableStreamDefaultController;
    const lateResponse = new Response(
      new ReadableStream({
        start(controller) {
          lateBodyController = controller;
        },
        cancel,
      }),
      { status: 201 },
    );
    const operation = request(URL_WITH_TOKEN, {
      attemptTimeoutSeconds: 1,
      retryDelaysSeconds: [0],
    });
    try {
      await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledOnce());
      deadline.abort(new DOMException('The attempt expired.', 'TimeoutError'));
      await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2));
      finishFirst(lateResponse);
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
      finishSecond(Response.json({ attempt: 2 }));
      const result = await operation;
      expect(result.error).toBeNull();
      expect(result.data).toStrictEqual({ attempt: 2 });
      expect(result.meta).toMatchObject({ attempts: 2, status: 200 });
    } finally {
      finishFirst(lateResponse);
      finishSecond(Response.json({ attempt: 2 }));
      if (cancel.mock.calls.length === 0) {
        lateBodyController.close();
      }
      await operation;
    }
  });

  test('does not dispatch an already-aborted request', async () => {
    const fetchSpy = vi.fn(() => Promise.resolve(Response.json({ ok: true })));
    vi.stubGlobal('fetch', fetchSpy);

    const result = await request(URL_WITH_TOKEN, { signal: AbortSignal.abort() });

    expect(result.error?.kind).toBe('ABORTED');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('never throws for invalid options, URLs, bodies, or headers', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const results = await Promise.all([
      request(URL_WITH_TOKEN, { timeoutSeconds: -1 }),
      request('/relative'),
      request(URL_WITH_TOKEN, { method: 'POST', body: { id: 1n } }),
      request(URL_WITH_TOKEN, {
        headers: () => {
          throw new Error('The token could not be refreshed.');
        },
      }),
      request(URL_WITH_TOKEN, { headers: { 'bad header': 'x' } }),
    ]);

    expect(results.map(({ error }) => error?.kind)).toStrictEqual([
      'INVALID_OPTIONS',
      'INVALID_URL',
      'INVALID_BODY',
      'INVALID_HEADERS',
      'INVALID_HEADERS',
    ]);
    for (const { data, error, meta } of results) {
      expect(data).toBeNull();
      expect(error).toBeInstanceOf(FetchException);
      expect(error?.message).not.toContain('secret-token');
      expect(meta.url).not.toContain('secret-token');
      expect(meta.status).toBeNull();
    }
    expect(results[3]?.error?.cause).toStrictEqual(new Error('The token could not be refreshed.'));
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('keeps retrying when onRetry throws', async () => {
    const fetchSpy = vi
      .fn<(request: Request) => Promise<Response>>()
      .mockResolvedValueOnce(new Response('busy', { status: 503 }))
      .mockResolvedValueOnce(Response.json({ id: 1 }));
    vi.stubGlobal('fetch', fetchSpy);
    const onRetry = vi.fn(() => {
      throw new Error('The logger is down.');
    });

    const result = await request(URL_WITH_TOKEN, { retryDelaysSeconds: [0], onRetry });

    expect(result.data).toStrictEqual({ id: 1 });
    expect(result.meta.attempts).toBe(2);
    expect(onRetry).toHaveBeenCalledOnce();
    expect(onRetry).toHaveBeenCalledWith({
      attempt: 1,
      delayMs: 0,
      error: expect.objectContaining({ kind: 'HTTP_ERROR', status: 503 }) as unknown,
    });
    // each attempt sends a fresh Request
    expect(fetchSpy.mock.calls[0]?.[0]).not.toBe(fetchSpy.mock.calls[1]?.[0]);
  });

  test('reports an abort before the call starts as ABORTED, and a timeout reason as TIMEOUT', async () => {
    vi.stubGlobal('fetch', (input: Request) =>
      Promise.reject(
        input.signal.reason instanceof Error ? input.signal.reason : new Error('aborted'),
      ),
    );

    const aborted = await request(URL_WITH_TOKEN, { signal: AbortSignal.abort() });
    const timedOut = await request(URL_WITH_TOKEN, {
      signal: AbortSignal.abort(new DOMException('Too slow.', 'TimeoutError')),
    });

    expect(aborted.error?.kind).toBe('ABORTED');
    expect(timedOut.error?.kind).toBe('TIMEOUT');
    expect(aborted.meta.attempts).toBe(1);
  });

  test('reports an option it fails to read as INVALID_OPTIONS, with the error as the cause', async () => {
    vi.stubGlobal('fetch', vi.fn());
    const cause = new Error('a getter that throws');
    const options = {
      get method(): never {
        throw cause;
      },
    };

    const { error } = await request(URL_WITH_TOKEN, options);

    expect(error).toMatchObject({ kind: 'INVALID_OPTIONS', cause });
  });

  test('reports init the platform refuses to build a Request from as INVALID_OPTIONS, with its error as the cause', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);

    // only a browser starting a navigation may build a request in navigate mode
    const { error } = await request(URL_WITH_TOKEN, { init: { mode: 'navigate' } });

    expect(error?.kind).toBe('INVALID_OPTIONS');
    expect(error?.cause).toBeInstanceOf(TypeError);
    expect(fetch).not.toHaveBeenCalled();
  });

  test('reads a response without a body as empty bytes', async () => {
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(null, { status: 200 })));

    const { data, error } = await request(URL_WITH_TOKEN, { parseAs: 'bytes' });

    expect(error).toBeNull();
    expect(data).toStrictEqual(new Uint8Array(0));
  });

  test('gives a blob the response content type, or none', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve(new Response(new Uint8Array([1, 2]), { status: 200 })),
    );

    const { data } = await request(URL_WITH_TOKEN, { parseAs: 'blob' });

    expect(data?.type).toBe('');
    expect(data?.size).toBe(2);
  });

  test('reports an error body that breaks while it streams as NETWORK_ERROR, not HTTP_ERROR', async () => {
    const cause = new TypeError('The connection was reset.');
    vi.stubGlobal('fetch', () =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(cause);
            },
          }),
          { status: 500 },
        ),
      ),
    );

    const { error } = await request(URL_WITH_TOKEN, { retryDelaysSeconds: [] });

    expect(error).toMatchObject({ kind: 'NETWORK_ERROR', cause });
  });

  test('reports an unread error response whose body breaks as NETWORK_ERROR', async () => {
    const cause = new TypeError('The connection was reset.');
    vi.stubGlobal('fetch', () =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(cause);
            },
          }),
          { status: 500 },
        ),
      ),
    );

    const { error } = await request(URL_WITH_TOKEN, { parseAs: 'none', retryDelaysSeconds: [] });

    expect(error).toMatchObject({ kind: 'NETWORK_ERROR', cause });
  });

  test('reports a successful response that is not JSON as PARSE_ERROR, with its text', async () => {
    vi.stubGlobal('fetch', () => Promise.resolve(new Response('not json', { status: 200 })));

    const { error } = await request(URL_WITH_TOKEN);

    expect(error).toMatchObject({ kind: 'PARSE_ERROR', body: 'not json' });
    expect(error?.cause).toBeInstanceOf(SyntaxError);
  });

  test('leaves out an unread error body too large to read, and reports the status', async () => {
    vi.stubGlobal('fetch', () => Promise.resolve(new Response('x'.repeat(100), { status: 500 })));

    const { error } = await request(URL_WITH_TOKEN, {
      parseAs: 'none',
      maxResponseBytes: 10,
      retryDelaysSeconds: [],
    });

    expect(error).toMatchObject({ kind: 'HTTP_ERROR', status: 500, body: undefined });
  });

  test('reads a status without a body as empty bytes, without reading', async () => {
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(null, { status: 204 })));

    const { data, error } = await request(URL_WITH_TOKEN, { parseAs: 'bytes' });

    expect(error).toBeNull();
    expect(data).toStrictEqual(new Uint8Array(0));
  });
});
