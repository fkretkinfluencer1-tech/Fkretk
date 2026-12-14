'use strict';

const themeToggle = document.querySelector('#checkin-theme-toggle');
const languageToggle = document.querySelector('#checkin-language-toggle');
const nameElement = document.querySelector('#checkin-name');
const brandElement = document.querySelector('#checkin-brand');
const placeElement = document.querySelector('#checkin-place');
const statusElement = document.querySelector('#checkin-status');
const imageElement = document.querySelector('#checkin-image');
const detailsElement = document.querySelector('#checkin-details');
const words = {
  ar: {
    themeDark: 'تفعيل الوضع الداكن', themeLight: 'تفعيل الوضع الفاتح', language: 'English',
    brand: 'فكرتك الرقمية', date: 'التاريخ', time: 'وقت الزيارة', endTime: 'وقت الانتهاء',
    branch: 'الفرع', city: 'المدينة', confirmed: 'تم تأكيد الزيارة',
    registered: 'تم تسجيل الحضور بنجاح.', noVisit: 'لا توجد زيارة مؤهلة اليوم.',
    already: 'تم تأكيد الزيارة مسبقًا.', wrongDay: 'الزيارة خارج تاريخها المحدد.',
    cancelled: 'تم إلغاء هذه الزيارة.', invalid: 'رمز التحقق غير صالح أو معطّل.',
    failed: 'تعذّر التحقق من الزيارة. تحقّق من اتصالك بالإنترنت ثم حاول مجددًا.',
    loading: 'جارٍ التحقق من الزيارة…'
  },
  en: {
    themeDark: 'Enable dark mode', themeLight: 'Enable light mode', language: 'العربية',
    brand: 'Fikratak Digital', date: 'Date', time: 'Visit time', endTime: 'End time',
    branch: 'Branch', city: 'City', confirmed: 'Visit confirmed',
    registered: 'Check-in recorded successfully.', noVisit: 'No eligible visit is scheduled for today.',
    already: 'This visit has already been confirmed.', wrongDay: 'This visit is outside its scheduled date.',
    cancelled: 'This visit has been cancelled.', invalid: 'This check-in code is invalid or inactive.',
    failed: 'We could not verify the visit. Check your internet connection and try again.',
    loading: 'Verifying visit…'
  }
};
let currentLanguage = 'ar';
let lastResult = null;
let lastState = 'invalid';

function t(key) {
  return words[currentLanguage][key] || words.ar[key] || key;
}

function setTheme(dark) {
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  themeToggle.setAttribute('aria-pressed', String(dark));
  themeToggle.textContent = dark ? t('themeLight') : t('themeDark');
  themeToggle.setAttribute('aria-label', themeToggle.textContent);
}

function setLanguage(language) {
  currentLanguage = language;
  document.documentElement.lang = currentLanguage;
  document.documentElement.dir = currentLanguage === 'ar' ? 'rtl' : 'ltr';
  window.FKI18n?.setLocale(currentLanguage);
  languageToggle.textContent = t('language');
  languageToggle.setAttribute('aria-label', currentLanguage === 'ar' ? 'Switch language to English' : 'تغيير اللغة إلى العربية');
  document.querySelector('#checkin-brand-label').textContent = t('brand');
  document.title = `${currentLanguage === 'ar' ? 'تأكيد الزيارة' : 'Visit check-in'} | ${t('brand')}`;
  setTheme(document.documentElement.dataset.theme === 'dark');
  if (lastResult) renderResult(lastResult, lastState);
  else statusElement.textContent = t('loading');
}

languageToggle.addEventListener('click', () => {
  const nextLanguage = currentLanguage === 'ar' ? 'en' : 'ar';
  try { localStorage.setItem('fikratak-visit-checkin-language', nextLanguage); } catch {}
  setLanguage(nextLanguage);
});

document.querySelector('#checkin-logo').addEventListener('error', (event) => {
  const image = event.currentTarget;
  const fallback = '/assets/logo.png';
  if (!image.src.endsWith(fallback)) {
    image.src = fallback;
    return;
  }
  image.closest('.checkin-logo-frame').hidden = true;
});

function locationPayload() {
  return new Promise((resolve) => {
    if (!navigator.geolocation) {
      resolve({ locationAvailable: false });
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (position) => resolve({
        locationAvailable: true,
        latitude: position.coords.latitude,
        longitude: position.coords.longitude,
        accuracy: position.coords.accuracy,
        geoTimestamp: position.timestamp
      }),
      () => resolve({ locationAvailable: false }),
      { enableHighAccuracy: false, maximumAge: 60_000, timeout: 1_500 }
    );
  });
}

