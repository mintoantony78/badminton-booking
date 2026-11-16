import { get, post, del, ApiError } from '/api.js';
import { el } from '/app.js';
import { icon } from '/icons.js';
import { toast } from '/toast.js';
import { modal, confirmModal } from '/modal.js';

const failed = (e) => (e instanceof ApiError ? e.detail : String(e));

const field = (label, control) =>
  el('label', { class: 'form-field' }, el('span', { class: 'form-label' }, label), control);

/**
 * Venues and categories are the same shape of job — a short list of named
 * things an admin adds, renames and removes — so they are one function with
 * two configurations rather than two near-copies. The differences that matter
 * are the fields each one carries and what the API refuses to delete.
 */
function editor({ title, iconName, rows, columns, form, save, remove, describe }, reload) {
  const open = (existing) => {
    const isNew = existing === null;
    const dialog = modal(isNew ? `Add ${title.singular}` : describe(existing));
    const message = el('p', { class: 'muted' }, '');
    const controls = form(existing ?? {});

    const run = async (fn, done) => {
      message.className = 'muted';
      message.textContent = '';
      try {
        await fn();
        toast(done, 'success');
        dialog.close();
        reload();
      } catch (e) {
        const detail = failed(e);
        message.className = 'error';
        message.textContent = detail;
        toast(detail, 'error');
      }
    };

    const actions = [
      el('button', {
        type: 'button',
        onclick: () => run(() => save(controls, existing),
          `${controls.name.value.trim() || title.singular} saved.`),
      }, icon('checkCircle'), el('span', {}, isNew ? `Add ${title.singular}` : 'Save changes')),
    ];

    if (!isNew) {
      actions.push(el('button', {
        type: 'button', class: 'danger',
        onclick: async () => {
          const sure = await confirmModal(`Delete ${describe(existing)}?`,
            `${describe(existing)} is removed for good. ${title.deleteNote}`, 'Delete');
          if (sure) await run(() => remove(existing), `${describe(existing)} deleted.`);
        },
      }, icon('trash'), el('span', {}, 'Delete')));
    }

    dialog.setBody(
      el('div', { class: 'form-grid' }, ...controls.fields),
      el('div', { class: 'modal-actions' }, ...actions),
      message);
  };

  return el('section', { class: 'card' },
    el('div', { class: 'card-head' },
      el('h2', { class: 'h-icon' }, icon(iconName), el('span', {}, title.plural)),
      el('button', { type: 'button', onclick: () => open(null) },
        icon('plusCircle'), el('span', {}, `Add ${title.singular}`))),
    rows.length === 0
      ? el('p', { class: 'muted' }, `No ${title.plural.toLowerCase()} yet.`)
      : el('div', { class: 'table-scroll' }, el('table', {},
        el('thead', {}, el('tr', {}, ...columns.map((c) => el('th', {}, c.label)), el('th', {}, ''))),
        el('tbody', {}, rows.map((r) => el('tr', {},
          ...columns.map((c) => el('td', {}, c.cell(r))),
          el('td', {}, el('button', {
            type: 'button', class: 'row-action', onclick: () => open(r),
          }, icon('edit'), el('span', {}, 'Edit')))))))));
}

export async function venuesPage(reload) {
  const [{ venues }, { categories }, { players }] = await Promise.all([
    get('/manage/venues'), get('/manage/categories'), get('/manage/players'),
  ]);
  // How many members sit in each category, because that is exactly what the
  // API refuses a deletion over — the number is the warning.
  const inCategory = (id) => players.filter((p) => p.categoryId === id).length;

  const venuesCard = editor({
    title: {
      singular: 'venue', plural: 'Venues',
      deleteNote: 'A venue with slots still to come cannot be deleted — cancel those first.',
    },
    iconName: 'building',
    rows: venues,
    columns: [
      { label: 'Name', cell: (v) => v.name },
      { label: 'Address', cell: (v) => v.address ?? '—' },
      { label: 'Courts by default', cell: (v) => String(v.defaultCourtCount ?? 1) },
    ],
    describe: (v) => v.name,
    form: (v) => {
      const name = el('input', { type: 'text', value: v.name ?? '' });
      const address = el('input', { type: 'text', value: v.address ?? '' });
      const courts = el('input', { type: 'number', min: '1', value: String(v.defaultCourtCount ?? 1) });
      return {
        name,
        fields: [field('Name', name), field('Address', address), field('Courts by default', courts)],
        body: () => ({
          ...(v.id ? { id: v.id } : {}),
          name: name.value,
          address: address.value,
          defaultCourtCount: Number(courts.value),
        }),
      };
    },
    save: (c) => post('/manage/venues', c.body()),
    remove: (v) => del(`/manage/venues/${v.id}`),
  }, reload);

  const categoriesCard = editor({
    title: {
      singular: 'category', plural: 'Categories',
      deleteNote: 'A category with members in it cannot be deleted — move them first.',
    },
    iconName: 'tag',
    rows: categories,
    columns: [
      { label: 'Name', cell: (c) => c.name },
      { label: 'Order', cell: (c) => String(c.sortOrder ?? 0) },
      { label: 'Members', cell: (c) => String(inCategory(c.id)) },
    ],
    describe: (c) => c.name,
    form: (c) => {
      const name = el('input', { type: 'text', value: c.name ?? '' });
      const sortOrder = el('input', { type: 'number', min: '0', value: String(c.sortOrder ?? 0) });
      return {
        name,
        fields: [field('Name', name), field('Order', sortOrder)],
        body: () => ({
          ...(c.id ? { id: c.id } : {}),
          name: name.value,
          sortOrder: Number(sortOrder.value),
        }),
      };
    },
    save: (c) => post('/manage/categories', c.body()),
    remove: (c) => del(`/manage/categories/${c.id}`),
  }, reload);

  return el('div', {}, venuesCard, categoriesCard);
}
