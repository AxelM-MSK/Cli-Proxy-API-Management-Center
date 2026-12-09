// Independent app membership restrictions. Model-routing shadow/off mode does not disable them.
// Actual object IDs belong only in protected deployment config: appSubjects: { app: [objectId] }.
const OBJECT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function loadAppSubjects(raw, appAccounts) {
  const restrictions = new Map();
  if (raw !== undefined) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('appSubjects must map existing app names to non-empty object-ID lists');
    }
    for (const [name, ids] of Object.entries(raw)) {
      if (!Object.hasOwn(appAccounts.apps, name) || !Array.isArray(ids) || !ids.length ||
        ids.some((id) => typeof id !== 'string' || !OBJECT_ID.test(id))) {
        throw new Error('appSubjects must map existing app names to non-empty object-ID lists');
      }
      restrictions.set(name, new Set(ids.map((id) => id.toLowerCase())));
    }
  }
  return { apps: appAccounts.apps, restrictions };
}

/**
 * Call only after verifying the token's signature and tenant, before creating a gateway key.
 * Identity comes from that verified token, never an email or identity request header.
 * Select exactly as existing app routing does: explicit app, or a single held app role.
 * Ambiguous/no-app requests cannot select a dedicated app upstream; retain their prior behavior.
 * Non-Entra/API-key callers stay outside this function on their existing authentication path.
 */
export function appSubjectAccess(cfg, { roles, headerValue, objectId }) {
  const asked = typeof headerValue === 'string' ? headerValue.trim().toLowerCase() : '';
  const held = Object.values(cfg.apps).filter((app) => Array.isArray(roles) && roles.includes(app.role));
  const selected = asked ? cfg.apps[asked] : held.length === 1 ? held[0] : undefined;
  const allowed = selected ? cfg.restrictions.get(selected.name) : undefined;
  if (allowed === undefined) return true;
  return Array.isArray(roles) && roles.includes(selected.role) &&
    typeof objectId === 'string' && OBJECT_ID.test(objectId) && allowed.has(objectId.toLowerCase());
}
