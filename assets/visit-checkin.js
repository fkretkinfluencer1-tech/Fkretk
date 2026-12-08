'use strict';

const themeToggle = document.querySelector('#checkin-theme-toggle');
const nameElement = document.querySelector('#checkin-name');
const brandElement = document.querySelector('#checkin-brand');
const placeElement = document.querySelector('#checkin-place');
const statusElement = document.querySelector('#checkin-status');
const imageElement = document.querySelector('#checkin-image');
const detailsElement = document.querySelector('#checkin-details');

function setTheme(dark) {
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  themeToggle.setAttribute('aria-pressed', String(dark));
  themeToggle.textContent = dark ? 'الوضع الفاتح' : 'الوضع الداكن';
}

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
    statusElement.textContent = 'الكود غير صالح أو موقوف';
    statusElement.dataset.state = 'invalid';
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
    const showDetails = state === 'confirmed' || state === 'scan_registered';
    nameElement.textContent = showDetails ? String(result.influencerName || '') : '';
    nameElement.hidden = !nameElement.textContent;
    brandElement.textContent = showDetails ? String(result.brandName || 'فكرتك') : '';
    brandElement.hidden = !brandElement.textContent;
    placeElement.textContent = showDetails ? String(result.placeName || result.restaurantName || '') : '';
    placeElement.hidden = !placeElement.textContent;
    if (showDetails && result.influencerImage) {
      imageElement.src = result.influencerImage;
      imageElement.hidden = false;
    } else {
      imageElement.hidden = true;
    }
    detailsElement.replaceChildren();
    if (showDetails) {
      const labels = {
        visitDate: 'التاريخ',
        visitTime: 'الموعد',
        visitEndTime: 'وقت النهاية',
        branchName: 'الفرع',
        city: 'المدينة'
      };
      for (const [key, label] of Object.entries(labels)) {
        const value = String(result[key] || '').trim();
        if (!value) continue;
        const row = document.createElement('div');
        const term = document.createElement('dt');
        const description = document.createElement('dd');
        term.textContent = label;
        if (key === 'visitDate') {
          description.textContent = new Intl.DateTimeFormat('ar-SA-u-ca-gregory', {
            timeZone: 'Asia/Riyadh', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric'
          }).format(new Date(`${value}T12:00:00+03:00`));
        } else if (key === 'visitTime' || key === 'visitEndTime') {
          const date = String(result.visitDate || '').trim();
          description.textContent = date && /^\d{2}:\d{2}$/.test(value)
            ? new Intl.DateTimeFormat('ar-SA-u-ca-gregory', {
              timeZone: 'Asia/Riyadh', hour: 'numeric', minute: '2-digit', hour12: true
            }).format(new Date(`${date}T${value}:00+03:00`))
            : value;
        } else description.textContent = value;
        row.append(term, description);
        detailsElement.append(row);
      }
      detailsElement.hidden = !detailsElement.childElementCount;
    } else {
      detailsElement.hidden = true;
    }
    statusElement.textContent = String(result.message || 'الكود غير صالح أو موقوف');
    statusElement.dataset.state = state;
  } catch {
    statusElement.textContent = 'الكود غير صالح أو موقوف';
    statusElement.dataset.state = 'invalid';
  }
}

themeToggle.addEventListener('click', () => {
  setTheme(document.documentElement.dataset.theme !== 'dark');
});

setTheme(false);
void confirmVisit();