async function confirmVisit() {
  const token = location.pathname.match(/^\/visit-checkin\/([A-Za-z0-9_-]{40,60})$/)?.[1];
  if (!token) {
    renderResult({ status: 'invalid' }, 'invalid');
    return;
  }
  try {
    const location = await locationPayload();
    const response = await fetch(`/api/public-visit-checkin/${encodeURIComponent(token)}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(location)
    });
    const result = await response.json().catch(() => ({}));
    const allowedStates = new Set(['confirmed', 'scan_registered', 'no_visit', 'already_confirmed', 'wrong_day', 'cancelled', 'invalid']);
    const state = allowedStates.has(result.status) ? result.status : 'invalid';
    renderResult(result, state);
  } catch (error) {
    console.error('Visit check-in request failed:', error);
    renderResult({ status: 'invalid', message: t('failed'), networkError: true }, 'invalid');
  }
}

function renderResult(result, state) {
  lastResult = result;
  lastState = state;
  const showDetails = state === 'confirmed' || state === 'scan_registered';
  nameElement.textContent = showDetails ? String(result.influencerName || '') : '';
  nameElement.hidden = !nameElement.textContent;
  const resultBrand = String(result.brandName || '');
  brandElement.textContent = showDetails
    ? ['فكرتك', 'فكرتك الرقمية'].includes(resultBrand) && currentLanguage === 'en' ? t('brand') : resultBrand || t('brand')
    : '';
  const normalizedBrand = brandElement.textContent;
  document.querySelector('#checkin-brand-label').textContent = normalizedBrand || t('brand');
  const checkinLogo = document.querySelector('#checkin-logo');
  checkinLogo.src = normalizedBrand.includes('رفاق') ? '/assets/logo.png' : '/assets/fikratak-digital-logo.png';
  brandElement.hidden = !brandElement.textContent;
  placeElement.textContent = showDetails ? String(result.placeName || result.restaurantName || '') : '';
  placeElement.hidden = !placeElement.textContent;
  imageElement.hidden = true;
  imageElement.removeAttribute('src');
  if (showDetails) {
    const fallbackImage = '/assets/avatars/neutral.svg';
    try {
      const imageUrl = result.influencerImage ? new URL(result.influencerImage, location.origin) : null;
      imageElement.src = imageUrl && (imageUrl.protocol === 'https:' || imageUrl.origin === location.origin)
        ? imageUrl.href : fallbackImage;
    } catch { imageElement.src = fallbackImage; }
    imageElement.alt = nameElement.textContent;
    imageElement.hidden = false;
    imageElement.onerror = () => {
      if (imageElement.getAttribute('src') !== fallbackImage) imageElement.src = fallbackImage;
    };
  }
  detailsElement.replaceChildren();
  if (showDetails) {
    const labels = {
      visitDate: 'date',
      visitTime: 'time',
      visitEndTime: 'endTime',
      branchName: 'branch',
      city: 'city'
    };
    for (const [key, label] of Object.entries(labels)) {
      const value = String(result[key] || '').trim();
      if (!value) continue;
      const row = document.createElement('div');
      const term = document.createElement('dt');
      const description = document.createElement('dd');
      term.textContent = t(label);
      if (key === 'visitDate') {
        description.textContent = new Intl.DateTimeFormat(currentLanguage === 'ar' ? 'ar-SA-u-ca-gregory' : 'en-GB', {
          timeZone: 'Asia/Riyadh', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric'
        }).format(new Date(`${value}T12:00:00+03:00`));
      } else if (key === 'visitTime' || key === 'visitEndTime') {
        const date = String(result.visitDate || '').trim();
        description.textContent = date && /^\d{2}:\d{2}$/.test(value)
          ? new Intl.DateTimeFormat(currentLanguage === 'ar' ? 'ar-SA-u-ca-gregory' : 'en-GB', {
            timeZone: 'Asia/Riyadh', hour: 'numeric', minute: '2-digit', hour12: true
          }).format(new Date(`${date}T${value}:00+03:00`))
          : value;
      } else description.textContent = window.FKI18n?.displayValue(value, currentLanguage) || value;
      row.append(term, description);
      detailsElement.append(row);
    }
    detailsElement.hidden = !detailsElement.childElementCount;
  } else detailsElement.hidden = true;
  const messageKey = {
    confirmed: 'confirmed',
    scan_registered: 'registered',
    no_visit: 'noVisit',
    already_confirmed: 'already',
    wrong_day: 'wrongDay',
    cancelled: 'cancelled',
    invalid: result.networkError ? 'failed' : 'invalid'
  }[state] || 'invalid';
  let statusText = currentLanguage === 'en'
    ? t(messageKey)
    : String(result.message || t(messageKey));
  if (state === 'confirmed' && currentLanguage === 'ar' && !statusText.startsWith('✓')) {
    statusText = `✓ ${statusText}`;
  }
  statusElement.textContent = statusText;
  statusElement.dataset.state = state;
}

themeToggle.addEventListener('click', () => {
  setTheme(document.documentElement.dataset.theme !== 'dark');
});

try { currentLanguage = localStorage.getItem('fikratak-visit-checkin-language') === 'en' ? 'en' : 'ar'; } catch {}
setLanguage(currentLanguage);
setTheme(false);
void confirmVisit();
