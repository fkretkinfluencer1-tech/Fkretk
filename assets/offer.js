'use strict';

const app = document.querySelector('#offer-app');
const previewCatalogId = new URLSearchParams(location.search).get('catalog') || '';
const isPreview = location.pathname === '/client-preview' && /^[a-f0-9]{32}$/i.test(previewCatalogId);
const token = isPreview ? '' : location.pathname.split('/').filter(Boolean).at(-1) || '';
const themeKey = 'fikratak-offer-theme';
const languageKey = 'fikratak-offer-language';
const copy = {
  ar: {
    brand: 'فكرتك الرقمية',
  proposalTitle: 'قائمة المؤثرين المقترحة',
  ryfaqTitle: 'قائمة المؤثرين المقترحة',
  proposalSubtitle: 'قائمة مختارة من المؤثرين بما يتوافق مع أهداف حملتكم.',
    preparedFor: 'مُعدّ خصيصًا لـ',
    prospectiveTitle: 'قائمة المؤثرين المقترحة',
    visitsTitle: 'جدول الزيارات',
    deliveryTitle: 'تفاصيل التوصيل',
    themeDark: 'تفعيل الوضع الداكن',
    themeLight: 'تفعيل الوضع الفاتح',
    language: 'English',
    creator: 'المؤثر',
    city: 'المدينة',
    country: 'الدولة',
    notSpecified: 'غير محددة',
    verified: 'موثّق من المنصة',
    mawthouq: 'شهادة موثوق',
    followers: 'متابع',
    missing: '—',
    creators: 'عدد المؤثرين',
    totalFollowers: 'إجمالي المتابعين',
    cities: 'المدن المغطاة',
    approved: 'تمت الموافقة',
    rejected: 'تم الرفض',
    pending: 'قيد المراجعة',
    pendingStatus: 'بانتظار المراجعة',
    approvalRate: 'نسبة القبول',
    approve: 'موافق',
    reject: 'ارفض',
    visits: 'الزيارات',
    days: 'الأيام',
    confirmed: 'المؤكدة',
    confirmedVisits: 'الزيارات المؤكدة',
    scheduled: 'قادمة',
    cancelled: 'ملغاة',
    completed: 'تم تأكيد الزيارة',
    notDone: 'لم تتم الزيارة',
    date: 'التاريخ',
    time: 'الوقت',
    place: 'الموقع',
    branch: 'الفرع',
    visitTimeLater: 'سيُحدَّد الوقت لاحقًا.',
    noVisits: 'لا توجد زيارات مجدولة حتى الآن.',
    influencers: 'المؤثرون',
    deliveryReady: 'المؤثرون الجاهزون للتوصيل',
    deliveryData: 'بيانات التوصيل',
    recipient: 'اسم المستلم',
    phone: 'رقم هاتف المستلم',
    map: 'الموقع',
    nationalAddress: 'العنوان الوطني',
    street: 'الشارع',
    deliveryCity: 'مدينة التوصيل',
    gift: 'هدية المؤثر',
    noDelivery: 'لم تُضف بيانات التوصيل بعد.',
    noGift: 'لم تُضف هدية بعد.',
    copy: 'نسخ بيانات التوصيل',
    copyGift: 'نسخ الهدية',
    copied: 'تم النسخ ✓',
    summary: 'ملخص القرارات',
    linkUnavailable: 'هذا الرابط غير متاح. تحقّق من صحته أو اطلب رابطًا جديدًا.',
    noCreators: 'لا يوجد مؤثرون متاحون في هذا العرض حاليًا.',
    footer: 'فكرتك الرقمية',
    legalNote: 'المعلومات الواردة في هذا العرض سرية ومملوكة لفكرتك الرقمية. يُمنع نسخها أو مشاركتها أو الإفصاح عنها لأي طرف ثالث دون موافقة خطية مسبقة.',
    listView: 'قائمة',
    cardView: 'بطاقات',
    undoDecision: 'التراجع عن القرار',
    saveError: 'تعذّر حفظ القرار. يُرجى المحاولة مرة أخرى.',
    decisionSavedAccepted: 'تم حفظ الموافقة.',
    decisionSavedRejected: 'تم حفظ الرفض.',
    decisionReverted: 'تم التراجع عن القرار.',
    status: 'الحالة',
    pendingDecision: 'بانتظار المراجعة'
  },
  en: {
    brand: 'Fikratak Digital',
    proposalTitle: 'Recommended influencers',
    ryfaqTitle: 'Recommended influencers',
    proposalSubtitle: 'A curated selection of influencers aligned with your campaign goals.',
    preparedFor: 'Prepared for',
    prospectiveTitle: 'Recommended influencers',
    visitsTitle: 'Visit schedule',
    deliveryTitle: 'Delivery details',
    themeDark: 'Enable dark mode',
    themeLight: 'Enable light mode',
    language: 'العربية',
    creator: 'Influencer',
    city: 'City',
    country: 'Country',
    notSpecified: 'Not specified',
    verified: 'Platform verified',
    mawthouq: 'Mawthouq certificate',
    followers: 'followers',
    missing: '—',
    creators: 'Influencers',
    totalFollowers: 'Total followers',
    cities: 'Cities covered',
    approved: 'Approved',
    rejected: 'Rejected',
    pending: 'Pending',
    pendingStatus: 'Pending review',
    approvalRate: 'Acceptance rate',
    approve: 'Approve',
    reject: 'Reject',
    visits: 'Visits',
    days: 'Days',
    confirmed: 'Confirmed',
    confirmedVisits: 'Confirmed visits',
    scheduled: 'Upcoming',
    cancelled: 'Cancelled',
    completed: 'Visit confirmed',
    notDone: 'Visit not completed',
    date: 'Date',
    time: 'Time',
    place: 'Location',
    branch: 'Branch',
    visitTimeLater: 'Time to be confirmed.',
    noVisits: 'No visits are scheduled yet.',
    influencers: 'Influencers',
    deliveryReady: 'Influencers ready for delivery',
    deliveryData: 'Delivery details',
    recipient: 'Recipient name',
    phone: 'Recipient phone number',
    map: 'Location',
    nationalAddress: 'National address',
    street: 'Street',
    deliveryCity: 'Delivery city',
    gift: 'Influencer gift',
    noDelivery: 'Delivery details have not been added yet.',
    noGift: 'No gift has been added yet.',
    copy: 'Copy delivery details',
    copyGift: 'Copy gift',
    copied: 'Copied ✓',
    summary: 'Decision summary',
    linkUnavailable: 'This link is unavailable. Check that it is correct or request a new link.',
    noCreators: 'No influencers are available in this presentation yet.',
    footer: 'Fikratak Digital',
    legalNote: 'The information in this presentation is confidential and proprietary to Fikratak Digital. Do not copy, share, or disclose it to any third party without prior written consent.',
    listView: 'List',
    cardView: 'Cards',
    undoDecision: 'Undo decision',
    saveError: 'Could not save your decision. Please try again.',
    decisionSavedAccepted: 'Approval saved.',
    decisionSavedRejected: 'Rejection saved.',
    decisionReverted: 'Decision reverted.',
    status: 'Status',
    pendingDecision: 'Pending Review'
  }
};
let language = 'ar';
let resultData = null;
let offerView = 'cards';
let visitScrollObserver = null;
const decisionRequests = new Set();

