// SPDX-License-Identifier: MPL-2.0
/**
 * Versioned public brand subset validation, strict projection (stripping all
 * private brand assets, private overlays, internal projects, and staff rosters),
 * and synthetic pilot pack fixtures for Plan 91.
 */
import { createHash } from 'node:crypto';
import {
  ALLOWED_SUBMISSION_FORMATS,
  BRANDED_SERVICE_SCHEMA_VERSION,
  UNCOMMITTED_PILOT_NOTICE,
  type BrandAssetSource,
  type GovernanceReadinessRecord,
  type OfflineAuthoringManifest,
  type OrganisationPackSource,
  type PublicBrandAsset,
  type PublicBrandSubset,
} from './types.ts';

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$/;
const COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;

export function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

export function validateOrgSlug(slug: string): string {
  const trimmed = String(slug ?? '').trim().toLowerCase();
  if (!SLUG_RE.test(trimmed)) {
    throw new Error('orgSlug must be 3 to 50 lowercase letters, digits, or hyphens');
  }
  return trimmed;
}

export function validateGovernanceReadiness(gov: GovernanceReadinessRecord): {
  valid: boolean;
  missingFields: string[];
  readyForPilotDecision: boolean;
} {
  const requiredKeys: Array<keyof GovernanceReadinessRecord> = [
    'brandAuthority',
    'assetLicences',
    'hostingCosts',
    'maintenanceOwner',
    'supportBoundaries',
    'dataResponsibilities',
    'moderation',
    'accessibility',
    'updates',
    'exitRoute',
  ];
  const missingFields: string[] = [];
  for (const key of requiredKeys) {
    const val = gov[key];
    if (typeof val !== 'string' || !val.trim()) missingFields.push(key);
  }
  const hasUnresolved = Array.isArray(gov.unresolvedCommitments) && gov.unresolvedCommitments.length > 0;
  return {
    valid: missingFields.length === 0 && gov.commitmentStatus === 'uncommitted-future-pilot',
    missingFields,
    readyForPilotDecision: missingFields.length === 0 && !hasUnresolved,
  };
}

export function validateOrganisationPack(pack: OrganisationPackSource): OrganisationPackSource {
  if (!pack || typeof pack !== 'object') throw new Error('Organisation pack must be an object');
  if (pack.schemaVersion !== BRANDED_SERVICE_SCHEMA_VERSION) {
    throw new Error(`Unsupported organisation pack schemaVersion: ${String(pack.schemaVersion)}`);
  }
  const orgSlug = validateOrgSlug(pack.orgSlug);
  if (!pack.organisationName || !pack.organisationName.trim()) {
    throw new Error('organisationName is required');
  }
  if (!pack.theme || !COLOR_RE.test(pack.theme.primaryColor) || !COLOR_RE.test(pack.theme.surfaceColor) || !COLOR_RE.test(pack.theme.textColor)) {
    throw new Error('theme colors must be valid hex values');
  }
  if (!pack.contact?.supportEmail?.trim() || !pack.contact?.helpUrl?.trim()) {
    throw new Error('contact.supportEmail and contact.helpUrl are required');
  }
  if (!Array.isArray(pack.approvedToolIds) || pack.approvedToolIds.length === 0) {
    throw new Error('approvedToolIds must list at least one approved tool');
  }
  if (!Array.isArray(pack.exampleTasks) || pack.exampleTasks.length === 0) {
    throw new Error('exampleTasks must list at least one example task');
  }
  const policy = pack.firstUsePolicy;
  if (
    !policy ||
    !policy.organisationName?.trim() ||
    !policy.task?.trim() ||
    !policy.staysLocal?.trim() ||
    !policy.sentToServer?.trim() ||
    !policy.whoSeesIt?.trim() ||
    !policy.whereToGetHelp?.trim() ||
    !Number.isSafeInteger(policy.retentionDays) ||
    policy.retentionDays < 0
  ) {
    throw new Error('firstUsePolicy must specify organisationName, task, staysLocal, sentToServer, whoSeesIt, retentionDays, and whereToGetHelp');
  }
  const govCheck = validateGovernanceReadiness(pack.governance);
  if (!govCheck.valid) {
    throw new Error(`governance record incomplete: ${govCheck.missingFields.join(', ') || 'commitmentStatus'}`);
  }
  if (!pack.initialRecipientOwner?.id?.trim() || !pack.initialRecipientOwner?.displayName?.trim()) {
    throw new Error('initialRecipientOwner.id and displayName are required');
  }
  for (const fmt of pack.intake.allowedFormats) {
    if (!ALLOWED_SUBMISSION_FORMATS.includes(fmt)) {
      throw new Error(`Unsupported submission format: ${fmt}`);
    }
  }
  return {
    ...pack,
    orgSlug,
    governance: {
      ...pack.governance,
      commitmentStatus: 'uncommitted-future-pilot',
      notice: pack.governance.notice?.trim() || UNCOMMITTED_PILOT_NOTICE,
    },
  };
}

