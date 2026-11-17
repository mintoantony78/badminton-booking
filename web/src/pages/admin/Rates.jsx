import { useRef, useState } from 'react';
import { ApiError, del, failed, get, post } from '../../lib/api.js';
import { dateText, isoDay } from '../../lib/dates.js';
import { usePageData } from '../../lib/hooks.js';
import { newBatchId, parsePounds, pounds } from '../../lib/money.js';
import { Labelled } from '../../components/Icon.jsx';
import { Modal, confirmModal } from '../../components/Modal.jsx';
import { FilterField, FormField, Gate, Message } from '../../components/common.jsx';
import { toast } from '../../components/Toasts.jsx';

function PeriodModal({ existing, onClose, onSaved }) {
  const [from, setFrom] = useState(existing?.from ?? isoDay(new Date()));
  const [to, setTo] = useState(existing?.to ?? '');
  const [rate, setRate] = useState(existing ? (existing.pencePerHour / 100).toFixed(2) : '');
  const [note, setNote] = useState(existing?.note ?? '');
  const [message, setMessage] = useState(null);
  const fail = (e) => setMessage({ cls: 'error', text: failed(e) });

  const done = (text) => { toast(text, 'success'); onClose(); onSaved(); };

  const save = async () => {
    const pence = parsePounds(rate);
    if (pence === null) {
      setMessage({ cls: 'error', text: 'Enter the hourly rate in pounds, like 5 or 5.50.' });
      return;
    }
    try {
      await post('/manage/rates', {
        ...(existing ? { id: existing.id } : {}),
        from, to: to || null, pencePerHour: pence, note,
      });
      done('Rate saved.');
    } catch (e) { fail(e); }
  };

  const remove = async () => {
    const span = existing.to ? `${dateText(existing.from)} to ${dateText(existing.to)}` : `${dateText(existing.from)} onwards`;
    const sure = await confirmModal('Delete this rate?',
      `Sessions from ${span} will show “No rate set” and cost nothing until another rate covers them.`, 'Delete');
    if (!sure) return;
    try {
      await del(`/manage/rates/${encodeURIComponent(existing.id)}`);
      done('Rate deleted.');
    } catch (e) { fail(e); }
  };

  return (
    <Modal title={existing ? 'Edit rate' : 'Add a rate'} onClose={onClose}>
      <div className="form-grid">
        <FormField label="From"><input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></FormField>
        <FormField label="To (empty for no end)"><input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></FormField>
        <FormField label="£ per hour">
          <input type="text" inputMode="decimal" placeholder="5.00" value={rate} onChange={(e) => setRate(e.target.value)} />
        </FormField>
        <FormField label="Note"><input type="text" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} /></FormField>
      </div>
      <div className="modal-actions">
        <button type="button" onClick={save}><Labelled icon="checkCircle">{existing ? 'Save changes' : 'Add rate'}</Labelled></button>
        {existing && <button type="button" className="danger" onClick={remove}><Labelled icon="trash">Delete</Labelled></button>}
      </div>
      <Message value={message} />
    </Modal>
  );
}

/**
 * One item for several members. Each gets their own line, all under one
 * batch id. After a failure that may have written part of the batch, the same
 * submission is kept and resent as it was, so the retry completes the batch
 * and never duplicates it.
 */