try {
  const savedLanguage = localStorage.getItem(languageKey)
    || localStorage.getItem('fikratak.language')
    || localStorage.getItem('fikratak.client.language');
  language = savedLanguage === 'en' ? 'en' : 'ar';
} catch {}

function t(key) {
  return copy[language][key] || copy.ar[key] || key;
}

function setThemeToggleWidth() {
  const button = document.querySelector('#offer-theme-toggle');
  const style = getComputedStyle(button);
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  context.font = style.font;
  const widestLabel = Math.max(
    context.measureText(t('themeDark')).width,
    context.measureText(t('themeLight')).width
  );
  const horizontalSpace = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight)
    + parseFloat(style.borderLeftWidth) + parseFloat(style.borderRightWidth);
  button.style.width = `${Math.ceil(widestLabel + horizontalSpace)}px`;
}

function setTheme(dark) {
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.body.dataset.theme = dark ? 'dark' : 'light';
  const button = document.querySelector('#offer-theme-toggle');
  button.textContent = dark ? t('themeLight') : t('themeDark');
  setThemeToggleWidth();
  button.setAttribute('aria-label', button.textContent);
  button.setAttribute('aria-pressed', String(dark));
  if (resultData) updateBrand(resultData);
}

window.addEventListener('resize', setThemeToggleWidth);
document.fonts.ready.then(setThemeToggleWidth);

function setLanguage(nextLanguage) {
  language = nextLanguage;
  document.documentElement.lang = language;
  document.documentElement.dir = language === 'ar' ? 'rtl' : 'ltr';
  window.FKI18n?.setLocale(language);
  document.querySelector('#offer-language-toggle').textContent = t('language');
  document.querySelector('#offer-language-toggle').setAttribute('aria-label', language === 'ar' ? 'Switch language to English' : 'تغيير اللغة إلى العربية');
  const headerLabel = document.querySelector('#header-label');
  if (headerLabel) headerLabel.textContent = t('proposalTitle');
  document.querySelector('#offer-footer').textContent = `${document.querySelector('#offer-brand-name').textContent} · ${t('footer')}\n${t('legalNote')}`;
  document.title = t('proposalTitle');
  setTheme(document.documentElement.dataset.theme === 'dark');
  if (resultData) render(resultData);
}

function localizedValue(value) {
  return window.FKI18n?.displayValue(value, language) || String(value ?? '');
}

function getValue(details, candidates) {
  const wanted = new Set(candidates.map((candidate) => candidate.toLowerCase()));
  const key = Object.keys(details || {}).find((item) => wanted.has(item.trim().toLowerCase()));
  return key ? String(details[key] ?? '').trim() : '';
}

function isYes(details, key) {
  return ['yes', 'y', 'نعم', 'true', '1'].includes(getValue(details, [key]).toLowerCase());
}

function profileImageFallback(details) {
  const gender = getValue(details, ['Gender']).toLowerCase();
  if (['female', 'f', 'أنثى', 'انثى'].includes(gender)) {
    return ['yes', 'y', 'نعم', 'true', '1'].includes(getValue(details, ['Hijab']).toLowerCase())
      ? '/assets/avatars/female-hijab.svg' : '/assets/avatars/female.svg';
  }
  if (['male', 'm', 'ذكر'].includes(gender)) return '/assets/avatars/male.svg';
  return '/assets/avatars/neutral.svg';
}

function profileUrl(platform, username) {
  const handle = encodeURIComponent(String(username || '').replace(/^@+/, '').trim());
  if (!handle) return '';
  if (platform === 'Instagram') return `https://www.instagram.com/${handle}/`;
  if (platform === 'TikTok') return `https://www.tiktok.com/@${handle}`;
  if (platform === 'Snapchat') return `https://www.snapchat.com/add/${handle}`;
  return '';
}

function formatFollowers(value) {
  const parsed = window.FikratakFollowerTiers?.parse(value);
  if (parsed === null || parsed === undefined) return t('missing');
  return new Intl.NumberFormat(language, { notation: 'compact', maximumFractionDigits: 1 }).format(parsed);
}

function addChip(parent, label, value, icon = '') {
  const chip = document.createElement('span');
  chip.className = 'offer-chip';
  if (icon) {
    const mark = document.createElement('span');
    mark.className = 'offer-chip-icon';
    mark.setAttribute('aria-hidden', 'true');
    mark.innerHTML = icon === 'map' ? (window.FKIcons?.icon('map-pin', { size: 15 }) || '') : icon;
    chip.append(mark);
  }
  const labelNode = document.createElement('strong');
  labelNode.textContent = `${label}:`;
  const valueNode = document.createElement('span');
  valueNode.textContent = localizedValue(value);
  chip.append(labelNode, valueNode);
  parent.append(chip);
}

function isRyfaqOffer(result) {
  const brand = result.brand && typeof result.brand === 'object' ? result.brand : {};
  const brandId = String(brand.id || result.brandId || '').trim().toLowerCase();
  if (brandId === 'ryfaq') return true;
  if (brandId === 'fkretk') return false;
  return [brand.nameAr, brand.nameEn, result.clientName, result.companyName, result.offerName]
    .some((value) => {
      const identity = String(value || '').normalize('NFKC').trim().toLowerCase();
      return identity.includes('رفاق') || /(^|[^a-z0-9])ryfaq($|[^a-z0-9])/i.test(identity);
    });
}

