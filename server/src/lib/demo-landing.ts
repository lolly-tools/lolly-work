// SPDX-License-Identifier: MPL-2.0
/**
 * The public demo landing page, served at `/` when a deployment has NO web shell
 * mounted (`instance.shellDir` unset) and the passwordless dev provider is on
 * (`dev.enabled`). That combination is the hosted testing sandbox (`lolly.work`).
 *
 * Visitors arrive to understand Lolly Work in seconds and try a live role in one
 * click: an illustrated hero and role picker, a 3-pillar overview of
 * what Lolly Work adds to Lolly, and a live-version self-hosting strip linking
 * straight to the canonical `/info/` deployment guides.
 *
 * Styles and theme module are served same-origin from `/admin/`, with zero inline
 * scripts and strict CSP compatibility. Only personas configured in `dev.users`
 * are rendered, matching `/api/auth/dev`.
 */
import type { InstanceConfig } from '../config/instance.ts';
import { docsBaseFor, docsHrefFor } from './docs-links.ts';

// The apex redirects to this origin. Keep public URLs fixed even when the
// sandbox is configured with the older apex spelling.
const DEMO = 'https://www.lolly.work';
const REPO_URL = 'https://github.com/lolly-tools/lolly-work';
const SUSE_URL = 'https://www.suse.com';
const LOLLY_URL = 'https://lolly.tools';

