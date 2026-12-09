// SPDX-License-Identifier: MPL-2.0
/** The same audience fields are used for review requests and share links. */
export function createAudienceFields({ el, field, initial = { mode: 'public' }, password = false }) {
  const mode = el('select', { 'aria-label': 'Sharing audience' },
    ...[['public', 'Anyone with the link'], ['password', 'Anyone with the link and password'], ['restricted', 'Selected people or groups']]
      .map(([value, label]) => el('option', { value, ...(initial.mode === value ? { selected: '' } : {}) }, label)));
  const users = el('input', { type: 'text', value: (initial.users ?? []).join(', '), placeholder: 'alex@example.com' });
  const groups = el('input', { type: 'text', value: (initial.groups ?? []).join(', '), placeholder: 'design, partners' });
  const secret = el('input', { type: 'password', autocomplete: 'new-password', maxlength: '1024' });
  const recipients = el('div', { class: 'formrow' }, field('People (emails, comma-separated)', users), field('Groups (comma-separated)', groups));
  const passwordRow = field('Link password', secret);
  const audienceText = () => mode.value === 'restricted'
    ? 'Recipients must sign in with an active account. Group membership is checked whenever they open the link.'
    : mode.value === 'password'
      ? password ? 'Send the password separately from the link.' : 'Choose the password when you create a link after publication.'
      : 'Anyone who receives the link can open the file.';
  const audienceField = field('Sharing audience', mode, audienceText());
  const tipBody = audienceField.querySelector?.('.help-tip-body');
  const fallbackNote = tipBody ? null : el('p', { class: 'sub flush' });
  const sync = () => {
    recipients.hidden = mode.value !== 'restricted';
    passwordRow.hidden = !password || mode.value !== 'password';
    const nextText = audienceText();
    if (tipBody) tipBody.textContent = nextText;
    else if (fallbackNote) fallbackNote.textContent = nextText;
  };
  mode.addEventListener('change', sync);
  sync();
  const list = (value) => [...new Set(value.split(',').map(x => x.trim()).filter(Boolean))];
  return {
    element: el('div', { class: 'stack' }, audienceField, recipients, passwordRow, fallbackNote),
    sync,
    read() {
      const audience = mode.value === 'restricted' ? { mode: 'restricted', users: list(users.value), groups: list(groups.value) } : { mode: mode.value };
      if (audience.mode === 'restricted' && !audience.users.length && !audience.groups.length) throw new Error('Choose at least one person or group.');
      if (password && audience.mode === 'password' && !secret.value) throw new Error('Choose a link password.');
      return { audience, ...(password && audience.mode === 'password' ? { password: secret.value } : {}) };
    },
  };
}

export function audienceLabel(audience) {
  if (!audience) return 'Workspace sharing policy';
  if (audience.mode === 'public') return 'Anyone with the link';
  if (audience.mode === 'password') return 'Link and password required';
  return `Selected recipients: ${[...(audience.users ?? []), ...(audience.groups ?? []).map(g => `group ${g}`)].join(', ')}`;
}
