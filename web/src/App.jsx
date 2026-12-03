import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router';
import { ApiError, get, post } from './lib/api.js';
import { SessionContext, isActiveAdmin } from './session.jsx';
import { Icon, Labelled } from './components/Icon.jsx';
import { Toasts } from './components/Toasts.jsx';
import { ConfirmHost } from './components/Modal.jsx';
import { UnreachableCard } from './components/common.jsx';
import { SignInPage, StatusPage } from './pages/SignIn.jsx';
import { MembershipRoutes } from './pages/Membership.jsx';
import { AccountPage } from './pages/Account.jsx';
import { HistoryPage } from './pages/History.jsx';
import { SlotsPage } from './pages/Slots.jsx';
import { SlotDetailPage } from './pages/SlotDetail.jsx';
import { AdminShell } from './pages/admin/AdminShell.jsx';

/**
 * The header. On screens narrower than 1024px the nav becomes a drawer (see
 * #nav in style.css) opened by the toggle; any navigation closes it, since the
 * drawer has done its job once you have picked somewhere to go.
 */
function Header({ me, onSignOut }) {
  const [open, setOpen] = useState(false);
  const location = useLocation();

  useEffect(() => setOpen(false), [location.pathname, location.search, me?.id]);
  useEffect(() => { document.body.classList.toggle('nav-open', open); }, [open]);
  useEffect(() => {
    const onKey = (event) => { if (event.key === 'Escape') setOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <header>
      <button
        type="button" className="nav-toggle" aria-label="Menu" aria-expanded={open} aria-controls="nav"
        hidden={!me} onClick={() => setOpen((o) => !o)}
      >
        <Icon name={open ? 'close' : 'menu'} />
      </button>
      <h1>Badminton Booking</h1>
      <nav id="nav">
        {me && (
          <>
            <Link to="/"><Labelled icon="calendar">Slots</Labelled></Link>
            <Link to="/history"><Labelled icon="history">History</Labelled></Link>
            <Link to="/account"><Labelled icon="clock">Account</Labelled></Link>
            {isActiveAdmin(me) && <Link to="/admin"><Labelled icon="shield">Admin</Labelled></Link>}
            <button type="button" onClick={onSignOut}><Labelled icon="signOut">Sign out</Labelled></button>
          </>
        )}
      </nav>
      {/* Inside header, not body: the sticky header opens its own stacking
          context, so a backdrop outside it could paint over the drawer. */}
      <div className="nav-backdrop" onClick={() => setOpen(false)} />
    </header>
  );
}

function Pages({ me }) {
  if (!me) return <SignInPage />;
  return (
    <Routes>
      {/* Ahead of the status gate, deliberately: a deactivated member may
          still owe money, and this is the one page they must be able to reach. */}
      <Route path="/account" element={<AccountPage />} />
      {me.status !== 'APPROVED'
        ? <Route path="*" element={<StatusPage me={me} />} />
        : (
          <>
            <Route path="/history" element={<HistoryPage />} />
            <Route
              path="/admin/*"
              element={isActiveAdmin(me) ? <AdminShell /> : <Navigate to="/" replace />}
            />
            <Route path="/slots/:id" element={<SlotDetailPage />} />
            <Route path="*" element={<SlotsPage />} />
          </>
        )}
    </Routes>
  );
}

export function App() {
  const location = useLocation();
  const navigate = useNavigate();
  // undefined while the first /me is in flight, null when signed out.
  const [me, setMe] = useState(undefined);
  const [failure, setFailure] = useState(null);
  const [attempt, setAttempt] = useState(0);

  // Refreshed on every navigation, as the session can change underneath the
  // page — an admin approving you, or deactivating you.
  useEffect(() => {
    let live = true;
    get('/me').then(
      (who) => { if (live) { setMe(who); setFailure(null); } },
      (error) => {
        if (!live) return;
        if (error instanceof ApiError && error.status === 401) { setMe(null); setFailure(null); } else setFailure(error);
      },
    );
    return () => { live = false; };
  }, [location.pathname, location.search, attempt]);

  const signedOut = useCallback(() => setMe(null), []);
  // Sign out locally even if the logout call fails: a dead API must not leave
  // someone stuck signed in with no visible reason.
  const signOut = useCallback(async () => {
    try { await post('/auth/logout'); } catch (e) { console.warn('logout failed', e); }
    setMe(null);
    navigate('/sign-in');
  }, [navigate]);

  const session = useMemo(() => ({ me: me ?? null, signedOut, signOut }), [me, signedOut, signOut]);

  // The membership form is public: it works signed in or out, and needs
  // nothing from /me. `?embed=1` is the club website's iframe, so no header.
  const membership = location.pathname.startsWith('/membership');
  const embedded = membership && new URLSearchParams(location.search).get('embed') === '1';

  let content;
  if (membership) content = <MembershipRoutes />;
  else if (failure) content = <UnreachableCard error={failure} onRetry={() => setAttempt((n) => n + 1)} />;
  else if (me === undefined) content = 'Loading…';
  else content = <Pages me={me} />;

  return (
    <SessionContext.Provider value={session}>
      {!embedded && <Header me={me} onSignOut={signOut} />}
      <main id="app">{content}</main>
      <Toasts />
      <ConfirmHost />
    </SessionContext.Provider>
  );
}
