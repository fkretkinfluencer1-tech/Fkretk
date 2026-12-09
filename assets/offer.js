'use strict';

const app = document.querySelector('#offer-app');
const token = location.pathname.split('/').filter(Boolean).at(-1) || '';
const themeKey = 'fikratak-offer-theme';

function setTheme(dark) {
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  const button = document.querySelector('#offer-theme-toggle');
  button.textContent = dark ? 'الوضع الفاتح' : 'الوضع الداكن';
  button.setAttribute('aria-pressed', String(dark));
}

try { setTheme(localStorage.getItem(themeKey) === 'dark'); } catch { setTheme(false); }
document.querySelector('#offer-theme-toggle').addEventListener('click', () => {
  const dark = document.documentElement.dataset.theme !== 'dark';
  try { localStorage.setItem(themeKey, dark ? 'dark' : 'light'); } catch {}
  setTheme(dark);
});

function accounts(item) {
  return [
    ['Instagram', item.instagramUsername, item.instagramFollowers],
    ['TikTok', item.tiktokUsername, item.tiktokFollowers],
    ['Snapchat', item.snapchatUsername, item.snapchatFollowers]
  ].filter((entry) => entry[1]).map((entry) => {
    const username = String(entry[1]).replace(/^@/, '');
    return entry[0] + ': @' + username + (entry[2] ? ' · ' + entry[2] : '');
  }).join(' · ');
}

function card(item, type, index) {
  const article = document.createElement('article');
  article.className = type === 'delivery' ? 'offer-delivery-card' : 'offer-card';
  article.style.animationDelay = Math.min(index * 70, 420) + 'ms';
  const head = document.createElement('div');
  head.className = 'offer-card-head';
  const image = document.createElement('img');
  image.className = 'offer-avatar';
  image.src = item.profileImage || item.placeholderImage || '/assets/fikratak-favicon.svg';
  image.alt = item.name || item.mainUsername || 'معلن';
  image.loading = 'lazy';
  const identity = document.createElement('div');
  const name = document.createElement('h2');
  name.className = 'offer-name';
  name.textContent = item.name || item.mainUsername || 'معلن';
  identity.append(name);
  const accountText = accounts(item);
  if (accountText) {
    const account = document.createElement('p');
    account.className = 'offer-account';
    account.textContent = accountText;
    identity.append(account);
  }
  head.append(image, identity);
  article.append(head);
  if (type === 'prospective') {
    const actions = document.createElement('div');
    actions.className = 'offer-actions';
    [['accepted', 'قبول'], ['rejected', 'رفض']].forEach((entry) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'offer-button ' + (entry[0] === 'accepted' ? 'offer-button-primary' : 'offer-button-secondary');
      button.dataset.offerDecision = entry[0];
      button.dataset.influencerId = item.influencerId;
      button.textContent = entry[1];
      actions.append(button);
    });
    article.append(actions);
  }
  return article;
}

async function copyText(button, value) {
  try { await navigator.clipboard.writeText(value); }
  catch {
    const textarea = document.createElement('textarea');
    textarea.value = value;
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.append(textarea);
    textarea.select();
    document.execCommand('copy');
    textarea.remove();
  }
  button.textContent = 'تم النسخ ✓';
  setTimeout(() => { button.textContent = 'نسخ'; }, 1600);
}

function hero(result) {
  const section = document.createElement('section');
  section.className = 'offer-hero';
  const title = document.createElement('h1');
  title.textContent = result.offerName || result.companyName || '';
  const subtitle = document.createElement('p');
  subtitle.textContent = result.clientName || result.companyName || '';
  section.append(title, subtitle);
  return section;
}

function renderProspective(result) {
  app.replaceChildren(hero(result));
  const grid = document.createElement('div');
  grid.className = 'offer-grid';
  result.influencers.forEach((item, index) => grid.append(card(item, 'prospective', index)));
  app.append(grid);
}

function timeLabel(value) {
  if (!value || !/^\d{2}:\d{2}$/.test(value)) return 'الوقت يُحدد لاحقًا';
  const parts = value.split(':').map(Number);
  const suffix = parts[0] >= 12 ? 'م' : 'ص';
  const hour = parts[0] % 12 || 12;
  return hour + ':' + String(parts[1]).padStart(2, '0') + ' ' + suffix;
}

function riyadhDate(value) {
  const date = new Date(String(value) + 'T12:00:00+03:00');
  return new Intl.DateTimeFormat('ar-SA-u-ca-gregory', {
    timeZone: 'Asia/Riyadh', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric'
  }).format(date);
}