function isPublicActiveAsset(asset: BrandAssetSource): boolean {
  return asset.visibility === 'public' && !asset.revoked && !asset.revokedAt;
}

/**
 * Project a strictly public brand bundle from an organisation pack.
 * Strips ALL private brand assets, revoked assets, private overlays,
 * internal projects, and staff rosters.
 */
export function projectPublicBundle(
  pack: OrganisationPackSource,
  revision: number,
): PublicBrandSubset {
  const approvedAssets: PublicBrandAsset[] = pack.assets
    .filter(isPublicActiveAsset)
    .map((asset) => ({
      id: asset.id,
      label: asset.label,
      mimeType: asset.mimeType,
      licence: asset.licence,
      altText: asset.altText,
      lowBandwidthBytes: asset.lowBandwidthBytes,
      sha256: sha256Hex(asset.content),
      url: `/api/v1/branded-services/${encodeURIComponent(pack.orgSlug)}/assets/${encodeURIComponent(asset.id)}`,
    }));

  const activeLogoId =
    pack.theme.logoAssetId && approvedAssets.some((a) => a.id === pack.theme.logoAssetId)
      ? pack.theme.logoAssetId
      : null;

  const basePayload = {
    schemaVersion: BRANDED_SERVICE_SCHEMA_VERSION,
    orgSlug: pack.orgSlug,
    revision,
    organisationName: pack.organisationName,
    tagline: pack.tagline,
    locale: pack.locale,
    translations: pack.translations.map((t) => ({ ...t })),
    theme: {
      ...pack.theme,
      logoAssetId: activeLogoId,
    },
    contact: { ...pack.contact },
    approvedToolIds: [...pack.approvedToolIds],
    exampleTasks: pack.exampleTasks.map((t) => ({
      ...t,
      printableInstructions: [...t.printableInstructions],
    })),
    firstUsePolicy: {
      ...pack.firstUsePolicy,
      organisationName: pack.organisationName,
      retentionDays: pack.intake.retentionDays,
    },
    intakeStatus: {
      enabled: pack.intake.enabled,
      pausedReason: pack.intake.pausedReason,
      maxSubmissionsPerOrg: pack.intake.maxSubmissionsPerOrg,
      maxSubmissionBytes: pack.intake.maxSubmissionBytes,
      allowedFormats: [...pack.intake.allowedFormats],
      retentionDays: pack.intake.retentionDays,
      requireReviewBeforeRelease: true as const,
    },
    approvedAssets,
    staffEntranceUrl: `/admin?service=${encodeURIComponent(pack.orgSlug)}`,
    commitmentNotice: pack.governance.notice || UNCOMMITTED_PILOT_NOTICE,
  };

  const digest = sha256Hex(JSON.stringify(basePayload)).slice(0, 16);
  const cacheKey = `bs:${pack.orgSlug}:r${revision}:${digest}`;
  const etag = `"${cacheKey}"`;

  return {
    ...basePayload,
    cacheKey,
    etag,
  };
}

