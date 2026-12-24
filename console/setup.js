import { headingWithTip, helpTip } from './help-tip.js';
import { docsHref } from './docs-links.js';

export async function setupView(main, helpers) {
  const { createSetupWizard } = await import('./setup-wizard.js');
  const editor = await createSetupWizard(helpers);
  main.append(editor.element);
  return editor;
}

/** Paste-ready MCP settings. They name an environment variable and never hold the
 *  token, so the settings can live in a project file. Same shape as `lw mcp config`. */
export function mcpConfigText(origin, tokenEnv = 'LW_TOKEN') {
  const endpoint = `${origin}/api/v1/mcp`;
  return [
    `Claude Code: claude mcp add --transport http lolly-work ${endpoint} --header "Authorization: Bearer $${tokenEnv}"`,
    '',
    'Other clients (.cursor/mcp.json, for example):',
    JSON.stringify({ mcpServers: { 'lolly-work': { url: endpoint, headers: { Authorization: `Bearer \${env:${tokenEnv}}` } } } }, null, 2),
  ].join('\n');
}

export function agentConnectGuideCard({ el, canManageTokens = true, docHref = docsHref, showTokensLink = false }) {
  const origin = el('div').ownerDocument?.location?.origin ?? '';
  const wsEndpoint = `${origin}/api/workspace/mcp`;
  const orgEndpoint = `${origin}/api/v1/mcp`;
  const lane = (title, where, endpoint, note, link) => el('div', { class: 'agent-guide-lane' },
    el('h3', { class: 'detail-h' }, title),
    el('p', { class: 'flush' }, where),
    el('p', { class: 'sub flush' }, 'Endpoint: ', el('code', {}, endpoint)),
    el('p', { class: 'sub flush' }, note),
    link);
  return el('section', { class: 'card stack agent-guide-card' },
    el('h2', {}, 'Choose how the agent connects'),
    el('div', { class: 'agent-guide-grid' },
      lane(
        '1. One document',
        'Open the design in Lolly and choose Share, then Invite an agent.',
        wsEndpoint,
        'Uses an lwa_... invitation scoped to that document only (Can edit or Can read).',
        el('p', { class: 'flush' }, el('a', { href: docHref('document-agents') }, 'Document & project invitations')),
      ),
      lane(
        '2. A team project or your account',
        'Open Projects or Account, then Agents in Lolly.',
        wsEndpoint,
        'Uses an lwa_... invitation bounded by your project role and expiry.',
        null,
      ),
      lane(
        '3. Unattended pipeline or organisation MCP',
        showTokensLink ? 'Issue a scoped service token in Access tokens.' : 'Issue a scoped service token on this page.',
        orgEndpoint,
        canManageTokens
          ? 'Uses an lwt_... service token for /api/v1/mcp and /api/v1/render.'
          : 'Only an instance owner (or a group granted token.manage in Permissions) can mint service tokens.',
        el('p', { class: 'flush' },
          showTokensLink ? el('a', { class: 'btn btn-sm', href: '#/tokens' }, 'Open Access tokens') : null,
          showTokensLink ? ' ' : null,
          el('a', { href: docHref('automation-api') }, 'Automation API guide')),
      )));
}

