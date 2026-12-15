/**
 * Gateway single sign-on: only a remote https gateway that vouches for the
 * browser triggers the placeholder-key login.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import {
  checkGatewaySso,
  detectGatewaySso,
  gatewaySsoUrl,
  RELOAD_GUARD_MS,
  reloadThroughAccess,
} from '@/utils/gatewaySso';

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const respond = (status: number, body: unknown) => {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
};

describe('gatewaySsoUrl', () => {
  test('is only offered for remote https origins', () => {
    expect(gatewaySsoUrl('https://ai.example.com/')).toBe(
      'https://ai.example.com/_bridge/auth/whoami'
    );
    expect(gatewaySsoUrl('http://127.0.0.1:8317')).toBeNull();
    expect(gatewaySsoUrl('https://localhost:8317')).toBeNull();
    expect(gatewaySsoUrl('http://ai.example.com')).toBeNull();
  });
});

describe('detectGatewaySso', () => {
  test('returns the email the gateway vouches for', async () => {
    respond(200, { gateway: true, email: 'ada@example.com' });
    expect(await detectGatewaySso('https://ai.example.com')).toBe('ada@example.com');
  });

  test('ignores unsigned, non-gateway and failing responses', async () => {
    respond(401, { error: 'sign in' });
    expect(await detectGatewaySso('https://ai.example.com')).toBeNull();
    respond(200, { gateway: false, email: 'ada@example.com' });
    expect(await detectGatewaySso('https://ai.example.com')).toBeNull();
    respond(200, { gateway: true });
    expect(await detectGatewaySso('https://ai.example.com')).toBeNull();
    globalThis.fetch = (async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;
    expect(await detectGatewaySso('https://ai.example.com')).toBeNull();
  });

  test('never calls out for a local desktop proxy', async () => {
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      return new Response('{}');
    }) as unknown as typeof fetch;
    expect(await detectGatewaySso('http://127.0.0.1:8317')).toBeNull();
    expect(called).toBe(false);
  });
});

describe('checkGatewaySso', () => {
  test('treats the Access login redirect as an expired sign-in', async () => {
    let init: RequestInit | undefined;
    globalThis.fetch = (async (_url: string, options?: RequestInit) => {
      init = options;
      return new Response(null, {
        status: 302,
        headers: { location: 'https://team.cloudflareaccess.com/cdn-cgi/access/login/x' },
      });
    }) as unknown as typeof fetch;
    expect(await checkGatewaySso('https://ai.example.com')).toEqual({ kind: 'signed-out' });
    expect(init?.redirect).toBe('manual');
    globalThis.fetch = (async () =>
      ({ type: 'opaqueredirect', status: 0, ok: false }) as Response) as unknown as typeof fetch;
    expect(await checkGatewaySso('https://ai.example.com')).toEqual({ kind: 'signed-out' });
  });

  test('a gate rejection or network failure is not a reason to reload', async () => {
    respond(401, { error: 'sign in' });
    expect(await checkGatewaySso('https://ai.example.com')).toEqual({ kind: 'none' });
    globalThis.fetch = (async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;
    expect(await checkGatewaySso('https://ai.example.com')).toEqual({ kind: 'none' });
    expect(await checkGatewaySso('http://127.0.0.1:8317')).toEqual({ kind: 'none' });
  });

  test('reports the signed-in email', async () => {
    respond(200, { gateway: true, email: 'ada@example.com' });
    expect(await checkGatewaySso('https://ai.example.com')).toEqual({
      kind: 'signed-in',
      email: 'ada@example.com',
    });
  });
});

describe('reloadThroughAccess', () => {
  const memoryStorage = () => {
    const data = new Map<string, string>();
    return {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
    };
  };

  test('reloads once per guard window so a broken gate cannot loop', () => {
    const storage = memoryStorage();
    let reloads = 0;
    let now = 1_000_000;
    const deps = { storage, now: () => now, reload: () => void reloads++ };
    expect(reloadThroughAccess(deps)).toBe(true);
    now += RELOAD_GUARD_MS - 1;
    expect(reloadThroughAccess(deps)).toBe(false);
    now += 2;
    expect(reloadThroughAccess(deps)).toBe(true);
    expect(reloads).toBe(2);
  });

  test('never reloads without storage for the guard', () => {
    let reloads = 0;
    expect(reloadThroughAccess({ storage: null, reload: () => void reloads++ })).toBe(false);
    const broken = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => undefined,
    };
    expect(reloadThroughAccess({ storage: broken, reload: () => void reloads++ })).toBe(false);
    expect(reloads).toBe(0);
  });
});
