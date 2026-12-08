'use strict';

const page = document.querySelector('#visit-page');
const content = document.querySelector('#visit-content');
const themeToggle = document.querySelector('#visit-theme-toggle');
const iconByPlatform = {
  Instagram: '/assets/platform-instagram.jpg',
  TikTok: '/assets/platform-tiktok.jpg',
  Snapchat: '/assets/platform-snapchat.png'
};
const labels = {
  upcoming: 'قادمة',
  completed: 'تم تأكيد الزيارة',
  not_done: 'لم تتم الزيارة',
  cancelled: 'ملغاة'
};
let hasLoadedSchedule = false;
let loadingSchedule = false;

function setTheme(dark) {
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  themeToggle.setAttribute('aria-pressed', String(dark));
  themeToggle.textContent = dark ? 'الوضع الفاتح' : 'الوضع الداكن';
}

themeToggle.addEventListener('click', () => {
  setTheme(document.documentElement.dataset.theme !== 'dark');
});

function riyadhDate(offsetDays = 0) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  const date = new Date(Date.UTC(Number(values.year), Number(values.month) - 1, Number(values.day) + offsetDays));
  return date.toISOString().slice(0, 10);
}

function dateLabel(date, namedDates) {
  if (date === namedDates.get(-1)) return 'أمس';
  if (date === namedDates.get(0)) return 'اليوم';
  if (date === namedDates.get(1)) return 'غداً';
  return new Intl.DateTimeFormat('ar-SA-u-ca-gregory', {
    timeZone: 'Asia/Riyadh', weekday: 'long', day: 'numeric', month: 'short'
  }).format(new Date(`${date}T12:00:00+03:00`));
}

function escapeId(value) {
  return `visit-day-${String(value).replace(/[^0-9-]/g, '-')}`;
}

function formatTime(date, time) {
  const value = new Date(`${date}T${time}:00+03:00`);
  return new Intl.DateTimeFormat('ar-SA', {
    timeZone: 'Asia/Riyadh', hour: 'numeric', minute: '2-digit', hour12: true
  }).format(value);
}

function formatConfirmedAt(value) {
  return new Intl.DateTimeFormat('ar-SA-u-ca-gregory', {
    timeZone: 'Asia/Riyadh', weekday: 'long', year: 'numeric', month: 'long',
    day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true
  }).format(new Date(value));
}

function unavailable(message) {
  const box = document.createElement('div');
  box.className = 'visit-unavailable';
  box.textContent = message || 'هذا الرابط غير متاح حالياً';
  content.replaceChildren(box);
}

function makeVisitCard(visit) {
  const card = document.createElement('article');
  card.className = 'visit-card';
  const head = document.createElement('div');
  head.className = 'visit-card-head';
  const icon = document.createElement('img');
  icon.className = 'visit-platform-icon';
  icon.alt = '';
  icon.src = iconByPlatform[visit.platform] || '/assets/fikratak-digital-logo.png';
  const creator = document.createElement('div');
  creator.className = 'visit-creator';
  const name = document.createElement('strong');
  name.className = 'visit-creator-name';
  name.textContent = visit.name || 'المؤثر';
  const account = document.createElement('span');
  account.className = 'visit-creator-account';
  account.textContent = visit.username ? `@${visit.username.replace(/^@/, '')}` : '';
  creator.append(name, account);
  head.append(icon, creator);
  const details = document.createElement('div');
  details.className = 'visit-card-details';
  const time = document.createElement('span');
  time.className = 'visit-time';
  const startTime = formatTime(visit.date, visit.startTime);
  const endTime = visit.endTime ? formatTime(visit.date, visit.endTime) : '';
  time.textContent = endTime ? `${startTime} – ${endTime}` : startTime;
  const status = document.createElement('span');
  status.className = 'visit-status';
  status.dataset.status = visit.status;
  status.textContent = labels[visit.status] || labels.upcoming;
  details.append(time, status);
  if (visit.status === 'completed' && visit.confirmedAt) {
    const confirmedAt = document.createElement('span');
    confirmedAt.className = 'visit-confirmed-at';
    confirmedAt.textContent = `وقت التأكيد: ${formatConfirmedAt(visit.confirmedAt)}`;
    details.append(confirmedAt);
  }
  card.append(head, details);
  return card;
}

