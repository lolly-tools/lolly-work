// SPDX-License-Identifier: MPL-2.0
/**
 * `lw invite link`: one address many people create an account through.
 *
 *   create  make a link; it lasts 7 days unless --days says otherwise
 *   ls      the links that still let people in, or every link with --all
 *   set     change the most people, the end or the name; the address stays the same
 *   off     turn a link off; people who joined keep their accounts
 */
export interface InviteLinksCli {
  values: { name?: string; max?: string; days?: string; group?: string[]; all?: boolean; json?: boolean };
  call(path: string, opts?: { method?: string; body?: unknown }): Promise<unknown>;
  /** Prints the answer when --json was given. */
  out(answer: unknown): void;
  fail(message: string): never;
  log(line: string): void;
}
interface InviteLink {
  id: string; name: string | null; url: string | null; status: string; joined: number; maxPeople: number | null;
  expiresAt: string; groups: string[]; opens: { name: string } | null;
}

export const INVITE_LINK_USAGE = 'usage: lw invite link create [--name "…"] [--max n] [--days n] [--group g]... | ls [--all] | set <id> [--max n|none] [--days n] [--name "…"] | off <id>';

const show = (l: InviteLink): string => `${l.id}  ${l.status}  ${l.joined}${l.maxPeople ? ` of ${l.maxPeople}` : ''} joined  ends ${l.expiresAt}`
  + `${l.name ? `  "${l.name}"` : ''}${l.opens ? `  opens ${l.opens.name}` : ''}${l.groups.length ? `  groups ${l.groups.join(',')}` : ''}${l.url ? `\n  ${l.url}` : ''}`;

export async function runInviteLinks(args: readonly string[], { values, call, out, fail, log }: InviteLinksCli): Promise<void> {
  const say = (line: string): void => { if (!values.json) log(line); };
  const whole = (flag: string, raw: string): number => (/^[1-9]\d*$/.test(raw) ? Number(raw) : fail(`--${flag} takes a whole number`));
  const step = args[0] ?? 'ls';
  const body = {
    ...(values.name !== undefined ? { name: values.name } : {}),
    ...(values.max !== undefined ? { maxPeople: values.max === 'none' ? null : whole('max', values.max) } : {}),
    ...(values.days !== undefined ? { expiresAt: new Date(Date.now() + whole('days', values.days) * 86_400_000).toISOString() } : {}),
  };
  if (step === 'create' || step === 'add') {
    const groups = (values.group ?? []).flatMap((g) => g.split(',')).map((g) => g.trim()).filter(Boolean);
    const made = await call('/api/v1/invite-links', { method: 'POST', body: { ...body, ...(groups.length ? { groups } : {}) } }) as { link: InviteLink };
    out(made);
    return say(show(made.link));
  }
  if (step === 'ls' || step === 'list') {
    const all = await call('/api/v1/invite-links') as { links: InviteLink[] };
    const links = values.all ? all.links : all.links.filter((l) => l.status !== 'off' && l.status !== 'ended');
    out({ ...all, links });
    return say(links.length ? links.map(show).join('\n') : 'no open invite links');
  }
  const id = args[1] ?? fail(INVITE_LINK_USAGE);
  const path = `/api/v1/invite-links/${encodeURIComponent(id)}`;
  if (step === 'set') {
    if (!Object.keys(body).length) fail(INVITE_LINK_USAGE);
    const changed = await call(path, { method: 'PATCH', body }) as { link: InviteLink };
    out(changed);
    return say(show(changed.link));
  }
  if (step === 'off' || step === 'rm') {
    await call(path, { method: 'DELETE' });
    out({ id, status: 'off' });
    return say(`turned off ${id}; people who joined keep their accounts`);
  }
  fail(INVITE_LINK_USAGE);
}