// The "Founded by SUSE" mark, identical to the one on lolly.tools/info. Inlined
// to keep this page self-contained and CSP-clean without external fetches.
const FOUNDED_BY_SUSE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" xml:space="preserve" viewBox="0 0 142.907 20.451" role="img" aria-label="Founded by SUSE"><path fill="#0c322c" d="M10.226 0H132.68c5.665 0 10.226 4.56 10.226 10.226 0 5.665-4.56 10.225-10.226 10.225H10.226A10.203 10.203 0 0 1 0 10.226C0 4.56 4.56 0 10.226 0"/><path fill="#fff" d="M7.94 7.014v7.174h.8v-3.635h3.999v-.74h-4V7.196a.74.74 0 0 1 .752-.751h3.502v-.74H9.249c-.764 0-1.309.558-1.309 1.31m8.7 7.295c1.636 0 2.824-1.236 2.824-2.993v-.133c0-1.697-1.188-2.909-2.824-2.909s-2.835 1.212-2.835 2.933v.109c0 1.757 1.2 2.993 2.835 2.993m0-.69c-1.211 0-2.072-.946-2.072-2.303v-.11c0-1.308.86-2.24 2.072-2.24s2.048.908 2.048 2.217v.133c0 1.357-.836 2.302-2.048 2.302m6.495.69c.643 0 1.479-.267 1.951-1.078v.957h.703V8.396h-.751v3.296c0 1.272-.824 1.902-1.77 1.902-.92 0-1.61-.448-1.61-1.818v-3.38h-.764v3.502c0 1.708.945 2.411 2.241 2.411m4.569-.121h.775v-3.272c0-1.272.812-1.927 1.782-1.927.933 0 1.623.558 1.623 1.915v3.284h.776v-3.381c0-1.709-.921-2.533-2.218-2.533-.654 0-1.539.291-1.999 1.152v-1.03h-.74zm9.1.121c.957 0 1.757-.497 2.206-1.309v1.188h.702V5.342h-.775v4.156a2.41 2.41 0 0 0-2.133-1.224c-1.563 0-2.714 1.212-2.714 2.933v.109c0 1.781 1.115 2.993 2.714 2.993m.097-.69c-1.187 0-2.036-.922-2.036-2.303v-.11c0-1.332.849-2.24 2.036-2.24 1.2 0 2.084.944 2.084 2.326 0 1.393-.884 2.326-2.084 2.326m7.21.69c.812 0 1.551-.279 1.963-.69l-.436-.498c-.376.328-.885.473-1.503.473-1.26 0-2.084-.885-2.145-2.096h4.326c.219-1.951-.787-3.224-2.41-3.224-1.6 0-2.679 1.236-2.679 2.92v.122c0 1.77 1.175 2.993 2.884 2.993m-2.108-3.454c.12-1.15.824-1.902 1.902-1.902 1.006 0 1.709.715 1.684 1.902zm8.106 3.454c.958 0 1.757-.497 2.206-1.309v1.188h.702V5.342h-.775v4.156a2.41 2.41 0 0 0-2.133-1.224c-1.563 0-2.714 1.212-2.714 2.933v.109c0 1.781 1.115 2.993 2.714 2.993m.097-.69c-1.187 0-2.036-.922-2.036-2.303v-.11c0-1.332.849-2.24 2.036-2.24 1.2 0 2.084.944 2.084 2.326 0 1.393-.884 2.326-2.084 2.326m10.53.69c1.588 0 2.715-1.212 2.715-2.993v-.11c0-1.72-1.14-2.932-2.715-2.932a2.41 2.41 0 0 0-2.132 1.224V5.342h-.776v8.846h.715V13a2.46 2.46 0 0 0 2.193 1.309m-.097-.69c-1.2 0-2.084-.934-2.084-2.327 0-1.382.885-2.327 2.084-2.327 1.188 0 2.036.909 2.036 2.242v.109c0 1.381-.848 2.302-2.036 2.302m3.515 2.992h1.066c.945 0 1.32-.69 1.587-1.345l2.824-6.87h-.848l-1.89 4.895-1.976-4.895h-.848l2.411 5.84-.46 1.006c-.158.376-.364.703-.764.703h-1.102z" aria-label="Founded by" font-family="SUSE" font-size="12.118" font-weight="300" letter-spacing="0" style="line-height:.8"/><path fill="#fff" d="M131.387 14.015c-.954 0-1.73-.776-1.73-1.73V7.157c0-.954.776-1.73 1.73-1.73h3.936a.56.56 0 0 1 0 1.117h-3.936a.613.613 0 0 0-.612.613v2.018h3.86a.53.53 0 0 1 0 1.06h-3.86v2.05c0 .337.274.612.612.612h3.936a.56.56 0 0 1 0 1.118zm-17.65.112c-1.136 0-2.01-.288-2.6-.856-.589-.568-.887-1.421-.887-2.538v-4.77a.648.648 0 0 1 1.296 0v4.6c0 .835.18 1.46.535 1.86.357.402.913.605 1.655.605s1.299-.203 1.656-.605c.355-.4.534-1.025.534-1.86v-4.6a.649.649 0 0 1 1.297 0v4.77c0 1.116-.3 1.97-.888 2.538-.59.568-1.464.856-2.599.856m9.736 0c-1.462 0-2.575-.415-3.309-1.234a.606.606 0 0 1 .03-.832l.003-.003.002-.002a.6.6 0 0 1 .435-.178c.174 0 .338.074.45.204q.308.356.696.57c.45.25 1.014.376 1.68.376.63 0 1.134-.11 1.496-.33q.56-.341.562-.967 0-.506-.51-.814c-.328-.198-.882-.368-1.695-.52-.79-.148-1.425-.332-1.891-.548-.46-.213-.8-.48-1.006-.793-.207-.311-.312-.698-.312-1.149a2.3 2.3 0 0 1 .397-1.306c.264-.391.651-.707 1.15-.937.503-.232 1.098-.35 1.769-.35.784 0 1.462.144 2.015.427q.56.287 1.001.779a.614.614 0 0 1-.456 1.02.61.61 0 0 1-.485-.239 2.2 2.2 0 0 0-.557-.523c-.376-.242-.882-.364-1.505-.364-.614 0-1.1.125-1.442.373-.348.252-.525.58-.525.976 0 .371.173.67.515.886.332.211.906.389 1.756.541.772.139 1.392.317 1.844.528.447.208.778.47.98.78.203.308.306.696.306 1.154 0 .493-.142.932-.421 1.305-.282.375-.682.666-1.189.866-.511.202-1.112.304-1.785.304m-19.406.002c-1.462 0-2.575-.415-3.31-1.234a.606.606 0 0 1 .032-.832l.003-.003a.62.62 0 0 1 .436-.18c.175 0 .339.074.45.204q.308.355.696.571c.45.25 1.014.376 1.68.376.63 0 1.133-.111 1.496-.33q.56-.341.562-.967-.001-.507-.51-.814c-.328-.199-.883-.369-1.695-.521-.79-.147-1.426-.332-1.892-.547-.46-.213-.799-.48-1.006-.793-.206-.312-.311-.698-.311-1.149 0-.476.133-.915.396-1.306.264-.392.652-.707 1.152-.938.501-.231 1.096-.349 1.767-.349.784 0 1.463.144 2.016.427.372.19.709.452 1 .778a.613.613 0 1 1-.94.782 2.2 2.2 0 0 0-.557-.523c-.377-.242-.883-.365-1.505-.365-.615 0-1.1.126-1.443.373q-.523.381-.524.977c0 .37.173.67.514.886.332.211.907.388 1.757.541.77.138 1.391.315 1.845.527q.672.316.98.78c.202.308.305.696.305 1.155 0 .493-.142.932-.422 1.304-.281.375-.681.667-1.189.867-.511.202-1.111.304-1.784.304"/><path fill="#30ba78" d="M95.563 8.347a.35.35 0 0 0-.505 0 .358.358 0 0 0 .448.55.36.36 0 0 0 .056-.55m-.461-1.214a1.32 1.32 0 1 0-.602 2.571 1.32 1.32 0 0 0 .602-2.57m-6.296 5.368c-.621-.23-.861-.184-1.656-.173-.55.007-.57-.012-1.199-.012-.194 0-.266.93.437 1.124.307.085.64.138.871.375.103.104.16.262-.077.262h-1.744c-.305 0-.593.007-.826-.19-.352-.298-.517-.707-.693-1.114-.183-.422-.38-.838-.612-1.236-.46-.792-1.07-1.508-1.886-1.946-1.02-.547-2.751-.818-4.122.235-1.444 1.109-1.135 3.186.129 4.202.499.402 1.15.57 1.788.532 1.25-.072 2.171-.993 1.943-2.126-.077-.38-.298-.739-.631-.935-.237-.138-.518-.187-.793-.188-.295 0-.609.06-.821.265a.766.766 0 0 0-.091.959c.11.158.292.292.261.499a.34.34 0 0 1-.274.274c-.234.053-.449-.081-.607-.244a1.54 1.54 0 0 1-.31-1.623c.293-.705 1.105-1.093 1.868-1.068.983.033 1.91.682 2.314 1.58.403.898.282 2-.274 2.812-1.235 1.805-4.284 1.592-5.702.07-.888-.955-1.371-1.882-1.304-3.607.048-1.22.752-2.421 1.649-3.266 1.461-1.377 3.386-2.32 5.344-2.725a12 12 0 0 1 3.625-.183c1.065.106 2.124.3 3.147.618.508.158 1.008.346 1.491.568.426.196.985.41 1.317.747 0-.612-.024-1.285-.024-1.753 0-.179.188-.3.349-.223.692.321 2.333 1.097 3.427 1.597 1.466.67 1.57 2.25 1.621 3.652.001.031.003.063-.011.091-.046.096-.293.07-.384.071-.175.002-.44 0-.615.01-.35.014-.691.008-1.041-.01a2.97 2.97 0 0 1-1.692-.67c-.042-.036-.178-.074-.241-.008a.166.166 0 0 0-.008.212c.24.242.5.399.804.555.385.198.805.248 1.23.273q.687.042 1.37-.026c.38-.04.479-.065.104.213a4 4 0 0 1-1.099.55 5.9 5.9 0 0 1-1.728.3q-.533.014-1.062-.055c-.183-.023-.364-.056-.547-.074-.148-.015-.302-.043-.45-.01a.6.6 0 0 0-.343.21c-.116.152-.156.567-.089.747.13.349.414.552.714.73.325.194.753.26.837.63.017.077-.675.079-.753.078h-.92s-.5.012-.695-.06q-.009-.002-.018-.007c-.106-.057-.152-.199-.188-.306a2 2 0 0 0-.25-.46c-.208-.296-.528-.62-.86-.744m6.968-4.083a.976.976 0 1 1-1.951 0 .976.976 0 0 1 1.951 0"/></svg>';

