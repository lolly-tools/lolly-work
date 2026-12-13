// SPDX-License-Identifier: MPL-2.0
/**
 * Canonical documentation URLs for Lolly and Lolly Work.
 *
 * Documentation is built once from the Lolly repository into `/info/<path>.html`.
 * Combined deployments (`instance.shellDir`, `instance.appUrl` or `LW_SHELL_ORIGIN`)
 * serve `/info/` directly; standalone deployments without a local shell (such as
 * the hosted demo sandbox at `lolly.work`) link to `https://lolly.tools/info/`.
 */

export const PUBLIC_DOCS_BASE = 'https://lolly.tools/info';

/** Short Work guide slugs mapped to their canonical `/info/<path>.html` paths. */
export const WORK_DOC_PATHS: Readonly<Record<string, string>> = {
  overview: 'operate/work-architecture',
  install: 'operate/install-work',
  'self-host': 'operate/run-your-own-server',
  'ready-made-package': 'operate/ready-made-package',
  'official-installations': 'operate/official-installations',
  'platform-deployment': 'operate/platform-deployment',
  deployment: 'operate/work-deployment-options',
  'cloud-deployment': 'operate/cloud-deployment',
  'edge-cdn': 'operate/edge-cdn',
  'aws-compatible': 'operate/aws-compatible',
  'wasm-deployment': 'operate/wasm-deployment',
  kubewarden: 'operate/kubewarden',
  'admission-policy': 'operate/admission-policy',
  'enterprise-identity': 'operate/enterprise-identity',
  'identity-providers': 'operate/sign-in-provider-recipes',
  'customer-setup': 'operate/customer-setup',
  configuration: 'operate/instance-configuration',
  c2pa: 'operate/work-export-signing',
  operations: 'operate/operations',
  metrics: 'operate/metrics',
  'production-readiness': 'operate/production-readiness',
  telemetry: 'operate/telemetry',
  'security-platform': 'trust/security-platform',
  audit: 'operate/audit',
  identity: 'manage/sign-in-and-sessions',
  'account-lifecycle': 'manage/account-data-controls',
  invitations: 'manage/invite-people',
  'run-a-partner-programme': 'manage/run-a-partner-programme',
  'partner-co-branding': 'manage/partner-co-branding',
  'partner-templates': 'manage/partner-templates',
  'partner-approvals': 'manage/partner-approvals',
  'partner-shared-assets': 'manage/partner-shared-assets',
  'partner-agents': 'manage/partner-agents',
  'partner-people': 'manage/partner-people',
  'partner-programmes': 'manage/partner-programmes',
  'document-agents': 'build/document-agents',
  'design-system-administration': 'manage/design-system-administration',
  permissions: 'manage/permissions',
  governance: 'manage/governance',
  catalog: 'manage/catalog',
  'file-preview': 'manage/asset-previews',
  offboarding: 'manage/leave-a-dam',
  approvals: 'manage/approvals',
  sharing: 'manage/share-renders-and-links',
  'team-projects': 'manage/team-projects',
  'move-from-render-api': 'manage/move-from-render-api',
  renders: 'manage/render-jobs',
  delivery: 'manage/organisation-delivery',
  'ai-policy': 'manage/managed-ai',
  'data-lifecycle': 'trust/work-data-lifecycle',
  'provider-guides': 'manage/provider-guides',
  'provider-webdav': 'manage/provider-webdav',
  'provider-s3': 'manage/provider-s3',
  'provider-git': 'manage/provider-git',
  'provider-brandfolder': 'manage/provider-brandfolder',
  'provider-optimizely-cmp': 'manage/provider-optimizely-cmp',
  'provider-imagerelay': 'manage/provider-imagerelay',
  'provider-canto': 'manage/provider-canto',
  'provider-acquia-dam': 'manage/provider-acquia-dam',
  'provider-intelligencebank': 'manage/provider-intelligencebank',
  'provider-cloudinary': 'manage/provider-cloudinary',
  'provider-orange-logic': 'manage/provider-orange-logic',
  'provider-penpot': 'manage/provider-penpot',
  'provider-dropbox': 'manage/provider-dropbox',
  'provider-gdrive': 'manage/provider-gdrive',
  'provider-o365': 'manage/provider-o365',
  'provider-tenant-check': 'manage/provider-tenant-check',
  'release-1-2-0': 'operate/release-1-2-0',
  'release-1-1-3': 'operate/release-1-1-3',
  'release-1-1-2': 'operate/release-1-1-2',
  'past-releases': 'operate/past-releases',
  'instance-pack-production': 'operate/instance-pack-production',
  'shell-deployment-workflow': 'operate/shell-deployment-workflow',
  'project-portability': 'manage/project-transfer-preview',
  'automation-api': 'build/work-automation-api',
  api: 'build/work-api',
  cli: 'build/lw-cli',
  status: 'start/what-lolly-work-does-today',
  'resumable-uploads': 'build/resumable-uploads',
};

export interface DocsInstanceLike {
  appUrl?: string;
  shellDir?: string;
}

/** Resolve `/info` base URL for an instance configuration. */
export function docsBaseFor(
  instance?: DocsInstanceLike | null,
  hasShellProxy = Boolean(process.env.LW_SHELL_ORIGIN?.trim()),
): string {
  const appUrl = instance?.appUrl?.trim();
  if (appUrl && /^https?:\/\//i.test(appUrl)) return `${appUrl.replace(/\/+$/, '')}/info`;
  if (instance?.shellDir?.trim() || hasShellProxy) return '/info';
  return PUBLIC_DOCS_BASE;
}

/** Build a canonical `/info/` URL from a short Work slug or `/info` relative path. */
export function docsHrefFor(
  base: string,
  page = '',
  anchor = '',
): string {
  const cleanBase = (base || '/info').replace(/\/+$/, '');
  const hash = anchor ? `#${encodeURIComponent(anchor.replace(/^#/, ''))}` : '';
  const trimmed = page.trim().replace(/^\/+|\/+$/g, '').replace(/\.html$/i, '');
  if (!trimmed || trimmed === 'index') return `${cleanBase}/${hash}`;
  const resolved = Object.hasOwn(WORK_DOC_PATHS, trimmed) ? WORK_DOC_PATHS[trimmed]! : trimmed;
  return `${cleanBase}/${resolved}.html${hash}`;
}
