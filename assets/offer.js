'use strict';

const app = document.querySelector('#offer-app');
const token = location.pathname.split('/').filter(Boolean).at(-1) || '';
const themeKey = 'fikratak-offer-theme';
let data = null;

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

function platformAccounts(item) {
  return [
    ['Instagram', item.instagramUsername, item.instagramFollowers],
    ['TikTok', item.tiktokUsername, item.tiktokFollowers],
    ['Snapchat', item.snapchatUsername, item.snapchatFollowers]
  ].filter(([, username]) => username).map(([platform, username, followers]) =>
    `${platform}: @${String(username).replace(/^@/, '')}${followers ? ` · ${followers}` : ''}`);
}

function card(item, type) {
  const article = document.createElement('article');
  article.className = type === 'delivery' ? 'offer-delivery-card' : 'offer-card';
  article.style.animationDelay = `${Math.min(Number(article.dataset.index || 0) * 70, 420)}ms`;
  const head = document.createElement('div');
  head.className = 'offer-card-head';
  const image = document.createElement('img');
  image.className = 'offer-avatar';
  image.src = item.profileImage || item.placeholderImage || '/assets/fikratak-favicon.svg';
  image.alt = item.name || item.mainUsername || 'معلن';
  image.loading = 'lazy';
  const identity = document.createElement('div');
  const name = document.createElement('h2'); name.className = 'offer-name'; name.textContent = item.name || item.mainUsername || 'معلن';
  identity.append(name);
  const accounts = platformAccounts(item);
  if (accounts.length) {
    const account = document.createElement('p'); account.className = 'offer-account'; account.textContent = accounts.join(' · ');
    identity.append(account);
  }
  head.append(image, identity);
  article.append(head);

  if (type === 'prospective') {
    const actions = document.createElement('div'); actions.className = 'offer-actions';
    for (const [decision, label] of [['accepted', 'قبول'], ['rejected', 'رفض']]) {
      const button = document.createElement('button');
      button.type = 'button'; button.className = `offer-button ${decision === 'accepted' ? 'offer-button-primary' : 'offer-button-secondary'}`;
      button.dataset.offerDecision = decision; button.dataset.influencerId = item.influencerId; button.textContent = label;
      actions.append(button);
    }
    article.append(actions);
  }
  return article;
}

async function copyText(button, text) {
  try { await navigator.clipboard.writeText(text); }
  catch {
    const textarea = document.createElement('textarea'); textarea.value = text; textarea.style.position = 'fixed'; textarea.style.opacity = '0';
    document.body.append(textarea); textarea.select(); document.execCommand('copy'); textarea.remove();
  }
  button.textContent = 'تم النسخ ✓';
  setTimeout(() => { button.textContent = 'نسخ'; }, 1600);
}

function renderProspective(result) {
  app.innerHTML = '';
  const hero = document.createElement('section'); hero.className = 'offer-hero';
  hero.innerHTML = `<h1>${escapeHtml(result.offerName || result.companyName)}</h1><p>${escapeHtml(result.clientName || result.companyName)}</p>`;
  app.append(hero);
  const grid = document.createElement('div'); grid.className = 'offer-grid';
  result.influencers.forEach((item, index) => {
    const article = card(item, 'prospective'); article.dataset.index = String(index); grid.append(article);
  });
  app.append(grid);
}

function timeLabel(value) {
  if (!value || !/^\d{2}:\d{2}$/.test(value)) return 'الوقت يُحدد لاحقًا';
  const [hour, minute] = value.split(':').map(Number);
  const suffix = hour >= 12 ? 'م' : 'ص';
  const hour12 = hour % 12 || 12;
  return `${hour12}:${String(minute).padStart(2, '0')} ${suffix}`;
}

