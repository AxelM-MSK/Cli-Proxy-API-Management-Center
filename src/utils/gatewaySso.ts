/**
 * Single sign-on through a gateway's access gate.
 *
 * When the console is served by a gateway behind Cloudflare Access, the gate
 * verifies the Microsoft sign-in and injects the real management key into
 * management requests itself. The console then logs in with this placeholder,
 * which never grants anything on its own: without a verified sign-in the gate
 * rejects the request before the backend sees it.
 */

export const GATEWAY_SSO_KEY = 'gateway-sso';

const WHOAMI_PATH = '/_bridge/auth/whoami';

/** Only a remote https origin can be an access-gated gateway. */
export function gatewaySsoUrl(apiBase: string): string | null {
  const base = apiBase.trim().replace(/\/+$/, '');
  if (!/^https:\/\//i.test(base)) return null;
  if (/^https:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(base)) return null;
  return `${base}${WHOAMI_PATH}`;
}

export type GatewaySsoState =
  { kind: 'signed-in'; email: string } | { kind: 'signed-out' } | { kind: 'none' };

/**
 * Asks the gateway who is signed in. Redirects are not followed: Cloudflare Access answers an
 * expired or missing sign-in with a redirect to its login page, which a fetch can never follow
 * across origins. That redirect is the signal to reload through Access.
 */
export async function checkGatewaySso(apiBase: string): Promise<GatewaySsoState> {
  const url = gatewaySsoUrl(apiBase);
  if (!url) return { kind: 'none' };
  try {
    const res = await fetch(url, {
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'manual',
    });
    if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
      return { kind: 'signed-out' };
    }
    if (!res.ok) return { kind: 'none' };
    const body = (await res.json()) as { gateway?: unknown; email?: unknown };
    return body.gateway === true && typeof body.email === 'string' && body.email
      ? { kind: 'signed-in', email: body.email }
      : { kind: 'none' };
  } catch {
    return { kind: 'none' };
  }
}

/** The signed-in email when the gateway vouches for this browser, else null. */
export async function detectGatewaySso(apiBase: string): Promise<string | null> {
  const state = await checkGatewaySso(apiBase);
  return state.kind === 'signed-in' ? state.email : null;
}

const RELOAD_KEY = 'gateway-sso-reload-at';
/** At most one automatic reload per window, so a broken gate shows the form instead of looping. */
export const RELOAD_GUARD_MS = 60_000;

type ReloadDeps = {
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  now?: () => number;
  reload?: () => void;
};

/**
 * Reloads the page so the browser goes back through Cloudflare Access (Microsoft sign-in, often
 * silent). Returns false when a reload already happened within the guard window.
 */
export function reloadThroughAccess(deps: ReloadDeps = {}): boolean {
  const now = (deps.now ?? Date.now)();
  let storage = deps.storage;
  if (storage === undefined) {
    try {
      storage = typeof sessionStorage === 'undefined' ? null : sessionStorage;
    } catch {
      storage = null;
    }
  }
  // Without storage the guard cannot hold, so do not risk a reload loop.
  if (!storage) return false;
  try {
    const last = Number(storage.getItem(RELOAD_KEY) ?? 0);
    if (last && now - last >= 0 && now - last < RELOAD_GUARD_MS) return false;
    storage.setItem(RELOAD_KEY, String(now));
  } catch {
    return false;
  }
  (deps.reload ?? (() => window.location.reload()))();
  return true;
}

let pendingExpiryCheck: Promise<boolean> | null = null;

/**
 * After a management request fails without a response (the shape an Access redirect takes in the
 * browser), reloads through Access when the gateway sign-in has expired. Concurrent failures share
 * one check.
 */
export function reloadIfAccessExpired(apiBase: string): Promise<boolean> {
  if (!pendingExpiryCheck) {
    pendingExpiryCheck = checkGatewaySso(apiBase)
      .then((state) => state.kind === 'signed-out' && reloadThroughAccess())
      .finally(() => {
        pendingExpiryCheck = null;
      });
  }
  return pendingExpiryCheck;
}