function updateBrand(result) {
  const brand = result.brand || {};
  document.documentElement.dataset.offerBrand = isRyfaqOffer(result) ? 'ryfaq' : 'default';
  const logo = document.querySelector('#offer-logo');
  const logoFrame = document.querySelector('#offer-logo-frame');
  const brandName = language === 'en' ? brand.nameEn : brand.nameAr;
  const source = brand.id === 'ryfaq'
    ? '/assets/ryfaq-logo.png'
    : '/assets/fikratak-digital-logo.png';
  const name = brandName || t('brand');
  const pageTitle = brand.id === 'ryfaq' ? t('ryfaqTitle') : t('proposalTitle');
  document.querySelector('#offer-brand-name').textContent = name;
  const clientLabel = result.offerType === 'visits'
    ? t('visitsTitle')
    : result.offerType === 'delivery'
      ? t('deliveryTitle')
      : pageTitle;
  document.querySelector('#header-label').textContent = clientLabel;
  document.querySelector('#offer-client-label').childNodes.forEach((node) => {
    if (node.nodeType === Node.TEXT_NODE) node.textContent = ` — ${name}`;
  });
  document.querySelector('#offer-footer').textContent = `${name} · ${t('footer')}\n${t('legalNote')}`;
  document.title = pageTitle;
  logo.dataset.fallbackPaths = JSON.stringify([]);
  logoFrame.hidden = !source;
  if (!source) {
    logo.removeAttribute('src');
    return;
  }
  logo.alt = language === 'en' ? `${name} logo` : `شعار ${name}`;
  logo.src = source;
}

document.querySelector('#offer-logo').addEventListener('error', (event) => {
  const image = event.currentTarget;
  const fallbacks = JSON.parse(image.dataset.fallbackPaths || '[]');
  const fallback = fallbacks.shift();
  if (fallback) {
    image.dataset.fallbackPaths = JSON.stringify(fallbacks);
    image.src = fallback;
    return;
  }
  document.querySelector('#offer-logo-frame').hidden = true;
});

function avatar(item) {
  const details = item.details || {};
  const image = document.createElement('img');
  image.className = 'offer-avatar';
  image.alt = item.name || t('creator');
  image.loading = 'lazy';
  image.decoding = 'async';
  const fallback = /^\/assets\/avatars\/(?:female(?:-hijab)?|male|neutral)\.svg$/.test(item.placeholderImage || '')
    ? item.placeholderImage : profileImageFallback(details);
  image.src = fallback;
  const profileImage = String(item.profileImage || '');
  if (/^\/profile-images\/[a-f0-9]{32}(?:\?v=[a-f0-9]{12})?$/i.test(profileImage)) {
    image.src = profileImage;
  } else if (profileImage) {
    try {
      const parsed = new URL(profileImage, location.origin);
      if (parsed.protocol === 'https:' || parsed.origin === location.origin) image.src = parsed.href;
    } catch {}
  }
  image.addEventListener('error', () => {
    if (image.getAttribute('src') !== fallback) image.src = fallback;
  }, { once: true });
  return image;
}

function countryFlag(country) {
 const iso = window.FikratakLocationData?.countryByName(country)?.iso || '';
 const knownFlags = {
   SA: 'saudi-arabia', AE: 'uae', EG: 'egypt', BH: 'bahrain',
   KW: 'kuwait', OM: 'oman', QA: 'qatar'
 };
 const flagName = knownFlags[iso];
 const flag = document.createElement('span');
 flag.className = 'offer-country-flag';
 if (!flagName) {
   flag.innerHTML = window.FKIcons?.icon('globe', { size: 16 }) || '';
 } else {
   const image = document.createElement('img');
   image.alt = '';
   image.loading = 'lazy';
   image.src = `/assets/flags/flag-${flagName}.svg`;
   flag.append(image);
 }
 return flag;
}

function socialRow(platform, username, followers) {
  const row = document.createElement('div');
  row.className = 'offer-social-row';
  const label = document.createElement('span');
  label.className = 'offer-social-platform';
  const icon = document.createElement('span');
  icon.className = `offer-platform-icon offer-platform-${platform.toLowerCase()}`;
  icon.innerHTML = window.FKIcons?.icon(platform === 'Instagram' ? 'instagram' : platform === 'TikTok' ? 'tiktok' : 'snapchat', { size: 18 }) || '';
  icon.setAttribute('aria-hidden', 'true');
  const platformName = document.createElement('strong');
  platformName.textContent = localizedValue(platform);
  label.append(icon, platformName);
  const handle = String(username || '').replace(/^@+/, '').trim();
  const url = profileUrl(platform, handle);
  const handleNode = document.createElement(url ? 'a' : 'span');
  handleNode.className = 'offer-social-handle';
  handleNode.textContent = handle ? `@${handle}` : t('missing');
  handleNode.dir = 'ltr';
  if (url) {
    handleNode.href = url;
    handleNode.target = '_blank';
    handleNode.rel = 'noopener noreferrer';
    handleNode.setAttribute('aria-label', `${handle} — ${localizedValue(platform)} (${language === 'ar' ? 'يفتح في تبويب جديد' : 'opens in new tab'})`);
    const external = document.createElement('span');
    external.className = 'offer-external-icon';
    external.innerHTML = window.FKIcons?.icon('external-link', { size: 13 }) || '↗';
    external.setAttribute('aria-hidden', 'true');
    handleNode.append(external);
  }
  const count = document.createElement('strong');
  count.className = 'offer-social-count';
  count.textContent = formatFollowers(followers);
  count.dir = 'ltr';
  row.append(label, handleNode, count);
  return row;
}

function addCreatorDetails(parent, item) {
  const details = item.details || {};
  const chips = document.createElement('div');
  chips.className = 'offer-chip-row';
  const city = getValue(details, ['City', 'Area']) || t('notSpecified');
  addChip(chips, t('city'), city, 'map');
  const country = getValue(details, ['Country']);
  if (country) {
    const countryChip = document.createElement('span');
    countryChip.className = 'offer-chip offer-country-chip';
    const flag = countryFlag(country);
    if (flag) countryChip.append(flag);
    const label = document.createElement('strong');
    label.textContent = `${t('country')}:`;
    const value = document.createElement('span');
    value.textContent = localizedValue(country);
    countryChip.append(label, value);
    chips.append(countryChip);
  }
  if (isYes(details, 'Verified') || isYes(details, 'Mawthouq')) {
    const badges = document.createElement('span');
    badges.className = 'offer-fk-badges';
    if (isYes(details, 'Verified')) badges.innerHTML += window.FKBadge?.badge('verified', language, 'sm', t('verified')) || '';
    if (isYes(details, 'Mawthouq')) badges.innerHTML += window.FKBadge?.badge('mawthouq', language, 'sm', t('mawthouq')) || '';
    chips.append(badges);
  }
  parent.append(chips);
}

function decisionLabel(decision) {
  if (decision === 'accepted') return t('approved');
  if (decision === 'rejected') return t('rejected');
  return t('pendingStatus');
}