async function runServiceTokenConnectionTest({ doc, el, token, output }) {
  const fetcher = doc.defaultView?.fetch?.bind(doc.defaultView) ?? globalThis.fetch;
  const headers = { authorization: `Bearer ${token}`, accept: 'application/json' };
  output.replaceChildren(el('p', { class: 'sub flush' }, 'Testing discovery and render permissions…'));
  const readJsonSafe = async (res) => {
    try { return await res.json(); } catch { return null; }
  };
  let meRes, toolsRes;
  try {
    [meRes, toolsRes] = await Promise.all([
      fetcher('/api/v1/discovery/me', { headers }),
      fetcher('/api/v1/discovery/tools?limit=12', { headers }),
    ]);
  } catch (err) {
    output.replaceChildren(el('p', { class: 'form-err flush', role: 'alert' }, `Connection test could not reach the server: ${err.message || 'network error'}.`));
    return;
  }
  const me = await readJsonSafe(meRes);
  if (!meRes.ok || !me) {
    const msg = me?.error?.message || `HTTP ${meRes.status}`;
    output.replaceChildren(el('p', { class: 'form-err flush', role: 'alert' }, `Discovery failed (${meRes.status}): ${msg}`));
    return;
  }
  const toolsBody = toolsRes.ok ? await readJsonSafe(toolsRes) : null;
  const tools = Array.isArray(toolsBody?.tools) ? toolsBody.tools : [];
  const enabledActions = Object.entries(me.can ?? {}).filter(([, ok]) => ok).map(([k]) => k);
  const scopesSummary = Array.isArray(me.token?.scopes) && me.token.scopes.length
    ? me.token.scopes.join(', ')
    : 'all actions permitted by role';
  const formatsSummary = Array.isArray(me.render?.formats) && me.render.formats.length
    ? me.render.formats.map((f) => String(f).toUpperCase()).join(', ')
    : 'none';
  const workerSummary = me.render?.worker
    ? `worker ${me.render.worker}`
    : (me.render?.hookedTools ? 'hooked tools enabled' : 'in-process tools only');

  const lines = [
    el('p', { class: 'flush' }, el('strong', {}, 'Principal: '), String(me.principal ?? 'service-token'), ` · Scopes: ${scopesSummary}`),
    el('p', { class: 'sub flush' }, `Permitted capabilities: ${enabledActions.length ? enabledActions.join(', ') : 'none'}`),
    el('p', { class: 'sub flush' }, `Render formats: ${formatsSummary} (${workerSummary}) · Visible tools: ${tools.length}`),
  ];

  if (!me.can?.['export.server']) {
    lines.push(el('p', { class: 'sub flush' },
      'Sample render skipped: this token cannot render on the server (grant Render files or choose a role with export.server).'));
    output.replaceChildren(...lines);
    return;
  }

  const renderable = tools.filter((t) => t?.can?.render && Array.isArray(t.formats) && t.formats.length > 0);
  const pick = renderable.find((t) => t.renderer !== 'worker' && t.formats.includes('svg'))
    ?? renderable.find((t) => t.formats.includes('svg'))
    ?? renderable[0];

  if (!pick) {
    lines.push(el('p', { class: 'sub flush' }, tools.length
      ? 'Sample render skipped: visible tools require the Chromium render worker or unlocked server export policy.'
      : 'Sample render skipped: no tools are visible to this token (check tool restrictions or tool.use grants).'));
    output.replaceChildren(...lines);
    return;
  }

  const format = pick.formats.includes('svg') ? 'svg' : pick.formats[0];
  try {
    const renderRes = await fetcher('/api/v1/render', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ toolId: pick.id, format }),
    });
    if (renderRes.ok) {
      const bytes = (await renderRes.arrayBuffer()).byteLength;
      const mediaType = renderRes.headers?.get?.('content-type') || format;
      lines.push(el('p', { class: 'flush' },
        el('strong', {}, 'Sample render verified: '),
        `${pick.id} (${String(format).toUpperCase()}) returned ${mediaType}, ${bytes.toLocaleString()} bytes.`));
    } else {
      const failure = await readJsonSafe(renderRes);
      const code = failure?.error?.code ? `${failure.error.code}: ` : '';
      const message = failure?.error?.message || `HTTP ${renderRes.status}`;
      const remedy = failure?.error?.code === 'HOOKED_TOOL_NEEDS_CHROMIUM' || failure?.error?.code === 'WORKER_UNREACHABLE'
        ? ' Start or connect the Chromium render worker, or test an in-process SVG tool.'
        : ' Token authentication succeeded; supply required tool inputs when calling /api/v1/render.';
      lines.push(el('p', { class: 'sub flush' }, `Sample render response (${renderRes.status}): ${code}${message}.${remedy}`));
    }
  } catch (err) {
    lines.push(el('p', { class: 'sub flush' }, `Sample render failed: ${err.message || 'network error'}.`));
  }
  output.replaceChildren(...lines);
}

