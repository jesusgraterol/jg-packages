import { delay } from 'jg-utilities';

import { FetchException } from '../fetch-exception/index.js';
import type {
  IFetchErrorKind,
  IHttpMethod,
  IRequestOptions,
  IRequestResult,
  IResponseMeta,
} from '../shared/index.js';
import { RequestFailure, type IFailureDetails } from './failure.js';
import {
  buildUrl,
  resolveOptions,
  serializeBody,
  toSafeUrl,
  type IResolvedOptions,
  type ISerializedBody,
} from './options.js';
import { readResponse } from './response.js';
import { decideRetry } from './retry.js';

/**
 * Checks whether an abort's reason is a timeout, such as AbortSignal.timeout's.
 * @param reason The abort's reason.
 * @returns Whether it's a timeout.
 */
const isTimeoutReason = (reason: unknown): boolean =>
  typeof reason === 'object' &&
  reason !== null &&
  'name' in reason &&
  reason.name === 'TimeoutError';

/**
 * Turns whatever stopped an attempt into a failure: a known failure as it is, an abort into
 * TIMEOUT or ABORTED, and anything else into NETWORK_ERROR.
 * @param error What the attempt threw.
 * @param callSignal The whole call's signal.
 * @param attemptSignal The attempt's signal.
 * @returns The failure.
 */
const toFailure = (
  error: unknown,
  callSignal: AbortSignal,
  attemptSignal: AbortSignal,
): RequestFailure => {
  if (error instanceof RequestFailure) {
    return error;
  }
  if (callSignal.aborted) {
    return new RequestFailure(isTimeoutReason(callSignal.reason) ? 'TIMEOUT' : 'ABORTED', {
      cause: callSignal.reason,
    });
  }
  if (attemptSignal.aborted) {
    return new RequestFailure('TIMEOUT', { cause: attemptSignal.reason, isAttemptTimeout: true });
  }
  return new RequestFailure('NETWORK_ERROR', { cause: error });
};

// the longest delay a timer accepts, in milliseconds
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * Waits for a value, or rejects as soon as the signal aborts, so a promise that never settles can't
 * hold an attempt past its timeout or the caller's abort. A promise that settles after the abort is
 * still handled, and ignored.
 * @param value The value or promise to wait for.
 * @param signal The attempt's signal.
 * @returns A promise that settles like the value, or rejects when the signal aborts first.
 */
const raceSignal = async <V>(value: V | PromiseLike<V>, signal: AbortSignal): Promise<V> => {
  const pending = Promise.resolve(value);
  // once the signal aborted, the value is ignored, but its rejection must never go unhandled
  pending.catch(() => undefined);
  signal.throwIfAborted();
  // aborting this controller removes the abort listener once the race settles
  const settled = new AbortController();
  const aborted = new Promise<never>((_resolve, reject) => {
    signal.addEventListener(
      'abort',
      () => {
        reject(new Error('The signal aborted.', { cause: signal.reason }));
      },
      { once: true, signal: settled.signal },
    );
  });
  // AbortSignal.timeout's timer doesn't keep Node.js running, and a promise waiting on nothing holds
  // no handle either, so without this the process could exit before the timeout fires
  const keepAlive = setInterval(() => undefined, MAX_TIMER_DELAY_MS);
  try {
    return await Promise.race([pending, aborted]);
  } finally {
    clearInterval(keepAlive);
    settled.abort();
  }
};

/**
 * Builds an attempt's headers, running the headers function when there is one. The function's
 * result is raced against the attempt's signal, so one that never settles ends as TIMEOUT or
 * ABORTED like any other abort.
 * @param options The resolved options.
 * @param body The serialized body.
 * @param attempt The attempt's number.
 * @param signal The attempt's signal.
 * @returns A promise that resolves to the headers.
 * @throws
 * - INVALID_HEADERS: The request headers could not be built.
 */
const buildHeaders = async <T>(
  options: IResolvedOptions<T>,
  body: ISerializedBody,
  attempt: number,
  signal: AbortSignal,
): Promise<Headers> => {
  let headers: Headers;
  try {
    const init =
      typeof options.headers === 'function'
        ? await raceSignal(options.headers({ attempt, signal }), signal)
        : options.headers;
    headers = new Headers(init);
  } catch (error) {
    // an abort while the headers were built is the attempt's timeout or the caller's abort
    if (signal.aborted) {
      throw error;
    }
    throw new RequestFailure('INVALID_HEADERS', { cause: error });
  }
  if (body.isJson && !headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }
  return headers;
};

