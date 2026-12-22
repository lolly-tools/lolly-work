import { activityAvailable, type ActivityPolicy } from '../policy/activity.ts';
// SPDX-License-Identifier: MPL-2.0
import { evaluate, type PrincipalCtx, type Grant } from '../rbac/evaluate.ts';

/** Mirror route requirements, including endpoints that still require an admin role. */
export function consoleAccess(principal: PrincipalCtx, grants: Grant[], activity: ActivityPolicy = { mode: 'delegated', auditSessionUpdates: true }, options: { brandedServicesEnabled?: boolean } = {}) {
  const requirements: Record<string, string[]> = {
    'work-rendering': ['export.server', 'audit.export'],
    overview: ['telemetry.view'], activity: ['audit.export'], agents: ['audit.export'], fleet: ['fleet.view'], rooms: ['telemetry.view'],
    links: ['link.revoke'], placements: ['placement.manage'], tools: ['policy.edit'], catalog: ['catalog.read'], providers: ['catalog.provider.read'],
    injectables: ['catalog.injectable.manage'], flags: ['policy.edit'], 'first-use': ['policy.edit'], design: ['catalog.read'], 'brand-pages': ['brand.page.publish'], limits: ['policy.edit'],
    contractors: ['link.create-guest'], grants: ['grant.edit'], preview: ['policy.edit'], audit: ['audit.export'],
    setup: ['instance.config'], tokens: ['token.manage', 'scim.manage'], chains: ['policy.edit'], programmes: ['programme.manage'],
    recovery: ['instance.config', 'telemetry.view', 'fleet.view'],
    diagnostics: ['instance.config', 'telemetry.view', 'fleet.view', 'message.send'],
    // Reading and sending console messages are one permission, so a person without it gets no Messages entry.
    messages: ['message.send'],
  };
  const actions = [...new Set(Object.values(requirements).flat().concat([
    'programme.contain', 'brand.switch', 'brand.edit', 'catalog.provider.credential', 'catalog.provider.manage', 'catalog.edit',
    'project.create', 'project.manage', 'session.create', 'approval.act', 'delivery.create', 'catalog.submit', 'catalog.submit.direct', 'catalog.expire', 'link.create', 'user.invite',
    // The review panel offers a collection to join on approval (plan 299).
    'catalog.collection.manage',
  ]))].filter(action => evaluate(principal, action, ['*'], grants));
  const views = Object.fromEntries(Object.entries(requirements).map(([id, requirements]) =>
    [id, requirements.some(action => actions.includes(action))]));
  views.activity = !!views.activity && activityAvailable(activity, principal.role);
  views.agents = !!views.agents && activityAvailable(activity, principal.role);
  views.instance = ['design', 'first-use', 'flags', 'injectables', 'grants', 'tokens', 'chains', 'preview', 'setup', 'limits'].some(id => views[id]);
  views.users = principal.role === 'admin' || principal.role === 'owner';
  views.support = Boolean(views.users || views.messages || views.preview || views.programmes || actions.includes('user.invite'));
  if (options.brandedServicesEnabled) {
    views['branded-services'] = Boolean(actions.includes('instance.config') || actions.includes('brand.edit'));
  }
  for (const id of ['home', 'projects', 'campaigns', 'approvals', 'docs', 'verify']) views[id] = true;
  return { actions, views };
}
