/**
 * The org-config payload - the ONE polled document a connected shell applies
 * (plans/01 §6). Everything a client needs to know about who it is and what
 * policy applies, pre-filtered for the caller's groups; ETag'd via
 * policyVersion so quiet polls are 304s.
 */
import { canonicalJson, sha256Hex } from '../lib/crypto.ts';
import { resolveAiPolicy, type AiPolicy } from './ai.ts';
import { renderCapabilities, type RenderCapabilities } from '../render/capabilities.ts';
import { approvalArtifactPolicy } from '../approvals/export-review.ts';
import { REVIEW_CONVERSATION_CAPABILITIES, type ReviewConversationCapabilities } from '../approvals/conversation.ts';
import { TRANSFER_PART_BYTES } from '../uploads/parts.ts';
import { filterInputs, resolveInputAccess, toolVisibleWithGrants, type ToolOverlay, type ResolvedAccess } from './overlay.ts';
import { evaluate, grantDecision, mayActOnSomeApproval, mayEditCollab, type Grant, type Role, type RoleGroups } from '../rbac/evaluate.ts';
import { resolveFeatureFlags, flagGovernanceForVersion, isGroupScopedFlag, type FlagGovernance, type ResolvedFlag } from './feature-flags.ts';
import { brandPagesConfig } from '../brand-pages/types.ts';
import { BRAND_EDIT_MAX_BYTES } from '../brand/edit-document.ts';
import { projectInjectables, flagInjectableGovernance, injectablesForVersion } from '../injectables/registry.ts';
import type { InjectableRecord } from '../injectables/types.ts';
import { passwordIdpOf, type InstanceConfig } from '../config/instance.ts';
import type { UserRecord } from '../store/types.ts';
import { destinationAvailableTo, destinationDescriptor, destinationVersion } from '../delivery/destinations.ts';
import type { ConfigDeliveryDestination, DeliveryDestinationDescriptor } from '../delivery/types.ts';
import { MAX_INVITE_TTL_HOURS, invitePolicyForClient, mayInviteNewPeople, resolveInvitePolicy } from './invites.ts';
import type { ProjectMemberRole } from '../store/types.ts';
import { resolveSharingPolicy, type InstanceShareRole } from './sharing.ts';
import { projectFirstExperience, type FirstExperiencePolicy, type OrgFirstExperience } from './first-experience.ts';
import { isProgrammeScoped } from '../programmes/types.ts';

/** Actions whose yes/no the shell needs to render honest controls (e.g. the
 *  export button becoming "Save / Request approval"). Evaluated server-side;
 *  the server remains the boundary - these bits are UI truth, not security.
 *
 *  `collab.join`/`collab.edit` (OSS plans/100 §7 item 7) are what makes the
 *  shell's collab affordances honest instead of trial-and-error: `collab.join`
 *  mirrors `session.view` (rbac/evaluate.ts ROLE_ACTIONS - a room's read gate
 *  is project visibility, same as any other session read); `collab.edit` is
 *  computed below via `mayEditCollab`, NOT the generic per-action evaluate()
 *  every other entry here uses - it is `session.edit` itself, by construction,
 *  so it can never disagree with the gateway's writer decision (see
 *  `mayEditCollab`'s own doc comment and `server/src/collab/gateway.ts`). */
/** Client actions a grant may scope to one tool (`tool:<id>`), so org-config
 *  answers them per tool as well as for the whole deployment. */
const TOOL_SCOPED_ACTIONS = ['export.download', 'export.request'] as const;

const CLIENT_ACTIONS = [
  'export.download', 'export.request', 'export.server',
  'link.create', 'link.create-guest',
  'session.create', 'session.edit', 'session.share',
  // The shell's "Save to a team project" offers "New project" only when this
  // is true; POST /api/v1/projects stays the boundary.
  'project.create',
  // "Publish to this instance" for a brand page; POST /api/v1/brand-pages stays the boundary.
  'brand.page.publish',
  // "Edit for this instance" on a managed design system; the /api/v1/brand/edits routes stay the boundary.
  'brand.edit',
  // "New group" in the share dialog (lolly plan 299); off when the instance
  // turns user-made groups off. POST /api/v1/share-groups stays the boundary.
  'group.create',
  'collab.join', 'collab.edit',
  // plans/31 §3: the shell's "Submit to this instance" affordance on a user's
  // own uploads is dormant by ABSENCE - a public build sees no org-config at
  // all, so the bit is simply never there and the action never renders.
  'catalog.submit', 'catalog.submit.direct',
  // Organization-owned targets only. Personal send targets remain device-local
  // and never enter this permission or payload.
  'delivery.create',
] as const;

/** A resolved access as the app receives it: what the input does, never who
 *  decided it or why. */
function withoutAttribution(access: ResolvedAccess): ResolvedAccess {
  const { by: _by, reason: _reason, ...rest } = access;
  return rest;
}

