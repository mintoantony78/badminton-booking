/**
 * Inline SVG icons.
 *
 * Hand-authored rather than pulled from a library, because `web/` has no
 * bundler and no dependencies: an npm icon package cannot be imported, and a
 * CDN icon font would add a network dependency and a flash of unstyled text on
 * every load. Inline SVG costs one module, works offline, and — because every
 * stroke is `currentColor` — an icon is automatically the colour of whatever
 * it sits in, so a pill's icon matches its pill without a second rule.
 *
 * One consistent outline style: 24×24 box, 1.75 stroke, round caps and joins.
 *
 * Icons here are decorative. Every one of them sits beside text that says the
 * same thing, because this project does not let shape or colour carry meaning
 * on its own — see the pill states in style.css. That is why they carry
 * `aria-hidden`: a screen reader should read the label, not the picture.
 */

const NS = 'http://www.w3.org/2000/svg';

// Each entry is a list of [tag, attrs] children of a shared 24×24 <svg>.
const PATHS = {
  calendar: [
    ['rect', { x: 3, y: 4, width: 18, height: 18, rx: 2 }],
    ['path', { d: 'M8 2v4M16 2v4M3 10h18' }],
  ],
  history: [
    ['path', { d: 'M3 3v5h5' }],
    ['path', { d: 'M3.05 13A9 9 0 1 0 6 5.3L3 8' }],
    ['path', { d: 'M12 7v5l4 2' }],
  ],
  shield: [['path', { d: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z' }]],
  signOut: [
    ['path', { d: 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4' }],
    ['path', { d: 'M16 17l5-5-5-5M21 12H9' }],
  ],
  chevronLeft: [['path', { d: 'M15 18l-6-6 6-6' }]],
  chevronRight: [['path', { d: 'M9 18l6-6-6-6' }]],
  mapPin: [
    ['path', { d: 'M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0z' }],
    ['circle', { cx: 12, cy: 10, r: 3 }],
  ],
  filter: [['path', { d: 'M22 3H2l8 9.46V19l4 2v-8.54L22 3z' }]],
  clock: [
    ['circle', { cx: 12, cy: 12, r: 10 }],
    ['path', { d: 'M12 6v6l4 2' }],
  ],
  users: [
    ['path', { d: 'M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2' }],
    ['circle', { cx: 9, cy: 7, r: 4 }],
    ['path', { d: 'M23 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75' }],
  ],
  checkCircle: [
    ['path', { d: 'M22 11.08V12a10 10 0 1 1-5.93-9.14' }],
    ['path', { d: 'M22 4L12 14.01l-3-3' }],
  ],
  hourglass: [
    ['path', { d: 'M6 2h12M6 22h12' }],
    ['path', { d: 'M6 2v6a6 6 0 0 0 6 6 6 6 0 0 0 6-6V2' }],
    ['path', { d: 'M6 22v-6a6 6 0 0 1 6-6 6 6 0 0 1 6 6v6' }],
  ],
  plusCircle: [
    ['circle', { cx: 12, cy: 12, r: 10 }],
    ['path', { d: 'M12 8v8M8 12h8' }],
  ],
  ban: [
    ['circle', { cx: 12, cy: 12, r: 10 }],
    ['path', { d: 'M4.93 4.93l14.14 14.14' }],
  ],
  xCircle: [
    ['circle', { cx: 12, cy: 12, r: 10 }],
    ['path', { d: 'M15 9l-6 6M9 9l6 6' }],
  ],
  undo: [
    ['path', { d: 'M3 7v6h6' }],
    ['path', { d: 'M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13' }],
  ],
  userMinus: [
    ['path', { d: 'M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2' }],
    ['circle', { cx: 8.5, cy: 7, r: 4 }],
    ['path', { d: 'M23 11h-6' }],
  ],
  alertCircle: [
    ['circle', { cx: 12, cy: 12, r: 9 }],
    ['path', { d: 'M12 8v5M12 16.5v.01' }],
  ],
  // A three-quarter ring: the gap is what makes the rotation visible. Spun by
  // .icon-spin in style.css, which prefers-reduced-motion stops — the word
  // beside it ("Booking…") is what actually reports the wait.
  spinner: [
    ['path', { d: 'M12 3a9 9 0 1 0 9 9' }],
  ],
  // A shut padlock, for the end of the booking window. "Full" already has the
  // barred circle, and two states wearing one glyph is a state fewer.
  lock: [
    ['rect', { x: 4, y: 10.5, width: 16, height: 10.5, rx: 2 }],
    ['path', { d: 'M8 10.5V7a4 4 0 0 1 8 0v3.5' }],
  ],
  // A place held rather than settled: the Booked pill, against the tick that
  // marks a confirmed one.
  bookmark: [['path', { d: 'M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z' }]],
  // The admin's members list: one person plus a plus, against userMinus's
  // person plus a minus, so add and remove read as a pair.
  userPlus: [
    ['circle', { cx: 9, cy: 8, r: 4 }],
    ['path', { d: 'M2 21v-1a6 6 0 0 1 6-6h2a6 6 0 0 1 5 2.7M18 11v6M15 14h6' }],
  ],
  edit: [
    ['path', { d: 'M4 20h4l10-10a2.8 2.8 0 0 0-4-4L4 16v4z' }],
    ['path', { d: 'M13.5 6.5l4 4' }],
  ],
  trash: [
    ['path', { d: 'M4 7h16M10 7V5a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v2' }],
    ['path', { d: 'M6 7l1 13a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-13' }],
  ],
  search: [
    ['circle', { cx: 11, cy: 11, r: 6 }],
    ['path', { d: 'M20 20l-4.5-4.5' }],
  ],
  building: [
    ['path', { d: 'M4 21V6a2 2 0 0 1 2-2h7a2 2 0 0 1 2 2v15' }],
    ['path', { d: 'M15 10h3a2 2 0 0 1 2 2v9M4 21h16M8 8h3M8 12h3M8 16h3' }],
  ],
  tag: [
    ['path', { d: 'M3 12V5a2 2 0 0 1 2-2h7l9 9-9 9-9-9z' }],
    ['path', { d: 'M7.5 7.5v.01' }],
  ],
  // The nav-drawer toggle on narrow screens. Swaps for `close` once the
  // drawer is open, the same open/shut pair every hamburger button uses.
  menu: [['path', { d: 'M4 6h16M4 12h16M4 18h16' }]],
  close: [['path', { d: 'M6 6l12 12M18 6L6 18' }]],
  // The admin subnav dropdown's caret. Rotates 180° when open (see
  // .subnav-dropdown-open in style.css) rather than swapping icons, since
  // it is already a plain directional arrow.
  chevronDown: [['path', { d: 'M6 9l6 6 6-6' }]],
};

/**
 * Build one icon. `name` must be a key of PATHS; an unknown name returns null
 * rather than throwing, so a typo costs an icon and not the whole page.
 */
export function icon(name, className = '') {
  const parts = PATHS[name];
  if (!parts) return null;

  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.75');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', `icon ${className}`.trim());

  for (const [tag, attrs] of parts) {
    const node = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    svg.append(node);
  }
  return svg;
}

/** The icon that goes with each history outcome code. */
export const OUTCOME_ICON = {
  PLAYED: 'checkCircle',
  NOT_PROMOTED: 'hourglass',
  WITHDREW: 'undo',
  REMOVED: 'userMinus',
  SLOT_CANCELLED: 'xCircle',
};
