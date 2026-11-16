import { useState } from 'react';
import { failed, get } from '../../lib/api.js';
import { daysAgo, isoDay } from '../../lib/dates.js';
import { useFetch, usePageData } from '../../lib/hooks.js';
import { Labelled } from '../../components/Icon.jsx';
import { HistoryTable, historyColumns } from '../../components/HistoryTable.jsx';
import { MemberPicker } from '../../components/MemberPicker.jsx';
import { FilterField, Gate } from '../../components/common.jsx';

// The member-facing columns with Player spliced in second.
const columns = [historyColumns[0], { label: 'Player', cell: (r) => r.playerName }, ...historyColumns.slice(1)];

function ClubHistory({ players }) {
  const [from, setFrom] = useState(daysAgo(30));
  const [to, setTo] = useState(isoDay(new Date()));
  const [who, setWho] = useState('');
  const player = who ? `&playerId=${encodeURIComponent(who)}` : '';
  const { data, error } = useFetch(`/manage/history?from=${from}&to=${to}${player}`);

  return (
    <section className="card">
      <h2 className="h-icon"><Labelled icon="history">Club history</Labelled></h2>
      <p className="muted">Every booking, including withdrawals and removals. Read-only.</p>
      <div className="filters">
        <FilterField icon="calendar" label="From"><input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></FilterField>
        <FilterField icon="calendar" label="To"><input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></FilterField>
        {/* An empty box is "All players"; the placeholder says so. */}
        <FilterField icon="users"><MemberPicker members={players} value={who} onChange={setWho} placeholder="All players" /></FilterField>
      </div>
      <p className={error ? 'error' : 'muted'}>{error ? failed(error) : ''}</p>
      <div>{data ? <HistoryTable rows={data.rows} columns={columns} /> : !error && <p className="muted">Loading…</p>}</div>
    </section>
  );
}

export function ClubHistoryPage() {
  const state = usePageData(async () =>
    (await get('/manage/players')).players.sort((a, b) => a.name.localeCompare(b.name)));
  return <Gate state={state}>{(players) => <ClubHistory players={players} />}</Gate>;
}
