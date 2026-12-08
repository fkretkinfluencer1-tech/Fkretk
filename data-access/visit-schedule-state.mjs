const RIYADH_OFFSET = '+03:00';
const DAY_MS = 24 * 60 * 60 * 1000;

export function riyadhCalendarDate(now = Date.now()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date(now));
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

export function isVisitDateTodayInRiyadh(visitDate, now = Date.now()) {
  return typeof visitDate === 'string' && visitDate === riyadhCalendarDate(now);
}

export function publicVisitState(row, now = Date.now()) {
  if (row.status_override) return row.status_override;
  if (row.confirmed_at) return 'completed';
  if (!row.visit_date || !row.start_time) return 'upcoming';

  const start = Date.parse(`${row.visit_date}T${row.start_time}:00${RIYADH_OFFSET}`);
  const visitEnd = row.end_time
    ? Date.parse(`${row.visit_date}T${row.end_time}:00${RIYADH_OFFSET}`)
    : start;
  const notDoneTime = visitEnd + DAY_MS;
  return Number.isFinite(notDoneTime) && now >= notDoneTime ? 'not_done' : 'upcoming';
}
