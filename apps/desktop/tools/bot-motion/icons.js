const paths = {
  shuffle: 'M3 6h2c6 0 7 12 14 12h2m-4-4 4 4-4 4M3 18h2c2 0 3-1 5-4M14 9c1-2 3-3 5-3h2m-4-4 4 4-4 4',
  download: 'M12 3v12m-5-5 5 5 5-5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4',
  pause: 'M8 5v14m8-14v14',
  play: 'M6 4q0-1 1-.5L20 11q1 1 0 2L7 20.5Q6 21 6 20Z',
  moon: 'M20.8 14.8A9 9 0 0 1 9.2 3.2a9 9 0 1 0 11.6 11.6Z',
  sun: 'M17 12a5 5 0 1 0-10 0 5 5 0 0 0 10 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5',
  expand: 'M4 9V4h5m6 0h5v5M4 15v5h5m6 0h5v-5',
  shrink: 'M4 9h5V4m6 0v5h5M4 15h5v5m6 0v-5h5',
  reset: 'M3 4v6h6m-6 0a9 9 0 1 1 1.5 7',
  idle: 'M21 12a9 9 0 1 0-18 0 9 9 0 0 0 18 0ZM9.5 10.5v3m5-3v3',
  listening: 'M3 11v3m4.5-7v11M12 3v18m4.5-13v9M21 11v3',
  thinking:
    'M18 17a7 7 0 0 0 3-6c0-4-4-7.5-9-7.5s-9 3-9 7.5c0 2 1 4 3 5l-1 5 5-2.6c3 .5 6 0 8-1.4ZM8 11h.1m3.9 0h.1m3.9 0h.1',
  working: 'M7 7l-5 5 5 5M17 7l5 5-5 5M14 4l-4 16',
  waiting: 'M21 12a9 9 0 1 0-18 0 9 9 0 0 0 18 0ZM9 9a3 3 0 1 1 4 3q-1 .4-1 2M12 17h.1',
  success: 'M20.7 10a9 9 0 1 1-5-6.2M8 11.5l4 4 9-11',
  error: 'M10.4 4.5a1.8 1.8 0 0 1 3.2 0l8 13.4a1.8 1.8 0 0 1-1.6 2.6H4a1.8 1.8 0 0 1-1.6-2.6ZM12 9v4M12 16.5h.1',
  sleep: 'M3 11h8l-8 9h8m3-16h7l-7 8h7',
  spin: 'M5 6a9 9 0 0 1 14 0A9 9 0 0 1 5 18M3.5 8C-2 14 9 16 20 12m-3-2 4 2-2 4M3 13l.1.6',
  morph:
    'M10 7a4 4 0 1 0-8 0 4 4 0 0 0 8 0Zm6 6h4q2 0 2 2v4q0 2-2 2h-4q-2 0-2-2v-4q0-2 2-2ZM14 4q6 0 6 5m-16 6q0 5 6 5',
  none: 'M20.5 12a8.5 8.5 0 1 0-17 0 8.5 8.5 0 0 0 17 0ZM6 18 18 6',
  check: 'M5 12l4 4L19 6',
  picker: 'M14 6 5 15l-1 5 5-1 9-9m-6-6 8 8m-5-5 4-4a2 2 0 0 1 3 3l-4 4',
};

export function icon(name) {
  const solid = name === 'play' || name === 'pause';
  return `<svg aria-hidden="true" viewBox="0 0 24 24" fill="${solid ? 'currentColor' : 'none'}" stroke="currentColor"
    stroke-width="${name === 'pause' ? 3.7 : 1.8}" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[name]}"/></svg>`;
}