/**
 * Runs one attempt: builds a fresh Request, sends it, and reads the response.
 * @param target The URL.
 * @param body The serialized body.
 * @param options The resolved options.
 * @param attempt The attempt's number.
 * @param signal The attempt's signal.
 * @param onResponse Receives the response before it's read, for the meta.
 * @returns A promise that resolves to the data.
 */
const runAttempt = async <T>(
  target: URL,
  body: ISerializedBody,
  options: IResolvedOptions<T>,
  attempt: number,
  signal: AbortSignal,
  onResponse: (response: Response) => void,
): Promise<T> => {
  const headers = await buildHeaders(options, body, attempt, signal);
  signal.throwIfAborted();
  let request: Request;
  try {
    // a streamed body needs duplex: 'half', which RequestInit doesn't type everywhere yet
    const init: RequestInit & { duplex?: 'half' } = {
      ...options.init,
      method: options.method,
      headers,
      body: body.value ?? null,
      signal,
      ...(body.isStream ? { duplex: 'half' } : {}),
    };
    request = new Request(target, init);
  } catch (error) {
    throw new RequestFailure('INVALID_OPTIONS', { cause: error });
  }
  const response = await fetch(request);
  if (signal.aborted) {
    // a transport may resolve after its attempt ended; discard its body without delaying cleanup
    void response.body?.cancel().catch(() => undefined);
    signal.throwIfAborted();
  }
  onResponse(response);
  return readResponse(response, options.method, options, signal);
};

/**
 * Sends an HTTP request and resolves to its data or its error, never throwing. It retries network
 * errors, attempt timeouts, and retryable statuses for the methods that may retry, waiting
 * retryDelaysSeconds between attempts, or longer when the server sends Retry-After, all within
 * timeoutSeconds. Each attempt sends a fresh Request. With parseAs 'envelope', it reads a
 * jg-api-response envelope and resolves to its data, or to API_ERROR with the API's own code.
 * With refreshCredentials, an attempt that fails with a response, such as a 401, can refresh the
 * credentials and repeat at once, up to maxCredentialRefreshes times, without using up a retry.
 * @param url The URL, absolute or relative to baseUrl.
 * @param options The method, query, headers, body, how to read the response, and the timeouts
 * and retries.
 * @returns A promise that resolves to `{ data, error: null, meta }` or `{ data: null, error,
 * meta }`, where error is a FetchException.
 * @example
 * import { request } from 'jg-fetch';
 *
 * const { data, error } = await request<IUser>('/users/1', {
 *   baseUrl: 'https://api.example.com',
 *   parseAs: 'envelope',
 *   headers: async () => ({ authorization: `Bearer ${await getToken()}` }),
 * });
 * if (error) {
 *   error.kind; // such as 'API_ERROR' or 'TIMEOUT'
 * }
 * @example
 * import { request } from 'jg-fetch';
 *
 * const { data: html } = await request('https://example.com', { parseAs: 'text' }); // string | null
 */