function card(item, type, index, decisionsEnabled = true) {
  const article = document.createElement('article');
  article.className = type === 'delivery'
    ? 'offer-delivery-card delivery-card'
    : type === 'visits'
      ? 'offer-card visit-card'
      : 'offer-card card prospective-card';
  article.dataset.influencerId = item.influencerId || '';
  if (type === 'prospective') article.classList.add('prospective');
  article.style.animationDelay = `${Math.min(index * 70, 420)}ms`;
  const platforms = [
    ['instagram', 'instagramUsername', 'instagramFollowers'],
    ['tiktok', 'tiktokUsername', 'tiktokFollowers'],
    ['snapchat', 'snapchatUsername', 'snapchatFollowers']
  ];
  const availablePlatforms = platforms.filter(([, usernameKey]) => String(item[usernameKey] || '').trim());
  const highestPlatform = (availablePlatforms.length
    ? availablePlatforms
    : [['instagram', '', '']]).sort((left, right) =>
    (window.FikratakFollowerTiers?.parse(item[right[2]]) || 0)
    - (window.FikratakFollowerTiers?.parse(item[left[2]]) || 0))[0][0];
  const banner = document.createElement('div');
  banner.className = `offer-card-banner offer-banner-${highestPlatform}`;
  banner.setAttribute('aria-hidden', 'true');
  article.append(banner);
  const head = document.createElement('div');
  head.className = 'offer-card-head';
  const identity = document.createElement('div');
  identity.className = 'offer-identity';
  const name = document.createElement('h2');
  name.className = 'offer-name';
  name.textContent = item.name || item.mainUsername || t('missing');
  const mainUsername = String(item.mainUsername || '').replace(/^@+/, '').trim();
  if (mainUsername) {
    const account = document.createElement('p');
    account.className = 'offer-account';
    account.textContent = `@${mainUsername}`;
    account.dir = 'ltr';
    identity.append(name, account);
  } else identity.append(name);
  const imageWrap = document.createElement('div');
  imageWrap.className = 'offer-avatar-wrap';
  imageWrap.append(avatar(item));
  head.append(imageWrap, identity);
  article.append(head);
  addCreatorDetails(article, item);
  const socials = document.createElement('div');
  socials.className = 'offer-social-list';
  socials.append(
    socialRow('Instagram', item.instagramUsername, item.instagramFollowers),
    socialRow('TikTok', item.tiktokUsername, item.tiktokFollowers),
    socialRow('Snapchat', item.snapchatUsername, item.snapchatFollowers)
  );
  article.append(socials);
  if (type === 'prospective' && decisionsEnabled) {
    const actions = document.createElement('div');
    actions.className = 'offer-actions';
    if (item.decision === 'accepted' || item.decision === 'rejected') {
      const status = document.createElement('span');
      status.className = `offer-decision-state ${item.decision}`;
      status.textContent = decisionLabel(item.decision);
      actions.append(status);
      const undo = document.createElement('button');
      undo.type = 'button';
      undo.className = 'offer-button offer-button-undo';
      undo.dataset.offerDecision = 'reverted';
      undo.dataset.action = 'revert';
      undo.dataset.influencerId = item.influencerId;
      undo.textContent = t('undoDecision');
      actions.append(undo);
    } else {
      for (const [decision, label] of [['accepted', t('approve')], ['rejected', t('reject')]]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `offer-button ${decision === 'accepted' ? 'offer-button-primary' : 'offer-button-secondary'}${item.decision === decision ? ' active' : ''}`;
      button.dataset.offerDecision = decision;
      button.dataset.action = decision === 'accepted' ? 'accept' : 'reject';
      button.dataset.influencerId = item.influencerId;
      button.setAttribute('aria-pressed', String(item.decision === decision));
      button.textContent = label;
      actions.append(button);
      }
    }
    article.append(actions);
  }
  return article;
}

function createHero(result) {
  const section = document.createElement('section');
  section.className = 'offer-hero hero';
  const header = document.querySelector('.offer-header');
  if (header) section.append(header);
  const eyebrow = document.createElement('p');
  eyebrow.className = 'eyebrow';
  eyebrow.textContent = result.clientName
    ? `${t('preparedFor')} ${result.clientName}`
    : '';
  eyebrow.id = 'company-identity';
  const title = document.createElement('h1');
  title.textContent = result.offerName || result.clientName || result.companyName || t('proposalTitle');
  const subtitle = document.createElement('p');
  subtitle.textContent = result.offerType === 'prospective' ? t('proposalSubtitle') : '';
  section.append(eyebrow, title);
  if (subtitle.textContent) section.append(subtitle);
  return section;
}

function appendStat(parent, label, value) {
  const stat = document.createElement('div');
  stat.className = 'offer-stat';
  const name = document.createElement('span');
  name.textContent = label;
  const count = document.createElement('strong');
  count.textContent = String(value ?? '—');
  stat.append(name, count);
  parent.append(stat);
}

function totalFollowers(items) {
  return items.reduce((sum, item) => {
    return sum + ['instagramFollowers', 'tiktokFollowers', 'snapchatFollowers']
      .reduce((accountSum, key) => accountSum + (window.FikratakFollowerTiers?.parse(item[key]) || 0), 0);
  }, 0);
}

function formatCompact(value) {
  return new Intl.NumberFormat(language, { notation: 'compact', maximumFractionDigits: 1 }).format(value);
}

function creatorCities(items) {
  return new Set(items.map((item) => getValue(item.details || {}, ['City', 'Area'])).filter(Boolean));
}

function appendDecisionSummary(parent, items) {
  const counts = { accepted: 0, rejected: 0, pending: 0 };
  for (const item of items) {
    if (item.decision === 'accepted' || item.decision === 'rejected') counts[item.decision] += 1;
  }
  counts.pending = items.length - counts.accepted - counts.rejected;
  const rate = items.length ? Math.round((counts.accepted / items.length) * 100) : 0;
  const panel = document.createElement('section');
  panel.className = 'offer-decision-summary';
  panel.setAttribute('aria-label', t('summary'));
  const entries = [
    [t('approved'), counts.accepted, 'accepted'],
    [t('rejected'), counts.rejected, 'rejected'],
    [t('pending'), counts.pending, 'pending']
  ];
  for (const [label, value, state] of entries) {
    const item = document.createElement('div');
    item.className = `offer-summary-count ${state}`;
    const name = document.createElement('span');
    name.textContent = label;
    const count = document.createElement('strong');
    count.textContent = new Intl.NumberFormat(language).format(value);
    item.append(name, count);
    panel.append(item);
  }
  const progress = document.createElement('div');
  progress.className = 'offer-progress';
  const progressLabel = document.createElement('span');
  progressLabel.id = 'decision-progress-label';
  progressLabel.textContent = `${t('approvalRate')} · ${new Intl.NumberFormat(language).format(rate)}%`;
  const track = document.createElement('div');
  track.className = 'offer-progress-track decision-progress';
  track.setAttribute('role', 'progressbar');
  track.setAttribute('aria-valuemin', '0');
  track.setAttribute('aria-valuemax', '100');
  track.setAttribute('aria-valuenow', String(rate));
  const fill = document.createElement('span');
  fill.style.width = `${rate}%`;
  track.append(fill);
  progress.append(progressLabel, track);
  panel.append(progress);
  const approvalCount = document.createElement('span');
  approvalCount.id = 'hero-approval-count';
  approvalCount.hidden = true;
  approvalCount.textContent = new Intl.NumberFormat(language).format(rate);
  panel.append(approvalCount);
  parent.append(panel);
}

