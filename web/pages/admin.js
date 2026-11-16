import { el, navigate } from '/app.js';
import { icon } from '/icons.js';

/**
 * The admin area's own navigation.
 *
 * The club's top bar answers "what am I doing" — booking, or looking at my
 * record. This second bar answers "what am I administering", and it stays put
 * across all of them so no section is a dead end you leave through the back
 * button. Order is by how often it is used: members first, because approving
 * and ranking people is the standing job.
 */
const SECTIONS = [
  { path: '/admin/players', label: 'Members', icon: 'users' },
  { path: '/admin/slots', label: 'Slots', icon: 'calendar' },
  { path: '/admin/venues', label: 'Venues & categories', icon: 'building' },
  { path: '/admin/rates', label: 'Rates & fees', icon: 'tag' },
  { path: '/admin/history', label: 'Club history', icon: 'history' },
];

/**
 * Two renderings of the same five sections, swapped by CSS at 1024px — never
 * both visible at once. The pill row stays for desktop, where there is room
 * for it; below that a custom dropdown replaces it (see .subnav-dropdown in
 * style.css), since a row of pills there either wraps across several lines
 * or scrolls sideways. Built from div/button/ul rather than a <select> so it
 * can carry the same icon-plus-label rows and "Admin" title the rest of the
 * app's chrome uses — a native select can only ever show plain text.
 */
function subnav(active) {
  const links = el('nav', { class: 'subnav' }, SECTIONS.map((s) => el('button', {
    type: 'button',
    class: s.path === active ? 'subnav-link subnav-on' : 'subnav-link',
    ...(s.path === active ? { 'aria-current': 'page' } : {}),
    onclick: () => navigate(s.path),
  }, icon(s.icon), el('span', {}, s.label))));

  return [links, subnavDropdown(active)];
}

/**
 * The mobile dropdown: a toggle reading "Admin" with a caret, and a menu of
 * the five sections beneath it. Closing on an outside click reuses the
 * member-picker's proven trick (member-picker.js) rather than a document-
 * level listener — subnav() runs fresh on every /admin render, so a
 * document listener added here would never be removed and pile up one per
 * visit. A blur on the toggle closes the menu, and each option is chosen on
 * mousedown with preventDefault so it never steals focus first and fires
 * that blur before its own click lands.
 */
function subnavDropdown(active) {
  let open = false;

  const toggle = el('button', {
    type: 'button', class: 'subnav-dropdown-toggle',
    'aria-haspopup': 'true', 'aria-expanded': 'false',
    onclick: () => setOpen(!open),
  },
    el('span', { class: 'subnav-dropdown-title' }, 'Admin'),
    icon('chevronDown', 'subnav-dropdown-caret'));

  const menu = el('ul', { class: 'subnav-dropdown-menu', role: 'menu' },
    SECTIONS.map((s) => el('li', { role: 'none' }, el('button', {
      type: 'button', role: 'menuitem',
      class: s.path === active ? 'subnav-dropdown-option subnav-on' : 'subnav-dropdown-option',
      ...(s.path === active ? { 'aria-current': 'true' } : {}),
      onmousedown: (event) => { event.preventDefault(); setOpen(false); navigate(s.path); },
    }, icon(s.icon), el('span', {}, s.label)))));
  menu.hidden = true;

  const root = el('div', { class: 'subnav-dropdown' }, toggle, menu);

  function setOpen(next) {
    open = next;
    menu.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    root.classList.toggle('subnav-dropdown-open', open);
  }

  toggle.addEventListener('blur', () => setOpen(false));
  toggle.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') setOpen(false);
  });

  return root;
}

/**
 * Which section a path belongs to. A roster lives under /admin/slots/{id} and
 * is still the Slots section, so this matches on the prefix rather than on
 * equality — otherwise opening a roster would unlight the whole bar.
 */
function sectionFor(path) {
  return SECTIONS.find((s) => path === s.path || path.startsWith(`${s.path}/`))?.path
    ?? '/admin/players';
}

export async function adminPage() {
  const path = location.pathname;
  const reload = () => navigate(location.pathname);
  const active = sectionFor(path);

  const body = await (async () => {
    const roster = path.match(/^\/admin\/slots\/(.+)$/);
    if (roster) {
      const { rosterPage } = await import('/pages/admin-slots.js');
      return rosterPage(roster[1], reload);
    }
    if (active === '/admin/slots') {
      const { slotsPage } = await import('/pages/admin-slots.js');
      return slotsPage(reload);
    }
    if (active === '/admin/venues') {
      const { venuesPage } = await import('/pages/admin-venues.js');
      return venuesPage(reload);
    }
    if (active === '/admin/rates') {
      const { ratesPage } = await import('/pages/admin-rates.js');
      return ratesPage(reload);
    }
    if (active === '/admin/history') {
      const { adminHistoryPage } = await import('/pages/admin-history.js');
      return adminHistoryPage();
    }
    const { playersPage } = await import('/pages/admin-players.js');
    return playersPage();
  })();

  return el('div', {}, subnav(active), body);
}