export interface ProfileFieldPolicy {
  mode: 'editable' | 'locked' | 'hidden';
  source?: 'idp';
  value?: unknown;
}

export interface OrgConfigPayload {
  ai: AiPolicy;
  instance: { name: string };
  /** The view the shell opens on at the bare app address
   *  (`instance.homeView`). Absent when the deployment sets none, so the shell
   *  keeps its own default. Deployment-scoped, the same for every caller. */
  home?: 'tools' | 'projects';
  homeUrl?: string;
  /** First-use experience settings (featured tools/utilities before first favourite,
   *  starting or locked theme/view, and welcome notice). Omitted when all settings
   *  are at built-in defaults. */
  firstExperience?: OrgFirstExperience;
  session: {
    sub: string;
    email: string;
    name: string;
    groups: string[];
    role: string;
  };
  profilePolicy: Record<string, ProfileFieldPolicy>;
  /** Per-tool policy for THIS caller: hidden tools absent; locked/choice inputs
   *  annotated; `hidden` names the input ids the shell must not render. */
  tools: Record<string, {
    inputs?: Array<{ id: string; access?: ResolvedAccess }>;
    hidden?: string[];
    /** The approval chain bound to this tool's outputs (overlay enforce.escalation),
     *  when one applies - the shell offers "Request approval" and submits against it. */
    approvalChain?: string;
    /** Server-export formats policy allows for THIS tool (overlay enforce.formats
     *  ∩ what the deployment can produce - plans/23 §3.A). Absent ⇒ no per-tool
     *  restriction; everything in `render.formats` is offered. */
    formats?: string[];
    /** This tool's own answer for an export action, present only where it differs
     *  from the deployment-wide `can` bit: a grant naming `tool:<id>` decides it
     *  (plans/82 fault C). The app reads this before the global bit. */
    can?: Partial<Record<(typeof TOOL_SCOPED_ACTIONS)[number], boolean>>;
    /** Values the tool starts from for this caller (plans/82 M3): the overlay's
     *  group defaults, then the company values its bindings name. Below a
     *  template's own values and the person's own. */
    defaults?: Record<string, unknown>;
    /** Inputs that take the caller's company values, by company field, so the
     *  app can switch a `logo` binding with the mode. */
    bindings?: Record<string, string>;
  }>;
  /** The caller's partner company and programme (plans/82 M3), for programme
   *  members only. The logo ids are catalog assets the caller already receives. */
  partner?: OrgConfigPartner;
  /** True when the caller reaches this workspace through a partner programme
   *  (`isProgrammeScoped`), so the app keeps their home to what is published to
   *  them (plans/82 M6). It says how the person reaches the workspace, never which
   *  workspace. Absent for everyone else, and on older servers. */
  programmeScoped?: true;
  /** Permission bits for this caller (CLIENT_ACTIONS), for honest UI. */
  can: Record<string, boolean>;
  /** What the shell may offer when this caller creates a team project:
   *  `groups` are the caller's own effective groups that make sense as a
   *  project's visibility (see `sharingGroupsOf`), sorted. Empty means the
   *  caller can only make a private project. UI truth only: the projects
   *  routes accept any group name and stay the boundary. `projectFiles` says
   *  whether shared project files (plans/74) are on: policy allows them and
   *  the store keeps them. When false the file routes answer 404. */
  sharing: {
    groups: string[]; projectFiles: boolean; fieldRequests?: true;
    /** The sharing limits (lolly plan 299 M1, `policy.sharing`), so the share
     *  dialog offers only what the server accepts. */
    instance: { enabled: boolean; maxRole: InstanceShareRole }; customGroups: boolean; maxGrantDays: number | null;
  };
  /** Present when this caller may send a request with its exported file, and how
   *  large that file may be (approvals/export-review.ts). Absent, a shell sends the
   *  older request and says the file is not attached. */
  /** `match` says POST /api/v1/approvals/match answers, so a shell can show where its inputs stand. */
  approvals?: { exportReview: { maxFileBytes: number; partBytes: number; match: true; recordInCredentials?: boolean } };
  /** Present when this caller may participate in open review conversations (waiting_for_proof, changes_requested, anchored comments, revisions). */
  reviewConversations?: ReviewConversationCapabilities;
  /** Present when this instance serves brand pages and this caller may publish one.
   *  `approval` says a chain must approve each revision before it goes live. */
  brandPages?: { maxBundleBytes: number; maxFileBytes: number; partBytes: number; approval: boolean };
  /** Present only for someone who may send an edit here. */
  brandEdits?: { maxDocumentBytes: number; approval: boolean };
  /** The invite limits (plans/74 `policy.invites`), so the shell offers only
   *  the roles and domains the server accepts and a truthful expiry. Whether
   *  this caller may invite new people at all is `can['user.invite']`.
   *  `passwordSetup` says whether this caller may let an invitation set a
   *  password from its link (`maySetPasswordFromLink`), and `passwordDomains`
   *  the domains whose invitations start with that ticked (plans/74 invite
   *  spec 2.8). */
  invites: {
    domains: string[]; maxTtlHours: number; projectRoles: ProjectMemberRole[];
    passwordSetup: boolean; passwordDomains: string[];
    /** Whether this caller may let new people create an account from a link they share. */
    links: boolean;
    /** The longest such a link may last when this caller makes it (`inviteLinkMaxHours`). */
    linkMaxHours: number;
  };
  /** Which access requests a member may file here (`policy.requests`): with
   *  `project` false the shell offers no "Ask for access" or "Ask to edit". */
  requests: { project: boolean };
  /** What this deployment can render server-side (plans/23 §3.A) - shells gray
   *  out or hide exports not offered here instead of discovering the limit by
   *  501/400. Deployment-scoped, same for every caller; the render route stays
   *  the boundary. Folded into policyVersion so enabling a worker moves the
   *  ETag and connected shells re-fetch instead of sitting on a stale 304. */
  render: RenderCapabilities;
  /** Control-plane governance for the shell's per-user feature flags, by flag id:
   *  the resolved default (applied when the user hasn't set the flag) and whether
   *  the toggle is hidden, for THIS caller: an organisation's flag service, then
   *  the caller's group rules, then the instance setting (policy/feature-flags.ts).
   *  Flag-kind injectables (plans/19) merge in here, so the shell needs no new
   *  path for them, and the shell never learns which source decided. */
  featureFlags: Record<string, ResolvedFlag>;
  /** The injectables visible to THIS caller (plans/19) - declarative descriptors
   *  the shell consumes: tools, typed catalog resources, and UI chrome (flag-kind
   *  ones ride `featureFlags` above). Group-scoped; genuinely-hidden ones absent. */
  injectables: Array<Record<string, unknown>>;
  /** Fixed organization targets visible to THIS caller; no provider options,
   *  credential references, bucket names or paths cross the boundary. */
  destinations: DeliveryDestinationDescriptor[];
  telemetry: { level: string; attribution: string; consented: boolean };
  inboxUnread: number;
  policyVersion: string;
}

