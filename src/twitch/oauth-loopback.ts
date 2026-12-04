import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { Clock } from '../core/clock.js';

/** The exact registered redirect and its independent, numeric listener bind. */
export const TWITCH_REDIRECT = 'http://localhost:43821/oauth/callback';
const callback = new URL(TWITCH_REDIRECT);
const timeoutMs = 5 * 60_000;

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

/** Single-use OAuth attempt. Only the digest of the returned state is retained. */
export function createOAuthAttempt(clock: Clock, clientId: string) {
  const expiresAt = clock.now() + timeoutMs;
  const state = randomBytes(32).toString('base64url');
  const stateHash = sha256(state);
  const verifier = randomBytes(32).toString('base64url');
  let consumed = false;
  const authorizeUrl = new URL('https://id.twitch.tv/oauth2/authorize');
  authorizeUrl.search = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: TWITCH_REDIRECT,
    scope: '',
    state,
    code_challenge_method: 'S256',
    code_challenge: sha256(verifier).toString('base64url'),
  }).toString();
  return {
    authorizeUrl: authorizeUrl.href,
    /** Validate and consume before handing a code to any provider boundary. */
    consume(target: string, host: string | undefined, method: string | undefined) {
      if (consumed) throw new Error('Twitch OAuth attempt is closed');
      consumed = true;
      const url = new URL(target, TWITCH_REDIRECT);
      const returnedState = url.searchParams.get('state');
      const code = url.searchParams.get('code');
      if (
        clock.now() >= expiresAt ||
        method !== 'GET' ||
        host !== callback.host ||
        !target.startsWith('/') ||
        url.origin !== callback.origin ||
        url.pathname !== callback.pathname ||
        returnedState === null ||
        url.searchParams.getAll('state').length !== 1 ||
        !timingSafeEqual(sha256(returnedState), stateHash) ||
        !code ||
        url.searchParams.getAll('code').length !== 1 ||
        url.searchParams.has('error')
      ) {
        throw new Error('Twitch OAuth callback rejected');
      }
      return { code, verifier, redirectUri: TWITCH_REDIRECT };
    },
  };
}

/** Owner-run, one-shot listener. No normal bot entry point opens it. */
export function listenForOAuth(clock: Clock, clientId: string, present: (url: string) => void) {
  const attempt = createOAuthAttempt(clock, clientId);
  return new Promise<ReturnType<typeof attempt.consume>>((resolve, reject) => {
    let finished = false;
    let received = false;
    const timer = setTimeout(() => finish(), timeoutMs);
    const server = createServer((req, res) => {
      if (received) {
        res.destroy();
        return;
      }
      received = true;
      let result: ReturnType<typeof attempt.consume> | undefined;
      try {
        result = attempt.consume(req.url ?? '', req.headers.host, req.method);
      } catch {}
      res.setHeader('Connection', 'close');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.statusCode = result === undefined ? 400 : 200;
      res.end(
        result === undefined
          ? 'Callback rejected.'
          : 'Callback received. Return to the setup terminal.',
        () => finish(result),
      );
      // Stop accepting immediately, even if the browser does not read its response.
      server.close();
    });
    function finish(result?: ReturnType<typeof attempt.consume>) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      server.close();
      server.closeAllConnections();
      if (result === undefined) reject(new Error('Twitch OAuth setup did not complete'));
      else resolve(result);
    }
    server.once('error', () => finish());
    server.listen(Number(callback.port), '127.0.0.1', () => {
      try {
        present(attempt.authorizeUrl);
      } catch {
        finish();
      }
    });
  });
}
