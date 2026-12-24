/**
 * Tool policy overlays - per-(input × group) access levels, tool visibility,
 * and the enforcement block (plans/03 §4, parent commercial-build §4.C).
 *
 * Overlays are server-owned data, never a fork of tool.json. Everything here
 * is pure so the same functions serve schema filtering, render-time
 * enforcement (422 INPUT_LOCKED), and catalog feed filtering.
 */

import { grantDecision, viewAsViewerOf, type Grant } from '../rbac/evaluate.ts';
import { isCompanyGroup, isPartnerGroup, isProgrammeGroup, isProgrammeScoped, programmeOfCompany } from '../programmes/types.ts';
import { normalizeBindings } from '../programmes/company-values.ts';

export type AccessLevel = 'editable' | 'choice' | 'locked' | 'hidden';

export interface InputRule {
  groups: string[]; // '*' wildcard allowed
  level: AccessLevel;
  /** For 'locked': the value rendered in place of user input. */
  value?: unknown;
  /** For 'choice': the allowed set. */
  allow?: unknown[];
  /** Free text the author writes for the person who meets this rule ("Legal
   *  signs off headline copy"). Travels with the resolved access into
   *  org-config and into the 422 body, so the shell and an agent can both say
   *  WHY, not just that something is locked. */
  reason?: string;
  /** Who decided this one rule, when it is not the overlay itself: a published
   *  template's name on the overlay a template-scoped render builds
   *  (catalog/templates.ts). Never read from an admin's edit: normalizeOverlay
   *  copies fields by name and leaves this out. */
  by?: string;
}

export interface ToolOverlay {
  toolId: string;
  version: number;
  /** Display name for this overlay, shown to the person a rule applies to
   *  ("Set by Brand guardrails"). Optional: an unnamed overlay attributes
   *  nothing and every surface renders exactly as it did before. */
  name?: string;
  /** input id (or '*' default) → ordered rule list; first group-match wins. */
  inputAccess?: Record<string, InputRule[]>;
  visibility?: { groups: string[] };
  enforce?: {
    formats?: string[];
    /** Content Credentials on this tool's server renders. Absent: signed with the
     *  organisation's identity when the server has one. `org-identity`: a render
     *  that cannot carry that credential is refused. `off`: never signed. */
    c2pa?: 'org-identity' | 'off';
    watermark?: 'until-approved' | 'always' | 'never';
    escalation?: string;
    /** What one approval covers under until-approved (plans/82 M7): absent or
     *  `file` is one file's exact inputs; `template-variants` is every file made
     *  from one version of a published template of this tool, whatever the
     *  inputs the programme may edit or the company fills. Off unless set. */
    approvalCovers?: 'file' | 'template-variants';
  };
  /** Values a tool starts from, per group (plans/82 M3): `[{ groups, values }]`,
   *  most specific group winning (programmes/company-values.ts defaultsFor). The
   *  older flat shape is kept as stored and applies to nothing until it is
   *  saved again as group rules. */
  defaults?: Record<string, unknown> | Array<{ groups: string[]; values: Record<string, unknown> }>;
  /** Inputs that take a partner company's values (plans/82 M3): input id to a
   *  company field, for tools partners open directly. */
  bindings?: Record<string, import('../programmes/company-values.ts').CompanyField>;
}

export interface ResolvedAccess {
  level: AccessLevel;
  value?: unknown;
  allow?: unknown[];
  /** The overlay's display name - who decided this. Absent when the overlay is
   *  unnamed, in which case every consumer renders as it did before. */
  by?: string;
  /** The rule author's free-text reason, when one was written. */
  reason?: string;
}

/**
 * For a partner, which rule decided and why: a company's rule (overriding its
 * own programme's), or a programme's, and the other programmes it was compared
 * with. Only `explainInputAccess` returns it, and only the console's Preview
 * calls that, so no partner, app or agent ever reads it.
 */
export interface AccessWhy {
  scope: 'company' | 'programme';
  /** The company or programme group the deciding rule names. */
  group: string;
  /** For a company rule, its programme's group, when that programme had a rule too. */
  over?: string;
  /** The other programmes' results, each less strict than or as strict as this one. */
  others?: Array<{ group: string; level: AccessLevel }>;
}

