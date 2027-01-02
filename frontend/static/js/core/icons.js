// Small inline SVG icons (stroke style, currentColor). Use instead of emoji
// for UI/feature/status marks. Decorative by default: aria-hidden, and the
// surrounding text carries the meaning for screen readers.
const p = (d) =>
  `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${d}</svg>`;

export const icons = {
  check: p('<path d="M20 6 9 17l-5-5"/>'),
  alert: p('<path d="M12 3 2.5 20h19L12 3z"/><path d="M12 10v4"/><path d="M12 17.5h.01"/>'),
  pin: p('<path d="M12 21s-7-5.5-7-11a7 7 0 0 1 14 0c0 5.5-7 11-7 11z"/><circle cx="12" cy="10" r="2.6"/>'),
  clock: p('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
  briefcase: p('<rect x="3" y="7.5" width="18" height="12" rx="2"/><path d="M9 7.5V6a3 3 0 0 1 3-3v0a3 3 0 0 1 3 3v1.5"/><path d="M3 13h18"/>'),
  bookmark: p('<path d="M6 3.5h12V21l-6-4.2L6 21z"/>'),
  chat: p('<path d="M21 12a8 8 0 0 1-8 8H4l2.3-2.9A8 8 0 1 1 21 12z"/>'),
  shield: p('<path d="M12 3l7 2.5V11c0 4.6-3 8.4-7 10-4-1.6-7-5.4-7-10V5.5L12 3z"/><path d="m9 11.5 2 2 4-4.5"/>'),
  calendar: p('<rect x="3.5" y="5" width="17" height="16" rx="2"/><path d="M3.5 10h17M8 3v4M16 3v4"/>'),
  users: p('<circle cx="9" cy="8" r="3.5"/><path d="M3 20c.6-3.2 3-5 6-5s5.4 1.8 6 5"/><path d="M16 5.2a3.5 3.5 0 0 1 0 5.9M17.8 15.4c1.7.7 2.8 2.2 3.2 4.6"/>'),
  doc: p('<path d="M6 2.5h8L19 7v14.5H6z"/><path d="M14 2.5V7h5"/><path d="M9 13h6M9 17h6"/>'),
  search: p('<circle cx="11" cy="11" r="7"/><path d="m20.5 20.5-4.6-4.6"/>'),
  bell: p('<path d="M18 16v-5a6 6 0 1 0-12 0v5l-1.5 3h15L18 16z"/><path d="M10 21a2.2 2.2 0 0 0 4 0"/>'),
  building: p('<rect x="5" y="3" width="14" height="18"/><path d="M9 7h2M13 7h2M9 11h2M13 11h2M9 15h2M13 15h2M10 21v-3h4v3"/>'),
  wallet: p('<rect x="3" y="6" width="18" height="13" rx="2"/><path d="M3 10h18"/><path d="M16.5 15h.01"/>'),
  arrowRight: p('<path d="M4 12h15M13 6l6 6-6 6"/>'),
  x: p('<path d="M6 6l12 12M18 6 6 18"/>'),
  star: p('<path d="m12 3.5 2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8L3.5 9.7l5.9-.9L12 3.5z"/>'),
  eye: p('<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/>'),
  ban: p('<circle cx="12" cy="12" r="9"/><path d="M5.5 5.5l13 13"/>'),
  moon: p('<path d="M20 13.5A8.5 8.5 0 1 1 10.5 4a7 7 0 0 0 9.5 9.5z"/>'),
  sun: p('<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2.5M12 19v2.5M2.5 12H5M19 12h2.5M5 5l1.8 1.8M17.2 17.2 19 19M19 5l-1.8 1.8M6.8 17.2 5 19"/>'),
  flag: p('<path d="M5 21V4"/><path d="M5 4h12l-2.5 4L17 12H5"/>'),
};
