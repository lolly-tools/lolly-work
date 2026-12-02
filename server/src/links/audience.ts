// SPDX-License-Identifier: MPL-2.0
/** The recipient policy covered by a share link and an asset review. */
export type ShareAudience = { mode: 'public' } | { mode: 'password' } | { mode: 'restricted'; users: string[]; groups: string[] };

export function parseShareAudience(value: unknown): ShareAudience {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Choose a sharing audience.');
  const v = value as Record<string, unknown>;
  if (v.mode !== 'public' && v.mode !== 'password' && v.mode !== 'restricted') throw new Error('Audience must be public, password or restricted.');
  if (Object.keys(v).some(k => !['mode', 'users', 'groups'].includes(k))) throw new Error('Unknown sharing audience field.');
  if (v.mode !== 'restricted') {
    if (v.users !== undefined || v.groups !== undefined) throw new Error('Users and groups need a restricted audience.');
    return { mode: v.mode };
  }
  const list = (raw: unknown): string[] => {
    if (raw === undefined) return [];
    if (!Array.isArray(raw) || raw.length > 100 || raw.some(x => typeof x !== 'string' || !x.trim() || x.length > 200 || /[\x00-\x1f\x7f*]/.test(x))) throw new Error('Choose up to 100 named users or groups.');
    return [...new Set((raw as string[]).map(x => x.trim()))].sort();
  };
  const users = list(v.users), groups = list(v.groups);
  if (!users.length && !groups.length) throw new Error('Choose at least one user or group.');
  return { mode: 'restricted', users, groups };
}

export function audienceAdmits(audience: ShareAudience | undefined, user: { id: string; groups: string[]; disabledAt?: string } | null): boolean {
  return audience?.mode !== 'restricted' || !!user && !user.disabledAt && (audience.users.includes(user.id) || audience.groups.some(g => user.groups.includes(g)));
}

/** A link can narrow a reviewed audience, but cannot remove its password gate. */
export function audienceWithin(approved: ShareAudience, requested: ShareAudience, password: boolean): boolean {
  if (approved.mode === 'public') return requested.mode !== 'password' || password;
  if (approved.mode === 'password') return password;
  return requested.mode === 'restricted' && requested.users.every(id => approved.users.includes(id)) && requested.groups.every(g => approved.groups.includes(g));
}