function updateDecisionCard(card, item) {
  if (!card) return;
  const actions = card.querySelector('.offer-actions');
  if (!actions) return;
  actions.replaceChildren();
  if (item.decision === 'accepted' || item.decision === 'rejected') {
    const status = document.createElement('span');
    status.className = `offer-decision-state ${item.decision}`;
    status.textContent = decisionLabel(item.decision);
    actions.append(status);
    const undo = document.createElement('button');
    undo.type = 'button';
    undo.className = 'offer-button offer-button-undo';
    undo.dataset.offerDecision = 'reverted';
    undo.dataset.action = 'revert';
    undo.dataset.influencerId = item.influencerId;
    undo.textContent = t('undoDecision');
    actions.append(undo);
  } else {
    for (const [decision, label] of [['accepted', t('approve')], ['rejected', t('reject')]]) {
      const control = document.createElement('button');
      control.type = 'button';
      control.className = `offer-button ${decision === 'accepted' ? 'offer-button-primary' : 'offer-button-secondary'}`;
      control.dataset.offerDecision = decision;
      control.dataset.action = decision === 'accepted' ? 'accept' : 'reject';
      control.dataset.influencerId = item.influencerId;
      control.setAttribute('aria-pressed', 'false');
      control.textContent = label;
      actions.append(control);
    }
  }
}

function updateDecisionSummary() {
  if (!resultData) return;
  const current = app.querySelector('.offer-decision-summary');
  if (!current) return;
  const replacement = document.createElement('div');
  replacement.className = 'offer-decision-summary-host';
  appendDecisionSummary(replacement, resultData.influencers || []);
  const summary = replacement.querySelector('.offer-decision-summary');
  if (summary) current.replaceWith(summary);
}

function renderProspective(result) {
  const items = Array.isArray(result.influencers) ? result.influencers : [];
  const decisionsEnabled = result.decisionsEnabled !== false && !result.previewMode;
  app.replaceChildren(createHero(result));
  const stats = document.createElement('div');
  stats.className = 'offer-stats';
  appendStat(stats, t('creators'), new Intl.NumberFormat(language).format(items.length));
  appendStat(stats, t('totalFollowers'), formatCompact(totalFollowers(items)));
  appendStat(stats, t('cities'), new Intl.NumberFormat(language).format(creatorCities(items).size));
  app.append(stats);
  const toolbar = document.createElement('div');
  toolbar.className = 'offer-view-toolbar';
  const label = document.createElement('span');
  label.textContent = language === 'ar' ? 'طريقة العرض' : 'View';
  const toggle = document.createElement('div');
  toggle.className = 'offer-view-toggle';
  for (const [view, text] of [['list', t('listView')], ['cards', t('cardView')]]) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'offer-view-button';
    button.dataset.offerView = view;
    button.setAttribute('aria-pressed', String(view === offerView));
    button.textContent = text;
    toggle.append(button);
  }
  toolbar.append(label, toggle);
  app.append(toolbar);
  const grid = document.createElement('div');
  grid.id = 'cards';
  grid.className = `offer-grid offer-grid-${offerView}`;
  toggle.addEventListener('click', (event) => {
    const button = event.target.closest('[data-offer-view]');
    if (!button) return;
    offerView = button.dataset.offerView;
    const cards = offerView === 'cards';
    grid.classList.toggle('offer-grid-cards', cards);
    grid.classList.toggle('offer-grid-list', !cards);
    toggle.querySelectorAll('[data-offer-view]').forEach((item) => item.setAttribute('aria-pressed', String(item === button)));
  });
  items.forEach((item, index) => grid.append(card(item, 'prospective', index, decisionsEnabled)));
  app.append(grid);
  if (items.length && decisionsEnabled) appendDecisionSummary(app, items);
  else {
    const empty = document.createElement('p');
    empty.className = 'offer-card offer-empty';
    empty.textContent = t('noCreators');
    app.append(empty);
  }
}

function formatDate(value, options = { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }) {
  const date = new Date(`${String(value)}T12:00:00+03:00`);
  return new Intl.DateTimeFormat(language === 'ar' ? 'ar-SA-u-ca-gregory' : 'en-GB', {
    timeZone: 'Asia/Riyadh', ...options
  }).format(date);
}

function timeLabel(value) {
  if (!value || !/^\d{2}:\d{2}$/.test(value)) return t('visitTimeLater');
  const [hours, minutes] = value.split(':').map(Number);
  return new Intl.DateTimeFormat(language === 'ar' ? 'ar-SA-u-ca-gregory' : 'en-GB', {
    timeZone: 'Asia/Riyadh', hour: 'numeric', minute: '2-digit', hour12: true
  }).format(new Date(`2020-01-01T${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:00+03:00`));
}

function appendVisitDetails(parent, visit) {
  const details = document.createElement('div');
  details.className = 'offer-visit-details';
  if (visit.placeName) addChip(details, t('place'), visit.placeName);
  if (visit.branch) addChip(details, t('branch'), visit.branch);
  if (visit.city) addChip(details, t('city'), visit.city);
  parent.append(details);
}

