// Hand-drawn 16px glyphs. All use currentColor unless a semantic colour is set by CSS.
const escAttr = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const svg = (body, cls = '', label = '') => {
  const l = escAttr(label);
  return `<svg class="ico ${cls}" viewBox="0 0 16 16" width="16" height="16" fill="none" ${l ? `role="img" aria-label="${l}"` : 'aria-hidden="true"'}>${l ? `<title>${l}</title>` : ''}${body}</svg>`;
};

// Status glyph, chosen from the ontology category (active, wip, done, frozen) and the status name.
export function statusIcon(item, label = true) {
  const name = String(item?.status || '');
  const cls = item?.cls;
  if (!name && !cls) return '';
  const title = label ? name.replace(/_/g, ' ') : '';
  if (!cls || cls === 'unknown') return svg('<circle cx="8" cy="8" r="2.4" fill="currentColor"/>', 'st', title);
  if (cls === 'done' || cls === 'canceled') {
    if (cls === 'canceled') {
      return svg('<circle cx="8" cy="8" r="6" fill="currentColor"/><path d="M5.9 5.9l4.2 4.2m0-4.2-4.2 4.2" stroke="var(--glyph-on)" stroke-width="1.5" stroke-linecap="round"/>', 'st st-canceled', title);
    }
    return svg('<circle cx="8" cy="8" r="6" fill="currentColor"/><path d="M5.3 8.2l1.8 1.8 3.6-3.7" stroke="var(--glyph-on)" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>', 'st st-done', title);
  }
  if (cls === 'frozen') {
    return svg('<circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.5" stroke-dasharray="1.6 2.1"/><path d="M6.6 6v4M9.4 6v4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>', 'st st-frozen', title);
  }
  if (cls === 'working') {
    if (name === 'blocked') {
      return svg('<circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.5"/><path d="M5.4 8h5.2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>', 'st st-blocked', title);
    }
    const wedge = name === 'hooked' ? 'M8 8V3.2A4.8 4.8 0 0 1 12.8 8Z' : 'M8 8V3.2A4.8 4.8 0 0 1 8 12.8Z';
    return svg(`<circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.5"/><path d="${wedge}" fill="currentColor"/>`, 'st st-wip', title);
  }
  return svg('<circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.5"/>', 'st st-todo', title);
}

export const PRIORITY_NAMES = ['Urgent', 'High', 'Medium', 'Low', 'Backlog'];

export function priorityIcon(raw) {
  // Only the integers 0–4 are priorities; anything else is "no priority" and
  // never reaches the markup.
  const n = typeof raw === 'string' && /^[0-4]$/.test(raw.trim()) ? Number(raw) : raw;
  const p = Number.isInteger(n) && n >= 0 && n <= 4 ? n : null;
  if (p === 0) {
    return svg('<rect x="2" y="2" width="12" height="12" rx="3" fill="currentColor"/><path d="M8 4.6v4.2" stroke="var(--glyph-on)" stroke-width="1.8" stroke-linecap="round"/><circle cx="8" cy="11.1" r="1" fill="var(--glyph-on)"/>', 'pr pr-urgent', 'Urgent');
  }
  if (p == null) {
    return svg('<path d="M3 8h2M7 8h2M11 8h2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>', 'pr pr-none', 'No priority');
  }
  const on = p === 1 ? 3 : p === 2 ? 2 : p === 3 ? 1 : 0;
  const bars = [[3, 9, 4], [7, 6, 7], [11, 3, 10]].map(([x, y, h], i) =>
    `<rect x="${x - 1}" y="${y}" width="2.4" height="${h}" rx="0.8" fill="currentColor" opacity="${i < on ? 1 : 0.28}"/>`).join('');
  return svg(bars, `pr pr-${p}`, PRIORITY_NAMES[p]);
}

