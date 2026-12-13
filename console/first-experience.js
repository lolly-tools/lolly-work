// SPDX-License-Identifier: MPL-2.0
import { headingWithTip, labelWithTip } from './help-tip.js';

/**
 * Admin console view for First-use experience (`#/first-use`):
 *   - starting or locked app theme (`light` / `dark` / `brand`, or let each person decide)
 *   - starting or locked browse shelf (`tools` / `utilities` / `assets` / `projects`)
 *   - welcome notice (`default` / `custom` / `none`)
 *   - first-minute starter tile (`default` / `off` / `custom`)
 *   - featured tools before a person stars their first favourite
 *   - featured utilities before a person stars their first favourite
 */

const MAX_FEATURED = 12;
const STANDARD_UTILITIES = ['view:verify', 'jump', 'sandbox', 'view:pdf-extract'];

export async function renderFirstExperienceView(main, { el, api, toast, canEdit = true }) {
  const data = await api('/api/v1/policy/first-experience');
  const catalogTools = Array.isArray(data.catalogTools) ? data.catalogTools : [];
  const utilityItems = Array.isArray(data.utilityItems) ? data.utilityItems : [];
  const toolById = new Map(catalogTools.map((t) => [t.id, t]));
  const utilById = new Map(utilityItems.map((u) => [u.id, u]));

  const packFeaturedIds = catalogTools
    .filter((t) => typeof t.packFeaturedOrder === 'number')
    .sort((a, b) => a.packFeaturedOrder - b.packFeaturedOrder)
    .slice(0, 6)
    .map((t) => t.id);

  let savedPolicy = clonePolicy(data.policy);
  let state = clonePolicy(savedPolicy);
  let savedJson = JSON.stringify(savedPolicy);
  let busy = false;

  const doc = main.ownerDocument ?? document;
  const win = doc.defaultView ?? window;
  const isMac = /Mac|iPhone|iPad/i.test(win.navigator?.platform ?? '');
  const saveShortcutLabel = isMac ? '\u2318S' : 'Ctrl+S';

  const errEl = el('p', { class: 'form-err', role: 'alert', hidden: '' });
  const statusDot = el('span', { class: 'save-bar-dot', 'aria-hidden': 'true' });
  const statusEl = el('span', { role: 'status' });
  const shortcutBadge = el('kbd', { class: 'chrome-kbd', hidden: '' }, saveShortcutLabel);
  const saveBtn = el('button', { type: 'button', class: 'primary', disabled: '' }, 'Save changes');
  const discardBtn = el('button', { type: 'button', class: 'btn', hidden: '' }, 'Discard changes');
  const resetBtn = el('button', { type: 'button', class: 'btn' }, 'Reset all to defaults');
  const discardPromptHost = el('div', { class: 'policy-discard' });
  const saveBar = el('div', { class: 'save-bar', 'aria-label': 'First-use experience actions' },
    el('div', { class: 'save-bar-status' }, statusDot, statusEl, shortcutBadge),
    el('div', { class: 'save-bar-actions' },
      discardBtn,
      resetBtn,
      saveBtn,
      el('a', { class: 'btn', href: '#/instance' }, 'Back to Settings'),
    ),
  );

  function clonePolicy(p) {
    return {
      theme: {
        mode: p?.theme?.mode ?? 'user',
        value: p?.theme?.value ?? 'light',
      },
      defaultView: {
        mode: p?.defaultView?.mode ?? 'user',
        value: p?.defaultView?.value ?? 'tools',
      },
      featuredTools: {
        mode: p?.featuredTools?.mode ?? 'pack',
        items: Array.isArray(p?.featuredTools?.items) ? [...p.featuredTools.items] : [],
      },
      featuredUtilities: {
        mode: p?.featuredUtilities?.mode ?? 'default',
        items: Array.isArray(p?.featuredUtilities?.items) ? [...p.featuredUtilities.items] : [],
      },
      welcome: {
        mode: p?.welcome?.mode ?? 'default',
        title: p?.welcome?.title ?? '',
        body: p?.welcome?.body ?? '',
        ctaLabel: p?.welcome?.ctaLabel ?? '',
        ctaHref: p?.welcome?.ctaHref ?? '',
      },
      firstPiece: {
        mode: p?.firstPiece?.mode ?? 'default',
        toolId: p?.firstPiece?.toolId ?? '',
        templateId: p?.firstPiece?.templateId ?? '',
      },
    };
  }

  function wirePayload() {
    return {
      theme: state.theme.mode === 'user' ? { mode: 'user' } : { mode: state.theme.mode, value: state.theme.value },
      defaultView: state.defaultView.mode === 'user' ? { mode: 'user' } : { mode: state.defaultView.mode, value: state.defaultView.value },
      featuredTools: state.featuredTools.mode === 'custom'
        ? { mode: 'custom', items: [...state.featuredTools.items] }
        : { mode: state.featuredTools.mode },
      featuredUtilities: state.featuredUtilities.mode === 'custom'
        ? { mode: 'custom', items: [...state.featuredUtilities.items] }
        : { mode: state.featuredUtilities.mode },
      welcome: state.welcome.mode === 'custom'
        ? {
            mode: 'custom',
            title: state.welcome.title.trim(),
            ...(state.welcome.body.trim() ? { body: state.welcome.body.trim() } : {}),
            ...(state.welcome.ctaLabel.trim() || state.welcome.ctaHref.trim()
              ? { ctaLabel: state.welcome.ctaLabel.trim(), ctaHref: state.welcome.ctaHref.trim() }
              : {}),
          }
        : { mode: state.welcome.mode },
      firstPiece: state.firstPiece.mode === 'custom'
        ? {
            mode: 'custom',
            toolId: state.firstPiece.toolId.trim().toLowerCase(),
            ...(state.firstPiece.templateId.trim() ? { templateId: state.firstPiece.templateId.trim().toLowerCase() } : {}),
          }
        : { mode: state.firstPiece.mode },
    };
  }

  const isDirty = () => JSON.stringify(state) !== savedJson;

  function syncDirty() {
    errEl.hidden = true;
    errEl.textContent = '';
    discardPromptHost.replaceChildren();
    const dirty = isDirty();
    saveBtn.disabled = !canEdit || !dirty || busy;
    discardBtn.hidden = !canEdit || !dirty;
    discardBtn.disabled = busy;
    resetBtn.disabled = !canEdit || busy;
    saveBar.classList.toggle('is-dirty', dirty);
    shortcutBadge.hidden = !canEdit || !dirty;
    statusEl.textContent = !canEdit ? 'Read-only policy view' : dirty ? 'Unsaved changes' : 'All changes saved';
  }

  const fieldWrap = (label, control, hint = '') =>
    el('label', { class: 'field field-stack' },
      hint ? labelWithTip(doc, label, hint) : el('span', { class: 'field-title' }, label),
      control);

  // 1. Theme & starting view card
  const themeCardHost = el('section', { class: 'card stack' });
  function drawAppearanceCard() {
    const modeSel = el('select', {
      'aria-label': 'Theme policy',
      disabled: !canEdit ? '' : null,
      onchange: () => { state.theme.mode = modeSel.value; syncDirty(); drawAppearanceCard(); },
    },
      el('option', { value: 'user', selected: state.theme.mode === 'user' ? '' : null }, 'Let each person decide'),
      el('option', { value: 'default', selected: state.theme.mode === 'default' ? '' : null }, 'Set starting theme (people can switch later)'),
      el('option', { value: 'locked', selected: state.theme.mode === 'locked' ? '' : null }, 'Lock one theme for everyone'),
    );

    const valSel = el('select', {
      'aria-label': 'Chosen theme',
      disabled: !canEdit ? '' : null,
      onchange: () => { state.theme.value = valSel.value; syncDirty(); },
    },
      el('option', { value: 'light', selected: state.theme.value === 'light' ? '' : null }, 'Light'),
      el('option', { value: 'dark', selected: state.theme.value === 'dark' ? '' : null }, 'Dark'),
      el('option', { value: 'brand', selected: state.theme.value === 'brand' ? '' : null }, 'Brand'),
    );

    const viewModeSel = el('select', {
      'aria-label': 'Starting view policy',
      disabled: !canEdit ? '' : null,
      onchange: () => { state.defaultView.mode = viewModeSel.value; syncDirty(); drawAppearanceCard(); },
    },
      el('option', { value: 'user', selected: state.defaultView.mode === 'user' ? '' : null }, 'Let each person decide'),
      el('option', { value: 'default', selected: state.defaultView.mode === 'default' ? '' : null }, 'Set starting view (people can change Default view)'),
      el('option', { value: 'locked', selected: state.defaultView.mode === 'locked' ? '' : null }, 'Always open root visits on this view'),
    );

    const viewValSel = el('select', {
      'aria-label': 'Chosen starting view',
      disabled: !canEdit ? '' : null,
      onchange: () => { state.defaultView.value = viewValSel.value; syncDirty(); },
    },
      el('option', { value: 'tools', selected: state.defaultView.value === 'tools' ? '' : null }, 'Tools'),
      el('option', { value: 'utilities', selected: state.defaultView.value === 'utilities' ? '' : null }, 'Utilities'),
      el('option', { value: 'assets', selected: state.defaultView.value === 'assets' ? '' : null }, 'Assets'),
      el('option', { value: 'projects', selected: state.defaultView.value === 'projects' ? '' : null }, 'Projects'),
    );

    themeCardHost.replaceChildren(...[
      headingWithTip(doc, 'h2', 'Theme and starting view',
        'Choose whether new visitors start on a specific app theme and browse shelf, or lock them across the workspace.'),
      el('div', { class: 'formrow' },
        fieldWrap('Theme behaviour', modeSel),
        state.theme.mode !== 'user' ? fieldWrap('Theme', valSel) : null,
      ),
      el('div', { class: 'formrow' },
        fieldWrap('Starting browse shelf', viewModeSel),
        state.defaultView.mode !== 'user' ? fieldWrap('Shelf', viewValSel) : null,
      ),
      data.instanceHomeView
        ? el('p', { class: 'muted flush' }, `Note: server configuration also sets instance.homeView to "${data.instanceHomeView}". A starting view chosen here overrides that default for connected Lolly shells.`)
        : null,
    ].filter(Boolean));
  }

  // 2. Welcome notice card
  const welcomeCardHost = el('section', { class: 'card stack' });
  function drawWelcomeCard() {
    const modeSel = el('select', {
      'aria-label': 'Welcome notice mode',
      disabled: !canEdit ? '' : null,
      onchange: () => { state.welcome.mode = modeSel.value; syncDirty(); drawWelcomeCard(); },
    },
      el('option', { value: 'default', selected: state.welcome.mode === 'default' ? '' : null }, 'Standard Lolly welcome'),
      el('option', { value: 'custom', selected: state.welcome.mode === 'custom' ? '' : null }, 'Custom welcome notice'),
      el('option', { value: 'none', selected: state.welcome.mode === 'none' ? '' : null }, 'No welcome notice'),
    );

    const previewHost = el('div', { class: 'card--sub welcome-preview stack' });
    function updatePreview() {
      if (state.welcome.mode !== 'custom') {
        previewHost.hidden = true;
        return;
      }
      previewHost.hidden = false;
      const heading = state.welcome.title.trim() || 'Welcome heading';
      const body = state.welcome.body.trim();
      const ctaLabel = state.welcome.ctaLabel.trim();
      previewHost.replaceChildren(...[
        el('span', { class: 'welcome-preview-eyebrow' }, 'First-visit preview'),
        el('strong', { class: 'welcome-preview-title' }, heading),
        body ? el('p', { class: 'flush' }, body) : null,
        ctaLabel ? el('div', {}, el('span', { class: 'btn primary' }, ctaLabel)) : null,
      ].filter(Boolean));
    }

    const customFields = state.welcome.mode === 'custom' ? (() => {
      const titleIn = el('input', {
        value: state.welcome.title,
        maxlength: '140',
        placeholder: 'Welcome to Acme Brand Studio',
        disabled: !canEdit ? '' : null,
        oninput: () => { state.welcome.title = titleIn.value; syncDirty(); updatePreview(); },
      });
      const bodyIn = el('textarea', {
        rows: '3',
        maxlength: '600',
        placeholder: 'Start from an approved template or pick a tool below. Everything follows our brand automatically.',
        disabled: !canEdit ? '' : null,
        oninput: () => { state.welcome.body = bodyIn.value; syncDirty(); updatePreview(); },
      }, state.welcome.body);
      const ctaLabelIn = el('input', {
        value: state.welcome.ctaLabel,
        maxlength: '60',
        placeholder: 'Read quick-start guide (optional)',
        disabled: !canEdit ? '' : null,
        oninput: () => { state.welcome.ctaLabel = ctaLabelIn.value; syncDirty(); updatePreview(); },
      });
      const ctaHrefIn = el('input', {
        value: state.welcome.ctaHref,
        maxlength: '512',
        placeholder: '/info/start/quickstart.html or https://…',
        disabled: !canEdit ? '' : null,
        oninput: () => { state.welcome.ctaHref = ctaHrefIn.value; syncDirty(); },
      });
      return el('div', { class: 'stack' },
        fieldWrap('Heading', titleIn, 'Plain text, up to 140 characters.'),
        fieldWrap('Message (optional)', bodyIn, 'Plain text, up to 600 characters.'),
        el('div', { class: 'formrow' },
          fieldWrap('Action button label (optional)', ctaLabelIn),
          fieldWrap('Action button link (optional)', ctaHrefIn, 'Relative route (#/... or /...) or https:// URL.'),
        ),
        previewHost,
      );
    })() : null;

    updatePreview();
    welcomeCardHost.replaceChildren(...[
      headingWithTip(doc, 'h2', 'Welcome notice',
        'Control the greeting shown at the top of the gallery on a person’s first visit before they dismiss it.'),
      fieldWrap('First-visit welcome', modeSel),
      customFields,
    ].filter(Boolean));
  }

  // 2b. First-minute starter tile card
  const firstPieceCardHost = el('section', { class: 'card stack' });
  function drawFirstPieceCard() {
    const modeSel = el('select', {
      'aria-label': 'First-minute starter tile',
      disabled: !canEdit ? '' : null,
      onchange: () => { state.firstPiece.mode = modeSel.value; syncDirty(); drawFirstPieceCard(); },
    },
      el('option', { value: 'default', selected: state.firstPiece.mode === 'default' ? '' : null }, 'Default'),
      el('option', { value: 'off', selected: state.firstPiece.mode === 'off' ? '' : null }, 'Off'),
      el('option', { value: 'custom', selected: state.firstPiece.mode === 'custom' ? '' : null }, 'Custom tool & template'),
    );

    const customFields = state.firstPiece.mode === 'custom' ? (() => {
      const listId = 'first-piece-tool-options';
      const toolIn = el('input', {
        'aria-label': 'Starter tool slug',
        list: catalogTools.length ? listId : null,
        value: state.firstPiece.toolId,
        maxlength: '64',
        placeholder: 'e.g. design',
        disabled: !canEdit ? '' : null,
        oninput: () => { state.firstPiece.toolId = toolIn.value; syncDirty(); },
      });
      const datalist = catalogTools.length
        ? el('datalist', { id: listId }, ...catalogTools.map((t) => el('option', { value: t.id }, `${t.name} (${t.id})`)))
        : null;
      const templateIn = el('input', {
        'aria-label': 'Starter template slug',
        value: state.firstPiece.templateId,
        maxlength: '64',
        placeholder: 'Optional template slug',
        disabled: !canEdit ? '' : null,
        oninput: () => { state.firstPiece.templateId = templateIn.value; syncDirty(); },
      });
      return el('div', { class: 'formrow' },
        fieldWrap('Tool slug', el('div', {}, toolIn, datalist), 'Lowercase tool slug, 1 to 64 characters.'),
        fieldWrap('Template slug (optional)', templateIn, 'Lowercase letters, numbers, hyphens or underscores.'),
      );
    })() : null;

    firstPieceCardHost.replaceChildren(...[
      headingWithTip(doc, 'h2', 'First-minute starter tile',
        'Control the starter piece shown on a first visit before any work is saved.'),
      fieldWrap('First-minute starter tile', modeSel),
      customFields,
    ].filter(Boolean));
  }

  // Ordered item list (Move up / Move down / Remove) using inherited .card--sub & .btn--sm
  function renderOrderedList(items, lookup, onChange) {
    if (!items.length) {
      return el('p', { class: 'muted flush' }, 'No items selected yet. Add at least one item below.');
    }
    return el('div', { class: 'ordered-list stack' },
      ...items.map((id, idx) => {
        const meta = lookup.get(id);
        const label = meta ? meta.name : id;
        const badge = id.startsWith('view:') ? 'View' : (meta?.category || 'Tool');
        return el('div', { class: 'card--sub ordered-item' },
          el('div', { class: 'ordered-item-main' },
            el('span', { class: 'muted mono ordered-item-num' }, `${idx + 1}.`),
            el('strong', {}, label),
            el('span', { class: 'muted mono' }, id),
            el('span', { class: 'chip chip--status' }, badge),
          ),
          canEdit ? el('div', { class: 'ordered-item-actions' },
            el('button', {
              type: 'button', class: 'btn btn--sm', disabled: idx === 0 ? '' : null, 'aria-label': `Move ${label} up`,
              onclick: () => { const copy = [...items]; [copy[idx - 1], copy[idx]] = [copy[idx], copy[idx - 1]]; onChange(copy); },
            }, '\u2191'),
            el('button', {
              type: 'button', class: 'btn btn--sm', disabled: idx === items.length - 1 ? '' : null, 'aria-label': `Move ${label} down`,
              onclick: () => { const copy = [...items]; [copy[idx], copy[idx + 1]] = [copy[idx + 1], copy[idx]]; onChange(copy); },
            }, '\u2193'),
            el('button', {
              type: 'button', class: 'btn btn--sm', 'aria-label': `Remove ${label}`,
              onclick: () => onChange(items.filter((_, i) => i !== idx)),
            }, 'Remove'),
          ) : null,
        );
      }),
    );
  }

  // 3. Featured tools card
  const toolsCardHost = el('section', { class: 'card stack' });
  let toolFilter = '';
  function drawToolsCard() {
    const modeSel = el('select', {
      'aria-label': 'Featured tools mode',
      disabled: !canEdit ? '' : null,
      onchange: () => {
        state.featuredTools.mode = modeSel.value;
        if (modeSel.value === 'custom' && !state.featuredTools.items.length && packFeaturedIds.length) {
          state.featuredTools.items = [...packFeaturedIds];
        }
        syncDirty();
        drawToolsCard();
      },
    },
      el('option', { value: 'pack', selected: state.featuredTools.mode === 'pack' ? '' : null }, 'Pack defaults (curated by the mounted pack)'),
      el('option', { value: 'custom', selected: state.featuredTools.mode === 'custom' ? '' : null }, 'Custom featured tools'),
      el('option', { value: 'none', selected: state.featuredTools.mode === 'none' ? '' : null }, 'None (flat grid until first favourite)'),
    );

    let detail = null;
    if (state.featuredTools.mode === 'pack') {
      detail = packFeaturedIds.length
        ? el('p', { class: 'muted flush' }, `Pack default order: ${packFeaturedIds.map((id) => toolById.get(id)?.name || id).join(', ')}.`)
        : el('p', { class: 'muted flush' }, 'Follows the mounted pack’s featured order (up to 6 tools).');
    } else if (state.featuredTools.mode === 'custom') {
      const remaining = catalogTools.filter((t) =>
        !state.featuredTools.items.includes(t.id)
        && (!toolFilter || `${t.name} ${t.id} ${t.category}`.toLowerCase().includes(toolFilter.toLowerCase())),
      );
      const filterIn = el('input', {
        type: 'search',
        value: toolFilter,
        placeholder: 'Filter available tools…',
        disabled: !canEdit ? '' : null,
        oninput: () => { toolFilter = filterIn.value; drawToolsCard(); filterIn.focus(); },
      });
      const pickSel = el('select', { 'aria-label': 'Available tool to feature', disabled: !canEdit ? '' : null },
        el('option', { value: '' }, remaining.length ? `Choose a tool (${remaining.length} available)…` : 'No matching tools'),
        ...remaining.map((t) => el('option', { value: t.id }, `${t.name} (${t.id})`)));
      const slugIn = catalogTools.length ? null : el('input', { placeholder: 'Tool slug (e.g. design)', disabled: !canEdit ? '' : null });
      const addBtn = el('button', {
        type: 'button',
        class: 'btn',
        disabled: !canEdit || state.featuredTools.items.length >= MAX_FEATURED ? '' : null,
        onclick: () => {
          const val = (slugIn ? slugIn.value : pickSel.value).trim().toLowerCase();
          if (!val || state.featuredTools.items.includes(val) || state.featuredTools.items.length >= MAX_FEATURED) return;
          state.featuredTools.items = [...state.featuredTools.items, val];
          syncDirty();
          drawToolsCard();
        },
      }, 'Add tool');
      const seedBtn = packFeaturedIds.length ? el('button', {
        type: 'button',
        class: 'btn',
        disabled: !canEdit ? '' : null,
        onclick: () => { state.featuredTools.items = [...packFeaturedIds]; syncDirty(); drawToolsCard(); },
      }, 'Copy pack defaults') : null;

      detail = el('div', { class: 'stack' },
        renderOrderedList(state.featuredTools.items, toolById, (next) => {
          state.featuredTools.items = next;
          syncDirty();
          drawToolsCard();
        }),
        canEdit ? el('div', { class: 'formrow' },
          catalogTools.length ? filterIn : null,
          slugIn ?? pickSel,
          addBtn,
          seedBtn,
        ) : null,
        el('p', { class: 'muted flush' }, `Up to ${MAX_FEATURED} tools. Once a person stars their first favourite, their own favourites replace this list automatically.`),
      );
    }

    toolsCardHost.replaceChildren(...[
      headingWithTip(doc, 'h2', 'Featured tools before first favourite',
        'Choose which tools appear in the featured Cover Flow / hero row before a person stars any favourites of their own.'),
      fieldWrap('Featured tools', modeSel),
      detail,
    ].filter(Boolean));
  }

  // 4. Featured utilities card
  const utilsCardHost = el('section', { class: 'card stack' });
  function drawUtilsCard() {
    const modeSel = el('select', {
      'aria-label': 'Featured utilities mode',
      disabled: !canEdit ? '' : null,
      onchange: () => {
        state.featuredUtilities.mode = modeSel.value;
        if (modeSel.value === 'custom' && !state.featuredUtilities.items.length) {
          state.featuredUtilities.items = STANDARD_UTILITIES.filter((id) => id.startsWith('view:') || utilById.has(id));
          if (!state.featuredUtilities.items.length) state.featuredUtilities.items = ['view:verify', 'view:pdf-extract'];
        }
        syncDirty();
        drawUtilsCard();
      },
    },
      el('option', { value: 'default', selected: state.featuredUtilities.mode === 'default' ? '' : null }, 'Standard utilities (Verify & Inspect, Jump, Sandbox, Unpack)'),
      el('option', { value: 'custom', selected: state.featuredUtilities.mode === 'custom' ? '' : null }, 'Custom featured utilities'),
      el('option', { value: 'none', selected: state.featuredUtilities.mode === 'none' ? '' : null }, 'None (flat grid until first favourite)'),
    );

    let detail = null;
    if (state.featuredUtilities.mode === 'custom') {
      const remaining = utilityItems.filter((u) => !state.featuredUtilities.items.includes(u.id));
      const pickSel = el('select', { 'aria-label': 'Available utility to feature', disabled: !canEdit ? '' : null },
        el('option', { value: '' }, remaining.length ? 'Choose a utility…' : 'All utilities added'),
        ...remaining.map((u) => el('option', { value: u.id }, `${u.name} (${u.kind === 'view' ? 'built-in view' : u.id})`)));
      const addBtn = el('button', {
        type: 'button',
        class: 'btn',
        disabled: !canEdit || state.featuredUtilities.items.length >= MAX_FEATURED ? '' : null,
        onclick: () => {
          const val = pickSel.value.trim();
          if (!val || state.featuredUtilities.items.includes(val) || state.featuredUtilities.items.length >= MAX_FEATURED) return;
          state.featuredUtilities.items = [...state.featuredUtilities.items, val];
          syncDirty();
          drawUtilsCard();
        },
      }, 'Add utility');
      const seedBtn = el('button', {
        type: 'button',
        class: 'btn',
        disabled: !canEdit ? '' : null,
        onclick: () => {
          state.featuredUtilities.items = STANDARD_UTILITIES.filter((id) => id.startsWith('view:') || utilById.has(id));
          if (!state.featuredUtilities.items.length) state.featuredUtilities.items = ['view:verify', 'view:pdf-extract'];
          syncDirty();
          drawUtilsCard();
        },
      }, 'Use standard utilities');

      detail = el('div', { class: 'stack' },
        renderOrderedList(state.featuredUtilities.items, utilById, (next) => {
          state.featuredUtilities.items = next;
          syncDirty();
          drawUtilsCard();
        }),
        canEdit ? el('div', { class: 'formrow' }, pickSel, addBtn, seedBtn) : null,
        el('p', { class: 'muted flush' }, `Up to ${MAX_FEATURED} utilities. Once a person stars any favourite, their own favourites replace this list.`),
      );
    }

    utilsCardHost.replaceChildren(...[
      headingWithTip(doc, 'h2', 'Featured utilities before first favourite',
        'Choose which built-in utility views and utility tools lead the Utilities shelf for new visitors.'),
      fieldWrap('Featured utilities', modeSel),
      detail,
    ].filter(Boolean));
  }

  // Actions + Cmd/Ctrl+S shortcut + route-leave guard
  saveBtn.onclick = async () => {
    if (!canEdit || !isDirty() || busy) return;
    busy = true;
    saveBtn.disabled = true;
    discardBtn.disabled = true;
    resetBtn.disabled = true;
    errEl.hidden = true;
    statusEl.textContent = 'Saving…';
    try {
      const res = await api('/api/v1/policy/first-experience', { method: 'PUT', body: wirePayload() });
      savedPolicy = clonePolicy(res.policy);
      state = clonePolicy(savedPolicy);
      savedJson = JSON.stringify(savedPolicy);
      busy = false;
      drawAll();
      toast('Saved first-use experience');
    } catch (e) {
      busy = false;
      errEl.textContent = e.message || 'Could not save settings.';
      errEl.hidden = false;
      saveBtn.disabled = false;
      discardBtn.disabled = false;
      resetBtn.disabled = false;
      statusEl.textContent = 'Unsaved changes';
    }
  };

  discardBtn.onclick = () => {
    state = clonePolicy(savedPolicy);
    drawAll();
    toast('Discarded unsaved changes');
  };

  resetBtn.onclick = () => {
    state = clonePolicy(null);
    drawAll();
  };

  const onKeyDown = (event) => {
    if (!main.isConnected) {
      win.removeEventListener?.('keydown', onKeyDown);
      return;
    }
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && String(event.key).toLowerCase() === 's') {
      event.preventDefault();
      if (!saveBtn.disabled) void saveBtn.onclick();
    }
  };
  win.addEventListener?.('keydown', onKeyDown);

  function drawAll() {
    drawAppearanceCard();
    drawWelcomeCard();
    drawFirstPieceCard();
    drawToolsCard();
    drawUtilsCard();
    syncDirty();
  }

  drawAll();

  main.replaceChildren(
    headingWithTip(doc, 'h1', 'First-use experience',
      'Customise what people meet on their first visit before they star favourites or set personal preferences.'),
    errEl,
    discardPromptHost,
    themeCardHost,
    welcomeCardHost,
    firstPieceCardHost,
    toolsCardHost,
    utilsCardHost,
    saveBar,
  );

  return {
    isDirty,
    isBusy: () => busy,
    dispose: () => win.removeEventListener?.('keydown', onKeyDown),
    requestDiscard: (proceed) => {
      if (!isDirty() && !busy) { proceed(); return; }
      const keepBtn = el('button', { type: 'button', class: 'primary', onclick: () => { discardPromptHost.replaceChildren(); } }, 'Keep editing');
      const leaveBtn = el('button', { type: 'button', class: 'btn danger', onclick: () => { state = clonePolicy(savedPolicy); syncDirty(); proceed(); } }, 'Discard changes');
      discardPromptHost.replaceChildren(
        el('p', { class: 'policy-warning flush' }, 'You have unsaved changes on First-use experience.'),
        el('div', { class: 'policy-rule-actions' }, keepBtn, leaveBtn),
      );
      discardPromptHost.scrollIntoView?.({ block: 'nearest' });
      keepBtn.focus?.();
    },
  };
}
