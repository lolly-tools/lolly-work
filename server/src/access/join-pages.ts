// SPDX-License-Identifier: MPL-2.0
/**
 * The page an open invite link opens, in each of its states, in the style of
 * access/pages.ts: no script, one h1, 44px buttons, English. The link is
 * meant for a group chat, so the page names the workspace, the tool a link
 * was shared from and the person who made the link, and nothing else: no
 * groups, no count of who joined, no list of allowed domains.
 *
 * The sign-in buttons are also part of a guest link's landing when the person
 * who shared a tool lets visitors create an account (links/guest-page.ts).
 */
import { actionLink, esc, postForm, serverPage } from '../iam/activate-page.ts';
import { relativeTime, utcDay, type SignInChoice } from './pages.ts';

export interface JoinView {
  workspace: string;
  /** The person who made the link, by name only; null names nobody. */
  inviter: string | null;
  /** The tool the link leads to; null for a link to the workspace. */
  tool: string | null;
  expiresAt: string;
  now: number;
}

const title = (v: { workspace: string }): { title: string } => ({ title: `Invitation to ${v.workspace}` });
const asker = (v: { workspace: string; inviter: string | null }): string => v.inviter ?? `an admin of ${v.workspace}`;
const orList = (names: readonly string[]): string =>
  (names.length < 2 ? names[0] ?? '' : `${names.slice(0, -1).join(', ')} or ${names.at(-1)}`);

/** Why a person who came through the link did not get in. */
export type JoinRefusal = 'gone' | 'ended' | 'full' | 'domain' | 'has-account' | 'access-ended' | 'ask';

/** One button for each sign-in that proves an address, the first one primary. */
export const joinButtons = (choices: readonly SignInChoice[], action: string, fields: Record<string, string>): string =>
  choices.map((c, i) => postForm({
    action, fields: { ...fields, idp: c.idp }, label: c.label,
    ...(c.provider ? { provider: c.provider } : {}), ...(i === 0 ? { primary: true } : {}),
  })).join('');

/** Who to ask when none of those sign-ins suits the person. */
export const joinOtherWay = (v: { workspace: string; inviter: string | null }, choices: readonly SignInChoice[], password: boolean): string =>
  `<p class="muted">Cannot use ${esc(orList(choices.map((c) => c.provider ?? c.label)))}? Ask ${esc(asker(v))} to invite your email address${password ? ' so that you can set a password' : ''}.</p>`;

/** For a page open inside another app's browser, where Google sign-in can fail. */
export const inAppCard = (url: string | undefined): string => (url
  ? `<div class="card"><p>This page is open inside another app, where Google sign-in can fail. Open the link in Safari or Chrome.</p>
<label class="field" for="invite-url">Link to open</label>
<input class="field" id="invite-url" type="text" value="${esc(url)}" readonly></div>` : '');

/** The link works and nobody is signed in. `workAccount`: the workspace takes
 *  addresses at some domains only, so a personal account would be refused. */
export function joinPageHtml(v: JoinView, o: {
  token: string; csrf: string; choices: SignInChoice[]; signInHref: string;
  /** Email and password sign-in is on, which this link cannot start. */
  password: boolean; workAccount: boolean; inAppUrl?: string; expired?: boolean;
}): string {
  const target = v.tool ?? v.workspace;
  return serverPage(v.workspace, `
${o.expired ? '<p class="err" role="alert">This page expired. Choose how to join again.</p>' : ''}
<div class="card"><p>${v.tool
    ? `Create an account to open ${esc(v.tool)}.`
    : 'Create an account to start.'}${o.workAccount ? ' Use your work account.' : ''}</p>
${joinButtons(o.choices, '/api/auth/join', { token: o.token, csrf: o.csrf })}
${joinOtherWay(v, o.choices, o.password)}
<p class="muted">Ends ${esc(relativeTime(v.expiresAt, v.now))} (${esc(utcDay(v.expiresAt, v.now))}, UTC).</p></div>
${inAppCard(o.inAppUrl)}
<p class="muted">Already have an account? <a href="${esc(o.signInHref)}">Sign in</a>.</p>`,
  v.inviter ? `${v.inviter} invited you to ${target}` : `You are invited to ${target}`, title(v));
}

/** Someone who is already a member opened the link. Nothing changes. */
export function joinAlreadyInHtml(workspace: string, o: { signedInAs: string; openHref: string }): string {
  return serverPage(workspace, `<div class="card"><p>You are signed in as <span class="tag addr">${esc(o.signedInAs)}</span>.</p>${actionLink(o.openHref, `Open ${workspace}`)}</div>`,
    `You are already in ${workspace}`, title({ workspace }));
}

/** The step before a tool whose address is too long for a redirect header. */
export function joinOpenHtml(workspace: string, o: { tool: string; href: string }): string {
  return serverPage(workspace, `<div class="card"><p>The tool opens with the settings that were shared with you.</p>
<meta http-equiv="refresh" content="0;url=${esc(o.href)}">${actionLink(o.href, `Open ${o.tool}`)}</div>`, `Opening ${o.tool}`, title({ workspace }));
}

/** The words for a person the link did not let in: before a sign-in on the
 *  link's own page, or after one on the refusal page (iam/activate-page.ts). */
export function joinRefusalWords(v: { workspace: string; inviter: string | null; expiresAt?: string; now: number }, reason: JoinRefusal, email = ''): { heading: string; why: string } {
  const who = asker(v);
  const at = email.slice(email.lastIndexOf('@') + 1).trim().toLowerCase();
  switch (reason) {
    case 'ended': return {
      heading: 'This invite link has ended',
      why: `The link to ${v.workspace} ended${v.expiresAt ? ` on ${utcDay(v.expiresAt, v.now)} (UTC)` : ''}. Ask ${who} for a new one.`,
    };
    case 'full': return {
      heading: 'This invite link is full',
      why: `Every place on this link to ${v.workspace} is taken. Ask ${who} to make room.`,
    };
    case 'domain': return {
      heading: 'This address cannot join',
      why: `${v.workspace} does not take new people with an address at ${at}. Try again with your work account, or ask ${who}.`,
    };
    case 'has-account': return {
      heading: 'You already have an account',
      why: `One of the addresses on this sign-in already has an account on ${v.workspace}. Sign in the way you did before.`,
    };
    case 'access-ended': return {
      heading: 'This account has no access now',
      why: `This account was on ${v.workspace} before, so an invite link does not let it back in. Ask an admin to invite you again.`,
    };
    case 'ask': return {
      heading: 'This link cannot add you',
      why: `Ask ${who} to invite your email address to ${v.workspace}.`,
    };
    default: return {
      heading: 'This invite link no longer works',
      why: `Ask ${who} for a new one.`,
    };
  }
}

/** The link's page when it lets nobody in now. */
export function joinClosedHtml(workspace: string, words: { heading: string; why: string }, signInHref: string): string {
  return serverPage(workspace, `<div class="card"><p>${esc(words.why)}</p></div>
<p class="muted">Already have an account? <a href="${esc(signInHref)}">Sign in</a>.</p>`, words.heading, title({ workspace }));
}
