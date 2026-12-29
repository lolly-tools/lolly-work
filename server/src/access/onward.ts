// SPDX-License-Identifier: MPL-2.0
/**
 * The step from a form on one of our pages to a sign-in somewhere else.
 *
 * The invite pages send `form-action 'self'`, and a browser holds a form to
 * that through every redirect that answers it. A redirect to Google or GitHub
 * would be refused without a word to the person, and naming those hosts would
 * not be enough, because a company's sign-in often redirects again. So a form
 * is answered with a page of ours that goes on by itself.
 */
import type { ServerResponse } from 'node:http';
import { actionLink, esc, serverPage } from '../iam/activate-page.ts';
import { INVITE_PAGE_HEADERS } from './invite-routes.ts';

export function sendOnward(res: ServerResponse, o: { workspace: string; provider: string; href: string; cookie: string }): void {
  res.writeHead(200, { ...INVITE_PAGE_HEADERS, 'set-cookie': o.cookie });
  res.end(serverPage(o.workspace, `<meta http-equiv="refresh" content="0;url=${esc(o.href)}">
<div class="card"><p>You come back here after you sign in.</p>${actionLink(o.href, `Continue to ${o.provider}`)}</div>`, `Opening ${o.provider}`));
}
