// SPDX-License-Identifier: MPL-2.0
/**
 * Shared documentation link resolver for the Lolly Work console.
 *
 * Defaults to same-origin `/info` for combined deployments and updates at boot
 * from `/healthz` (`docsBase`) so split or Work-only deployments link straight
 * to `${appUrl}/info/` or `https://lolly.tools/info/`.
 */

export const WORK_DOC_PATHS = {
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

let currentDocsBase = '/info';

export function setDocsBase(base) {
  if (typeof base === 'string' && base.trim() && /^(?:\/info|https?:\/\/)/i.test(base.trim())) {
    currentDocsBase = base.trim().replace(/\/+$/, '');
  } else {
    currentDocsBase = '/info';
  }
}

export function getDocsBase() {
  return currentDocsBase;
}

export function docsHref(page = '', anchor = '') {
  const hash = anchor ? `#${encodeURIComponent(String(anchor).replace(/^#/, ''))}` : '';
  const trimmed = String(page || '').trim().replace(/^\/+|\/+$/g, '').replace(/\.html$/i, '');
  if (!trimmed || trimmed === 'index') return `${currentDocsBase}/${hash}`;
  const resolved = Object.hasOwn(WORK_DOC_PATHS, trimmed) ? WORK_DOC_PATHS[trimmed] : trimmed;
  return `${currentDocsBase}/${resolved}.html${hash}`;
}

export const SPOTLIGHT_DOC_ENTRIES = [
  { slug: 'install', title: 'Install Lolly Work', sub: 'Deploy & operate', keywords: 'install compose systemd setup' },
  { slug: 'platform-deployment', title: 'Kubernetes and Helm deployment', sub: 'Deploy & operate', keywords: 'kubernetes rancher helm k3s rke2' },
  { slug: 'customer-setup', title: 'Customer setup', sub: 'Deploy & operate', keywords: 'setup wizard identity sample' },
  { slug: 'enterprise-identity', title: 'Enterprise identity and SCIM', sub: 'Deploy & operate', keywords: 'oidc sso scim provisioning' },
  { slug: 'operations', title: 'Operations, backups and storage', sub: 'Deploy & operate', keywords: 'backup restore postgres s3 offload' },
  { slug: 'team-projects', title: 'Team projects and sessions', sub: 'Manage workspace', keywords: 'projects sessions open view revision multi-edit transfer' },
  { slug: 'sharing', title: 'Shared links and guest handoffs', sub: 'Manage workspace', keywords: 'guest links contractors field requests review receipt' },
  { slug: 'governance', title: 'Tool policy and input rules', sub: 'Manage workspace', keywords: 'governance locked inputs policy rules' },
  { slug: 'approvals', title: 'Approvals and review chains', sub: 'Manage workspace', keywords: 'approvals chains slices review preview sign-off' },
  { slug: 'delivery', title: 'Organisation delivery', sub: 'Manage workspace', keywords: 'delivery destinations social dam git' },
  { slug: 'document-agents', title: 'Document, project and account agents', sub: 'Build & automate', keywords: 'claude codex gemini workspace mcp invitation lwa' },
  { slug: 'automation-api', title: 'Automation API and organisation MCP', sub: 'Build & automate', keywords: 'mcp automation service tokens test connection render lwt' },
  { slug: 'cli', title: 'The lw admin CLI', sub: 'Build & automate', keywords: 'lw cli terminal commands' },
];