function renderSchedule(schedule) {
  const title = document.createElement('h1');
  title.className = 'visit-title';
  title.textContent = 'مواعيد الزيارات';
  const summary = document.createElement('p');
  summary.className = 'visit-summary';
  const confirmedCount = schedule.visits.filter((visit) => visit.status === 'completed').length;
  const clientLabel = [schedule.clientName, schedule.clientCompany].filter(Boolean).join(' · ');
  summary.textContent = `${clientLabel ? `${clientLabel} · ` : ''}الزيارات المؤكدة: ${confirmedCount} من ${schedule.visits.length}`;
  const namedDates = new Map([[-1, riyadhDate(-1)], [0, riyadhDate(0)], [1, riyadhDate(1)]]);
  const namedDateValues = [...namedDates.values()];
  const otherDates = [...new Set(schedule.visits.map((visit) => visit.date))]
    .filter((date) => !namedDateValues.includes(date))
    .sort();
  const sortedDates = [...namedDateValues, ...otherDates];
  const navigation = document.createElement('nav');
  navigation.className = 'visit-days';
  navigation.setAttribute('aria-label', 'التنقل بين أيام الزيارات');
  const sections = document.createElement('div');
  sections.className = 'visit-day-sections';
  for (const date of sortedDates) {
    const sectionId = escapeId(date);
    const link = document.createElement('a');
    link.className = 'visit-day';
    link.href = `#${sectionId}`;
    link.textContent = dateLabel(date, namedDates);
    navigation.append(link);
    const section = document.createElement('section');
    section.className = 'visit-day-section';
    section.id = sectionId;
    const heading = document.createElement('h2');
    heading.className = 'visit-day-heading';
    heading.textContent = `${dateLabel(date, namedDates)} · ${new Intl.DateTimeFormat('ar-SA-u-ca-gregory', {
      timeZone: 'Asia/Riyadh', day: 'numeric', month: 'long', year: 'numeric'
    }).format(new Date(`${date}T12:00:00+03:00`))}`;
    const grid = document.createElement('div');
    grid.className = 'visit-grid';
    const visits = schedule.visits.filter((visit) => visit.date === date);
    if (visits.length) visits.forEach((visit) => grid.append(makeVisitCard(visit)));
    else {
      const empty = document.createElement('p');
      empty.className = 'visit-empty-day';
      empty.textContent = 'لا توجد زيارة مجدولة في هذا اليوم.';
      grid.append(empty);
    }
    section.append(heading, grid);
    sections.append(section);
  }
  content.replaceChildren(title, summary, navigation, sections);
}

async function loadSchedule() {
  if (loadingSchedule) return;
  const token = location.pathname.match(/^\/visit-schedule\/([A-Za-z0-9_-]{40,60})$/)?.[1];
  if (!token) {
    unavailable('هذا الرابط غير متاح حالياً');
    return;
  }
  loadingSchedule = true;
  try {
    const response = await fetch(`/api/public-visit-schedules/${encodeURIComponent(token)}`, {
      credentials: 'same-origin',
      headers: { Accept: 'application/json' }
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || 'هذا الرابط غير متاح حالياً');
    renderSchedule(result);
    hasLoadedSchedule = true;
  } catch (error) {
    if (!hasLoadedSchedule) unavailable(error.message);
  } finally {
    loadingSchedule = false;
  }
}

setTheme(false);
void loadSchedule();
window.setInterval(() => {
  if (document.visibilityState === 'visible') void loadSchedule();
}, 60_000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') void loadSchedule();
});
