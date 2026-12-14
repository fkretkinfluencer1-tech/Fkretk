'use strict';

(() => {
  const dictionaries = new Map();
  let locale = document.documentElement.lang === 'en' ? 'en' : 'ar';
  const cityAliases = new Map([
    ['geda', 'Jeddah'],
    ['gedda', 'Jeddah'],
    ['jiddah', 'Jeddah'],
    ['jidda', 'Jeddah']
  ]);
  const displayValues = new Map(Object.entries({
    'Saudi Arabia': 'السعودية',
    Instagram: 'إنستجرام',
    TikTok: 'تيك توك',
    Snapchat: 'سناب شات',
    Riyadh: 'الرياض',
    Jeddah: 'جدة',
    Geda: 'جدة',
    Gedda: 'جدة',
    Jiddah: 'جدة',
    Jidda: 'جدة',
    Makkah: 'مكة المكرمة',
    Madinah: 'المدينة المنورة',
    Medina: 'المدينة المنورة',
    Dammam: 'الدمام',
    Abha: 'أبها',
    Tabuk: 'تبوك',
    Taif: 'الطائف',
    Hail: 'حائل',
    Jubail: 'الجبيل',
    Yanbu: 'ينبع',
    Najran: 'نجران',
    Jazan: 'جازان',
    Qassim: 'القصيم',
    Arar: 'عرعر',
    Sakaka: 'سكاكا',
    Dhahran: 'الظهران',
    'Al Ahsa': 'الأحساء',
    Qatif: 'القطيف',
    Khobar: 'الخبر',
    Nano: 'نانو',
    Micro: 'مايكرو',
    Mid: 'متوسط',
    Macro: 'ماكرو',
    'Semi Mega': 'سيمي ميجا',
    Mega: 'ميجا',
    'السعودية': 'Saudi Arabia',
    'إنستجرام': 'Instagram',
    'تيك توك': 'TikTok',
    'سناب شات': 'Snapchat',
    'الرياض': 'Riyadh',
    'جدة': 'Jeddah',
    'مكة المكرمة': 'Makkah',
    'المدينة المنورة': 'Madinah',
    'الدمام': 'Dammam',
    'أبها': 'Abha',
    'تبوك': 'Tabuk',
    'الطائف': 'Taif',
    'حائل': 'Hail',
    'الجبيل': 'Jubail',
    'ينبع': 'Yanbu',
    'نجران': 'Najran',
    'جازان': 'Jazan',
    'القصيم': 'Qassim',
    'عرعر': 'Arar',
    'سكاكا': 'Sakaka',
    'الظهران': 'Dhahran',
    'الأحساء': 'Al Ahsa',
    'القطيف': 'Qatif',
    'الخبر': 'Khobar',
    'نانو': 'Nano',
    'مايكرو': 'Micro',
    'متوسط': 'Mid',
    'ميد': 'Mid',
    'ماكرو': 'Macro',
    'سيمي ميجا': 'Semi Mega',
    'ميجا': 'Mega',
    Fashion: 'الأزياء',
    Beauty: 'الجمال',
    Food: 'الطعام',
    Travel: 'السفر',
    Lifestyle: 'نمط الحياة',
    Technology: 'التقنية',
    Gaming: 'الألعاب',
    Sports: 'الرياضة',
    Family: 'العائلة',
    Parenting: 'الأمومة والأبوة',
    Health: 'الصحة',
    Comedy: 'الكوميديا',
    Education: 'التعليم',
    'Beauty, Lifestyle': 'الجمال ونمط الحياة',
    'Beauty, Fashion': 'الجمال والأزياء',
    'Food, Travel': 'الطعام والسفر',
    'Fashion, Lifestyle': 'الأزياء ونمط الحياة',
    'Technology, Gaming': 'التقنية والألعاب',
    'Restaurants & Coverage': 'المطاعم والتغطيات',
    'Restaurants, Coverage': 'المطاعم والتغطيات',
    'Restaurants and Coverage': 'المطاعم والتغطيات',
    'المطاعم والتغطيات': 'Restaurants & Coverage',
    'مطاعم وتغطيات': 'Restaurants & Coverage',
    'الجمال، نمط الحياة': 'Beauty, Lifestyle',
    'الجمال، الأزياء': 'Beauty, Fashion',
    'الطعام، السفر': 'Food, Travel',
    'الأزياء، نمط الحياة': 'Fashion, Lifestyle',
    'التقنية، الألعاب': 'Technology, Gaming',
    'الأزياء': 'Fashion',
    'الجمال': 'Beauty',
    'الطعام': 'Food',
    'السفر': 'Travel',
    'نمط الحياة': 'Lifestyle',
    'التقنية': 'Technology',
    'الألعاب': 'Gaming',
    'الرياضة': 'Sports',
    'العائلة': 'Family',
    'الأمومة والأبوة': 'Parenting',
    'الصحة': 'Health',
    'الكوميديا': 'Comedy',
    'التعليم': 'Education',
    'الجمال ونمط الحياة': 'Beauty, Lifestyle',
    'الجمال والأزياء': 'Beauty, Fashion',
    'الطعام والسفر': 'Food, Travel',
    'الأزياء ونمط الحياة': 'Fashion, Lifestyle',
    'التقنية والألعاب': 'Technology, Gaming',
    'جمال وأسلوب حياة': 'Beauty, Lifestyle',
    'جمال وأزياء': 'Beauty, Fashion',
    'طعام وسفر': 'Food, Travel',
    'أزياء وأسلوب حياة': 'Fashion, Lifestyle',
    'تقنية وألعاب': 'Technology, Gaming'
  }));

  function register(namespace, translations) {
    if (!namespace || !translations || typeof translations !== 'object') {
      throw new TypeError('A translation namespace and dictionary are required.');
    }
    dictionaries.set(namespace, translations);
  }

  function translate(key, namespace) {
    const dictionary = namespace ? dictionaries.get(namespace) : null;
    const localized = dictionary?.[key];
    if (typeof localized === 'string') return localized;
    if (Array.isArray(localized)) return localized[locale === 'en' ? 1 : 0] || key;
    for (const candidate of dictionaries.values()) {
      const value = candidate[key];
      if (typeof value === 'string') return value;
      if (Array.isArray(value)) return value[locale === 'en' ? 1 : 0] || key;
    }
    return key;
  }

  function setLocale(nextLocale) {
    locale = nextLocale === 'en' ? 'en' : 'ar';
    document.documentElement.lang = locale;
    document.documentElement.dir = locale === 'en' ? 'ltr' : 'rtl';
    return locale;
  }

  function displayValue(value, nextLocale = locale) {
    const text = String(value ?? '');
    const trimmed = text.trim();
    const canonicalCity = cityAliases.get(trimmed.toLocaleLowerCase('en'));
    if (canonicalCity) {
      return nextLocale === 'en' ? canonicalCity : displayValues.get(canonicalCity);
    }
    const originalParts = trimmed.split(/[,،]/).map((part) => part.trim());
    const cityParts = originalParts.map((part) => cityAliases.get(part.toLocaleLowerCase('en')) || part);
    if (cityParts.some((part, index) => part !== originalParts[index])) {
      return cityParts.map((part) => displayValue(part, nextLocale)).join(nextLocale === 'en' ? ', ' : '، ');
    }
    const translation = displayValues.get(trimmed);
    if (translation) {
      const sourceIsEnglish = /^[\x00-\x7F]*$/.test(trimmed);
      return (nextLocale === 'en') === sourceIsEnglish ? text : translation;
    }
    const parts = trimmed.split(/[,،]/).map((part) => part.trim());
    if (parts.length > 1 && parts.every((part) => displayValues.has(part))) {
      const sourceIsEnglish = /^[\x00-\x7F]*$/.test(trimmed);
      if ((nextLocale === 'en') !== sourceIsEnglish) {
        return parts.map((part) => displayValue(part, nextLocale)).join(nextLocale === 'en' ? ', ' : '، ');
      }
    }
    return text;
  }

  function apply(root = document) {
    root.querySelectorAll('[data-i18n]').forEach((element) => {
      element.textContent = translate(element.dataset.i18n, element.dataset.i18nNamespace);
    });
    root.querySelectorAll('[data-i18n-placeholder]').forEach((element) => {
      element.placeholder = translate(element.dataset.i18nPlaceholder, element.dataset.i18nNamespace);
    });
  }

  window.FKI18n = Object.freeze({
    register,
    t: translate,
    setLocale,
    displayValue,
    getLocale: () => locale,
    apply
  });
})();