function renderVisits(result) {
  const section = hero(result);
  const dates = Array.from(new Set(result.influencers.flatMap((item) =>
    (item.visits || []).map((visit) => visit.visitDate)).filter(Boolean))).sort();
  const confirmed = result.influencers.flatMap((item) => item.visits || [])
    .filter((visit) => visit.status === 'completed' || visit.confirmedAt).length;
  const total = result.influencers.reduce((count, item) => count + (item.visits || []).length, 0);
  const stats = document.createElement('div');
  stats.className = 'offer-stats';
  [['الزيارات', total], ['الأيام', dates.length], ['المؤكدة', confirmed]].forEach((entry) => {
    const stat = document.createElement('div');
    stat.className = 'offer-stat';
    const label = document.createElement('span');
    label.textContent = entry[0];
    const value = document.createElement('strong');
    value.textContent = String(entry[1]);
    stat.append(label, value);
    stats.append(stat);
  });
  section.append(stats);
  app.replaceChildren(section);
  const timeline = document.createElement('div');
  timeline.className = 'offer-timeline';
  dates.forEach((date) => {
    const day = document.createElement('section');
    day.className = 'offer-day';
    day.dataset.visitDate = date;
    const dayTitle = document.createElement('h2');
    dayTitle.className = 'offer-day-title';
    dayTitle.textContent = new Intl.DateTimeFormat('ar-SA-u-ca-gregory', {
      timeZone: 'Asia/Riyadh', weekday: 'long'
    }).format(new Date(String(date) + 'T12:00:00+03:00'));
    const dayDate = document.createElement('p');
    dayDate.className = 'offer-day-date';
    dayDate.textContent = riyadhDate(date);
    day.append(dayTitle, dayDate);
    const rows = result.influencers.flatMap((item) =>
      (item.visits || []).filter((visit) => visit.visitDate === date).map((visit) => ({ item, visit })))
      .sort((left, right) => (left.visit.startTime || '99:99').localeCompare(right.visit.startTime || '99:99'));
    rows.forEach((entry, index) => {
      const row = document.createElement('div');
      row.className = 'offer-time-row';
      const time = document.createElement('time');
      time.className = 'offer-time';
      time.textContent = timeLabel(entry.visit.startTime);
      row.append(time);
      const article = card(entry.item, 'visits', index);
      const place = document.createElement('p');
      place.textContent = entry.visit.placeName || entry.visit.branch || entry.visit.city || 'مكان الزيارة';
      article.append(place);
      const status = document.createElement('span');
      const confirmedVisit = entry.visit.status === 'completed' || Boolean(entry.visit.confirmedAt);
      status.className = 'offer-status ' + (confirmedVisit ? 'confirmed' : entry.visit.status === 'cancelled' ? 'cancelled' : '');
      status.textContent = confirmedVisit ? 'تم تأكيد الزيارة ✓' : entry.visit.status === 'cancelled' ? 'ملغاة' : entry.visit.status === 'not_done' ? 'لم تتم الزيارة' : 'قادمة';
      article.append(status);
      row.append(article);
      day.append(row);
    });
    timeline.append(day);
  });
  app.append(timeline);
  if (!dates.length) {
    const empty = document.createElement('p');
    empty.className = 'offer-card';
    empty.textContent = 'لا توجد زيارات مجدولة بعد.';
    app.append(empty);
  }
}

function renderDelivery(result) {
  const section = hero(result);
  const ready = result.influencers.filter((item) => item.delivery).length;
  const stats = document.createElement('div');
  stats.className = 'offer-stats';
  [['المعلنون', result.influencers.length], ['الجاهزون', ready]].forEach((entry) => {
    const stat = document.createElement('div');
    stat.className = 'offer-stat';
    const label = document.createElement('span');
    label.textContent = entry[0];
    const value = document.createElement('strong');
    value.textContent = String(entry[1]);
    stat.append(label, value);
    stats.append(stat);
  });
  section.append(stats);
  app.replaceChildren(section);
  const grid = document.createElement('div');
  grid.className = 'offer-delivery-grid';
  result.influencers.forEach((item, index) => {
    const article = card(item, 'delivery', index);
    const delivery = item.delivery;
    const copyBlock = document.createElement('div');
    copyBlock.className = 'offer-copy-block';
    if (!delivery) {
      copyBlock.textContent = 'بيانات التوصيل لم تُضف بعد';
    } else {
      const values = [item.name, delivery.contactPhone, delivery.mapUrl, delivery.nationalAddress, delivery.street, delivery.city]
        .filter((value) => String(value || '').trim());
      copyBlock.textContent = values.join('\n');
      const copyButton = document.createElement('button');
      copyButton.type = 'button';
      copyButton.className = 'offer-copy';
      copyButton.textContent = 'نسخ';
      copyButton.addEventListener('click', () => copyText(copyButton, values.join('\n')));
      copyBlock.append(copyButton);
    }
    article.append(copyBlock);
    if (delivery) {
      const gift = document.createElement('div');
      gift.className = 'offer-gift-block';
      gift.textContent = delivery.gift || 'لم تُضف هدية';
      const giftButton = document.createElement('button');
      giftButton.type = 'button';
      giftButton.className = 'offer-copy';
      giftButton.textContent = 'نسخ الهدية';
      giftButton.addEventListener('click', () => copyText(giftButton, String(delivery.gift || '')));
      gift.append(giftButton);
      article.append(gift);
    }
    grid.append(article);
  });
  app.append(grid);
}

async function load() {
  try {
    const response = await fetch('/api/public/offers/' + encodeURIComponent(token), { headers: { Accept: 'application/json' } });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'الرابط غير متاح');
    if (result.offerType === 'visits') renderVisits(result);
    else if (result.offerType === 'delivery') renderDelivery(result);
    else renderProspective(result);
  } catch (error) {
    const section = document.createElement('section');
    section.className = 'offer-hero';
    const title = document.createElement('h1');
    title.textContent = 'الرابط غير متاح';
    const text = document.createElement('p');
    text.textContent = error.message;
    section.append(title, text);
    app.replaceChildren(section);
  }
}

app.addEventListener('click', async (event) => {
  const button = event.target.closest('[data-offer-decision]');
  if (!button) return;
  button.disabled = true;
  try {
    const response = await fetch('/api/public/offers/' + encodeURIComponent(token) + '/decisions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ influencerId: button.dataset.influencerId, decision: button.dataset.offerDecision })
    });
    if (!response.ok) throw new Error('تعذر حفظ القرار');
    await load();
  } catch (error) {
    button.disabled = false;
    alert(error.message);
  }
});

void load();