function renderVisits(result) {
  const items = Array.isArray(result.influencers) ? result.influencers : [];
  const visits = items.flatMap((item) => (item.visits || []).map((visit) => ({ item, visit })));
  const dates = [...new Set(visits.map(({ visit }) => visit.visitDate).filter(Boolean))].sort();
  const completed = visits.filter(({ visit }) => visit.status === 'completed' || visit.confirmedAt).length;
  app.replaceChildren(createHero(result));
  const stats = document.createElement('div');
  stats.className = 'offer-stats';
  appendStat(stats, t('creators'), new Intl.NumberFormat(language).format(items.length));
  appendStat(stats, t('visits'), new Intl.NumberFormat(language).format(visits.length));
  appendStat(stats, t('days'), new Intl.NumberFormat(language).format(dates.length));
  appendStat(stats, t('confirmed'), new Intl.NumberFormat(language).format(completed));
  const summary = document.createElement('p');
  summary.className = 'visit-summary';
  summary.textContent = language === 'ar'
    ? `${t('confirmedVisits')}: ${new Intl.NumberFormat(language).format(completed)} من ${new Intl.NumberFormat(language).format(visits.length)}`
    : `${t('confirmedVisits')}: ${completed} of ${visits.length}`;
  stats.append(summary);
  app.append(stats);
  let setActiveDay = () => {};
  if (dates.length) {
    const strip = document.createElement('nav');
    strip.className = 'offer-day-strip visit-date-navigation';
    strip.setAttribute('aria-label', language === 'ar' ? 'أيام الزيارات' : 'Visit days');
    const indicator = document.createElement('span');
    indicator.className = 'offer-day-indicator';
    indicator.setAttribute('aria-hidden', 'true');
    strip.append(indicator);
    setActiveDay = (date, scrollIndicator = true) => {
      const activeButton = strip.querySelector(`[data-visit-date="${date}"]`);
      if (!activeButton) return;
      strip.querySelectorAll('.offer-day-button').forEach((item) => item.classList.toggle('active', item === activeButton));
      indicator.style.width = `${activeButton.offsetWidth}px`;
      indicator.style.transform = `translateX(${activeButton.offsetLeft - strip.scrollLeft}px)`;
      if (scrollIndicator) activeButton.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
    };
    dates.forEach((date) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'offer-day-button visit-day-tab';
      button.dataset.visitDate = date;
      const weekday = document.createElement('strong');
      weekday.textContent = formatDate(date, { weekday: 'short' });
      const dayNumber = document.createElement('span');
      dayNumber.textContent = formatDate(date, { day: 'numeric' });
      const month = document.createElement('small');
      month.textContent = formatDate(date, { month: 'short' });
      const count = document.createElement('small');
      const visitCount = visits.filter(({ visit }) => visit.visitDate === date).length;
      count.textContent = `${new Intl.NumberFormat(language).format(visitCount)} ${t('visits')}`;
      button.append(weekday, dayNumber, month, count);
      button.addEventListener('click', () => {
        setActiveDay(date);
        document.querySelector(`.offer-day[data-visit-date="${date}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
      strip.append(button);
    });
    app.append(strip);
  }
  const timeline = document.createElement('div');
  timeline.id = 'visit-content';
  timeline.className = 'offer-timeline visit-schedule';
  for (const date of dates) {
    const day = document.createElement('section');
    day.className = 'offer-day';
    day.dataset.visitDate = date;
    const title = document.createElement('h2');
    title.className = 'offer-day-title';
    title.textContent = formatDate(date, { weekday: 'long' });
    const subtitle = document.createElement('p');
    subtitle.className = 'offer-day-date';
    subtitle.textContent = formatDate(date);
    day.append(title, subtitle);
    const rows = visits.filter(({ visit }) => visit.visitDate === date)
      .sort((left, right) => (left.visit.startTime || '99:99').localeCompare(right.visit.startTime || '99:99'));
    rows.forEach(({ item, visit }, index) => {
      const row = document.createElement('div');
      row.className = 'offer-time-row';
      const time = document.createElement('time');
      time.className = 'offer-time visit-time';
      time.textContent = timeLabel(visit.startTime);
      row.append(time);
      const creator = card(item, 'visits', index);
      if (visit.endTime) {
        const endTime = document.createElement('span');
        endTime.className = 'offer-end-time';
        endTime.textContent = `${t('time')}: ${timeLabel(visit.endTime)}`;
        creator.append(endTime);
      }
      appendVisitDetails(creator, visit);
      const confirmed = visit.status === 'completed' || Boolean(visit.confirmedAt);
      const status = document.createElement('span');
      status.className = `offer-status${confirmed ? ' confirmed' : visit.status === 'cancelled' ? ' cancelled' : visit.status === 'not_done' ? ' not-done' : ''}`;
      status.textContent = confirmed ? t('completed') : visit.status === 'cancelled' ? t('cancelled') : visit.status === 'not_done' ? t('notDone') : t('scheduled');
      creator.append(status);
      row.append(creator);
      day.append(row);
    });
    timeline.append(day);
  }
  app.append(timeline);
  visitScrollObserver?.disconnect();
  visitScrollObserver = null;
  if (dates.length) {
    const sections = [...timeline.querySelectorAll('.offer-day')];
    const todayParts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(new Date()).map((part) => [part.type, part.value]));
    const today = `${todayParts.year}-${todayParts.month}-${todayParts.day}`;
    const strip = app.querySelector('.offer-day-strip');
    const indicator = strip.querySelector('.offer-day-indicator');
    setActiveDay = (date, scrollIndicator = true) => {
      const activeButton = strip.querySelector(`[data-visit-date="${date}"]`);
      if (!activeButton) return;
      strip.querySelectorAll('.offer-day-button').forEach((item) => item.classList.toggle('active', item === activeButton));
      indicator.style.width = `${activeButton.offsetWidth}px`;
      indicator.style.transform = `translateX(${activeButton.offsetLeft - strip.scrollLeft}px)`;
      if (scrollIndicator) activeButton.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
    };
    const activeDate = dates.includes(today) ? today : dates[0];
    requestAnimationFrame(() => setActiveDay(activeDate, false));
    visitScrollObserver = new IntersectionObserver((entries) => {
      const current = entries.filter((entry) => entry.isIntersecting)
        .sort((left, right) => right.intersectionRatio - left.intersectionRatio)[0];
      if (current) setActiveDay(current.target.dataset.visitDate, false);
    }, { rootMargin: '-15% 0px -65% 0px', threshold: [0, 0.25, 0.5, 0.75] });
    sections.forEach((section) => visitScrollObserver.observe(section));
  }
  if (!visits.length) {
    const empty = document.createElement('p');
    empty.className = 'offer-card offer-empty';
    empty.textContent = t('noVisits');
    app.append(empty);
  }
}

function addDeliveryField(parent, label, value, direction = '', icon = 'map-pin') {
  if (!String(value || '').trim()) return null;
  const row = document.createElement('div');
  row.className = 'offer-detail-row';
  const mark = document.createElement('span');
  mark.className = 'offer-detail-icon';
  mark.setAttribute('aria-hidden', 'true');
  mark.innerHTML = window.FKIcons?.icon(icon, { size: 18 }) || '';
  const term = document.createElement('strong');
  term.textContent = label;
  const content = document.createElement('span');
  content.textContent = String(value);
  if (direction) content.dir = direction;
  if (label === t('map')) {
    try {
      const location = new URL(String(value));
      if (['https:', 'http:'].includes(location.protocol)) {
        const link = document.createElement('a');
        link.href = location.href;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = language === 'ar' ? 'فتح الموقع ↗' : 'Open location ↗';
        content.replaceChildren(link);
      }
    } catch {}
  }
  row.append(mark, term, content);
  parent.append(row);
  return `${label}: ${value}`;
}

async function copyText(button, value, defaultLabel) {
  try {
    await navigator.clipboard.writeText(value);
  } catch {
    const textarea = document.createElement('textarea');
    textarea.value = value;
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.append(textarea);
    textarea.select();
    const copied = document.execCommand('copy');
    textarea.remove();
    if (!copied) throw new Error(language === 'ar'
      ? 'تعذّر نسخ البيانات. حدّد النص وانسخه يدويًا.'
      : 'Could not copy the details. Select and copy the text manually.');
  }
  button.textContent = t('copied');
  setTimeout(() => { button.textContent = defaultLabel; }, 1600);
}

function renderDelivery(result) {
  const items = Array.isArray(result.influencers) ? result.influencers : [];
  const ready = items.filter((item) => item.delivery).length;
  app.replaceChildren(createHero(result));
  const stats = document.createElement('div');
  stats.className = 'offer-stats';
  appendStat(stats, t('influencers'), new Intl.NumberFormat(language).format(items.length));
  appendStat(stats, t('deliveryReady'), new Intl.NumberFormat(language).format(ready));
  app.append(stats);
  const grid = document.createElement('div');
  grid.id = 'delivery-content';
  grid.className = 'offer-delivery-grid';
  items.forEach((item, index) => {
    const article = card(item, 'delivery', index);
    const delivery = item.delivery;
    const details = document.createElement('section');
    details.className = 'offer-copy-block';
    const heading = document.createElement('h3');
    heading.textContent = t('deliveryData');
    details.append(heading);
    const copyValues = [];
    if (delivery) {
      for (const [key, label, direction, icon] of [
        ['recipientName', t('recipient'), '', 'users'],
        ['contactPhone', t('phone'), 'ltr', 'at-sign'],
        ['mapUrl', t('map'), 'ltr', 'map-pin'],
        ['nationalAddress', t('nationalAddress'), 'ltr', 'globe'],
        ['street', t('street'), '', 'map-pin'],
        ['city', t('deliveryCity'), '', 'map-pin'],
        ['orderDetails', language === 'ar' ? 'تفاصيل الطلب' : 'Order details', '', 'package']
      ]) {
        const value = addDeliveryField(details, label, delivery[key], direction, icon);
        if (value) copyValues.push(value);
      }
    } else {
      const empty = document.createElement('p');
      empty.textContent = t('noDelivery');
      details.append(empty);
    }
    if (copyValues.length) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'offer-copy';
      button.textContent = t('copy');
      button.addEventListener('click', () => {
        void copyText(button, copyValues.join('\n'), t('copy')).catch((error) => window.alert(error.message));
      });
      details.append(button);
    }
    article.append(details);
    const gift = document.createElement('section');
    gift.className = 'offer-gift-block';
    const giftHeading = document.createElement('h3');
    giftHeading.textContent = t('gift');
    const giftText = document.createElement('p');
    giftText.textContent = delivery?.gift || t('noGift');
    gift.append(giftHeading, giftText);
    if (delivery?.gift) {
      const giftButton = document.createElement('button');
      giftButton.type = 'button';
      giftButton.className = 'offer-copy';
      giftButton.textContent = t('copyGift');
      giftButton.addEventListener('click', () => {
        void copyText(giftButton, String(delivery.gift), t('copyGift')).catch((error) => window.alert(error.message));
      });
      gift.append(giftButton);
    }
    article.append(gift);
    grid.append(article);
  });
  app.append(grid);
}

function portfolioSection(title, videos, className) {
  const validVideos = videos.filter((video) => /^[A-Za-z0-9_-]{11}$/.test(String(video.videoId || '')));
  if (!validVideos.length) return null;
  const section = document.createElement('section');
  section.className = `offer-portfolio-section ${className}`;
  const heading = document.createElement('h2');
  heading.textContent = language === 'ar' ? 'شاهدوا نماذج من أعمالنا' : 'Watch examples of our work';
  const controls = document.createElement('div');
  controls.className = 'offer-portfolio-controls';
  const previous = document.createElement('button');
  previous.type = 'button';
  previous.className = 'offer-portfolio-arrow';
  previous.setAttribute('aria-label', language === 'ar' ? 'السابق' : 'Previous');
  previous.textContent = language === 'ar' ? '›' : '‹';
  const dots = document.createElement('div');
  dots.className = 'offer-portfolio-dots';
  const next = document.createElement('button');
  next.type = 'button';
  next.className = 'offer-portfolio-arrow';
  next.setAttribute('aria-label', language === 'ar' ? 'التالي' : 'Next');
  next.textContent = language === 'ar' ? '‹' : '›';
  controls.append(previous, dots, next);
  section.append(heading, controls);
  const rail = document.createElement('div');
  rail.className = 'offer-portfolio-rail';
  rail.tabIndex = 0;
  rail.setAttribute('aria-label', title);
  validVideos.forEach((video, index) => {
    const card = document.createElement('article');
    card.className = 'offer-portfolio-card';
    const play = document.createElement('button');
    play.type = 'button';
    play.className = 'offer-portfolio-play';
    play.dataset.offerVideoId = video.videoId;
    play.setAttribute('aria-label', `${language === 'ar' ? 'تشغيل' : 'Play'}: ${video.title || t('brand')}`);
    const image = document.createElement('img');
    const safeImage = String(video.image || '');
    image.src = /^https:\/\/i\.ytimg\.com\/vi\/[A-Za-z0-9_-]{11}\/[A-Za-z0-9_-]+\.jpg$/.test(safeImage)
      ? safeImage : `https://i.ytimg.com/vi/${encodeURIComponent(video.videoId)}/hqdefault.jpg`;
    image.alt = '';
    image.loading = 'lazy';
    const playIcon = document.createElement('span');
    playIcon.className = 'offer-portfolio-play-icon';
    playIcon.innerHTML = window.FKIcons?.icon('play', { size: 25 }) || '▶';
    play.append(image, playIcon);
    const label = document.createElement('h3');
    label.textContent = String(video.title || (language === 'ar' ? 'من أعمال فكرتك الرقمية' : 'Fikratak Digital work'));
    card.append(play, label);
    rail.append(card);
  });
  section.append(rail);
  const move = (direction) => {
    const card = rail.querySelector('.offer-portfolio-card');
    const step = card ? card.getBoundingClientRect().width + 16 : rail.clientWidth * 0.82;
    rail.scrollBy({ left: (language === 'ar' ? -1 : 1) * direction * step, behavior: 'smooth' });
  };
  previous.addEventListener('click', () => move(-1));
  next.addEventListener('click', () => move(1));
  rail.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowLeft') move(language === 'ar' ? 1 : -1);
    if (event.key === 'ArrowRight') move(language === 'ar' ? -1 : 1);
  });
  const cards = [...rail.querySelectorAll('.offer-portfolio-card')];
  cards.forEach((card, index) => {
    const dot = document.createElement('button');
    dot.type = 'button';
    dot.className = 'offer-portfolio-dot';
    dot.setAttribute('aria-label', `${language === 'ar' ? 'الانتقال إلى فيديو' : 'Go to video'} ${index + 1}`);
    dot.addEventListener('click', () => card.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'start' }));
    dots.append(dot);
  });
  return section;
}