function BulkItemCard({ members }) {
  const [label, setLabel] = useState('');
  const [amount, setAmount] = useState('');
  const [sign, setSign] = useState('1');
  const [date, setDate] = useState(isoDay(new Date()));
  const [note, setNote] = useState('');
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState(() => new Set());
  const [message, setMessage] = useState(null);
  const batchId = useRef(newBatchId());
  const pending = useRef(null);

  const term = search.trim().toLowerCase();
  const isShown = (m) => term === '' || m.name.toLowerCase().includes(term) || m.email.toLowerCase().includes(term);

  const toggle = (id) => setSelected((s) => {
    const next = new Set(s);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const selectShown = () => setSelected((s) => new Set([...s, ...members.filter(isShown).map((m) => m.id)]));
  const clear = () => setSelected(new Set());

  const submit = async () => {
    const resending = pending.current !== null;
    let body = pending.current;
    if (body === null) {
      const pence = parsePounds(amount);
      if (pence === null) { setMessage({ cls: 'error', text: 'Enter the amount in pounds, like 12 or 12.50.' }); return; }
      if (selected.size === 0) { setMessage({ cls: 'error', text: 'Tick at least one member.' }); return; }
      body = {
        kind: 'ITEM', playerIds: [...selected], batchId: batchId.current, date,
        amountPence: pence * Number(sign), label, note,
      };
    }
    try {
      const { created, alreadyPresent } = await post('/manage/accounts/lines', body);
      const n = created.length + alreadyPresent.length;
      toast(`${body.label.trim()} added to ${n} member${n === 1 ? '' : 's'}.`, 'success');
      setMessage(null);
      pending.current = null;
      batchId.current = newBatchId(); // the next submission is a new batch
      setLabel(''); setAmount(''); setNote(''); clear();
    } catch (e) {
      // A 4xx is a mistake in the form, refused before anything was written:
      // fix it and send again, under a fresh batch id. Anything else may have
      // written part of the batch, so keep this exact submission to resend.
      if (e instanceof ApiError && e.status >= 400 && e.status < 500) {
        pending.current = null;
        batchId.current = newBatchId();
        setMessage({
          cls: 'error',
          text: resending
            ? `${failed(e)} — some members may already have this item; check their accounts before adding it again.`
            : failed(e),
        });
      } else {
        pending.current = body;
        setMessage({ cls: 'error', text: `${failed(e)} — press Add again to finish this same batch.` });
      }
    }
  };

  return (
    <section className="card">
      <h2 className="h-icon"><Labelled icon="plusCircle">Add an item to several members</Labelled></h2>
      <p className="muted">Each member gets their own line, which can then be edited or deleted on its own.</p>
      <div className="form-grid">
        <FormField label="Label">
          <input type="text" maxLength={80} placeholder="Competition fee" value={label} onChange={(e) => setLabel(e.target.value)} />
        </FormField>
        <FormField label="Amount (£)">
          <input type="text" inputMode="decimal" placeholder="12.50" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </FormField>
        <FormField label="Charge or credit">
          <select value={sign} onChange={(e) => setSign(e.target.value)}>
            <option value="1">Charge</option>
            <option value="-1">Credit</option>
          </select>
        </FormField>
        <FormField label="Date"><input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></FormField>
        <FormField label="Note"><input type="text" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} /></FormField>
      </div>
      <div className="filters">
        <FilterField icon="search">
          <input type="search" placeholder="Search members" value={search} onChange={(e) => setSearch(e.target.value)} />
        </FilterField>
        <button type="button" onClick={selectShown}>Select all shown</button>
        <button type="button" onClick={clear}>Clear</button>
        <span className="muted">{`${selected.size} selected`}</span>
      </div>
      <div className="checklist">
        {members.map((m) => (
          // Hidden rather than removed by the search, so a ticked member stays ticked.
          <label key={m.id} className="checklist-row" hidden={!isShown(m)}>
            <input type="checkbox" checked={selected.has(m.id)} onChange={() => toggle(m.id)} />
            <span>{m.name}</span>
            <span className="cell-dim">{m.email}</span>
          </label>
        ))}
      </div>
      <div className="modal-actions">
        <button type="button" onClick={submit}><Labelled icon="plusCircle">Add to selected members</Labelled></button>
      </div>
      <Message value={message} />
    </section>
  );
}

function Rates({ periods, members, reload }) {
  // undefined: closed; null: adding; a period: editing it.
  const [editing, setEditing] = useState(undefined);
  return (
    <div>
      <section className="card">
        <div className="card-head">
          <h2 className="h-icon"><Labelled icon="tag">Hourly rates</Labelled></h2>
          <button type="button" onClick={() => setEditing(null)}><Labelled icon="plusCircle">Add rate</Labelled></button>
        </div>
        <p className="muted">
          Each session is charged at the rate whose dates contain it. Adding or changing a rate re-prices every
          session in its dates straight away — including past ones, so a rate that starts in the past charges the
          sessions already played since then. Sessions before the earliest rate are never charged.
        </p>
        {periods.length === 0
          ? <p className="muted">No rates yet — until there is one, no session is charged.</p>
          : (
            <div className="table-scroll">
              <table>
                <thead><tr><th>From</th><th>To</th><th>£ per hour</th><th>Note</th><th /></tr></thead>
                <tbody>
                  {periods.map((p) => (
                    <tr key={p.id}>
                      <td>{dateText(p.from)}</td>
                      <td>{p.to ? dateText(p.to) : 'No end'}</td>
                      <td>{pounds(p.pencePerHour)}</td>
                      <td className="cell-dim">{p.note || '—'}</td>
                      <td>
                        <button type="button" className="row-action" onClick={() => setEditing(p)}>
                          <Labelled icon="edit">Edit</Labelled>
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
      </section>
      <BulkItemCard members={members} />
      {editing !== undefined && (
        <PeriodModal existing={editing} onClose={() => setEditing(undefined)} onSaved={reload} />
      )}
    </div>
  );
}

export function RatesPage() {
  const state = usePageData(() => Promise.all([get('/manage/rates'), get('/manage/players')]));
  return (
    <Gate state={state}>
      {([{ periods }, { players }], reload) => (
        <Rates
          periods={periods} reload={reload}
          members={players.filter((p) => p.status === 'APPROVED').sort((a, b) => a.name.localeCompare(b.name))}
        />
      )}
    </Gate>
  );
}
