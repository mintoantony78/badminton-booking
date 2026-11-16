import { get, post, del, ApiError } from '/api.js';
import { el } from '/app.js';
import { icon } from '/icons.js';
import { toast } from '/toast.js';
import { modal, confirmModal } from '/modal.js';
import { day, isoDay } from '/pages/history.js';
import { newBatchId, parsePounds, pounds } from '/money.js';

const failed = (e) => (e instanceof ApiError ? e.detail : String(e));

const field = (label, control) =>
  el('label', { class: 'form-field' }, el('span', { class: 'form-label' }, label), control);

const dateText = (date) => day(`${date}T12:00:00.000Z`);

function periodForm(existing, reload) {
  const dialog = modal(existing ? 'Edit rate' : 'Add a rate');
  const message = el('p', { class: 'muted' }, '');
  const from = el('input', { type: 'date', value: existing?.from ?? isoDay(new Date()) });
  const to = el('input', { type: 'date', value: existing?.to ?? '' });
  const rate = el('input', {
    type: 'text', inputmode: 'decimal', placeholder: '5.00',
    value: existing ? (existing.pencePerHour / 100).toFixed(2) : '',
  });
  const note = el('input', { type: 'text', maxlength: '500', value: existing?.note ?? '' });
  const fail = (e) => { message.className = 'error'; message.textContent = failed(e); };

  const save = async () => {
    const pence = parsePounds(rate.value);
    if (pence === null) {
      message.className = 'error';
      message.textContent = 'Enter the hourly rate in pounds, like 5 or 5.50.';
      return;
    }
    try {
      await post('/manage/rates', {
        ...(existing ? { id: existing.id } : {}),
        from: from.value, to: to.value || null, pencePerHour: pence, note: note.value,
      });
      toast('Rate saved.', 'success');
      dialog.close();
      reload();
    } catch (e) { fail(e); }
  };

  const actions = [el('button', { type: 'button', onclick: save },
    icon('checkCircle'), el('span', {}, existing ? 'Save changes' : 'Add rate'))];
  if (existing) {
    actions.push(el('button', {
      type: 'button', class: 'danger',
      onclick: async () => {
        const span = existing.to ? `${dateText(existing.from)} to ${dateText(existing.to)}` : `${dateText(existing.from)} onwards`;
        const sure = await confirmModal('Delete this rate?',
          `Sessions from ${span} will show “No rate set” and cost nothing until another rate covers them.`, 'Delete');
        if (!sure) return;
        try {
          await del(`/manage/rates/${encodeURIComponent(existing.id)}`);
          toast('Rate deleted.', 'success');
          dialog.close();
          reload();
        } catch (e) { fail(e); }
      },
    }, icon('trash'), el('span', {}, 'Delete')));
  }

  dialog.setBody(
    el('div', { class: 'form-grid' },
      field('From', from), field('To (empty for no end)', to), field('£ per hour', rate), field('Note', note)),
    el('div', { class: 'modal-actions' }, ...actions),
    message);
}

/**
 * One item for several members. Each gets their own line (spec B8), all under
 * one batch id. After a failure that may have written part of the batch, the
 * same submission is kept and resent as it was, so the retry completes the
 * batch and never duplicates it (spec §7.3).
 */