function appendPortfolio(result) {
  const companyWork = portfolioSection(
    language === 'ar' ? 'من أعمال فكرتك الرقمية' : 'Fikratak Digital work',
    Array.isArray(result.companyWorkVideos) ? result.companyWorkVideos : [],
    'offer-company-work'
  );
  const coverage = portfolioSection(
    language === 'ar' ? 'تغطية الحملة' : 'Campaign coverage',
    Array.isArray(result.coverageVideos) ? result.coverageVideos : [],
    'offer-campaign-coverage'
  );
  if (companyWork) app.append(companyWork);
  if (coverage) app.append(coverage);
}

function openOfferVideo(videoId, trigger) {
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) return;
  const dialog = document.querySelector('#offer-video-dialog');
  const player = document.querySelector('#offer-video-player');
  const fallback = document.querySelector('#offer-video-fallback');
  player.replaceChildren();
  const iframe = document.createElement('iframe');
  iframe.src = `https://www.youtube-nocookie.com/embed/${encodeURIComponent(videoId)}?autoplay=1&rel=0`;
  iframe.title = language === 'ar' ? 'مشغل فيديو من أعمال فكرتك الرقمية' : 'Fikratak Digital video player';
  iframe.allow = 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share';
  iframe.allowFullscreen = true;
  iframe.referrerPolicy = 'strict-origin-when-cross-origin';
  player.append(iframe);
  player.dataset.playerState = '1';
  fallback.href = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
  dialog.returnValue = '';
  dialog.showModal();
  dialog.dataset.trigger = trigger?.dataset.offerVideoId || '';
}

