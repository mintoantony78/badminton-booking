import { useState } from 'react';
import { useParams } from 'react-router';
import { del, failed, get, post } from '../lib/api.js';
import { closeHoursOf, hoursText, opensLabel, when } from '../lib/dates.js';
import { usePageData } from '../lib/hooks.js';
import { Icon } from '../components/Icon.jsx';
import { BusyButton, Gate } from '../components/common.jsx';
import { toast } from '../components/Toasts.jsx';

function Notice({ icon, children }) {
  return <p className="muted notice"><Icon name={icon} /><span>{children}</span></p>;
}

function SlotDetail({ slot, reload }) {
  const [message, setMessage] = useState('');

  // The page re-reads the slot afterwards, because a booking can change the
  // court and the people on it — the button's own label tells only half of it.
  const act = (fn, announce) => async () => {
    setMessage('');
    try {
      const result = await fn();
      toast(announce(result), 'success');
      reload();
    } catch (e) {
      const detail = failed(e);
      toast(detail, 'error');
      setMessage(detail);
    }
  };

  // The same window the cards obey. A button the server is certain to refuse
  // is worse than no button: it reads as an offer.
  const now = Date.now();
  const notYet = slot.opensAt && now < Date.parse(slot.opensAt);
  const shut = slot.cutoffAt && now >= Date.parse(slot.cutoffAt);

  let action;
  if (!slot.yourStatus && (notYet || shut)) {
    action = notYet
      ? <Notice icon="clock">{` Booking opens ${opensLabel(slot.opensAt)}.`}</Notice>
      : <Notice icon="lock">{` Booking closed — slots can be booked up to ${hoursText(closeHoursOf(slot))} before they start.`}</Notice>;
  } else if (!slot.yourStatus) {
    action = (
      <BusyButton icon="plusCircle" label="Book this slot" busyLabel="Booking…" onAction={act(
        () => post(`/slots/${slot.id}/book`),
        (r) => (r?.status === 'WAITLISTED'
          ? `On the waiting list${r.position ? ` at #${r.position}` : ''} — ${slot.venueName}.`
          : `Booked — ${slot.venueName}.`),
      )} />
    );
  } else if (shut) {
    action = <Notice icon="lock">{` Withdrawals closed — this slot starts in less than ${hoursText(closeHoursOf(slot))}.`}</Notice>;
  } else {
    action = (
      <BusyButton icon="undo" label="Withdraw" busyLabel="Withdrawing…" onAction={act(
        () => del(`/slots/${slot.id}/booking`),
        () => `Withdrawn from ${slot.venueName}, ${when(slot.startsAt)}.`,
      )} />
    );
  }

  // Booked until bookings close, confirmed after — the same split the cards make.
  const held = shut ? 'confirmed' : 'booked';
  let yours = 'You have not booked this slot.';
  if (slot.yourStatus === 'CONFIRMED') {
    yours = slot.yourCourt
      ? `You are ${held} on court ${slot.yourCourt}.${shut ? '' : ' Courts can still change until bookings close.'}`
      : `You are ${held}. Courts are set once ${slot.minPerCourt} players have booked.`;
  } else if (slot.yourStatus === 'WAITLISTED') {
    yours = `You are number ${slot.waitlistPosition} on the waiting list.`;
  }

  return (
    <div className="panel">
      <h2>{`${slot.venueName} — ${when(slot.startsAt)}`}</h2>
      <div className="slot-meta"><Icon name="users" /><span>{`${slot.courtCount} court${slot.courtCount === 1 ? '' : 's'}.`}</span></div>
      <div className="slot-meta"><Icon name="clock" /><span>{`Withdrawals close ${when(slot.cutoffAt)}.`}</span></div>
      <p>{yours}</p>
      <div>{action}</div>
      <p className={message ? 'error' : 'muted'}>{message}</p>
      {slot.courtMates.length > 0 && (
        <div className="card">
          <h3>On your court</h3>
          <ul>{slot.courtMates.map((m, i) => <li key={`${m.name}-${i}`}>{`${m.name} (rank ${m.rank ?? '—'})`}</li>)}</ul>
        </div>
      )}
    </div>
  );
}

export function SlotDetailPage() {
  const { id } = useParams();
  const state = usePageData(() => get(`/slots/${id}`), [id]);
  return <Gate state={state}>{(slot, reload) => <SlotDetail slot={slot} reload={reload} />}</Gate>;
}