export async function tokensView(main, { el, field, api, can, refresh, limitsFor }) {
  const doc = main.ownerDocument;
  main.append(headingWithTip(doc, 'h1', 'Access tokens',
    'New secrets display once. Store them in the connector or your secret manager before dismissing them. Revocation takes effect on the next request.'));
  const canManageServiceTokens = Boolean(can('token.manage'));
  for (const kind of ['scim', 'service']) {
    if (!can(kind === 'scim' ? 'scim.manage' : 'token.manage')) continue;
    const path = kind === 'scim' ? '/api/v1/scim/tokens' : '/api/v1/tokens';
    const { tokens, scopeVocabulary, tokenLimitDefaults } = await api(path);
    const label = el('input', { required: '', maxlength: 80 });
    const scopeChoices = kind === 'service' ? scopeVocabulary?.scopes ?? [] : [];
    const roleNames = [...(scopeChoices.length ? ['automation'] : []), 'viewer', 'member', 'author', 'approver', 'brand-manager', 'admin', 'owner'];
    const preferred = scopeChoices.length ? 'automation' : 'member';
    const role = el('select', {}, ...roleNames.map(role => el('option', { value: role, selected: role === preferred ? '' : null }, role)));
    const scopeBoxes = scopeChoices.map(scope => {
      const box = el('input', { type: 'checkbox', value: scope.id, checked: scope.id === 'render' ? '' : null });
      return { box, node: el('label', { class: 'chk' }, box, el('span', {}, scope.label, ' ', el('span', { class: 'muted' }, scope.description))) };
    });
    const toolList = el('input', { placeholder: 'qr-code, event-card', maxlength: 2000 });
    const scopesOfForm = () => scopeBoxes.filter(item => item.box.checked).map(item => item.box.value);
    const toolsOfForm = () => toolList.value.split(',').map(id => id.trim()).filter(Boolean);
    const scopeWords = (id) => scopeChoices.find(scope => scope.id === id)?.label ?? id;
    const error = el('p', { class: 'form-err', role: 'alert' });
    const secretHost = el('div');
    const create = el('button', { type: 'submit', class: 'primary' }, 'Create token');
    let composer;
    const form = el('form', { onsubmit: async event => {
      event.preventDefault(); error.textContent = ''; create.disabled = true;
      try {
        const scopes = scopesOfForm();
        const tools = toolsOfForm();
        const result = await api(path, { method: 'POST', body: kind === 'scim' ? { idp: label.value.trim() }
          : { label: label.value.trim(), role: role.value, ...(scopes.length ? { scopes } : {}), ...(tools.length ? { tools } : {}) } });
        let liveSecret = result.token;
        const secret = el('textarea', { readonly: '', 'aria-label': 'One-time token', rows: 3 });
        secret.value = liveSecret;
        const connect = kind === 'service' ? el('textarea', { readonly: '', 'aria-label': 'MCP settings', rows: 15 }) : null;
        if (connect) connect.value = mcpConfigText(main.ownerDocument.location.origin);
        const testOut = kind === 'service' ? el('div', { class: 'token-test-out stack', role: 'status', 'aria-live': 'polite' }) : null;
        const testBtn = kind === 'service' ? el('button', {
          type: 'button',
          onclick: async () => {
            if (!liveSecret) return;
            testBtn.disabled = true;
            try {
              await runServiceTokenConnectionTest({ doc, el, token: liveSecret, output: testOut });
            } finally {
              if (liveSecret) testBtn.disabled = false;
            }
          },
        }, 'Test this connection') : null;
        const dismissBtn = el('button', {
          type: 'button',
          onclick: () => {
            liveSecret = '';
            secret.value = '';
            secretHost.replaceChildren();
            void refresh();
          },
        }, 'I have stored the token');
        if (composer) composer.open = true;
        secretHost.replaceChildren(el('p', {}, 'Store this token now. It cannot be recovered later.'), secret,
          ...(connect ? [el('p', {}, 'To connect an agent, put the token in LW_TOKEN and use these settings. They do not hold the token.'), connect] : []),
          el('div', { class: 'lc-actions token-secret-actions' }, ...(testBtn ? [testBtn] : []), dismissBtn),
          ...(testOut ? [testOut] : []));
        secret.focus(); secret.select();
      } catch (failure) { error.textContent = failure.message; create.disabled = false; }
    } }, el('div', { class: 'formrow' }, field(kind === 'scim' ? 'Identity provider id' : 'Automation label', label),
      kind === 'service' ? field('Role', role) : null),
      scopeBoxes.length ? el('fieldset', { class: 'policy-fields stack token-scopes' },
        el('legend', { class: 'heading-with-tip' }, 'What this token may do ',
          helpTip(doc, 'With no box ticked, a token gets all that its role can reach. The automation role needs at least one.', 'What this token may do')),
        el('div', { class: 'chk-list' }, ...scopeBoxes.map(item => item.node))) : null,
      scopeBoxes.length ? field('Only these tools (optional)', toolList, 'Comma-separated tool slugs this token is restricted to.') : null,
      el('p', {}, create), error, secretHost);
    composer = el('details', { class: 'compose-section', open: tokens.length ? null : 'true' },
      el('summary', {}, el('span', { class: 'section-h' }, kind === 'scim' ? 'Issue SCIM token' : 'Issue service token')),
      form);
    main.append(el('section', { class: 'card stack' },
      kind === 'scim'
        ? headingWithTip(doc, 'h2', 'SCIM provisioning', 'Use primary or a configured OIDC provider id. Tokens expire after 90 days.')
        : headingWithTip(doc, 'h2', 'Service automation', 'Scoped bearer tokens for CI pipelines, integrations and MCP clients.'),
      kind === 'scim' ? el('p', { class: 'flush' }, 'Provisioning endpoint: ', el('code', {}, `${location.origin}/scim/v2`)) : null,
      ...tokens.map(token => {
        const status = el('span', { role: 'status' });
        const revoke = el('button', { type: 'button', onclick: async () => {
          revoke.disabled = true;
          try { await api(`${path}/${encodeURIComponent(token.id)}`, { method: 'DELETE' }); status.textContent = 'Revoked'; }
          catch (failure) { status.textContent = failure.message; revoke.disabled = false; }
        } }, 'Revoke');
        const line = el('p', {}, el('strong', {}, token.idp ?? token.label), ' ',
          token.role ? `${token.role}. ` : '',
          kind === 'service' ? (token.scopes ? `Can: ${token.scopes.map(scopeWords).join(', ')}. ` : 'All that its role can reach. ') : '',
          token.tools ? `Only these tools: ${token.tools.join(', ')}. ` : '',
          `Created ${new Date(token.createdAt).toLocaleString()}. `,
          token.expiresAt ? `Expires ${new Date(token.expiresAt).toLocaleString()}. ` : '',
          token.lastUsedAt ? `Last used ${new Date(token.lastUsedAt).toLocaleString()}. ` : 'Not used yet. ',
          token.revokedAt ? 'Revoked' : revoke, ' ', status);
        return kind === 'service' && limitsFor && !token.revokedAt ? el('div', { class: 'stack' }, line, limitsFor(token, tokenLimitDefaults)) : line;
      }),
      composer));
  }
  main.append(agentConnectGuideCard({ el, canManageTokens: canManageServiceTokens }));
}
