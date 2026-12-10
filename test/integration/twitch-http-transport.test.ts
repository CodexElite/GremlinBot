
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_RESPONSE_BYTES,
  fetchTransport,
  parseJsonBody,
} from '../../src/twitch/http-transport.js';

const ARCHIVE_RESPONSE_BYTES = 512 * 1024;

const createRequest = (maxResponseBytes?: number) => ({
  method: 'GET' as const,
  headers: {},
  signal: new AbortController().signal,
  ...(maxResponseBytes === undefined ? {} : { maxResponseBytes }),
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Twitch HTTP response limits', () => {
  it('accepts responses within the default limit', () => {
    const payload = { data: 'a'.repeat(1024) };

    expect(parseJsonBody(JSON.stringify(payload))).toEqual(payload);
  });

  it('rejects responses exceeding the default limit', () => {
    const text = JSON.stringify({
      data: 'a'.repeat(MAX_RESPONSE_BYTES),
    });

    expect(() => parseJsonBody(text)).toThrow(
      'Twitch response exceeded the size bound',
    );
  });

  it('accepts larger archive responses', () => {
    const payload = { data: 'a'.repeat(100 * 1024) };

    expect(
      parseJsonBody(JSON.stringify(payload), ARCHIVE_RESPONSE_BYTES),
    ).toEqual(payload);
  });

  it('rejects responses exceeding the archive limit', () => {
    const text = JSON.stringify({
      data: 'a'.repeat(ARCHIVE_RESPONSE_BYTES),
    });

    expect(() =>
      parseJsonBody(text, ARCHIVE_RESPONSE_BYTES),
    ).toThrow('Twitch response exceeded the size bound');
  });

  it('enforces UTF-8 byte limits rather than character counts', () => {
    const text = JSON.stringify({
      data: '界'.repeat(24_000),
    });

    expect(text.length).toBeLessThan(MAX_RESPONSE_BYTES);
    expect(new TextEncoder().encode(text).byteLength).toBeGreaterThan(
      MAX_RESPONSE_BYTES,
    );

    expect(() => parseJsonBody(text)).toThrow(
      'Twitch response exceeded the size bound',
    );
  });
});

describe('Twitch HTTP transport limits', () => {
  it('rejects oversized responses using the default limit', async () => {
    const body = JSON.stringify({
      data: 'a'.repeat(100 * 1024),
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(body)),
    );

    await expect(
      fetchTransport(
        'https://example.invalid',
        createRequest(),
      ),
    ).rejects.toThrow('Twitch response exceeded the size bound');
  });

  it('accepts archive responses within the configured limit', async () => {
    const body = JSON.stringify({
      data: 'a'.repeat(100 * 1024),
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(body)),
    );

    const response = await fetchTransport(
      'https://example.invalid',
      createRequest(ARCHIVE_RESPONSE_BYTES),
    );

    expect(response.status).toBe(200);
    expect(response.text).toBe(body);
  });

  it('rejects archive responses exceeding the configured limit', async () => {
    const body = JSON.stringify({
      data: 'a'.repeat(600 * 1024),
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(body)),
    );

    await expect(
      fetchTransport(
        'https://example.invalid',
        createRequest(ARCHIVE_RESPONSE_BYTES),
      ),
    ).rejects.toThrow('Twitch response exceeded the size bound');
  });

  it('rejects responses exceeding the declared Content-Length limit', async () => {
    const body = JSON.stringify({
      data: 'a'.repeat(100 * 1024),
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(body, {
          headers: {
            'Content-Length': String(new TextEncoder().encode(body).byteLength),
          },
        }),
      ),
    );

    await expect(
      fetchTransport(
        'https://example.invalid',
        createRequest(),
      ),
    ).rejects.toThrow('Twitch response exceeded the size bound');
  });
});