const I = {
  inbox: '<path d="M2.5 9.2V12a1.5 1.5 0 0 0 1.5 1.5h8a1.5 1.5 0 0 0 1.5-1.5V9.2M2.5 9.2l1.7-5.1A1.5 1.5 0 0 1 5.6 3h4.8a1.5 1.5 0 0 1 1.4 1.1l1.7 5.1M2.5 9.2h3l.8 1.6h3.4l.8-1.6h3" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>',
  changes: '<circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.3"/><path d="M8 5v3.2l2 1.3" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>',
  active: '<circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.3"/><path d="M8 8V3.2A4.8 4.8 0 0 1 8 12.8Z" fill="currentColor"/>',
  blocked: '<circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.3"/><path d="M4.2 11.8l7.6-7.6" stroke="currentColor" stroke-width="1.3"/>',
  ontology: '<rect x="5.6" y="2.2" width="4.8" height="3.6" rx="1" stroke="currentColor" stroke-width="1.3"/><rect x="1.8" y="10.2" width="4.8" height="3.6" rx="1" stroke="currentColor" stroke-width="1.3"/><rect x="9.4" y="10.2" width="4.8" height="3.6" rx="1" stroke="currentColor" stroke-width="1.3"/><path d="M8 5.8v2.2M4.2 10.2V8h7.6v2.2" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>',
  milestone: '<path d="M8 2.2l5.8 5.8L8 13.8 2.2 8Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><path d="M8 5.2 10.8 8 8 10.8 5.2 8Z" fill="currentColor"/>',
  project: '<rect x="2.5" y="2.5" width="11" height="11" rx="2.5" stroke="currentColor" stroke-width="1.3"/><path d="M5.5 6h5M5.5 8.5h3" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>',
  search: '<circle cx="7" cy="7" r="4.3" stroke="currentColor" stroke-width="1.4"/><path d="M10.3 10.3 13.5 13.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>',
  chevronRight: '<path d="M6 4l4 4-4 4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>',
  chevronDown: '<path d="M4 6l4 4 4-4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>',
  close: '<path d="M4.5 4.5l7 7m0-7-7 7" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>',
  copy: '<rect x="5.5" y="5.5" width="8" height="8" rx="1.6" stroke="currentColor" stroke-width="1.3"/><path d="M10.5 3.5V3a1 1 0 0 0-1-1H3.5a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h.5" stroke="currentColor" stroke-width="1.3"/>',
  sun: '<circle cx="8" cy="8" r="2.8" stroke="currentColor" stroke-width="1.3"/><path d="M8 1.8v1.4M8 12.8v1.4M1.8 8h1.4M12.8 8h1.4M3.6 3.6l1 1M11.4 11.4l1 1M3.6 12.4l1-1M11.4 4.6l1-1" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>',
  moon: '<path d="M13 9.6A5.5 5.5 0 0 1 6.4 3a5.5 5.5 0 1 0 6.6 6.6Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>',
  arrowUp: '<path d="M8 13V3.5M4.5 7 8 3.5 11.5 7" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>',
  arrowDown: '<path d="M8 3v9.5M4.5 9 8 12.5 11.5 9" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>',
  parent: '<path d="M4 3v6.5A1.5 1.5 0 0 0 5.5 11H12M9.5 8.5 12 11l-2.5 2.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>',
  person: '<circle cx="8" cy="5.8" r="2.6" stroke="currentColor" stroke-width="1.3"/><path d="M3 13.5c.6-2.4 2.6-3.7 5-3.7s4.4 1.3 5 3.7" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>',
  comment: '<path d="M3 4.5A1.5 1.5 0 0 1 4.5 3h7A1.5 1.5 0 0 1 13 4.5v5a1.5 1.5 0 0 1-1.5 1.5H7l-3 2.5V11h.5A1.5 1.5 0 0 1 3 9.5Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>',
  plus: '<path d="M8 3.5v9M3.5 8h9" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>',
  check: '<path d="M3.5 8.4l2.9 2.9 6.1-6.3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>',
  menu: '<path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>',
  expand: '<path d="M9.5 2.5h4v4M13.5 2.5 9 7M6.5 13.5h-4v-4M2.5 13.5 7 9" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>',
  link: '<path d="M6.8 9.2l2.4-2.4M7.6 4.6l.9-.9a2.6 2.6 0 0 1 3.7 3.7l-.9.9M8.4 11.4l-.9.9a2.6 2.6 0 0 1-3.7-3.7l.9-.9" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>',
  dot: '<circle cx="8" cy="8" r="3" fill="currentColor"/>',
  warning: '<path d="M8 2.6 14 13H2Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><path d="M8 6.5v3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><circle cx="8" cy="11.2" r=".8" fill="currentColor"/>',
  calendar: '<rect x="2.5" y="3.5" width="11" height="10" rx="1.8" stroke="currentColor" stroke-width="1.3"/><path d="M2.5 6.8h11M5.5 2v2.6M10.5 2v2.6" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>',
  label: '<path d="M2.5 3.8v3.5a1 1 0 0 0 .3.7l5.4 5.4a1 1 0 0 0 1.4 0l3.4-3.4a1 1 0 0 0 0-1.4L7.6 3.2a1 1 0 0 0-.7-.3H3.4a.9.9 0 0 0-.9.9Z" stroke="currentColor" stroke-width="1.3"/><circle cx="5.4" cy="5.8" r=".9" fill="currentColor"/>',
  keyboard: '<rect x="1.5" y="4" width="13" height="8" rx="1.6" stroke="currentColor" stroke-width="1.3"/><path d="M4 6.6h.01M6.5 6.6h.01M9 6.6h.01M11.5 6.6h.01M5 9.4h6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>',
};

export function icon(name, cls = '') {
  return svg(I[name] || '', `ic ${cls}`);
}
