import { get, post, ApiError } from '/api.js';
import { icon } from '/icons.js';

let me = null;

/**
 * Who is signed in, as /api/me last answered — every route load refreshes it
 * before rendering, so a page can read it without a request of its own. Null
 * while signed out.
 */
export const whoami = () => me;

export function navigate(path) {
  history.pushState({}, '', path);
  route();
}

export function render(node) {
  const app = document.getElementById('app');
  app.replaceChildren(node);
}

export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('on')) node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'class') node.className = v;
    else node.setAttribute(k, v);
  }
  node.append(...children.flat().filter((c) => c != null && c !== false));
  return node;
}

// ---------- the nav drawer, on screens narrower than 1024px ----------

// Built once at load, not per-route: drawNav() only ever replaces the links
// inside #nav, so the toggle and backdrop must live outside that call or
// every navigation would throw them away and rebuild them for nothing.
const navToggle = el('button', {
  type: 'button', class: 'nav-toggle', 'aria-label': 'Menu',
  'aria-expanded': 'false', 'aria-controls': 'nav',
  onclick: () => setNavOpen(!document.body.classList.contains('nav-open')),
}, icon('menu'));
document.querySelector('header').prepend(navToggle);

// Appended inside header, not body: header is `position: sticky`, which
// (unlike absolute/relative) always opens its own stacking context — so a
// z-index on nav only ever gets compared against siblings *within* header.
// A backdrop living at the body level would have its z-index compared at
// the wrong level entirely and could end up painted over the drawer despite
// a lower number, intercepting every click meant for a nav link.
const navBackdrop = el('div', { class: 'nav-backdrop', onclick: () => setNavOpen(false) });
document.querySelector('header').append(navBackdrop);

function setNavOpen(open) {
  document.body.classList.toggle('nav-open', open);
  navToggle.setAttribute('aria-expanded', String(open));
  navToggle.replaceChildren(icon(open ? 'close' : 'menu'));
}

window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') setNavOpen(false);
});

async function loadMe() {
  try {
    me = await get('/me');
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) me = null;
    else throw e;
  }
  return me;
}

function drawNav() {
  const nav = document.getElementById('nav');
  // Every redraw is a navigation (or the equivalent — signing in, signing
  // out), so the drawer a phone opened it from has done its job and should
  // not still be sitting open over the page it just navigated to.
  setNavOpen(false);
  navToggle.hidden = !me;
  if (!me) return nav.replaceChildren();
  const links = [
    el('a', { href: '/', onclick: linkTo('/') }, icon('calendar'), el('span', {}, 'Slots')),
    el('a', { href: '/history', onclick: linkTo('/history') }, icon('history'), el('span', {}, 'History')),
    el('a', { href: '/account', onclick: linkTo('/account') }, icon('clock'), el('span', {}, 'Account')),
  ];
  if (me.isAdmin && me.status === 'APPROVED') {
    links.push(el('a', { href: '/admin', onclick: linkTo('/admin') }, icon('shield'), el('span', {}, 'Admin')));
  }
  // Sign out locally even if the logout call fails: a dead host must not leave
  // someone stuck signed in with no visible reason (same failure as route()'s).
  links.push(el('button', {
    onclick: async () => {
      try { await post('/auth/logout'); } catch (e) { console.warn('logout failed', e); }
      me = null;
      navigate('/sign-in');
    },
  }, icon('signOut'), el('span', {}, 'Sign out')));
  nav.replaceChildren(...links);
}

function linkTo(path) {
  return (event) => { event.preventDefault(); navigate(path); };
}

/**
 * The one screen that must never depend on the API being up. `loadMe()` maps a
 * 401 to "signed out" and rethrows everything else, and the Functions host in
 * this demo dies on its own every couple of minutes (see the README's
 * troubleshooting section), so without this the page keeps its initial
 * "Loading…" forever and says nothing about why.
 */
function unreachableCard(error) {
  const detail = error instanceof ApiError
    ? `The API answered ${error.status}: ${error.detail}`
    : `The request never completed: ${error?.message ?? String(error)}`;

  return el('div', { class: 'card' },
    el('h2', {}, 'Cannot reach the API'),
    el('p', { class: 'error' }, detail),
    el('p', { class: 'muted' },
      'In this local demo that almost always means the Functions host has stopped. '
      + 'Restart it with `func start --port 7071` in the api/ folder, then retry.'),
    el('button', { onclick: () => { route(); } }, 'Retry'));
}

async function route() {
  try {
    await renderRoute();
  } catch (e) {
    // A 401 anywhere is a session that expired, not an outage — keep reporting it
    // exactly as loadMe() already does, because telling someone they are signed
    // out when the host is merely dead sends them off to re-request a magic link
    // that will not arrive either.
    if (e instanceof ApiError && e.status === 401) {
      me = null;
      drawNav();
      const { signInPage } = await import('/pages/sign-in.js');
      render(signInPage());
      return;
    }
    console.warn('route failed', e);
    drawNav();
    render(unreachableCard(e));
  }
}

async function renderRoute() {
  await loadMe();
  drawNav();
  const path = location.pathname;

  if (!me) {
    const { signInPage } = await import('/pages/sign-in.js');
    return render(signInPage());
  }
  // Ahead of the status gate, deliberately: a deactivated member may still owe
  // money, and this is the one page they must be able to reach (spec §6.5).
  if (path === '/account') {
    const { accountPage } = await import('/pages/account.js');
    return render(await accountPage());
  }
  if (me.status !== 'APPROVED') {
    const { statusPage } = await import('/pages/sign-in.js');
    return render(statusPage(me));
  }
  if (path === '/history') {
    const { historyPage } = await import('/pages/history.js');
    return render(await historyPage());
  }
  // Everything under /admin goes through the admin shell, club history
  // included: the shell is what draws the admin navigation, and a section that
  // routed around it would be the one page with no way back.
  if (path.startsWith('/admin')) {
    const { adminPage } = await import('/pages/admin.js');
    return render(await adminPage());
  }
  const { slotsPage, slotDetailPage } = await import('/pages/slots.js');
  const match = path.match(/^\/slots\/(.+)$/);
  return render(match ? await slotDetailPage(match[1]) : await slotsPage());
}

window.addEventListener('popstate', route);
route();
