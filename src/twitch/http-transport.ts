/**
 * Minimal injectable HTTP transport for Twitch adapters.
 *
 * Why a port instead of calling fetch directly: tests must exercise the
 * production adapters against Twitch-shaped dummy responses with no
 * network, and the default implementation enforces the transport rules
 * in one place — fixed HTTPS endpoints chosen by the adapters, no
 * redirect following (a redirect could carry credentials to another
 * host), a bounded response body, and no logging of bodies or headers.
 */

export interface HttpResponse {
  status: number;
  header(name: string): string | null;
  /** Response body text, already bounded by the transport. */
  text: string;
}

export interface HttpRequest {
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  signal: AbortSignal;
  maxResponseBytes?: number;
}

export type HttpTransport = (url: string, request: HttpRequest) => Promise<HttpResponse>;

/** Twitch JSON responses are small; anything larger is not evidence. */
export const MAX_RESPONSE_BYTES = 64 * 1024;

/**
 * Default transport over global fetch. Streams the body with a hard cap
 * so a hostile or broken endpoint cannot exhaust memory, and refuses
 * redirects outright.
 */
export const fetchTransport: HttpTransport = async (url, request) => {
    const maxResponseBytes = request.maxResponseBytes ?? MAX_RESPONSE_BYTES;
  const response = await fetch(url, {
    method: request.method,
    headers: request.headers,
    ...(request.body === undefined ? {} : { body: request.body }),
    signal: request.signal,
    redirect: 'error',
  });
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxResponseBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error('Twitch response exceeded the size bound');
  }
  let text = '';
  if (response.body !== null) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxResponseBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error('Twitch response exceeded the size bound');
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  }
  return {
    status: response.status,
    header: (name) => response.headers.get(name),
    text,
  };
};

/** Parse a bounded JSON body; malformed JSON is a failure, never partial evidence. */
export function parseJsonBody(
  text: string,
  maxResponseBytes: number = MAX_RESPONSE_BYTES,
): unknown {
  if (new TextEncoder().encode(text).byteLength > maxResponseBytes) {
    throw new Error('Twitch response exceeded the size bound');
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error('Twitch response was not valid JSON');
  }
}