export interface OrgConfigPartner {
  company?: {
    id: string; name: string; revision: number;
    logos: { light?: string; dark?: string; mark?: string };
    kit?: { id: string; revision: number; label: string };
    website?: string; contact?: { name?: string; email?: string; phone?: string };
    address?: string; currency?: string; taxNote?: string;
  };
  programme?: { id: string; name: string };
  /** When this partner's access through a programme ends (plans/82 M5): the
   *  earliest of their membership end dates and the scheduled ends they are
   *  told about, and the programme it ends through. */
  accessEndsAt?: string;
  accessEndsThrough?: { id: string; name: string };
}

/** SUSE-decided default profile policy: identity fields lock to the IdP (plans/04 §2). */
export function defaultProfilePolicy(user: UserRecord): Record<string, ProfileFieldPolicy> {
  const lock = (value: unknown): ProfileFieldPolicy => ({ mode: 'locked', source: 'idp', value });
  const policy: Record<string, ProfileFieldPolicy> = {
    firstname: lock(user.firstname ?? ''),
    lastname: lock(user.lastname ?? ''),
    email: lock(user.email),
    useDetails: { mode: 'hidden', value: true },
    featureFlags: { mode: 'hidden' },
  };
  if (user.title !== undefined) policy.title = lock(user.title);
  return policy;
}

/** The roles that see every project (rbac/project-access.ts `canSeeProject`). */
const VISIBILITY_BYPASS_ROLES = ['owner', 'admin'] as const;

/**
 * The caller's groups that are usable as a project's visibility: their
 * effective groups (idp and local) minus every group that grants the admin or
 * owner role. Admins and owners already see every project, so sharing with
 * one of their groups adds nobody, and offering it would only put noise in the
 * picker. Every other role group stays: approvers, authors, members and
 * viewers see a team project only through its groups, so a project shared
 * with the author group reaches real people. Which names grant admin or owner
 * follows `roleFromGroups` (rbac/evaluate.ts): the names listed for the role
 * in `idp.roleGroups`, or the literal role name when that role is unmapped.
 * Sorted and de-duplicated so the payload, and the version hash it feeds, are
 * stable.
 */
export function sharingGroupsOf(groups: readonly string[], roleGroups: RoleGroups | undefined): string[] {
  const excluded = new Set<string>();
  for (const role of VISIBILITY_BYPASS_ROLES) {
    for (const name of roleGroups?.[role] ?? [role]) excluded.add(name);
  }
  return [...new Set(groups)]
    // A name with outer whitespace could never match: the projects routes trim
    // visibility groups, so offering one would share with a group nobody holds.
    .filter((g) => typeof g === 'string' && g.length > 0 && g === g.trim() && !excluded.has(g))
    .sort();
}