export function projectOfflineManifest(
  pack: OrganisationPackSource,
  revision: number,
): OfflineAuthoringManifest {
  const pub = projectPublicBundle(pack, revision);
  const localTasks = pub.exampleTasks.filter((t) => t.mode === 'local-anonymous');
  return {
    schemaVersion: BRANDED_SERVICE_SCHEMA_VERSION,
    orgSlug: pub.orgSlug,
    revision: pub.revision,
    organisationName: pub.organisationName,
    etag: pub.etag,
    cacheKey: `offline:${pub.cacheKey}`,
    localTasks,
    approvedAssets: pub.approvedAssets,
    printableInstructions: localTasks.flatMap((t) => t.printableInstructions),
    accessibleAlternatives: localTasks.map((t) => t.accessibleAlternative),
    sharedDeviceExitSteps: [
      'Download or print your finished file to your own device or USB drive.',
      'Select "Clear shared device session" to wipe local drafts, form fields, and browser storage.',
      'Close the browser tab before stepping away from the shared computer or phone.',
    ],
    zeroServerUploadRequired: true,
  };
}

/**
 * Two strictly fictional, similarly named organisations for Plan 91 rehearsal
 * and isolation evidence. Never loaded into default SUSE deployments.
 */
export function createFictionalPilotPacks(): [OrganisationPackSource, OrganisationPackSource] {
  const harbourArts: OrganisationPackSource = {
    schemaVersion: BRANDED_SERVICE_SCHEMA_VERSION,
    orgSlug: 'harbour-arts',
    organisationName: 'Harbour Neighbourhood Arts',
    tagline: 'Community posters and flyers for local workshops and open studios.',
    domain: 'arts.harbour-example.invalid',
    locale: 'en',
    translations: [
      {
        locale: 'en',
        direction: 'ltr',
        heading: 'Make a local event flyer',
        taskSummary: 'Create an on-brand community flyer directly in your browser and download it privately.',
        localAuthoringLabel: 'Start flyer locally (nothing uploaded)',
        submissionLabel: 'Optional community submission',
        sharedDeviceExitLabel: 'Clear shared device session',
        staffEntranceLabel: 'Staff entrance',
      },
      {
        locale: 'ar',
        direction: 'rtl',
        heading: 'أنشئ منشورًا لفعالية محلية',
        taskSummary: 'صمّم منشورًا محليًا داخل متصفحك وحمّله مباشرة دون رفع أي ملف إلى الخادم.',
        localAuthoringLabel: 'ابدأ التصميم محليًا',
        submissionLabel: 'إرسال اختياري للمجتمع',
        sharedDeviceExitLabel: 'مسح جلسة الجهاز المشترك',
        staffEntranceLabel: 'مدخل المشرفين',
      },
    ],
    theme: {
      primaryColor: '#1f6f54',
      surfaceColor: '#f6faf8',
      textColor: '#12211b',
      logoAssetId: 'arts-mark-svg',
      lowBandwidthDefault: true,
    },
    contact: {
      supportEmail: 'help@arts.harbour-example.invalid',
      helpUrl: 'https://arts.harbour-example.invalid/help',
      accessibilityContact: 'access@arts.harbour-example.invalid',
      responseExpectation: 'Volunteer coordinators reply within 3 working days.',
    },
    approvedToolIds: ['event-flyer', 'qr-code'],
    exampleTasks: [
      {
        id: 'local-event-flyer',
        title: 'Make a local event flyer',
        mode: 'local-anonymous',
        toolId: 'event-flyer',
        summary: 'Fill in event title, date, location, and optional QR code. Renders locally in your browser with private download.',
        printableInstructions: [
          '1. Open the Harbour Neighbourhood Arts flyer page (works offline after first load).',
          '2. Enter your event title, date, venue, and accessible text summary.',
          '3. Choose Download PDF or PNG to save privately to your device.',
          '4. On a library or shared phone, tap Clear shared device session before leaving.',
        ],
        accessibleAlternative: 'Plain-text event notice template and screen-reader-friendly HTML flyer export.',
        offlineCapable: true,
        requiresServerUpload: false,
      },
    ],
    firstUsePolicy: {
      organisationName: 'Harbour Neighbourhood Arts',
      task: 'Make a local event flyer',
      staysLocal: 'Your flyer text, layout choices, and downloaded file stay on your device.',
      sentToServer: 'Nothing is uploaded when making a local flyer. Public assets are downloaded once and cached.',
      whoSeesIt: 'Only you see your flyer unless you choose to share the file you downloaded.',
      retentionDays: 14,
      whereToGetHelp: 'Email help@arts.harbour-example.invalid or visit https://arts.harbour-example.invalid/help',
      sharedDeviceExit: 'Use Clear shared device session to remove drafts from this browser tab and storage.',
      separateStaffEntrance: 'Community visitors do not need an account. Volunteer staff sign in separately.',
    },
    governance: {
      commitmentStatus: 'uncommitted-future-pilot',
      notice: UNCOMMITTED_PILOT_NOTICE,
      brandAuthority: 'Fictional Harbour Neighbourhood Arts steering committee (synthetic test record).',
      assetLicences: 'CC-BY-4.0 community marks verified for public flyer redistribution.',
      hostingCosts: 'Funded under synthetic pilot budget estimate; no real hosting commitment.',
      maintenanceOwner: 'Designated volunteer maintainer at Harbour Neighbourhood Arts.',
      supportBoundaries: 'Volunteer support covers flyer templates only; no general IT support.',
      dataResponsibilities: 'Zero personal data collected for local flyer authoring.',
      moderation: 'Public submission intake disabled by default for flyer-only workflow.',
      accessibility: 'WCAG 2.2 AA target, keyboard navigation, RTL translation, and printable instructions.',
      updates: 'Monthly scheduled updates with rollback window.',
      exitRoute: 'Full self-service export of brand subset, audit log, and clean retirement without donor credentials.',
      operationalCost: {
        estimatedMonthlyHostingUsd: 18,
        estimatedAdminHoursPerMonth: 2,
        currency: 'USD',
        notes: 'Illustrative synthetic estimate for isolated single-org container.',
      },
      unresolvedCommitments: [
        'No real organisation selected yet',
        'Hosting donor and 2027 funding period not committed',
        'Long-term volunteer succession agreement pending',
      ],
    },
    intake: {
      enabled: false,
      pausedReason: 'Local anonymous flyer creation is active; public upload intake is not enabled.',
      maxSubmissionsPerOrg: 25,
      maxSubmissionBytes: 1024 * 1024,
      maxOrgStorageBytes: 10 * 1024 * 1024,
      allowedFormats: ['svg', 'png', 'pdf'],
      retentionDays: 14,
      requireReviewBeforeRelease: true,
    },
    assets: [
      {
        id: 'arts-mark-svg',
        label: 'Harbour Arts Public Wordmark',
        mimeType: 'image/svg+xml',
        visibility: 'public',
        licence: 'CC-BY-4.0',
        altText: 'Harbour Neighbourhood Arts geometric emblem',
        lowBandwidthBytes: 210,
        content: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 40"><rect width="120" height="40" fill="#1f6f54"/><text x="10" y="25" fill="#fff">Harbour Arts</text></svg>',
      },
      {
        id: 'arts-private-donor-kit',
        label: 'Internal Grant Budget Template (PRIVATE)',
        mimeType: 'image/svg+xml',
        licence: 'Internal Only',
        altText: 'Private internal grant document',
        lowBandwidthBytes: 120,
        content: '<svg xmlns="http://www.w3.org/2000/svg"><text>CONFIDENTIAL ARTS INTERNAL</text></svg>',
        visibility: 'private',
      },
    ],
    privateOverlays: [
      { toolId: 'event-flyer', lockedFields: { internalCostCode: 'ARTS-991' }, internalOnly: true },
    ],
    internalProjects: [
      { id: 'proj-arts-internal-1', name: 'Board Finance Deck 2027', confidentialNotes: 'DO NOT EXPOSE' },
    ],
    staffRoster: [
      { id: 'staff-arts-1', name: 'Amina Patel', email: 'amina@arts.harbour-example.invalid', role: 'coordinator' },
    ],
    initialRecipientOwner: {
      id: 'owner-arts-1',
      displayName: 'Amina Patel (Arts Volunteer Owner)',
    },
  };

  const harbourTransit: OrganisationPackSource = {
    schemaVersion: BRANDED_SERVICE_SCHEMA_VERSION,
    orgSlug: 'harbour-transit',
    organisationName: 'Harbour Neighbourhood Transit',
    tagline: 'Open source transit map community meetup graphics with scoped review.',
    domain: 'transit.harbour-example.invalid',
    locale: 'en',
    translations: [
      {
        locale: 'en',
        direction: 'ltr',
        heading: 'Submit a meetup graphic',
        taskSummary: 'Create a meetup graphic or submit one for maintainer review before publication.',
        localAuthoringLabel: 'Draft graphic locally',
        submissionLabel: 'Submit meetup graphic for review',
        sharedDeviceExitLabel: 'Clear shared device session',
        staffEntranceLabel: 'Maintainer entrance',
      },
      {
        locale: 'es',
        direction: 'ltr',
        heading: 'Enviar un gráfico de encuentro',
        taskSummary: 'Crea un gráfico localmente o envíalo para revisión del equipo antes de su publicación.',
        localAuthoringLabel: 'Crear borrador local',
        submissionLabel: 'Enviar gráfico para revisión',
        sharedDeviceExitLabel: 'Borrar sesión en dispositivo compartido',
        staffEntranceLabel: 'Entrada para responsables',
      },
    ],
    theme: {
      primaryColor: '#1d4ed8',
      surfaceColor: '#f5f8ff',
      textColor: '#0f172a',
      logoAssetId: 'transit-mark-svg',
      lowBandwidthDefault: true,
    },
    contact: {
      supportEmail: 'maintainers@transit.harbour-example.invalid',
      helpUrl: 'https://transit.harbour-example.invalid/help',
      accessibilityContact: 'a11y@transit.harbour-example.invalid',
      responseExpectation: 'Open source maintainers review submissions within 5 days.',
    },
    approvedToolIds: ['meetup-card', 'qr-code'],
    exampleTasks: [
      {
        id: 'local-meetup-draft',
        title: 'Draft a meetup flyer locally',
        mode: 'local-anonymous',
        toolId: 'meetup-card',
        summary: 'Draft and download a meetup graphic on your own device without uploading anything.',
        printableInstructions: [
          '1. Choose Draft graphic locally to work offline.',
          '2. Fill in meetup topic, time, and accessible alt text.',
          '3. Download the result directly to your device.',
        ],
        accessibleAlternative: 'Accessible text-only meetup announcement.',
        offlineCapable: true,
        requiresServerUpload: false,
      },
      {
        id: 'submit-meetup-graphic',
        title: 'Submit a meetup graphic',
        mode: 'scoped-submission',
        toolId: 'meetup-card',
        summary: 'Submit one finished meetup graphic with alt text for maintainer review before public release.',
        printableInstructions: [
          '1. Prepare an SVG, PNG, PDF, or WebP meetup graphic with alt text.',
          '2. Submit the file; no account or personal contact details are required.',
          '3. Save your private status token to check review progress without browsing other submissions.',
        ],
        accessibleAlternative: 'Accessible status lookup page with plain-language review state and alt-text requirement.',
        offlineCapable: false,
        requiresServerUpload: true,
      },
    ],
    firstUsePolicy: {
      organisationName: 'Harbour Neighbourhood Transit',
      task: 'Submit a meetup graphic',
      staysLocal: 'Drafts made in local mode stay on your device until you explicitly choose to submit.',
      sentToServer: 'Only the graphic title, alt text, format, and graphic bytes are sent when you submit. No account or personal email is collected.',
      whoSeesIt: 'Only Harbour Neighbourhood Transit maintainers see pending submissions. Approved graphics appear on the public released list.',
      retentionDays: 30,
      whereToGetHelp: 'Email maintainers@transit.harbour-example.invalid or visit https://transit.harbour-example.invalid/help',
      sharedDeviceExit: 'Save your status token privately and select Clear shared device session before leaving.',
      separateStaffEntrance: 'Maintainers review submissions through the separate staff entrance. Public visitors cannot browse internal work.',
    },
    governance: {
      commitmentStatus: 'uncommitted-future-pilot',
      notice: UNCOMMITTED_PILOT_NOTICE,
      brandAuthority: 'Fictional Harbour Neighbourhood Transit OSS steering group (synthetic test record).',
      assetLicences: 'MPL-2.0 and CC0 transit pictograms cleared for public use.',
      hostingCosts: 'Synthetic estimate only; no hosting or donation committed.',
      maintenanceOwner: 'Harbour Neighbourhood Transit release team.',
      supportBoundaries: 'Maintainers respond to meetup graphic reviews only.',
      dataResponsibilities: 'Minimal submission fields only; unreviewed items expire automatically after retention window.',
      moderation: 'Mandatory maintainer review before any submission becomes public; intake can be paused anytime.',
      accessibility: 'Alt text required on every submission; keyboard and screen-reader accessible status page.',
      updates: 'Tracked against pinned upstream Work releases.',
      exitRoute: 'Self-service owner transfer, export, restore rehearsal, and clean retirement without donor credentials.',
      operationalCost: {
        estimatedMonthlyHostingUsd: 24,
        estimatedAdminHoursPerMonth: 3,
        currency: 'USD',
        notes: 'Illustrative synthetic estimate including bounded submission storage.',
      },
      unresolvedCommitments: [
        'No real open source project committed',
        'Abuse escalation rotation not staffed',
        '2027 pilot go/no-go review pending',
      ],
    },
    intake: {
      enabled: true,
      pausedReason: null,
      maxSubmissionsPerOrg: 5,
      maxSubmissionBytes: 512 * 1024,
      maxOrgStorageBytes: 2 * 1024 * 1024,
      allowedFormats: ['svg', 'png', 'pdf', 'webp'],
      retentionDays: 30,
      requireReviewBeforeRelease: true,
    },
    assets: [
      {
        id: 'transit-mark-svg',
        label: 'Harbour Transit Public Emblem',
        mimeType: 'image/svg+xml',
        visibility: 'public',
        licence: 'CC0-1.0',
        altText: 'Harbour Neighbourhood Transit route emblem',
        lowBandwidthBytes: 224,
        content: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 40"><rect width="120" height="40" fill="#1d4ed8"/><text x="10" y="25" fill="#fff">Harbour Transit</text></svg>',
      },
      {
        id: 'transit-private-roadmap',
        label: 'Private Security Escalation Chart (PRIVATE)',
        mimeType: 'image/svg+xml',
        licence: 'Internal Only',
        altText: 'Private transit security chart',
        lowBandwidthBytes: 140,
        content: '<svg xmlns="http://www.w3.org/2000/svg"><text>CONFIDENTIAL TRANSIT INTERNAL</text></svg>',
        visibility: 'private',
      },
    ],
    privateOverlays: [
      { toolId: 'meetup-card', lockedFields: { sponsorKey: 'TRANSIT-INTERNAL-7' }, internalOnly: true },
    ],
    internalProjects: [
      { id: 'proj-transit-internal-1', name: 'Private Incident Playbook', confidentialNotes: 'STAFF ONLY' },
    ],
    staffRoster: [
      { id: 'staff-transit-1', name: 'Devon Brooks', email: 'devon@transit.harbour-example.invalid', role: 'maintainer' },
    ],
    initialRecipientOwner: {
      id: 'owner-transit-1',
      displayName: 'Devon Brooks (Transit Maintainer Owner)',
    },
  };

  return [harbourArts, harbourTransit];
}
