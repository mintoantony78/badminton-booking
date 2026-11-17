import { useState } from 'react';
import { Navigate, Route, Routes, useLocation, useNavigate } from 'react-router';
import { Icon, Labelled } from '../../components/Icon.jsx';
import { PlayersPage } from './Players.jsx';
import { AdminSlotsPage, RosterPage } from './AdminSlots.jsx';
import { VenuesPage } from './Venues.jsx';
import { RatesPage } from './Rates.jsx';
import { ClubHistoryPage } from './ClubHistory.jsx';
import { SettingsPage } from './Settings.jsx';

/**
 * The admin area's own navigation. The club's top bar answers "what am I
 * doing"; this one answers "what am I administering", and it stays put across
 * every section so none is a dead end. Members first: approving and ranking
 * people is the standing job.
 */
const SECTIONS = [
  { path: '/admin/players', label: 'Members', icon: 'users' },
  { path: '/admin/slots', label: 'Slots', icon: 'calendar' },
  { path: '/admin/venues', label: 'Venues & categories', icon: 'building' },
  { path: '/admin/rates', label: 'Rates & fees', icon: 'tag' },
  { path: '/admin/history', label: 'Club history', icon: 'history' },
  { path: '/admin/settings', label: 'Settings', icon: 'clock' },
];

/** A roster at /admin/slots/{id} is still the Slots section, so match on the prefix. */
const sectionFor = (path) =>
  SECTIONS.find((s) => path === s.path || path.startsWith(`${s.path}/`))?.path ?? '/admin/players';

/**
 * Below 1024px the pill row gives way to this dropdown (CSS swaps them). Built
 * from buttons rather than a <select> so each option keeps its icon. Options
 * are chosen on mousedown so they act before the toggle's blur closes the menu.
 */
function SubnavDropdown({ active }) {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  return (
    <div className={`subnav-dropdown${open ? ' subnav-dropdown-open' : ''}`}>
      <button
        type="button" className="subnav-dropdown-toggle" aria-haspopup="true" aria-expanded={open}
        onClick={() => setOpen((o) => !o)} onBlur={() => setOpen(false)}
        onKeyDown={(event) => { if (event.key === 'Escape') setOpen(false); }}
      >
        <span className="subnav-dropdown-title">Admin</span>
        <Icon name="chevronDown" className="subnav-dropdown-caret" />
      </button>
      <ul className="subnav-dropdown-menu" role="menu" hidden={!open}>
        {SECTIONS.map((s) => (
          <li key={s.path} role="none">
            <button
              type="button" role="menuitem"
              className={s.path === active ? 'subnav-dropdown-option subnav-on' : 'subnav-dropdown-option'}
              aria-current={s.path === active ? 'true' : undefined}
              onMouseDown={(event) => { event.preventDefault(); setOpen(false); navigate(s.path); }}
            >
              <Labelled icon={s.icon}>{s.label}</Labelled>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function AdminShell() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const active = sectionFor(pathname);

  return (
    <div>
      <nav className="subnav">
        {SECTIONS.map((s) => (
          <button
            key={s.path} type="button"
            className={s.path === active ? 'subnav-link subnav-on' : 'subnav-link'}
            aria-current={s.path === active ? 'page' : undefined}
            onClick={() => navigate(s.path)}
          >
            <Labelled icon={s.icon}>{s.label}</Labelled>
          </button>
        ))}
      </nav>
      <SubnavDropdown active={active} />
      <Routes>
        <Route path="players" element={<PlayersPage />} />
        <Route path="slots" element={<AdminSlotsPage />} />
        <Route path="slots/:id" element={<RosterPage />} />
        <Route path="venues" element={<VenuesPage />} />
        <Route path="rates" element={<RatesPage />} />
        <Route path="history" element={<ClubHistoryPage />} />
        <Route path="settings" element={<SettingsPage />} />
        <Route path="*" element={<Navigate to="/admin/players" replace />} />
      </Routes>
    </div>
  );
}