let toastTimer = null;
function showDecisionToast(message, type = 'success') {
  const toast = document.querySelector('#offer-toast');
  if (!toast) return;
  toast.textContent = message;
  toast.className = `offer-toast ${type}`;
  toast.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 3200);
}

function renderError(message) {
  const section = document.createElement('section');
  section.className = 'offer-hero offer-error';
  const header = document.querySelector('.offer-header');
  if (header) section.append(header);
  const title = document.createElement('h1');
  title.textContent = t('linkUnavailable');
  const text = document.createElement('p');
  const knownArabicError = message === 'رابط العرض غير متاح.' || message === 'الرابط غير متاح';
  text.textContent = language === 'en' && knownArabicError ? t('linkUnavailable') : message || t('linkUnavailable');
  section.append(title, text);
  app.replaceChildren(section);
}

function render(result) {
  updateBrand(result);
  if (result.offerType === 'visits') renderVisits(result);
  else if (result.offerType === 'delivery') renderDelivery(result);
  else renderProspective(result);
  appendPortfolio(result);
}

async function load() {
  try {
    const endpoint = isPreview
      ? `/api/client-catalogs/${encodeURIComponent(previewCatalogId)}/client-preview`
      : '/api/public/offers/' + encodeURIComponent(token);
    const response = await fetch(endpoint, {
      headers: { Accept: 'application/json' }
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || t('linkUnavailable'));
    resultData = result;
    render(result);
  } catch (error) {
    renderError(error.message);
  }
}

document.querySelector('#offer-theme-toggle').addEventListener('click', () => {
  const dark = document.documentElement.dataset.theme !== 'dark';
  try { localStorage.setItem(themeKey, dark ? 'dark' : 'light'); } catch {}
  setTheme(dark);
});

document.querySelector('#offer-language-toggle').addEventListener('click', () => {
  try { localStorage.setItem(languageKey, language === 'ar' ? 'en' : 'ar'); } catch {}
  setLanguage(language === 'ar' ? 'en' : 'ar');
});

app.addEventListener('click', async (event) => {
  const videoButton = event.target.closest('[data-offer-video-id]');
  if (videoButton) {
    openOfferVideo(videoButton.dataset.offerVideoId, videoButton);
    return;
  }
  const moreButton = event.target.closest('[data-offer-more]');
  if (moreButton) {
    moreButton.closest('.offer-portfolio-section').querySelectorAll('.offer-portfolio-card[hidden]')
      .forEach((item) => { item.hidden = false; });
    moreButton.remove();
    return;
  }
  const button = event.target.closest('[data-offer-decision]');
  if (!button) return;
  event.preventDefault();
  const influencerId = button.dataset.influencerId;
  const decision = button.dataset.offerDecision;
  if (!influencerId || decisionRequests.has(influencerId)) return;
  decisionRequests.add(influencerId);
  const card = button.closest('.offer-card');
  const scrollX = window.scrollX;
  const scrollY = window.scrollY;
  card?.querySelectorAll('[data-offer-decision]').forEach((control) => { control.disabled = true; });
  try {
    const response = await fetch('/api/public/offers/' + encodeURIComponent(token) + '/decisions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ influencerId, decision })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || t('saveError'));
    if (decision === 'accepted') showDecisionToast(t('decisionSavedAccepted'));
    else if (decision === 'rejected') showDecisionToast(t('decisionSavedRejected'));
    else showDecisionToast(t('decisionReverted'));
    if (resultData) {
      const item = resultData.influencers?.find((entry) => entry.influencerId === influencerId);
      if (item) item.decision = decision === 'reverted' ? 'pending' : decision;
      updateDecisionCard(card, item);
      updateDecisionSummary();
      requestAnimationFrame(() => window.scrollTo(scrollX, scrollY));
    }
  } catch (error) {
    showDecisionToast(error.message || t('saveError'), 'error');
    card?.querySelectorAll('[data-offer-decision]').forEach((control) => { control.disabled = false; });
  } finally {
    decisionRequests.delete(influencerId);
  }
});

document.querySelector('#offer-video-close').addEventListener('click', () => {
  document.querySelector('#offer-video-dialog').close();
});
document.querySelector('#offer-video-dialog').addEventListener('close', () => {
  document.querySelector('#offer-video-player').replaceChildren();
});

try {
  const savedTheme = localStorage.getItem(themeKey)
    || localStorage.getItem('fikratak.theme')
    || localStorage.getItem('fikratak.client.theme');
  setTheme(savedTheme === 'dark');
} catch { setTheme(false); }
setLanguage(language);
void load();
setInterval(() => {
  const scrollPosition = window.scrollY;
  void load().finally(() => window.scrollTo({ top: scrollPosition, behavior: 'auto' }));
}, 60000);