function esc(s: string): string {
  return String(s ?? '').replace(/[&<>"']/g, (c) =>
    c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;',
  );
}

interface Mascot {
  id: string;
  file: string;
  width: number;
  height: number;
}

interface PersonaMeta {
  order: number;
  label: string;
  sees: string;
  mascot?: Mascot;
}

/** Presentation metadata derived from a configured dev persona's groups. */
function personaMeta(groups: string[]): PersonaMeta {
  if (groups.includes('brand-team')) {
    return {
      order: 0,
      label: 'Brand Lead',
      sees: 'Set the rules and approve designs.',
      mascot: { id: 'lorikeet', file: 'lorikeet.webp', width: 600, height: 1032 },
    };
  }
  if (groups.includes('marketing')) {
    return {
      order: 1,
      label: 'Marketing',
      sees: 'Plan a campaign and request approval.',
      mascot: { id: 'possum', file: 'ringtail-possum.webp', width: 800, height: 815 },
    };
  }
  if (groups.includes('contractors')) {
    return {
      order: 2,
      label: 'Partner',
      sees: 'Use the assets shared with you.',
      mascot: { id: 'bandicoot', file: 'bandicoot.webp', width: 600, height: 567 },
    };
  }
  if (groups.includes('admin') || groups.includes('owner')) {
    return {
      order: 3,
      label: 'Admin',
      sees: 'Manage access and audit changes.',
      mascot: { id: 'platypus', file: 'platypus.webp', width: 600, height: 372 },
    };
  }
  if (groups.includes('approver')) {
    return {
      order: 4,
      label: 'Approver',
      sees: 'Review work awaiting approval.',
    };
  }
  return {
    order: 5,
    label: 'Member',
    sees: 'Create in a shared project.',
  };
}

/** Three plain-English capability pillars explaining what Lolly Work adds to Lolly. */
const PILLARS: Array<{ title: string; body: string; icon: string }> = [
  {
    title: 'Set the rules.',
    body: 'Share fonts, marks and locked fields with creators and AI agents.',
    icon: '<path d="M12 2.5 3.5 7 12 11.5 20.5 7 12 2.5Z"/><path d="m3.5 12 8.5 4.5 8.5-4.5"/><path d="m3.5 17 8.5 4.5 8.5-4.5"/>',
  },
  {
    title: 'Review together.',
    body: 'Invite feedback by link. See who approved each version.',
    icon: '<path d="M9 11.5 11.2 13.7 15.5 9.4"/><rect x="3.5" y="4" width="17" height="16" rx="3"/><path d="M8 2.5v3M16 2.5v3"/>',
  },
  {
    title: 'Sign and send.',
    body: 'Add content credentials and publish to your library or CMS.',
    icon: '<path d="M12 3 19 6.5v5.2c0 4.3-3 7.1-7 8.8-4-1.7-7-4.5-7-8.8V6.5L12 3Z"/><path d="m9.2 12 2 2 3.8-4"/>',
  },
];

function cleanVersion(version: string | undefined): string | null {
  return typeof version === 'string' && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/.test(version) ? version : null;
}

/** Live release link derived from runtime package metadata; never hardcoded. */
function releaseLink(v: string | null): string {
  return v
    ? `<a href="${REPO_URL}/releases/tag/v${esc(v)}" rel="noopener">Lolly Work ${esc(v)} release notes and downloads</a>`
    : `<a href="${REPO_URL}/releases" rel="noopener">Release notes and downloads</a>`;
}

// Only the configured public sandbox advertises itself. Neither the request
// host nor the names, users or assets configured on a server belong in an index.
export function isPublicWorkDemo(config: InstanceConfig): boolean {
  return config.dev.enabled && !config.instance.shellDir && /^https:\/\/(?:www\.)?lolly\.work\/?$/.test(config.instance.baseUrl ?? '');
}

const overview = `# Lolly Work

> Lolly Work is the open-source (MPL-2.0) self-hosted server for sharing Lolly design systems, controlling access, signing C2PA content credentials and approving campaigns. The public sandbox at ${DEMO}/ resets periodically. Use sample data only.

## Standalone vs self-hosted
- Standalone Lolly Tools (https://lolly.tools/) runs in the browser or desktop for individual editing and batch rendering with no server required.
- Self-hosted Lolly Work (${DEMO}/) adds organisation sign-in, locked brand inputs, 90-day partner MCP tokens, C2PA approval workflows and tamper-evident audit heads on your own infrastructure.

## Five-minute evaluation checklist
- Administrator view: inspect locked inputs, 90-day partner MCP tokens, C2PA approvals and audit heads.
- Producer view: pick a governed template, fill unlocked fields, preview campaign variants and request approval.

## Install and evaluate
- [Official installation routes](https://lolly.tools/info/operate/official-installations.md)
- [Kubernetes and Helm deployment](https://lolly.tools/info/operate/platform-deployment.md)
- [Choose a deployment](https://lolly.tools/info/operate/work-deployment-options.md)
- [What Work does today](https://lolly.tools/info/start/what-lolly-work-does-today.md)
- [Campaign approvals](https://lolly.tools/info/manage/approvals.md)
- [Partner programmes](https://lolly.tools/info/manage/run-a-partner-programme.md)
- [Estimate production effort](https://lolly.tools/info/#savings)
- [Source and releases](https://github.com/lolly-tools/lolly-work)
`;

export const publicDemoGuides = {
  '/robots.txt': `User-agent: *
Allow: /
Disallow: /api/
Disallow: /admin$
Disallow: /admin/$
Disallow: /render/

Sitemap: ${DEMO}/sitemap.xml
`,
  '/sitemap.xml': `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>${DEMO}/</loc></url>
</urlset>
`,
  '/llms.txt': overview + `\n- [Evaluation notes](${DEMO}/llms-full.txt)\n`,
  '/llms-full.txt': overview + `
## When do I need a server?

Use Lolly Tools for individual editing and batch rendering. Consider Work if a team needs managed templates, access rules or approval records on its own infrastructure. Installing Work does not itself save model tokens. Budget for hosting, administration and backups.

## How should I compare campaigns?

Keep one approved template and vary the inputs. Count model calls for drafting, translation and corrections separately from rendering. A translated training video still needs narration, timing and review. The calculator uses editable assumptions. Its figures are not customer measurements.

A campaign plan can describe variants before they are requested. A render URL describes what to request. Avoid private data in URLs. Requests can still incur rendering and delivery costs.

## Sources
- [Planning variants](https://lolly.tools/info/create/content-factory.md)
- [Measurement and quality checks](https://lolly.tools/info/create/collaborating-with-agents.md)
- [Agent connection options](https://lolly.tools/info/build/mcp.md)
- [Lolly Tools documentation index](https://lolly.tools/llms.txt)
`,
} as const;

function softwareApplicationJsonLd(v: string | null): string {
  const payload: Record<string, unknown> = {
    '@context': 'https://schema.org',
    '@type': 'SoftwareApplication',
    name: 'Lolly Work',
    url: `${DEMO}/`,
    applicationCategory: 'BusinessApplication',
    operatingSystem: 'Linux, Kubernetes',
    license: 'https://www.mozilla.org/en-US/MPL/2.0/',
    description: 'Open-source self-hosted server for sharing Lolly design systems, managing partner access, signing C2PA content credentials and recording campaign approvals.',
    isAccessibleForFree: true,
    offers: {
      '@type': 'Offer',
      price: '0',
      priceCurrency: 'USD',
    },
    sameAs: [REPO_URL],
    isRelatedTo: { '@type': 'SoftwareApplication', name: 'Lolly Tools', url: LOLLY_URL },
  };
  if (v) payload.softwareVersion = v;
  return JSON.stringify(payload).replace(/</g, '\\u003c');
}

export function demoLandingHtml(config: InstanceConfig, opts: { version?: string } = {}): string {
  const name = esc(config.instance.name || 'Lolly Work');
  const v = cleanVersion(opts.version);
  const docsBase = docsBaseFor(config.instance, false);
  const docsHome = docsHrefFor(docsBase);
  // Never infer public visibility from a request header or from dev mode alone.
  const publicDemo = isPublicWorkDemo(config);
  const description = 'Try Lolly Work, the open-source self-hosted server for governed brand templates, partner access, C2PA approvals and audit logs. Compare standalone Lolly Tools with self-hosted Lolly Work and explore installation routes.';
  const discovery = publicDemo
    ? `<link rel="canonical" href="${DEMO}/">
<meta name="robots" content="index, follow">
<link rel="alternate" type="text/plain" href="${DEMO}/llms.txt">
<meta name="description" content="${esc(description)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Lolly Work">
<meta property="og:title" content="Lolly Work | Self-hosted brand governance and approvals">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${DEMO}/">
<meta property="og:image" content="${DEMO}/admin/form/console.svg">
<script type="application/ld+json">${softwareApplicationJsonLd(v)}</script>`
    : '<meta name="robots" content="noindex, nofollow">';

  const personas = (config.dev.users ?? [])
    .map((u, idx) => ({ email: u.email, idx, ...personaMeta(u.groups ?? []) }))
    .sort((a, b) => a.order - b.order || a.idx - b.idx);

  const hasMarketing = personas.some((p) => p.label === 'Marketing');
  const hasBrandLead = personas.some((p) => p.label === 'Brand Lead');
  const hasAdmin = personas.some((p) => p.label === 'Admin');
  const tour = hasMarketing && hasBrandLead
    ? `<details class="demo-tour"${publicDemo ? ' open' : ''}>
        <summary>Take a 5-minute guided evaluation</summary>
        <p><strong>60-second overview:</strong> Standalone <a href="${LOLLY_URL}">lolly.tools</a> lets one person create and export assets in the browser with no server. Self-hosted Lolly Work adds team identity, locked brand inputs, partner access and approval records on your own infrastructure. This sandbox resets periodically. Use sample data only.</p>
        <div class="tour-grid">
          <div class="tour-card">
            <h3>Producer view</h3>
            <ol>
              <li><strong>Marketing</strong> Open the tools shared with your group and pick a campaign brief.</li>
              <li>Edit unlocked fields while locked brand rules stay fixed.</li>
              <li>Submit a variant for review and check what waits on approval.</li>
            </ol>
          </div>
          ${hasAdmin ? `<div class="tour-card">
            <h3>Administrator view</h3>
            <ol>
              <li><strong>Admin</strong> Review locked inputs and group rules for employees and partners.</li>
              <li>Inspect 90-day partner MCP tokens and how access expires cleanly.</li>
              <li>Check C2PA approvals and verify the latest audit heads.</li>
            </ol>
          </div>` : ''}
        </div>
        <p class="tour-links"><a href="${esc(docsHrefFor(docsBase, 'operate/official-installations'))}">Installation routes</a> <span aria-hidden="true">·</span> <a href="${esc(docsHrefFor(docsBase, 'operate/platform-deployment'))}">Kubernetes guide</a> <span aria-hidden="true">·</span> <a href="${esc(docsHrefFor(docsBase, 'manage/approvals'))}">Follow an approval</a> <span aria-hidden="true">·</span> <a href="${esc(docsHrefFor(docsBase, 'manage/run-a-partner-programme'))}">Partner setup</a> <span aria-hidden="true">·</span> <a href="${esc(docsHome)}#savings">Estimate rollout effort</a></p>
      </details>`
    : '';

  const personaCards = personas
    .map(
      (p) => `
      <li class="persona">
        <div class="persona-art${p.mascot ? ` persona-art--${p.mascot.id}` : ''}">${p.mascot ? `<img src="/admin/mascots/${esc(p.mascot.file)}" width="${p.mascot.width}" height="${p.mascot.height}" alt="" decoding="async">` : ''}</div>
        <h3>${esc(p.label)}</h3>
        <p>${esc(p.sees)}</p>
        <a class="persona-cta" rel="nofollow" href="/api/auth/dev?email=${encodeURIComponent(p.email)}&amp;returnTo=/admin" aria-label="Sign in as ${esc(p.label)}">Enter as ${esc(p.label)} <span class="cta-arrow" aria-hidden="true">→</span></a>
      </li>`,
    )
    .join('');

  const pillars = PILLARS.map(
    (f) => `
      <li class="pillar-card">
        <span class="pillar-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${f.icon}</svg></span>
        <h3>${esc(f.title)}</h3>
        <p>${esc(f.body)}</p>
      </li>`,
  ).join('');

  const hosting: Array<{ title: string; tag: string; href: string; body: string }> = [
    {
      title: 'Kubernetes / Helm',
      tag: v ? `Chart ${v}` : 'Helm chart',
      href: docsHrefFor(docsBase, 'operate/platform-deployment'),
      body: 'Deploy with Helm on Kubernetes, Rancher, K3s or RKE2.',
    },
    {
      title: 'Docker Compose & Linux',
      tag: v ? `Image ${v}` : 'Single host',
      href: docsHrefFor(docsBase, 'operate/install-work', '5-container-compose'),
      body: 'Run Work and PostgreSQL on one host.',
    },
    {
      title: 'YunoHost',
      tag: 'Built-in SSO',
      href: docsHrefFor(docsBase, 'operate/install-work', '7-yunohost'),
      body: 'Sign in with your existing directory.',
    },
    {
      title: 'Cloud & Enterprise',
      tag: 'SUSE & EU cloud',
      href: docsHrefFor(docsBase, 'operate/cloud-deployment'),
      body: 'Start with SUSE, UpCloud or Evroc.',
    },
  ];

  const hostingCards = hosting
    .map(
      (h) => `
      <li class="host-card">
        <div class="host-card-top">
          <span class="host-tag">${esc(h.tag)}</span>
          <span class="host-arrow" aria-hidden="true">↗</span>
        </div>
        <h3><a class="host-link" href="${esc(h.href)}">${esc(h.title)}</a></h3>
        <p>${esc(h.body)}</p>
      </li>`,
    )
    .join('');

  const versionBadge = v ? `Release v${esc(v)} · MPL-2.0` : 'Open source · MPL-2.0';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${discovery}
<link rel="icon" type="image/svg+xml" href="/admin/icon.svg">
<title>${publicDemo ? 'Lolly Work | Self-hosted brand governance and approvals' : `${name} · Live Demo Sandbox`}</title>
<link rel="stylesheet" href="/admin/landing.css">
<script type="module" src="/admin/landing.js"></script>
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<div class="page-shell">
  <header class="topbar">
    <div class="topbar-brand">
      <span class="brand"><img class="brand-icon" src="/admin/icon.svg" alt="" width="28" height="28" decoding="async"><span>Lolly Work</span></span>
      <span class="sandbox-pill"><span class="sandbox-dot" aria-hidden="true"></span>Demo sandbox · resets periodically</span>
    </div>
    <nav class="topbar-actions" aria-label="Quick links">
      <a class="nav-link" href="${LOLLY_URL}">Open Lolly Studio</a>
      <a class="nav-link" href="${esc(docsHome)}">Documentation</a>
      <label class="theme-picker" for="landing-theme"><span class="theme-label">Theme</span><select id="landing-theme" class="field-select"><option value="system">System</option><option value="light">Light</option><option value="dark">Dark</option><option value="brand">Brand</option></select></label>
    </nav>
  </header>

  <main class="wrap" id="main">
    <section class="hero-band" id="demo" aria-labelledby="hero-title">
      <div class="hero">
        <div class="intro">
          <h1 id="hero-title">One brand.<br><span>Every team.</span></h1>
          <p class="lede">Share templates, manage access and approve campaigns on your own servers.</p>
          ${personaCards ? '<a class="try" href="#roles">Try the demo <span aria-hidden="true">↓</span></a>' : ''}
        </div>
        <div class="campaign">
          <img class="dashboard" src="/admin/form/console.svg" width="1400" height="930" fetchpriority="high" alt="Lolly Work dashboard with the navigation sidebar and team activity charts">
          <div class="poster" aria-hidden="true">
            <span>Form</span><small>27</small>
            <img src="/admin/form/form-0.svg" width="400" height="400" alt="">
          </div>
        </div>
      </div>
      ${personaCards ? '<h2 id="roles" tabindex="-1">Choose a role.</h2>' : ''}
      ${tour}
      ${publicDemo ? '<div data-nosnippet>' : ''}<ul class="personas">${personaCards || '<li class="persona-none">No demo roles are set up on this instance.</li>'}</ul>${publicDemo ? '</div>' : ''}
    </section>

    <section class="band" id="what" aria-labelledby="what-title">
      <h2 id="what-title">One campaign.<br><span>From brief to launch.</span></h2>
      <ul class="pillars">${pillars}</ul>
    </section>

    <section class="band" id="self-host" aria-labelledby="self-host-title">
      <div class="section-head section-head--split">
        <div>
          <h2 id="self-host-title">Host Lolly Work.</h2>
          <p class="lede">Your identity provider. Your data.</p>
        </div>
        <span class="version-pill">${versionBadge}</span>
      </div>
      <ul class="hosting-grid">${hostingCards}</ul>
      <p class="more">${releaseLink(v)} <span aria-hidden="true">·</span> <a href="${esc(docsHrefFor(docsBase, 'operate/official-installations'))}">Compare all installation routes</a></p>
    </section>
  </main>

  <footer class="site-footer">
    <span class="brand-wordmarks" aria-label="Loaded brand"><img data-brand-logo="light" alt="Organisation logo" hidden><img data-brand-logo="dark" alt="Organisation logo" hidden></span>
    <a class="founded" href="${SUSE_URL}" target="_blank" rel="noopener">${FOUNDED_BY_SUSE_SVG}</a>
    <p class="footer-links"><a href="${LOLLY_URL}">lolly.tools</a><span aria-hidden="true">·</span><a href="${esc(docsHome)}">Documentation</a><span aria-hidden="true">·</span><a href="${REPO_URL}" rel="noopener">GitHub</a><span aria-hidden="true">·</span><a${publicDemo ? ' rel="nofollow"' : ''} href="/admin">Admin console</a></p>
  </footer>
</div>
</body>
</html>`;
}