export function request(
  url: string | URL,
  options: IRequestOptions<string> & { parseAs: 'text' },
): Promise<IRequestResult<string>>;
export function request(
  url: string | URL,
  options: IRequestOptions<Uint8Array> & { parseAs: 'bytes' },
): Promise<IRequestResult<Uint8Array>>;
export function request(
  url: string | URL,
  options: IRequestOptions<Blob> & { parseAs: 'blob' },
): Promise<IRequestResult<Blob>>;
export function request(
  url: string | URL,
  options: IRequestOptions<Response> & { parseAs: 'response' },
): Promise<IRequestResult<Response>>;
export function request(
  url: string | URL,
  options: IRequestOptions<undefined> & { parseAs: 'none' },
): Promise<IRequestResult<undefined>>;
export function request<T = unknown>(
  url: string | URL,
  options?: IRequestOptions<T>,
): Promise<IRequestResult<T>>;
export async function request<T>(
  url: string | URL,
  options: IRequestOptions<T> = {},
): Promise<IRequestResult<T>> {
  const startedAt = performance.now();
  const getDurationMs = (): number => Math.round(performance.now() - startedAt);
  let method: IHttpMethod = 'GET';
  let safeUrl = '';
  let attempts = 0;
  // the retries and the credential refreshes made so far, counted apart from the attempts
  let retries = 0;
  let refreshes = 0;
  let lastResponse: Response | undefined;
  const getMeta = (): IResponseMeta => ({
    status: lastResponse?.status ?? null,
    headers: lastResponse?.headers ?? null,
    url: lastResponse?.url ? toSafeUrl(lastResponse.url) : safeUrl,
    attempts,
    durationMs: getDurationMs(),
  });
  const toException = (
    kind: IFetchErrorKind,
    details: IFailureDetails,
    meta: IResponseMeta,
  ): FetchException =>
    new FetchException(kind, {
      ...details,
      method,
      url: meta.url,
      attempts,
      durationMs: meta.durationMs,
    });
  const toResult = (kind: IFetchErrorKind, details: IFailureDetails): IRequestResult<T> => {
    const meta = getMeta();
    return { data: null, error: toException(kind, details, meta), meta };
  };

  let resolved: IResolvedOptions<T>;
  let target: URL;
  let body: ISerializedBody;
  try {
    resolved = resolveOptions(options);
    method = resolved.method;
    target = buildUrl(url, options.baseUrl, options.query);
    safeUrl = toSafeUrl(target);
    body = serializeBody(options.body);
  } catch (error) {
    const failure =
      error instanceof RequestFailure
        ? error
        : new RequestFailure('INVALID_OPTIONS', { cause: error });
    return toResult(failure.kind, failure.details);
  }

  // the whole call's deadline, combined with the caller's signal
  const timeoutSignal = AbortSignal.timeout(resolved.timeoutMs);
  const callSignal =
    resolved.signal === undefined
      ? timeoutSignal
      : AbortSignal.any([resolved.signal, timeoutSignal]);

  for (attempts = 1; ; attempts += 1) {
    const attemptSignal =
      resolved.attemptTimeoutMs === undefined
        ? callSignal
        : AbortSignal.any([callSignal, AbortSignal.timeout(resolved.attemptTimeoutMs)]);
    let failure: RequestFailure;
    try {
      attemptSignal.throwIfAborted();
      const data = await raceSignal(
        runAttempt(target, body, resolved, attempts, attemptSignal, (response) => {
          lastResponse = response;
        }),
        attemptSignal,
      );
      attemptSignal.throwIfAborted();
      return { data, error: null, meta: getMeta() };
    } catch (error) {
      failure = toFailure(error, callSignal, attemptSignal);
    }

    // an attempt that got a response may refresh the credentials and repeat; a streamed body
    // can't be sent again
    const { refreshCredentials } = resolved;
    const { status } = failure.details;
    if (
      refreshCredentials !== undefined &&
      typeof status === 'number' &&
      (failure.kind === 'HTTP_ERROR' || failure.kind === 'API_ERROR') &&
      refreshes < resolved.maxCredentialRefreshes &&
      !body.isStream
    ) {
      const code = failure.details.code ?? failure.kind;
      let isRefreshed: boolean;
      try {
        isRefreshed =
          (await raceSignal(
            refreshCredentials({ status, code, refreshes, signal: callSignal }),
            callSignal,
          )) === true;
      } catch (error) {
        // an abort while the credentials were refreshed is the call's timeout or the caller's abort
        if (callSignal.aborted) {
          const stopped = toFailure(undefined, callSignal, callSignal);
          return toResult(stopped.kind, stopped.details);
        }
        return toResult('CREDENTIALS_REFRESH_FAILED', { status, data: { code }, cause: error });
      }
      if (isRefreshed) {
        refreshes += 1;
        continue;
      }
    }

    const decision = decideRetry({
      attempt: retries + 1,
      method,
      kind: failure.kind,
      code: failure.details.code ?? failure.kind,
      status: failure.details.status ?? null,
      isAttemptTimeout: failure.details.isAttemptTimeout === true,
      retryAfterMs: failure.details.retryAfterMs ?? null,
      hasStreamBody: body.isStream,
      remainingMs: startedAt + resolved.timeoutMs - performance.now(),
      retryDelaysMs: resolved.retryDelaysMs,
      retryMethods: resolved.retryMethods,
      retryStatusCodes: resolved.retryStatusCodes,
      nonRetryableErrorCodes: resolved.nonRetryableErrorCodes,
      maxRetryAfterMs: resolved.maxRetryAfterMs,
    });
    if (!decision.shouldRetry) {
      return toResult(failure.kind, failure.details);
    }
    retries += 1;
    try {
      resolved.onRetry?.({
        attempt: attempts,
        error: toException(failure.kind, failure.details, getMeta()),
        delayMs: decision.delayMs,
      });
    } catch {
      // onRetry is a notification; its failures never stop the call
    }
    try {
      await delay(decision.delayMs / 1000, { signal: callSignal });
    } catch {
      const stopped = toFailure(undefined, callSignal, callSignal);
      return toResult(stopped.kind, stopped.details);
    }
  }
}