const EDITABLE: ResolvedAccess = { level: 'editable' };

function ruleMatches(rule: InputRule, groups: string[]): boolean {
  return rule.groups.includes('*') || rule.groups.some((g) => groups.includes(g));
}

/** An OWN entry of the rule table, or undefined. `inputAccess` is a plain object
 *  parsed from jsonb and `inputId` reaches here from untrusted input (a collab op's
 *  key, a render param name), so a bare member access on it resolves inherited
 *  `Object.prototype` names: `inputAccess['toString']` is a truthy FUNCTION, which
 *  then throws `rules is not iterable` in the loop below. A deny-list of the three
 *  famous keys does not cover `toString`/`valueOf`/`hasOwnProperty`/…; an
 *  own-property check covers all of them by construction, and `Array.isArray`
 *  covers a table whose value is not a rule list at all. */
function rulesFor(table: Record<string, InputRule[]>, key: string): InputRule[] | undefined {
  if (!Object.prototype.hasOwnProperty.call(table, key)) return undefined;
  const rules = table[key];
  return Array.isArray(rules) ? rules : undefined;
}

/**
 * The rule for one input, for a person in these groups (falling back to the
 * '*' input default).
 *
 * Someone with no partner rule that names their groups gets the first matching
 * rule, in the order the overlay was written. For a partner, the rules that
 * name their own programme or company groups decide, whatever their order
 * (plans/82, Andy's decisions 3 and 9, settled with the coordinator
 * 2026-11-06):
 *   - within one programme, a rule for the person's company overrides the
 *     programme's rule: the company is the more specific scope;
 *   - across programmes, the stricter result wins, the way a deny beats an
 *     allow among grants;
 *   - a partner-specific rule beats a generic one (`*`, a staff group).
 * Several rules in one scope are compared stricter-wins too, so no outcome
 * hangs on the order rules were added; only equally strict rules fall back to
 * the overlay's order.
 */
export function resolveInputAccess(
  overlay: ToolOverlay | undefined,
  inputId: string,
  groups: string[],
): ResolvedAccess {
  if (!overlay?.inputAccess) return EDITABLE;
  const rules = rulesFor(overlay.inputAccess, inputId) ?? rulesFor(overlay.inputAccess, '*');
  if (!rules) return EDITABLE;
  const first = rules.find((rule) => ruleMatches(rule, groups));
  if (!first) return EDITABLE;
  const rule = resolvePartnerRule(rules, groups)?.rule ?? first;
  const out: ResolvedAccess = { level: rule.level };
  if ('value' in rule) out.value = rule.value;
  if (rule.allow) out.allow = rule.allow;
  // Attribution rides every MATCHED rule, so "why is this locked?" is
  // answered by the same resolution that locked it and the two can never
  // disagree. Both stay absent when the overlay is unnamed / the rule
  // carries no reason.
  if (rule.by) out.by = rule.by;
  else if (overlay.name) out.by = overlay.name;
  if (rule.reason) out.reason = rule.reason;
  return out;
}

/** Why `resolveInputAccess` gave a partner what it gave, for an admin's
 *  Preview; null when no partner rule decided (the overlay's order did). */
export function explainInputAccess(overlay: ToolOverlay | undefined, inputId: string, groups: string[]): AccessWhy | null {
  if (!overlay?.inputAccess) return null;
  const rules = rulesFor(overlay.inputAccess, inputId) ?? rulesFor(overlay.inputAccess, '*');
  return rules ? resolvePartnerRule(rules, groups)?.why ?? null : null;
}

/** One scope's answer: a programme with its company rules first, or a company
 *  whose programme is not known yet. */
interface ScopePick { rule: InputRule; at: number; scope: 'company' | 'programme'; group: string; over?: string; key: string }