function bulkItemCard(members) {
  const message = el('p', { class: 'muted' }, '');
  const label = el('input', { type: 'text', maxlength: '80', placeholder: 'Competition fee' });
  const amount = el('input', { type: 'text', inputmode: 'decimal', placeholder: '12.50' });
  const sign = el('select', {}, el('option', { value: '1' }, 'Charge'), el('option', { value: '-1' }, 'Credit'));
  const date = el('input', { type: 'date', value: isoDay(new Date()) });
  const note = el('input', { type: 'text', maxlength: '500' });
  const search = el('input', { type: 'search', placeholder: 'Search members' });

  const choices = members.map((member) => {
    const box = el('input', { type: 'checkbox' });
    const row = el('label', { class: 'checklist-row' }, box,
      el('span', {}, member.name), el('span', { class: 'cell-dim' }, member.email));
    return { member, box, row };
  });
  const count = el('span', { class: 'muted' }, '0 selected');
  const recount = () => { count.textContent = `${choices.filter((c) => c.box.checked).length} selected`; };

  search.addEventListener('input', () => {
    const term = search.value.trim().toLowerCase();
    for (const { member, row } of choices) {
      row.hidden = term !== '' && !member.name.toLowerCase().includes(term) && !member.email.toLowerCase().includes(term);
    }
  });
  const list = el('div', { class: 'checklist' }, ...choices.map((c) => c.row));
  list.addEventListener('change', recount);

  const selectShown = () => { for (const c of choices) if (!c.row.hidden) c.box.checked = true; recount(); };
  const clear = () => { for (const c of choices) c.box.checked = false; recount(); };

  let batchId = newBatchId();
  let pending = null;

  const submit = async () => {
    const resending = pending !== null;
    let body = pending;
    if (body === null) {
      const pence = parsePounds(amount.value);
      const playerIds = choices.filter((c) => c.box.checked).map((c) => c.member.id);
      message.className = 'error';
      if (pence === null) { message.textContent = 'Enter the amount in pounds, like 12 or 12.50.'; return; }
      if (playerIds.length === 0) { message.textContent = 'Tick at least one member.'; return; }
      body = {
        kind: 'ITEM', playerIds, batchId, date: date.value,
        amountPence: pence * Number(sign.value), label: label.value, note: note.value,
      };
    }
    try {
      const { created, alreadyPresent } = await post('/manage/accounts/lines', body);
      const n = created.length + alreadyPresent.length;
      toast(`${body.label.trim()} added to ${n} member${n === 1 ? '' : 's'}.`, 'success');
      message.className = 'muted';
      message.textContent = '';
      pending = null;
      batchId = newBatchId(); // the next submission is a new batch
      label.value = '';
      amount.value = '';
      note.value = '';
      clear();
    } catch (e) {
      // A 4xx is a mistake in the form, refused before anything was written:
      // fix it and send again, with a fresh batch id so a resend never reuses one
      // some members may already have lines under. Anything else may have written
      // part of the batch, so keep this exact submission to resend.
      message.className = 'error';
      if (e instanceof ApiError && e.status >= 400 && e.status < 500) {
        pending = null;
        batchId = newBatchId();
        message.textContent = resending
          ? `${failed(e)} — some members may already have this item; check their accounts before adding it again.`
          : failed(e);
      } else {
        pending = body;
        message.textContent = `${failed(e)} — press Add again to finish this same batch.`;
      }
    }
  };

  return el('section', { class: 'card' },
    el('h2', { class: 'h-icon' }, icon('plusCircle'), el('span', {}, 'Add an item to several members')),
    el('p', { class: 'muted' }, 'Each member gets their own line, which can then be edited or deleted on its own.'),
    el('div', { class: 'form-grid' },
      field('Label', label), field('Amount (£)', amount), field('Charge or credit', sign),
      field('Date', date), field('Note', note)),
    el('div', { class: 'filters' },
      el('label', { class: 'field' }, icon('search'), search),
      el('button', { type: 'button', onclick: selectShown }, 'Select all shown'),
      el('button', { type: 'button', onclick: clear }, 'Clear'),
      count),
    list,
    el('div', { class: 'modal-actions' },
      el('button', { type: 'button', onclick: submit }, icon('plusCircle'), el('span', {}, 'Add to selected members'))),
    message);
}

export async function ratesPage(reload) {
  const [{ periods }, { players }] = await Promise.all([get('/manage/rates'), get('/manage/players')]);
  const members = players.filter((p) => p.status === 'APPROVED').sort((a, b) => a.name.localeCompare(b.name));

  const rates = el('section', { class: 'card' },
    el('div', { class: 'card-head' },
      el('h2', { class: 'h-icon' }, icon('tag'), el('span', {}, 'Hourly rates')),
      el('button', { type: 'button', onclick: () => periodForm(null, reload) },
        icon('plusCircle'), el('span', {}, 'Add rate'))),
    el('p', { class: 'muted' },
      'Each session is charged at the rate whose dates contain it. Changing a rate re-prices every session '
      + 'in its dates, paid for or not.'),
    periods.length === 0
      ? el('p', { class: 'muted' }, 'No rates yet — until there is one, no session is charged.')
      : el('div', { class: 'table-scroll' }, el('table', {},
        el('thead', {}, el('tr', {},
          el('th', {}, 'From'), el('th', {}, 'To'), el('th', {}, '£ per hour'), el('th', {}, 'Note'), el('th', {}, ''))),
        el('tbody', {}, periods.map((p) => el('tr', {},
          el('td', {}, dateText(p.from)),
          el('td', {}, p.to ? dateText(p.to) : 'No end'),
          el('td', {}, pounds(p.pencePerHour)),
          el('td', { class: 'cell-dim' }, p.note || '—'),
          el('td', {}, el('button', { type: 'button', class: 'row-action', onclick: () => periodForm(p, reload) },
            icon('edit'), el('span', {}, 'Edit')))))))));

  return el('div', {}, rates, bulkItemCard(members));
}