export function policyVersionOf(
  overlays: Map<string, ToolOverlay>,
  profilePolicy: Record<string, ProfileFieldPolicy>,
  flagGovernance?: Map<string, FlagGovernance>,
  injectables?: Map<string, InjectableRecord>,
  render?: RenderCapabilities,
  nearbyEnabled: boolean = true,
  deliveryDestinations: ConfigDeliveryDestination[] = [],
  grants: Grant[] = [],
  ai: AiPolicy = resolveAiPolicy(undefined, new Map()),
  member?: { groups: readonly string[]; role: string; sharingGroups: readonly string[]; flagService?: ReadonlyMap<string, boolean>; partner?: OrgConfigPartner; toolStarts?: unknown; programmeScoped?: true },
  /** Deployment settings that move `can` bits or payload blocks for every
   *  caller: the invite policy, whether guest links are on and the home view
   *  (`instance.homeView`). Absent for
   *  callers that hash policy only, so their versions are unchanged. */
  deployment?: {
    invites: unknown; guestLinks: boolean; sharing?: unknown; liveCollab?: false; projectFiles?: true; home?: 'tools' | 'projects'; homeUrl?: string;
    passwordSignIn?: true; projectRequests?: false; brandPages?: { maxBundleBytes: number; maxFileBytes: number; approval: boolean };
    brandEdits?: { approval: boolean }; firstExperience?: OrgFirstExperience;
  },
): string {
  const doc = {
    ai,
    ...(deployment ? { deployment } : {}),
    // The caller's own membership: `session.groups`, `session.role`, `can` and
    // `sharing.groups` all derive from it, and a local group or SCIM change can
    // move it without any policy edit, so it must move the hash or the shell
    // sits on a 304 with stale bits. Absent for callers that hash policy only
    // (the render cache key), so their versions are unchanged.
    ...(member ? {
      member: {
        groups: [...member.groups].sort(), role: member.role, sharingGroups: [...member.sharingGroups],
        // The flag service's answers move without any edit in Work, so they
        // must move the hash too. Present only when a service is configured,
        // so deployments without one keep their version.
        ...(member.flagService ? { flagService: [...member.flagService].sort(([a], [b]) => a.localeCompare(b)) } : {}),
        // A partner's company details and the values its tools start from move
        // with a profile save, not a policy edit (plans/82 M3). Present only
        // when set, so other callers keep their version.
        ...(member.partner ? { partner: member.partner } : {}),
        ...(member.toolStarts ? { toolStarts: member.toolStarts } : {}),
        // Rides the payload, so it rides the version (plans/82 M6). Present only
        // for a programme member, so other callers keep their version.
        ...(member.programmeScoped ? { programmeScoped: true } : {}),
      },
    } : {}),
    overlays: [...overlays.values()].sort((a, b) => a.toolId.localeCompare(b.toolId)),
    profilePolicy,
    featureFlags: flagGovernance ? flagGovernanceForVersion(flagGovernance) : [],
    // Any authored change to the injected set (publish/replace/revoke/re-scope)
    // moves the hash, so connected shells re-fetch on their next poll.
    injectables: injectables ? injectablesForVersion(injectables.values()) : [],
    // The render-capability block is part of the payload, so it must be part of
    // the version: without this term, enabling/disabling the Chromium worker
    // would leave every connected shell on a 304 with a stale capability set
    // until an unrelated policy edit happened to move the hash (plans/23 §3.A).
    render: render ?? renderCapabilities(false),
    // Same reasoning as render: `can['collab.nearby']` rides in the payload, so an
    // admin toggling policy.nearby.enabled must move the hash or connected shells
    // sit on a stale 304 with the wrong capability (plans/26 §8).
    nearby: nearbyEnabled,
    // Only public semantics enter the hash. Credential env-var names are not
    // client data, and rotating a key does not change what a destination means.
    deliveryDestinations: deliveryDestinations.map((destination) => ({
      id: destination.id,
      enabled: destination.enabled === true,
      version: destinationVersion(destination),
    })).sort((a, b) => a.id.localeCompare(b.id)),
    // `can` and destination visibility are grant-derived. Without this term a
    // deny-wins change could leave a polling shell on a stale 304.
    grants: grants.map((grant) => ({ ...grant })).sort((a, b) =>
      `${a.principal}\u0000${a.action}\u0000${a.resource}\u0000${a.effect}`.localeCompare(
        `${b.principal}\u0000${b.action}\u0000${b.resource}\u0000${b.effect}`,
      )),
  };
  return sha256Hex(canonicalJson(doc)).slice(0, 16);
}

/** Whether email and password sign-in is configured (`passwordIdpOf`). The
 *  partial configs some unit fixtures build carry no `idp.additional`. */
const passwordSignInOn = (config: Pick<InstanceConfig, 'idp'>): boolean =>
  Array.isArray(config.idp?.additional) && !!passwordIdpOf(config);