function resolvePartnerRule(rules: InputRule[], groups: string[]): { rule: InputRule; why: AccessWhy } | null {
  const mine = groups.filter(isPartnerGroup);
  if (!mine.length) return null;
  const naming = (g: string) => rules.filter((r) => r.groups.includes(g));
  if (!mine.some((g) => naming(g).length)) return null;
  const at = (r: InputRule) => rules.indexOf(r);
  const programmes = mine.filter(isProgrammeGroup);
  const companies = mine.filter(isCompanyGroup);
  const picks: ScopePick[] = [];
  const placed = new Set<string>();
  for (const p of programmes) {
    const inside = companies.filter((c) => programmeOfCompany(c) === p);
    inside.forEach((c) => placed.add(c));
    const companyRules = [...new Set(inside.flatMap(naming))];
    const ownRules = naming(p);
    if (companyRules.length) {
      const rule = strictest(companyRules);
      const group = inside.find((c) => rule.groups.includes(c)) ?? inside[0]!;
      picks.push({ rule, at: Math.min(...companyRules.map(at)), scope: 'company', group, ...(ownRules.length ? { over: p } : {}), key: p });
    } else if (ownRules.length) {
      picks.push({ rule: strictest(ownRules), at: Math.min(...ownRules.map(at)), scope: 'programme', group: p, key: p });
    }
  }
  // A company whose programme is unknown (or not one of theirs) stands as a
  // scope of its own, compared stricter-wins: never more permissive.
  for (const c of companies.filter((x) => !placed.has(x))) {
    const own = naming(c);
    if (own.length) picks.push({ rule: strictest(own), at: Math.min(...own.map(at)), scope: 'company', group: c, key: c });
  }
  if (!picks.length) return null;
  picks.sort((a, b) => a.at - b.at);
  const rule = strictest(picks.map((p) => p.rule));
  const winner = picks.find((p) => p.rule === rule || (p.rule.level === rule.level && p.rule.groups === rule.groups)) ?? picks[0]!;
  const others = picks.filter((p) => p !== winner).map((p) => ({ group: p.key, level: p.rule.level }));
  return {
    rule,
    why: { scope: winner.scope, group: winner.group, ...(winner.over ? { over: winner.over } : {}), ...(others.length ? { others } : {}) },
  };
}

const STRICTNESS: Record<AccessLevel, number> = { editable: 0, choice: 1, locked: 2, hidden: 3 };

/** The most restrictive of several matching rules: hidden, then locked, then a
 *  choice (two choices keep only the values both allow, or the first rule's
 *  list when they share none), then editable. Ties keep the overlay's order. */
function strictest(matched: InputRule[]): InputRule {
  const level = matched.reduce((top, r) => (STRICTNESS[r.level] > STRICTNESS[top] ? r.level : top), 'editable' as AccessLevel);
  const atLevel = matched.filter((r) => r.level === level);
  const chosen = atLevel[0]!;
  if (level !== 'choice' || atLevel.length < 2) return chosen;
  const shared = (chosen.allow ?? []).filter((v) => atLevel.every((r) => (r.allow ?? []).some((a) => JSON.stringify(a) === JSON.stringify(v))));
  return shared.length ? { ...chosen, allow: shared } : chosen;
}

/**
 * Whether ANY rule exists for this input - its own list, or the `'*'` input
 * default - regardless of whether a caller's groups match one. Pure and
 * group-blind on purpose: it answers "did an operator visibly try to govern
 * this field", not "does it apply to you".
 *
 * Exists for principals outside the normal group table who must NOT inherit
 * `resolveInputAccess`'s member-side fallback (EDITABLE-if-nothing-matches):
 * a live collab guest carries only the synthetic `guests` group
 * (`server/src/collab/guests.ts`), so a rule an operator wrote for a tool's
 * real editing groups never matches one - and falling open on a field the
 * operator was demonstrably trying to lock down is the opposite of "the
 * narrowest input surface of anyone" (plans/02 §8). A genuinely ungoverned
 * input (no rules at all) still reports false, so it stays editable for
 * everyone, guest included - this only tightens the GOVERNED case.
 */
export function inputIsGoverned(overlay: ToolOverlay | undefined, inputId: string): boolean {
  if (!overlay?.inputAccess) return false;
  return rulesFor(overlay.inputAccess, inputId) !== undefined || rulesFor(overlay.inputAccess, '*') !== undefined;
}

