import { el } from '/app.js';

let pickers = 0;

/**
 * A type-to-filter member picker that stands in for a <select>. The returned
 * element has a `value` — the chosen member's id, or '' for nobody — and fires
 * `change` when that choice changes, so a page reads it exactly as it read the
 * dropdown it replaces.
 *
 * Matches anywhere in the name or the email, ignoring case: two members can
 * share a name, and the email is what tells them apart. Follows the ARIA
 * combobox pattern — focus stays in the text box, and the highlighted option is
 * announced through aria-activedescendant — so it works from the keyboard and
 * with a screen reader, not only with a mouse.
 *
 * The text box always ends up showing the member actually chosen: leave it
 * mid-search and it reverts, clear it and nobody is chosen. A half-typed name
 * never passes for a selection.
 */
export function memberPicker({ members, placeholder = 'Type a name or email…' }) {
  const id = `member-picker-${++pickers}`;
  const input = el('input', {
    type: 'text', role: 'combobox', placeholder, autocomplete: 'off', spellcheck: 'false',
    'aria-autocomplete': 'list', 'aria-expanded': 'false', 'aria-controls': `${id}-list`,
  });
  const list = el('ul', { class: 'picker-list', role: 'listbox', id: `${id}-list` });
  list.hidden = true;
  const root = el('div', { class: 'picker' }, input, list);

  let chosen = null;
  let shown = [];
  let active = -1;

  const matching = (query) => {
    const needle = query.trim().toLowerCase();
    if (needle === '') return members;
    return members.filter((m) =>
      m.name.toLowerCase().includes(needle) || (m.email ?? '').toLowerCase().includes(needle));
  };

  function render() {
    list.replaceChildren(...(shown.length === 0
      ? [el('li', { class: 'picker-empty', role: 'presentation' }, 'No matching member')]
      : shown.map((m, i) => el('li', {
        role: 'option', id: `${id}-option-${i}`, class: 'picker-option',
        'aria-selected': String(i === active),
        // mousedown, not click: a click lands after the text box has already
        // lost focus, and losing focus is what reverts an unfinished search.
        onmousedown: (event) => { event.preventDefault(); choose(m); },
      },
      el('span', { class: 'picker-name' }, m.name),
      el('span', { class: 'picker-meta' }, `rank ${m.rank ?? '—'} · ${m.email ?? ''}`)))));
    if (active >= 0) {
      input.setAttribute('aria-activedescendant', `${id}-option-${active}`);
      list.children[active]?.scrollIntoView({ block: 'nearest' });
    } else {
      input.removeAttribute('aria-activedescendant');
    }
  }

  function open() {
    // Showing the chosen member's own name is not a search, so everyone is listed.
    const query = chosen && input.value === chosen.name ? '' : input.value;
    shown = matching(query);
    active = query.trim() !== '' && shown.length > 0 ? 0 : -1;
    list.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    render();
  }

  function close() {
    list.hidden = true;
    active = -1;
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
  }

  function choose(member) {
    const changed = (chosen?.id ?? '') !== (member?.id ?? '');
    chosen = member;
    input.value = member ? member.name : '';
    close();
    if (changed) root.dispatchEvent(new Event('change'));
  }

  input.addEventListener('focus', open);
  input.addEventListener('input', () => {
    // Emptying the box is how a choice is undone — "All players" on a filter.
    if (input.value.trim() === '' && chosen) {
      chosen = null;
      root.dispatchEvent(new Event('change'));
    }
    open();
  });
  input.addEventListener('keydown', (event) => {
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        if (list.hidden) { open(); return; }
        active = Math.min(active + 1, shown.length - 1);
        render();
        break;
      case 'ArrowUp':
        event.preventDefault();
        if (list.hidden) return;
        active = Math.max(active - 1, 0);
        render();
        break;
      case 'Enter':
        if (!list.hidden && active >= 0 && shown[active]) {
          event.preventDefault();
          choose(shown[active]);
        }
        break;
      case 'Escape':
        if (!list.hidden) {
          event.preventDefault();
          choose(chosen);
        }
        break;
    }
  });
  input.addEventListener('blur', () => choose(chosen));

  Object.defineProperty(root, 'value', { get: () => chosen?.id ?? '' });
  return root;
}
