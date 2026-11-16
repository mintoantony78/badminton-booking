import { useState } from 'react';
import { del, failed, get, post } from '../../lib/api.js';
import { usePageData } from '../../lib/hooks.js';
import { Labelled } from '../../components/Icon.jsx';
import { Modal, confirmModal } from '../../components/Modal.jsx';
import { FormField, Gate, Message } from '../../components/common.jsx';
import { toast } from '../../components/Toasts.jsx';

/**
 * Venues and categories are the same job — a short list of named things an
 * admin adds, renames and removes — so they share one editor with two
 * configurations. What differs is the fields and what the API refuses to delete.
 */
function EditorModal({ config, existing, onClose, onSaved }) {
  const isNew = existing === null;
  const [values, setValues] = useState(() => config.initial(existing ?? {}));
  const [message, setMessage] = useState(null);
  const title = isNew ? `Add ${config.singular}` : existing.name;

  const run = async (fn, done) => {
    setMessage(null);
    try {
      await fn();
      toast(done, 'success');
      onClose();
      onSaved();
    } catch (e) {
      const detail = failed(e);
      setMessage({ cls: 'error', text: detail });
      toast(detail, 'error');
    }
  };

  const save = () => run(
    () => post(config.endpoint, { ...(existing?.id ? { id: existing.id } : {}), ...config.body(values) }),
    `${values.name.trim() || config.singular} saved.`,
  );

  const remove = async () => {
    const sure = await confirmModal(`Delete ${existing.name}?`,
      `${existing.name} is removed for good. ${config.deleteNote}`, 'Delete');
    if (sure) await run(() => del(`${config.endpoint}/${existing.id}`), `${existing.name} deleted.`);
  };

  return (
    <Modal title={title} onClose={onClose}>
      <div className="form-grid">
        {config.fields.map((f) => (
          <FormField key={f.key} label={f.label}>
            <input
              type={f.type ?? 'text'} min={f.min} value={values[f.key]}
              onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
            />
          </FormField>
        ))}
      </div>
      <div className="modal-actions">
        <button type="button" onClick={save}>
          <Labelled icon="checkCircle">{isNew ? `Add ${config.singular}` : 'Save changes'}</Labelled>
        </button>
        {!isNew && (
          <button type="button" className="danger" onClick={remove}><Labelled icon="trash">Delete</Labelled></button>
        )}
      </div>
      <Message value={message} />
    </Modal>
  );
}

function Editor({ config, rows, onSaved }) {
  // undefined: closed; null: adding; a row: editing it.
  const [editing, setEditing] = useState(undefined);
  return (
    <section className="card">
      <div className="card-head">
        <h2 className="h-icon"><Labelled icon={config.icon}>{config.plural}</Labelled></h2>
        <button type="button" onClick={() => setEditing(null)}>
          <Labelled icon="plusCircle">{`Add ${config.singular}`}</Labelled>
        </button>
      </div>
      {rows.length === 0
        ? <p className="muted">{`No ${config.plural.toLowerCase()} yet.`}</p>
        : (
          <div className="table-scroll">
            <table>
              <thead><tr>{config.columns.map((c) => <th key={c.label}>{c.label}</th>)}<th /></tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id}>
                    {config.columns.map((c) => <td key={c.label}>{c.cell(r)}</td>)}
                    <td>
                      <button type="button" className="row-action" onClick={() => setEditing(r)}>
                        <Labelled icon="edit">Edit</Labelled>
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      {editing !== undefined && (
        <EditorModal config={config} existing={editing} onClose={() => setEditing(undefined)} onSaved={onSaved} />
      )}
    </section>
  );
}

const VENUES = {
  singular: 'venue',
  plural: 'Venues',
  icon: 'building',
  endpoint: '/manage/venues',
  deleteNote: 'A venue with slots still to come cannot be deleted — cancel those first.',
  columns: [
    { label: 'Name', cell: (v) => v.name },
    { label: 'Address', cell: (v) => v.address ?? '—' },
    { label: 'Courts by default', cell: (v) => String(v.defaultCourtCount ?? 1) },
  ],
  fields: [
    { key: 'name', label: 'Name' },
    { key: 'address', label: 'Address' },
    { key: 'courts', label: 'Courts by default', type: 'number', min: '1' },
  ],
  initial: (v) => ({ name: v.name ?? '', address: v.address ?? '', courts: String(v.defaultCourtCount ?? 1) }),
  body: (values) => ({ name: values.name, address: values.address, defaultCourtCount: Number(values.courts) }),
};

const categoriesConfig = (inCategory) => ({
  singular: 'category',
  plural: 'Categories',
  icon: 'tag',
  endpoint: '/manage/categories',
  deleteNote: 'A category with members in it cannot be deleted — move them first.',
  columns: [
    { label: 'Name', cell: (c) => c.name },
    { label: 'Order', cell: (c) => String(c.sortOrder ?? 0) },
    // Exactly what the API refuses a deletion over — the number is the warning.
    { label: 'Members', cell: (c) => String(inCategory(c.id)) },
  ],
  fields: [
    { key: 'name', label: 'Name' },
    { key: 'sortOrder', label: 'Order', type: 'number', min: '0' },
  ],
  initial: (c) => ({ name: c.name ?? '', sortOrder: String(c.sortOrder ?? 0) }),
  body: (values) => ({ name: values.name, sortOrder: Number(values.sortOrder) }),
});

export function VenuesPage() {
  const state = usePageData(() => Promise.all([
    get('/manage/venues'), get('/manage/categories'), get('/manage/players'),
  ]));
  return (
    <Gate state={state}>
      {([{ venues }, { categories }, { players }], reload) => {
        const inCategory = (id) => players.filter((p) => p.categoryId === id).length;
        return (
          <div>
            <Editor config={VENUES} rows={venues} onSaved={reload} />
            <Editor config={categoriesConfig(inCategory)} rows={categories} onSaved={reload} />
          </div>
        );
      }}
    </Gate>
  );
}