export function toolVisibleTo(overlay: ToolOverlay | undefined, groups: string[]): boolean {
  if (!overlay?.visibility) return true;
  return overlay.visibility.groups.includes('*') || overlay.visibility.groups.some((g) => groups.includes(g));
}

/**
 * Whether a caller sees a tool at all, counting `tool.use` grants as well as the
 * overlay's visibility clause: a matching deny hides the tool whatever the
 * clause says, and an explicit allow shows it outside the clause. Role defaults
 * play no part, because the member default of `tool.use` would otherwise show
 * every governed tool.
 *
 * This is the one decision every surface that lists or serves a tool asks: the
 * tool feed and its signature, the tool files, org-config, Preview and the
 * automation contract. When they asked different questions, a deny shown as
 * "hidden" in Preview still reached the app through the feed.
 */
export function toolVisibleWithGrants(
  overlay: ToolOverlay | undefined,
  toolId: string,
  principal: { userId?: string; groups: string[]; role?: string },
  grants: readonly Grant[],
): boolean {
  const decision = grantDecision(principal, 'tool.use', [`tool:${toolId}`, '*'], grants as Grant[]);
  if (decision === 'deny') return false;
  // A partner programme member sees only the tools an allow grant includes for
  // them: the overlay's visibility, `*` included, never adds a tool for them
  // (plans/82 M1, programmes/types.ts).
  // A view as a partner shows a tool only when the admin behind it sees the tool too
  // (rbac/evaluate.ts): the partner's answer, then the admin's own.
  const viewer = viewAsViewerOf(principal.userId);
  if (viewer && !toolVisibleWithGrants(overlay, toolId, viewer, grants)) return false;
  if (isProgrammeScoped(principal.groups, principal.role)) return decision === 'allow';
  return toolVisibleTo(overlay, principal.groups) || decision === 'allow';
}

/** The `tool.use` grants that apply to this principal, as a stable list. Two
 *  callers with the same groups and the same list see the same tools, so the
 *  list is what a visibility scope needs beyond the groups. */
export function toolUseGrantsFor(principal: { userId?: string; groups: string[] }, grants: readonly Grant[]): string[] {
  const own = grants.filter(g => g.action === 'tool.use' && grantDecision(principal, 'tool.use', [g.resource], [g]) !== 'none');
  return [...new Set(own.map(g => `${g.effect}:${g.resource}`))].sort();
}

/**
 * Filter a tool's declared inputs for a caller: hidden inputs are ABSENT
 * (the caller never learns they exist); locked/choice inputs are annotated
 * so a shell can render the honest control state.
 */
export function filterInputs<T extends { id: string }>(
  inputs: T[],
  overlay: ToolOverlay | undefined,
  groups: string[],
): Array<T & { access?: ResolvedAccess }> {
  const out: Array<T & { access?: ResolvedAccess }> = [];
  for (const input of inputs) {
    const access = resolveInputAccess(overlay, input.id, groups);
    if (access.level === 'hidden') continue;
    out.push(access.level === 'editable' ? input : { ...input, access });
  }
  return out;
}

export interface ParamViolation {
  param: string;
  code: 'INPUT_LOCKED' | 'INPUT_HIDDEN' | 'INPUT_NOT_ALLOWED';
  /** The overlay that refused it, and why - the same attribution the shell
   *  shows on the control, so an agent reading the 422 gets the same answer a
   *  person reads in the sidebar. Absent for an unnamed overlay. */
  by?: string;
  reason?: string;
}

/**
 * Render-time enforcement: which supplied params does this caller's group
 * set forbid? (Hidden params are reported as violations too - a caller that
 * names an input it cannot see is probing, and 'hidden' must behave at least
 * as strictly as 'locked'.)
 */
