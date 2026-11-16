import { useEffect, useId, useMemo, useRef, useState } from 'react';

function matching(members, query) {
  const needle = query.trim().toLowerCase();
  if (needle === '') return members;
  return members.filter((m) =>
    m.name.toLowerCase().includes(needle) || (m.email ?? '').toLowerCase().includes(needle));
}

/**
 * A type-to-filter member picker that stands in for a <select>. `value` is the
 * chosen member's id, or '' for nobody; `onChange` receives the new id.
 *
 * Matches anywhere in the name or the email, ignoring case: two members can
 * share a name, and the email is what tells them apart. Follows the ARIA
 * combobox pattern — focus stays in the text box and the highlighted option is
 * announced through aria-activedescendant — so it works from the keyboard and
 * with a screen reader.
 *
 * The text box always ends up showing the member actually chosen: leave it
 * mid-search and it reverts, clear it and nobody is chosen. A half-typed name
 * never passes for a selection.
 */
export function MemberPicker({ members, value, onChange, placeholder = 'Type a name or email…' }) {
  const id = useId();
  const chosen = members.find((m) => m.id === value) ?? null;
  const [text, setText] = useState(chosen?.name ?? '');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const listRef = useRef(null);

  // A choice made or cleared from outside shows in the box.
  useEffect(() => { setText(chosen?.name ?? ''); }, [chosen?.id]);

  // Showing the chosen member's own name is not a search, so everyone is listed.
  const query = chosen && text === chosen.name ? '' : text;
  const shown = useMemo(() => matching(members, query), [members, query]);

  useEffect(() => {
    if (open && active >= 0) listRef.current?.children[active]?.scrollIntoView({ block: 'nearest' });
  }, [open, active]);

  const openFor = (q) => {
    setOpen(true);
    setActive(q.trim() !== '' && matching(members, q).length > 0 ? 0 : -1);
  };

  const choose = (member) => {
    setText(member ? member.name : '');
    setOpen(false);
    setActive(-1);
    if ((member?.id ?? '') !== (value ?? '')) onChange(member?.id ?? '');
  };

  const onKeyDown = (event) => {
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        if (!open) openFor(query);
        else setActive((a) => Math.min(a + 1, shown.length - 1));
        break;
      case 'ArrowUp':
        event.preventDefault();
        if (open) setActive((a) => Math.max(a - 1, 0));
        break;
      case 'Enter':
        if (open && active >= 0 && shown[active]) {
          event.preventDefault();
          choose(shown[active]);
        }
        break;
      case 'Escape':
        if (open) {
          event.preventDefault();
          choose(chosen);
        }
        break;
      default:
    }
  };

  return (
    <div className="picker">
      <input
        type="text" role="combobox" placeholder={placeholder} autoComplete="off" spellCheck="false"
        aria-autocomplete="list" aria-expanded={open} aria-controls={`${id}-list`}
        aria-activedescendant={open && active >= 0 ? `${id}-option-${active}` : undefined}
        value={text}
        onFocus={() => openFor(query)}
        onChange={(event) => {
          const next = event.target.value;
          setText(next);
          // Emptying the box is how a choice is undone — "All players" on a filter.
          if (next.trim() === '' && chosen) onChange('');
          openFor(next);
        }}
        onKeyDown={onKeyDown}
        onBlur={() => choose(chosen)}
      />
      <ul className="picker-list" role="listbox" id={`${id}-list`} hidden={!open} ref={listRef}>
        {shown.length === 0
          ? <li className="picker-empty" role="presentation">No matching member</li>
          : shown.map((m, i) => (
            <li
              key={m.id} role="option" id={`${id}-option-${i}`} className="picker-option"
              aria-selected={i === active}
              // mousedown, not click: a click lands after the text box has
              // already lost focus, and losing focus reverts an unfinished search.
              onMouseDown={(event) => { event.preventDefault(); choose(m); }}
            >
              <span className="picker-name">{m.name}</span>
              <span className="picker-meta">{`rank ${m.rank ?? '—'} · ${m.email ?? ''}`}</span>
            </li>
          ))}
      </ul>
    </div>
  );
}
