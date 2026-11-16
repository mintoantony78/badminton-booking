import { useEffect, useState } from 'react';
import { failed } from '../lib/api.js';
import { daysAgo, isoDay } from '../lib/dates.js';
import { useFetch } from '../lib/hooks.js';
import { Labelled } from '../components/Icon.jsx';
import { HistoryTable } from '../components/HistoryTable.jsx';
import { FilterField, Pager } from '../components/common.jsx';

export function HistoryPage() {
  const [from, setFrom] = useState(daysAgo(365));
  const [to, setTo] = useState(isoDay(new Date()));
  // The page the server last served, not the one last clicked: the server
  // clamps a page past the end, and the arrows must step from where you landed.
  const [page, setPage] = useState(1);
  const { data, error } = useFetch(`/me/history?from=${from}&to=${to}&page=${page}`);

  useEffect(() => { if (data && data.page !== page) setPage(data.page); }, [data]);

  // A new date range is a new list, so it starts at its first page.
  const changeDate = (set) => (event) => { set(event.target.value); setPage(1); };

  // Keeps its panel: a data table with nothing behind it floats awkwardly.
  return (
    <div className="panel">
      <h2 className="h-icon"><Labelled icon="history">Your history</Labelled></h2>
      <p className="muted">Every slot you booked, including ones you withdrew from.</p>
      <div className="filters">
        <FilterField icon="calendar" label="From"><input type="date" value={from} onChange={changeDate(setFrom)} /></FilterField>
        <FilterField icon="calendar" label="To"><input type="date" value={to} onChange={changeDate(setTo)} /></FilterField>
      </div>
      <p className={error ? 'error' : 'muted'}>{error ? failed(error) : ''}</p>
      <div>
        {data ? <HistoryTable rows={data.rows} /> : !error && <p className="muted">Loading…</p>}
      </div>
      {/* Below the table: you page after reading it, not before. */}
      {data && <Pager page={data.page} pageCount={data.pageCount} total={data.total} noun="booking" onPage={setPage} />}
    </div>
  );
}