export function checkParams(
  params: Record<string, unknown>,
  overlay: ToolOverlay | undefined,
  groups: string[],
): ParamViolation[] {
  const violations: ParamViolation[] = [];
  for (const [param, value] of Object.entries(params)) {
    const access = resolveInputAccess(overlay, param, groups);
    const why = { ...(access.by ? { by: access.by } : {}), ...(access.reason ? { reason: access.reason } : {}) };
    if (access.level === 'locked') violations.push({ param, code: 'INPUT_LOCKED', ...why });
    else if (access.level === 'hidden') violations.push({ param, code: 'INPUT_HIDDEN', ...why });
    else if (access.level === 'choice' && access.allow && !access.allow.some((a) => a === value)) {
      violations.push({ param, code: 'INPUT_NOT_ALLOWED', ...why });
    }
  }
  return violations;
}

/** Locked values a render must use regardless of caller input. */
export function lockedValues(overlay: ToolOverlay | undefined, groups: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!overlay?.inputAccess) return out;
  for (const inputId of Object.keys(overlay.inputAccess)) {
    if (inputId === '*') continue;
    const access = resolveInputAccess(overlay, inputId, groups);
    if (access.level === 'locked' && 'value' in access) out[inputId] = access.value;
  }
  return out;
}

const ACCESS_LEVELS: AccessLevel[] = ['editable', 'choice', 'locked', 'hidden'];
const WATERMARKS = ['until-approved', 'always', 'never'] as const;
const CREDENTIAL_RULES = ['org-identity', 'off'] as const;
/** Attribution is fine print beside a sidebar control, not a policy essay. */
export const NAME_MAX = 80;
export const REASON_MAX = 200;

/**
 * Validate + normalize an overlay edit from the control plane (console/CLI)
 * into a storable ToolOverlay, bumping the version past `currentVersion` so
 * policyVersion (and with it org-config ETags and render cache keys) moves.
 * Returns null when the shape is invalid - the route answers 400, nothing is
 * half-written. Groups are trimmed, deduped, and never empty ('*' = everyone);
 * a 'choice' rule needs a non-empty allow list; only 'locked' rules carry a
 * baked value. An overlay that governs nothing (no rules, no visibility, no
 * enforce, no defaults) is returned with empty sections - storing it is a
 * legitimate "reset to ungoverned".
 *
 * `name` and a rule's `reason` are the attribution an author writes for the
 * person the rule applies to. They are free text that ends up rendered in a
 * shell, so they are trimmed and length-capped here rather than trusted
 * because the author holds `policy.edit`; blank after trimming is the same as
 * absent, which keeps "unnamed" a single state.
 */