/**
 * Whether `user` may let an invitation set a password from its link (plans/74
 * invite spec 2.6 and 4.8 rule 14). Whoever holds such a link can set the
 * password for the address and so sign in as it, which makes the link a
 * credential: only an admin or owner who holds `user.invite` may ask for one,
 * the bar `POST /api/v1/admin/password-links` sets for a password link, and
 * only while email and password sign-in is configured. Like that route, it
 * takes a person: a service token (an `svc_` account) never qualifies, so a
 * script cannot hand out credentials. The invitation routes ask this before
 * they store the flag, and org-config passes it to the shell as
 * `invites.passwordSetup`, so the tick and the route never disagree. The
 * invite page asks again, of the issuer, when the link is used.
 */
export function maySetPasswordFromLink(
  config: Pick<InstanceConfig, 'idp'>, user: Pick<UserRecord, 'id' | 'groups' | 'role'>, grants: Grant[],
): boolean {
  if (!passwordSignInOn(config) || user.id.startsWith('svc_') || (user.role !== 'admin' && user.role !== 'owner')) return false;
  return evaluate({ userId: user.id, groups: user.groups, role: user.role as Role }, 'user.invite', ['*'], grants);
}

/**
 * Whether this person may make open invite links (access/join-links.ts): they
 * may invite new people, invitations let people in here, and a sign-in is
 * configured that proves an address, which email and password does not. It
 * takes a person, never a service token. org-config passes it to the shell as
 * `invites.links`, and each use of a link asks it again of its maker.
 */
export function mayMakeInviteLinks(
  config: Pick<InstanceConfig, 'idp' | 'policy'>, user: Pick<UserRecord, 'id' | 'groups' | 'role'>, grants: Grant[],
): boolean {
  return !user.id.startsWith('svc_') && config.idp?.admission?.invitations !== false
    && (!!config.idp?.issuer || (config.idp?.additional ?? []).some((a) => a.kind !== 'password'))
    && mayInviteNewPeople(user, grants, resolveInvitePolicy(config.policy.invites));
}

/**
 * How long an invite link this person makes may last. Whoever holds
 * `user.invite` sets the end, as in the console. Someone who may invite only
 * because `policy.invites.allow` is `members` stays within `maxTtlHours`, as
 * with the invitations they send from a project.
 */
export function inviteLinkMaxHours(
  config: Pick<InstanceConfig, 'policy'>, user: Pick<UserRecord, 'id' | 'groups' | 'role'>, grants: Grant[],
): number {
  return evaluate({ userId: user.id, groups: user.groups, role: user.role as Role }, 'user.invite', ['*'], grants)
    ? MAX_INVITE_TTL_HOURS : resolveInvitePolicy(config.policy.invites).maxTtlHours;
}

/** The input ids an overlay names in its own rules, minus the '*' default. */
function namedInputsOf(overlay: ToolOverlay): Array<{ id: string }> {
  return Object.keys(overlay.inputAccess ?? {})
    .filter((id) => id !== '*')
    .map((id) => ({ id }));
}