function formatRiyadhDate(value) {
  return new Intl.DateTimeFormat('ar-SA-u-ca-gregory', {
    timeZone: 'Asia/Riyadh', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric'
  }).format(new Date(`${value}T12:00:00+03:00'));
}

function renderVisits(result) {
  app.innerHTML = '';
  const hero = document.createElement('section'); hero.className = 'offer-hero';
  hero.innerHTML = `<h1>${escapeHtml(result.offerName || result.companyName)}</h1><p>${escapeHtml(result.clientName || result.companyName)}</p>`;
  const dates = [...new Set(result.influencers.flatMap((item) => (item.visits || []).map((visit) => visit.visitDate)).filter(Boolean))].sort();
  const confirmed = result.influencers.flatMap((item) => item.visits || []).filter((visit) => visit.status === 'completed' || visit.confirmedAt).length;
  hero.insertAdjacentHTML('beforeend', `<div class="offer-stats"><div class="offer-stat"><span>الزيارات</span><strong>${dates.length ? result.influencers.reduce((n,item)=>n+(item.visits||[]).length,0) : 0}</strong></div><div class="offer-stat"><span>الأيام</span><strong>${dates.length}</strong></div><div class="offer-stat"><span>المؤكدة</span><strong>${confirmed}</strong></div></div>`);
  app.append(hero);
  const timeline = document.createElement('div'); timeline.className = 'offer-timeline';
  for (const date of dates) {
    const day = document.createElement('section'); day.className = 'offer-day'; day.dataset.visitDate = date;
    day.innerHTML = `<h2 class="offer-day-title">${escapeHtml(new Intl.DateTimeFormat('ar-SA-u-ca-gregory',{timeZone:'Asia/Riyadh',weekday:'long'}).format(new Date(`${date}T12:00:00+03:00`)))}</h2><p class="offer-day-date">${escapeHtml(formatRiyadhDate(date))}</p>`;
    const rows = result.influencers.flatMap((item) => (item.visits || []).filter((visit) => visit.visitDate === date).map((visit) => ({ item, visit }))).sort((a,b) => (a.visit.startTime || '99:99').localeCompare(b.visit.startTime || '99:99'));
    rows.forEach(({item, visit}, index) => {
      const row = document.createElement('div'); row.className = 'offer-time-row';
      row.innerHTML = `<time class="offer-time">${escapeHtml(timeLabel(visit.startTime))}</time>`;
      const article = card(item, 'visits'); article.dataset.index = String(index);
      const place = document.createElement('p'); place.textContent = visit.placeName || visit.branch || visit.city || 'مكان الزيارة';
      article.append(place);
      const status = document.createElement('span');
      const confirmedVisit = visit.status === 'completed' || Boolean(visit.confirmedAt);
      status.className = `offer-status ${confirmedVisit ? 'confirmed' : visit.status === 'cancelled' ? 'cancelled' : ''}`;
      status.textContent = confirmedVisit ? 'تم تأكيد الزيارة ✓' : visit.status === 'cancelled' ? 'ملغاة' : visit.status === 'not_done' ? 'لم تتم الزيارة' : 'قادمة';
      article.append(status); row.append(article); day.append(row);
    });
    timeline.append(day);
  }
  app.append(timeline);
  if (!dates.length) app.insertAdjacentHTML('beforeend','<p class="offer-card">لا توجد زيارات مجدولة بعد.</p>');
}

function renderDelivery(result) {
  app.innerHTML = '';
  const hero = document.createElement('section'); hero.className = 'offer-hero';
  const ready = result.influencers.filter((item) => item.delivery).length;
  hero.innerHTML = `<h1>${escapeHtml(result.offerName || result.companyName)}</h1><p>${escapeHtml(result.clientName || result.companyName)}</p><div class="offer-stats"><div class="offer-stat"><span>المعلنون</span><strong>${result.influencers.length}</strong></div><div class="offer-stat"><span>الجاهزون</span><strong>${ready}</strong></div></div>`;
  app.append(hero);
  const grid = document.createElement('div'); grid.className = 'offer-delivery-grid';
  result.influencers.forEach((item, index) => {
    const article = card(item, 'delivery'); article.dataset.index = String(index);
    const delivery = item.delivery;
    const copyBlock = document.createElement('div'); copyBlock.className = 'offer-copy-block';
    if (!delivery) {
      copyBlock.textContent = 'بيانات التوصيل لم تُضف بعد';
    } else {
      const values = [item.name, delivery.contactPhone, delivery.mapUrl, delivery.nationalAddress, delivery.street, delivery.city].filter((value) => String(value || '').trim());
      copyBlock.textContent = values.join('\n');
      const copyButton = document.createElement('button'); copyButton.type='button'; copyButton.className='offer-copy'; copyButton.textContent='نسخ';
      copyButton.addEventListener('click', () => copyText(copyButton, values.join('\n')));
      copyBlock.append(copyButton);
    }
    article.append(copyBlock);
    if (delivery) {
      const gift = document.createElement('div'); gift.className='offer-gift-block';
      gift.textContent = delivery.gift || 'لم تُضف هدية';
      const giftButton=document.createElement('button'); giftButton.type='button'; giftButton.className='offer-copy'; giftButton.textContent='نسخ الهدية';
      giftButton.addEventListener('click',()=>copyText(giftButton,String(delivery.gift||'')));
      gift.append(giftButton); article.append(gift);
    }
    grid.append(article);
  });
  app.append(grid);
}

function escapeHtml(value) {
  const span = document.createElement('span'); span.textContent = String(value || ''); return span.innerHTML;
}

async function load() {
  try {
    const response = await fetch(`/api/public/offers/${encodeURIComponent(token)}`, { headers:{Accept:'application/json'} });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'الرابط غير متاح');
    data = result;
    document.querySelector('#offer-client-label').textContent = result.clientName || result.companyName || 'عرض فكرتك';
    document.title = result.offerName || 'عرض فكرتك';
    if (result.offerType === 'visits') renderVisits(result);
    else if (result.offerType === 'delivery') renderDelivery(result);
    else renderProspective(result);
  } catch (error) {
    app.innerHTML = `<section class="offer-hero"><h1>الرابط غير متاح</h1><p>${escapeHtml(error.message)}</p></section>`;
  }
}

app.addEventListener('click', async (event) => {
  const button = event.target.closest('[data-offer-decision]');
  if (!button) return;
  button.disabled = true;
  try {
    const legacyToken = token;
    const response = await fetch(`/api/public/offers/${encodeURIComponent(legacyToken)}/decisions`, {
      method: 'POST', headers:{'Content-Type':'application/json'}, credentials:'same-origin',
      body: JSON.stringify({ influencerId: button.dataset.influencerId, decision: button.dataset.offerDecision })
    });
    if (!response.ok) throw new Error('تعذر حفظ القرار');
    await load();
  } catch (error) { button.disabled=false; alert(error.message); }
});

void load();
setInterval(() => { if (data?.offerType === 'visits') void load(); }, 60000);