export function normalizeOverlay(toolId: string, raw: unknown, currentVersion = 0): ToolOverlay | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const body = raw as {
    name?: unknown; inputAccess?: unknown; visibility?: unknown; enforce?: unknown; defaults?: unknown; bindings?: unknown;
  };
  const overlay: ToolOverlay = { toolId, version: currentVersion + 1 };

  const cleanText = (v: unknown, max: number): string | undefined => {
    if (typeof v !== 'string') return undefined;
    const text = v.trim().slice(0, max);
    return text || undefined;
  };
  const name = cleanText(body.name, NAME_MAX);
  if (name) overlay.name = name;

  const cleanGroups = (v: unknown): string[] | null => {
    if (!Array.isArray(v)) return null;
    const groups = [...new Set(v.filter((g): g is string => typeof g === 'string').map((g) => g.trim()).filter(Boolean))];
    return groups.length ? groups : null;
  };

  if (body.inputAccess !== undefined) {
    if (!body.inputAccess || typeof body.inputAccess !== 'object' || Array.isArray(body.inputAccess)) return null;
    const inputAccess: Record<string, InputRule[]> = {};
    for (const [inputId, rulesRaw] of Object.entries(body.inputAccess as Record<string, unknown>)) {
      if (!inputId || !Array.isArray(rulesRaw)) return null;
      const rules: InputRule[] = [];
      for (const r of rulesRaw) {
        const rule = r as Partial<InputRule>;
        if (!ACCESS_LEVELS.includes(rule?.level as AccessLevel)) return null;
        const groups = cleanGroups(rule.groups);
        if (!groups) return null;
        const out: InputRule = { groups, level: rule.level as AccessLevel };
        const reason = cleanText(rule.reason, REASON_MAX);
        if (reason) out.reason = reason;
        if (rule.level === 'locked' && 'value' in (rule as object)) out.value = rule.value;
        if (rule.level === 'choice') {
          if (!Array.isArray(rule.allow) || !rule.allow.length) return null;
          out.allow = rule.allow;
        }
        rules.push(out);
      }
      if (rules.length) inputAccess[inputId] = rules;
    }
    if (Object.keys(inputAccess).length) overlay.inputAccess = inputAccess;
  }

  if (body.visibility !== undefined && body.visibility !== null) {
    const groups = cleanGroups((body.visibility as { groups?: unknown }).groups);
    if (!groups) return null;
    overlay.visibility = { groups };
  }

  if (body.enforce !== undefined && body.enforce !== null) {
    if (typeof body.enforce !== 'object' || Array.isArray(body.enforce)) return null;
    const e = body.enforce as { watermark?: unknown; c2pa?: unknown; formats?: unknown; escalation?: unknown; approvalCovers?: unknown };
    const enforce: NonNullable<ToolOverlay['enforce']> = {};
    if (e.watermark !== undefined) {
      if (!WATERMARKS.includes(e.watermark as typeof WATERMARKS[number])) return null;
      enforce.watermark = e.watermark as typeof WATERMARKS[number];
    }
    if (e.c2pa !== undefined && e.c2pa !== null && e.c2pa !== '') {
      if (!CREDENTIAL_RULES.includes(e.c2pa as typeof CREDENTIAL_RULES[number])) return null;
      enforce.c2pa = e.c2pa as typeof CREDENTIAL_RULES[number];
    }
    if (e.formats !== undefined) {
      const formats = Array.isArray(e.formats) ? e.formats.filter((f): f is string => typeof f === 'string' && !!f) : null;
      if (!formats) return null;
      if (formats.length) enforce.formats = formats;
    }
    // The chain this tool's exports go through. Writers check that the chain exists.
    if (e.escalation !== undefined && e.escalation !== null && e.escalation !== '') {
      if (typeof e.escalation !== 'string' || !/^[a-z0-9][a-z0-9-]{0,127}$/.test(e.escalation)) return null;
      enforce.escalation = e.escalation;
    }
    // One approval for a template's variants (plans/82 M7). `file` is the default
    // and is not stored.
    if (e.approvalCovers !== undefined && e.approvalCovers !== null) {
      if (e.approvalCovers !== 'file' && e.approvalCovers !== 'template-variants') return null;
      if (e.approvalCovers === 'template-variants') enforce.approvalCovers = 'template-variants';
    }
    if (Object.keys(enforce).length) overlay.enforce = enforce;
  }

  if (body.defaults !== undefined && body.defaults !== null) {
    if (typeof body.defaults !== 'object') return null;
    if (Array.isArray(body.defaults)) {
      // Group rules (plans/82 M3): each names its groups and the values they start from.
      const rules: Array<{ groups: string[]; values: Record<string, unknown> }> = [];
      for (const r of body.defaults as unknown[]) {
        const groups = cleanGroups((r as { groups?: unknown })?.groups);
        const values = (r as { values?: unknown })?.values;
        if (!groups || !values || typeof values !== 'object' || Array.isArray(values)) return null;
        if (Object.keys(values).length) rules.push({ groups, values: values as Record<string, unknown> });
      }
      if (rules.length) overlay.defaults = rules;
    } else if (Object.keys(body.defaults as object).length) overlay.defaults = body.defaults as Record<string, unknown>;
  }

  if (body.bindings !== undefined && body.bindings !== null) {
    const bindings = normalizeBindings(body.bindings);
    if ('error' in bindings) return null;
    if (bindings.bindings) overlay.bindings = bindings.bindings;
  }

  return overlay;
}

/** Catalog feed filtering: drop tools invisible to the caller (plans/06 §1). */
export function filterToolIndex<T extends { id: string }>(
  tools: T[],
  overlays: Map<string, ToolOverlay>,
  groups: string[],
): T[] {
  return tools.filter((t) => toolVisibleTo(overlays.get(t.id), groups));
}