export function assembleOrgConfig(opts: {
  config: InstanceConfig;
  user: UserRecord;
  overlays: Map<string, ToolOverlay>;
  grants?: Grant[];
  /** Declared inputs per tool id, from the pack's tool manifests (id is enough here). */
  toolInputs?: Map<string, Array<{ id: string }> | null>;
  /** Control-plane feature-flag governance (defaults, visibility, group rules). */
  flagGovernance?: Map<string, FlagGovernance>;
  /** The organisation's flag service's answers for this caller (policy/ofrep.ts),
   *  by flag id. Absent when no service is configured; a flag missing from the
   *  map stays on Work's governed value. */
  flagService?: ReadonlyMap<string, boolean>;
  /** The published injectables (plans/19), projected per-caller below. */
  injectables?: Map<string, InjectableRecord>;
  /** What the deployment can render (renderCapabilities(workerConfigured) - 
   *  app.ts computes it beside its worker resolution). Absent ⇒ the light
   *  default (no worker), which is truthful for unit fixtures; the one
   *  production caller always passes the resolved value. */
  render?: RenderCapabilities;
  /** False when this process runs no collab gateway (a Vercel function), so the
   *  collab bits say no instead of offering rooms that cannot connect. Absent
   *  means a gateway runs. */
  liveCollab?: boolean;
  /** Whether shared project files are on (projects/files.ts
   *  `projectFilesEnabled`). Absent means off. */
  projectFiles?: boolean;
  /** This server can write an approval into an approved file's Content Credentials. */
  approvalRecording?: boolean;
  /** This deployment can keep a manager's edit. Absent means it cannot. */
  brandEdits?: { approval: boolean } | null;
  /** The caller's partner company and programme (plans/82 M3). */
  partner?: OrgConfigPartner;
  /** Per tool, the values it starts from and the inputs bound to company fields. */
  toolStarts?: Map<string, { defaults: Record<string, unknown>; bindings?: Record<string, string> }>;
  /** Published rules tools the caller's feed carries (plans/82 M3): listed for
   *  them whatever the tool grants say, since a grant never names one. */
  publishedTools?: ReadonlySet<string>;
  /** Admin-configured first-use experience policy. */
  firstExperience?: FirstExperiencePolicy | null;
  inboxUnread: number;
}): OrgConfigPayload {
  const { config, user, overlays, inboxUnread } = opts;
  const render = opts.render ?? renderCapabilities(false);
  const flagGovernance = opts.flagGovernance ?? new Map<string, FlagGovernance>();
  const injectables = opts.injectables ?? new Map<string, InjectableRecord>();
  const grants = opts.grants ?? [];
  const principal = { userId: user.id, groups: user.groups, role: user.role as Role };
  const programmeScoped = isProgrammeScoped(user.groups, user.role);
  const profilePolicy = defaultProfilePolicy(user);
  const sharingGroups = sharingGroupsOf(user.groups, config.idp?.roleGroups);
  const sharingPolicy = resolveSharingPolicy(config.policy.sharing);
  const tools: OrgConfigPayload['tools'] = {};
  for (const [toolId, overlay] of overlays) {
    // Visibility is overlay OR an explicit per-user/group tool.use ALLOW grant
    // (so a grant surfaces a tool outside the caller's groups); a matching DENY
    // wins over both, and over the role default. The tool feed and the tool
    // files ask the same toolVisibleWithGrants, so a tool absent here is absent
    // there too. Genuinely-hidden tools stay ABSENT - the caller never learns.
    if (!opts.publishedTools?.has(toolId) && !toolVisibleWithGrants(overlay, toolId, principal, grants)) continue;
    // Without a readable manifest the overlay's own rule keys stand in for the
    // declared list: a lock or a hide the operator wrote by id still reaches
    // the shell. Only a '*' rule needs the manifest to expand, and that miss is
    // reported where it happens (readToolInputs), not swallowed here.
    const declared = opts.toolInputs?.get(toolId) ?? namedInputsOf(overlay);
    const entry: OrgConfigPayload['tools'][string] = {};
    if (declared) {
      const filtered = filterInputs(declared, overlay, user.groups);
      // Only ship annotations - plain editable inputs need no policy row. The
      // overlay's name and the rule's reason stay off this wire: the app shows a
      // locked input with no line naming the rule (plans/82, Andy's standing rule
      // that locks stay invisible to the person making the asset). The console
      // and an agent's 422 INPUT_LOCKED still carry them.
      const annotated = filtered.flatMap((i) => i.access ? [{ ...i, access: withoutAttribution(i.access) }] : []);
      if (annotated.length) entry.inputs = annotated;
      const hidden = declared
        .filter((i) => resolveInputAccess(overlay, i.id, user.groups).level === 'hidden')
        .map((i) => i.id);
      if (hidden.length) entry.hidden = hidden;
    }
    if (overlay.enforce?.escalation) entry.approvalChain = overlay.enforce.escalation;
    // Intersected with the deployment's formats for honesty: an overlay may name
    // a format this deploy lacks, and offering it would put the 400 back in the
    // user's path. An empty intersection ships as [] - "no server export for
    // this tool" is itself the honest answer. 'jpeg' folds to 'jpg', matching
    // the render gate's normalisation.
    if (overlay.enforce?.formats) {
      entry.formats = overlay.enforce.formats
        .map((f) => (f === 'jpeg' ? 'jpg' : f))
        .filter((f) => render.formats.includes(f));
    }
    // Values the tool starts from (plans/82 M3), for declared, unhidden inputs only.
    const start = opts.toolStarts?.get(toolId);
    if (start) {
      const shown = (id: string) => (!declared || declared.some((i) => i.id === id)) && resolveInputAccess(overlay, id, user.groups).level !== 'hidden';
      const defaults = Object.fromEntries(Object.entries(start.defaults).filter(([id]) => shown(id)));
      const bindings = Object.fromEntries(Object.entries(start.bindings ?? {}).filter(([id]) => shown(id)));
      if (Object.keys(defaults).length) entry.defaults = defaults;
      if (Object.keys(bindings).length) entry.bindings = bindings;
    }
    tools[toolId] = entry;
  }
  const can: Record<string, boolean> = {};
  for (const action of CLIENT_ACTIONS) {
    // collab.edit is the one bit in this table that is NOT its own action:
    // routing it through mayEditCollab (rather than evaluate(principal,
    // 'collab.edit', …), which would consult grants keyed to a DIFFERENT
    // action string) is what keeps this bit and the gateway's writer
    // decision structurally unable to drift apart.
    can[action] = action === 'collab.edit' ? mayEditCollab(principal, grants) : evaluate(principal, action, ['*'], grants);
  }
  // Per-tool export answers (plans/82 fault C). The deployment-wide bit above is
  // evaluated against '*' only, so a grant naming one tool, the documented "edit
  // but not export" recipe, decided nothing in the app. Each tool a matching
  // grant names gets its own answer when it differs, and only while the tool is
  // visible to this caller, so a hidden tool's id never reaches them.
  const scopedTools = new Set<string>();
  for (const g of grants) {
    if (!(TOOL_SCOPED_ACTIONS as readonly string[]).includes(g.action) || !g.resource.startsWith('tool:')) continue;
    if (grantDecision(principal, g.action, [g.resource], [g]) !== 'none') scopedTools.add(g.resource.slice('tool:'.length));
  }
  for (const toolId of scopedTools) {
    if (!toolVisibleWithGrants(overlays.get(toolId), toolId, principal, grants)) continue;
    const toolCan: Partial<Record<(typeof TOOL_SCOPED_ACTIONS)[number], boolean>> = {};
    for (const action of TOOL_SCOPED_ACTIONS) {
      const answer = evaluate(principal, action, [`tool:${toolId}`, '*'], grants);
      if (answer !== can[action]) toolCan[action] = answer;
    }
    if (Object.keys(toolCan).length) tools[toolId] = { ...tools[toolId], can: toolCan };
  }
  // collab.nearby is a DERIVED bit, not an RBAC action: the instance offers the
  // "likely nearby" grouping (plans/26 §8) only when policy enables it AND the
  // caller could join a collab at all. Never its own action string, so it cannot
  // drift from collab.join - the same discipline the collab.edit note above keeps.
  // `?? true` mirrors the loaded-config default (parseConfig deep-merges nearby in);
  // hand-built test configs that omit `policy.nearby` get the enabled default.
  can['collab.nearby'] = (config.policy.nearby?.enabled ?? true) && can['collab.join'] === true;
  // Without a gateway in this process no room can open, whatever the grants say.
  if (opts.liveCollab === false) {
    can['collab.join'] = false;
    can['collab.edit'] = false;
    can['collab.nearby'] = false;
  }
  // A guest link cannot be minted while the deployment has them switched off
  // (POST /api/v1/links answers GUEST_LINKS_DISABLED), so the bit says so too.
  if (config.policy.guestLinks?.enabled === false) can['link.create-guest'] = false;
  // Inviting new people by email follows `policy.invites.allow`, not the bare
  // action (policy/invites.ts). Project invitations also need manager on the
  // project, which the route checks.
  const invitePolicy = resolveInvitePolicy(config.policy.invites);
  can['user.invite'] = mayInviteNewPeople(user, grants, invitePolicy);
  const invites = {
    ...invitePolicyForClient(invitePolicy),
    passwordSetup: maySetPasswordFromLink(config, user, grants),
    passwordDomains: [...invitePolicy.passwordDomains],
    links: mayMakeInviteLinks(config, user, grants),
    linkMaxHours: inviteLinkMaxHours(config, user, grants),
  };
  const projectRequests = config.policy.requests?.project !== false;
  const destinations = (config.delivery?.destinations ?? [])
    .filter((destination) => destinationAvailableTo(destination, principal, grants))
    .map((destination) => destinationDescriptor(destination, config.delivery?.maxBytes ?? 64 * 1024 * 1024));
  // This bit means "there is somewhere I may deliver", not merely that the
  // caller's broad role contains the action. That keeps narrowly granted
  // viewer/service principals honest and hides a dead affordance when no
  // destination is configured or exposed.
  can['delivery.create'] = destinations.length > 0;
  // User-made groups can be switched off for the whole instance.
  if (!sharingPolicy.customGroups) can['group.create'] = false;
  const approvalArtifacts = approvalArtifactPolicy(config);
  const brandPages = brandPagesConfig(config);
  // Bit and block read the same way: a shell offers publishing only when both hold.
  can['brand.page.publish'] = brandPages.enabled && !!can['brand.page.publish'];
  can['brand.edit'] = !!opts.brandEdits && !!can['brand.edit'];
  const firstExperience = projectFirstExperience(
    opts.firstExperience,
    (id) => !!opts.publishedTools?.has(id) || toolVisibleWithGrants(overlays.get(id), id, principal, grants),
    { programmeScoped },
  );
  return {
    ai: resolveAiPolicy(config.policy.ai, flagGovernance),
    instance: { name: config.instance.name },
    ...(config.instance.homeView ? { home: config.instance.homeView } : {}),
    ...(config.instance.homeUrl ? { homeUrl: config.instance.homeUrl } : {}),
    ...(firstExperience ? { firstExperience } : {}),
    session: {
      sub: user.sub,
      email: user.email,
      name: [user.firstname, user.lastname].filter(Boolean).join(' ') || user.email,
      groups: user.groups,
      role: user.role,
    },
    profilePolicy,
    tools,
    ...(opts.partner ? { partner: opts.partner } : {}),
    ...(programmeScoped ? { programmeScoped: true as const } : {}),
    can,
    ...(approvalArtifacts.enabled && (can['export.request'] || mayActOnSomeApproval(principal, grants)) ? { approvals: { exportReview: { maxFileBytes: approvalArtifacts.maxFileBytes, partBytes: TRANSFER_PART_BYTES, match: true, ...(opts.approvalRecording ? { recordInCredentials: true } : {}) } } } : {}),
    ...(can['export.request'] || mayActOnSomeApproval(principal, grants) ? { reviewConversations: REVIEW_CONVERSATION_CAPABILITIES } : {}),
    ...(can['brand.page.publish'] ? { brandPages: { maxBundleBytes: brandPages.maxBundleBytes, maxFileBytes: brandPages.maxFileBytes, partBytes: TRANSFER_PART_BYTES, approval: !!brandPages.approvalChain } } : {}),
    ...(can['brand.edit'] ? { brandEdits: { maxDocumentBytes: BRAND_EDIT_MAX_BYTES, approval: !!opts.brandEdits?.approval } } : {}),
    sharing: {
      groups: sharingGroups, projectFiles: opts.projectFiles === true,
      ...(config.policy.guestLinks?.enabled === true && evaluate(principal, 'link.create-guest', ['tool:design', '*'], grants) ? { fieldRequests: true as const } : {}),
      instance: { enabled: sharingPolicy.instanceAudience, maxRole: sharingPolicy.instanceMaxRole },
      customGroups: sharingPolicy.customGroups, maxGrantDays: sharingPolicy.maxGrantDays,
    },
    invites,
    requests: { project: projectRequests },
    render,
    // Flag-kind injectables merge into the flag map, but only where the dedicated
    // feature-flag governance has NO explicit opinion - so the two rails never
    // fight and the more-specific governance always wins (plans/19 §3).
    featureFlags: (() => {
      const base = resolveFeatureFlags(flagGovernance, user.groups);
      for (const [flagId, g] of flagInjectableGovernance(injectables.values(), user.groups)) {
        if (!flagGovernance.has(flagId) && flagId in base) base[flagId] = { default: g.default === 'on', hidden: g.hidden };
      }
      // The organisation's flag service decides the default above everything
      // Work holds, which is what it falls back to. Visibility stays Work's,
      // and an instance-only switch (managed AI) is never the service's.
      for (const [flagId, on] of opts.flagService ?? []) {
        if (flagId in base && isGroupScopedFlag(flagId)) base[flagId] = { ...base[flagId]!, default: on };
      }
      return base;
    })(),
    injectables: projectInjectables(injectables.values(), user.groups, programmeScoped),
    destinations,
    telemetry: {
      level: config.policy.telemetry,
      attribution: config.policy.telemetryAttribution,
      consented: user.telemetryConsent === true,
    },
    inboxUnread,
    policyVersion: policyVersionOf(
      overlays, profilePolicy, flagGovernance, injectables, render,
      config.policy.nearby?.enabled ?? true, config.delivery?.destinations ?? [], grants,
      resolveAiPolicy(config.policy.ai, flagGovernance),
      { groups: user.groups, role: user.role, sharingGroups, ...(opts.flagService ? { flagService: opts.flagService } : {}),
        ...(opts.partner ? { partner: opts.partner } : {}),
        ...(opts.toolStarts?.size ? { toolStarts: [...opts.toolStarts].sort(([a], [b]) => a.localeCompare(b)) } : {}),
        ...(programmeScoped ? { programmeScoped: true as const } : {}) },
      {
        invites: invitePolicy, guestLinks: config.policy.guestLinks?.enabled !== false,
        // The sharing limits are part of the payload (lolly plan 299 M1).
        sharing: sharingPolicy,
        // Only present when off, so deployments with a gateway keep their version.
        ...(opts.liveCollab === false ? { liveCollab: false } : {}),
        // Only present when on, so deployments without shared files keep theirs.
        ...(opts.projectFiles === true ? { projectFiles: true as const } : {}),
        // Only present when set, so deployments without a home view keep theirs.
        // Setting one changes the payload, so the version follows it. A shell reads
        // `home` once, at boot, so an open tab keeps its first view until reloaded.
        ...(config.instance.homeView ? { home: config.instance.homeView } : {}),
        ...(config.instance.homeUrl ? { homeUrl: config.instance.homeUrl } : {}),
        // Only present when on, so deployments without brand pages keep theirs.
        ...(brandPages.enabled ? { brandPages: { maxBundleBytes: brandPages.maxBundleBytes, maxFileBytes: brandPages.maxFileBytes, approval: !!brandPages.approvalChain } } : {}),
        // Only present when it can be used, so deployments that cannot keep an edit keep theirs.
        ...(opts.brandEdits ? { brandEdits: { approval: opts.brandEdits.approval } } : {}),
        // `invites.passwordSetup` follows whether password sign-in is on (the
        // caller's role and grants are hashed above), and `requests.project`
        // follows `policy.requests.project`. Each is present only when it
        // differs from the old default, so deployments without password
        // sign-in, or with project requests on, keep their version.
        ...(passwordSignInOn(config) ? { passwordSignIn: true as const } : {}),
        ...(projectRequests ? {} : { projectRequests: false as const }),
        ...(firstExperience ? { firstExperience } : {}),
      },
    ),
  };
}
