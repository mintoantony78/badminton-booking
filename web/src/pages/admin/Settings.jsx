import { useState } from 'react';
import { failed, get, post } from '../../lib/api.js';
import { usePageData } from '../../lib/hooks.js';
import { Labelled } from '../../components/Icon.jsx';
import { FormField, Gate, Message } from '../../components/common.jsx';
import { toast } from '../../components/Toasts.jsx';

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** 'Sun 29 Nov, 09:00' in London time. */
const at = (iso) => new Date(iso).toLocaleString('en-GB', {
  timeZone: 'Europe/London', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
});

function BookingSettings({ data, reload }) {
  const [form, setForm] = useState({
    releaseWeekday: String(data.rules.releaseWeekday),
    releaseTime: data.rules.releaseTime,
    windowDays: String(data.rules.windowDays),
    closeHours: String(data.rules.closeHours),
  });
  const [message, setMessage] = useState(null);
  const set = (key) => (event) => setForm((f) => ({ ...f, [key]: event.target.value }));

  const save = async () => {
    try {
      await post('/manage/settings/booking', {
        releaseWeekday: Number(form.releaseWeekday),
        releaseTime: form.releaseTime,
        windowDays: Number(form.windowDays),
        closeHours: Number(form.closeHours),
      });
      toast('Booking settings saved — they apply to every slot from now on.', 'success');
      setMessage(null);
      reload();
    } catch (e) {
      setMessage({ cls: 'error', text: failed(e) });
    }
  };

  const { limits, preview, defaults } = data;
  const isDefault = Object.keys(defaults).every((k) => String(defaults[k]) === String(form[k]));

  return (
    <section className="card">
      <h2 className="h-icon"><Labelled icon="clock">Booking window</Labelled></h2>
      <p className="muted">These apply to every slot at every venue.</p>

      <h3>When booking opens</h3>
      <div className="form-grid">
        <FormField label="Every">
          <select value={form.releaseWeekday} onChange={set('releaseWeekday')}>
            {WEEKDAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}
          </select>
        </FormField>
        <FormField label="At (UK time)">
          <input type="time" value={form.releaseTime} onChange={set('releaseTime')} />
        </FormField>
        <FormField label="For slots in the next … days">
          <input type="number" min={limits.minWindowDays} max={limits.maxWindowDays} value={form.windowDays} onChange={set('windowDays')} />
        </FormField>
      </div>
      <p className="muted">
        At that moment each week, every slot starting in the next {form.windowDays || '…'} days becomes bookable, and
        nothing more opens until the following week. Members can see — but not yet book — the slots the next release will open.
      </p>

      <h3>When booking closes</h3>
      <div className="form-grid">
        <FormField label="Hours before the start">
          <input type="number" min="0" max={limits.maxCloseHours} value={form.closeHours} onChange={set('closeHours')} />
        </FormField>
      </div>
      <p className="muted">
        At that point members can no longer book or withdraw, their booking shows as confirmed, courts are settled and
        any courts not needed are released (the admins are emailed how many to cancel with the venue). Admins can still
        add and remove players after it.
      </p>

      <div className="modal-actions">
        <button type="button" onClick={save}><Labelled icon="checkCircle">Save settings</Labelled></button>
        {!isDefault && (
          <button type="button" onClick={() => setForm({
            releaseWeekday: String(defaults.releaseWeekday), releaseTime: defaults.releaseTime,
            windowDays: String(defaults.windowDays), closeHours: String(defaults.closeHours),
          })}>
            Back to the defaults
          </button>
        )}
      </div>
      <Message value={message} />

      <h3>As saved, right now</h3>
      <ul className="muted">
        <li>{`Last release: ${at(preview.lastRelease)}`}</li>
        <li>{`Next release: ${at(preview.nextRelease)}`}</li>
        <li>{`Members can see slots starting before ${at(preview.membersSeeUntil)}`}</li>
        {data.updatedAt && <li>{`Last changed ${at(data.updatedAt)}`}</li>}
      </ul>
    </section>
  );
}

export function SettingsPage() {
  const state = usePageData(() => get('/manage/settings/booking'));
  return <Gate state={state}>{(data, reload) => <BookingSettings key={JSON.stringify(data.rules)} data={data} reload={reload} />}</Gate>;
}
