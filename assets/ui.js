'use strict';

(() => {
  const preference = (key, fallback) => {
    try { return localStorage.getItem(key) || fallback; }
    catch { return fallback; }
  };

  function setPreference(key, value) {
    try { localStorage.setItem(key, value); }
    catch { return false; }
    return true;
  }

  function setLanguage(language) {
    const locale = language === 'en' ? 'en' : 'ar';
    document.documentElement.lang = locale;
    document.documentElement.dir = locale === 'en' ? 'ltr' : 'rtl';
    window.FKI18n?.setLocale(locale);
    return locale;
  }

  function setTheme(theme) {
    const value = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.dataset.theme = value;
    if (document.body) document.body.dataset.theme = value;
    return value;
  }

  function formatCompactNumber(value, locale = document.documentElement.lang || 'ar') {
    const number = Number(value);
    if (!Number.isFinite(number)) return '—';
    return new Intl.NumberFormat(locale, {
      notation: Math.abs(number) >= 1000 ? 'compact' : 'standard',
      maximumFractionDigits: 1
    }).format(number);
  }

  function toast(message, { type = 'info', duration = 2800 } = {}) {
    let region = document.querySelector('[data-fk-toast-region]');
    if (!region) {
      region = document.createElement('div');
      region.dataset.fkToastRegion = '';
      region.className = 'fk-toast-region';
      region.setAttribute('aria-live', 'polite');
      region.setAttribute('aria-atomic', 'true');
      document.body.append(region);
    }
    const item = document.createElement('div');
    item.className = `fk-toast fk-toast-${type}`;
    item.setAttribute('role', type === 'error' ? 'alert' : 'status');
    item.textContent = String(message ?? '');
    region.append(item);
    window.setTimeout(() => item.remove(), Math.max(1000, duration));
    return item;
  }

  function openModal(dialog) {
    if (!(dialog instanceof HTMLDialogElement)) throw new TypeError('A dialog element is required.');
    if (!dialog.open) dialog.showModal();
  }

  function closeModal(dialog, returnValue = '') {
    if (!(dialog instanceof HTMLDialogElement)) throw new TypeError('A dialog element is required.');
    if (dialog.open) dialog.close(returnValue);
  }

  function setSkeleton(container, count = 3) {
    if (!(container instanceof Element)) throw new TypeError('A container element is required.');
    const amount = Math.max(1, Math.min(20, Math.trunc(Number(count) || 1)));
    const fragment = document.createDocumentFragment();
    for (let index = 0; index < amount; index += 1) {
      const item = document.createElement('div');
      item.className = 'fk-skeleton';
      item.setAttribute('aria-hidden', 'true');
      fragment.append(item);
    }
    container.replaceChildren(fragment);
    container.setAttribute('aria-busy', 'true');
  }

  function createAvatar(name, seed = name) {
    const avatar = document.createElement('span');
    const label = String(name || '').trim();
    const initials = label.split(/\s+/u).slice(0, 2).map((part) => part[0] || '').join('');
    let hash = 0;
    for (const character of String(seed || 'FKRETK')) hash = ((hash * 31) + character.codePointAt(0)) | 0;
    avatar.className = 'fk-avatar';
    avatar.textContent = initials || '؟';
    avatar.dataset.palette = String(Math.abs(hash) % 8);
    avatar.setAttribute('aria-label', label || (document.documentElement.lang === 'en' ? 'Profile image' : 'الصورة الشخصية'));
    return avatar;
  }

  function icon(name, { size = 20 } = {}) {
    const paths = {
      search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/>',
      plus: '<path d="M12 5v14M5 12h14"/>',
      users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M20 8v6m-3-3h6"/>',
      chart: '<path d="M3 3v18h18"/><path d="M18 17V9m-5 8V5m-5 12v-3"/>',
      check: '<path d="m5 12 4 4L19 6"/>',
      close: '<path d="m18 6-12 12M6 6l12 12"/>',
      menu: '<path d="M4 6h16M4 12h16M4 18h16"/>'
    };
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const template = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    template.innerHTML = paths[name] || paths.search;
    svg.append(...template.childNodes);
    return svg;
  }

  let actionMenuSequence = 0;
  let activeActionMenu = null;

  function createActionMenu({ label, groups, onSelect }) {
    if (!Array.isArray(groups) || typeof onSelect !== 'function') {
      throw new TypeError('ActionMenu requires groups and an onSelect callback.');
    }

    const menuId = `fk-action-menu-${++actionMenuSequence}`;
    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'button button-secondary fk-action-menu-trigger';
    trigger.textContent = label;
    trigger.setAttribute('aria-haspopup', 'menu');
    trigger.setAttribute('aria-expanded', 'false');
    trigger.setAttribute('aria-controls', menuId);

    const menu = document.createElement('div');
    menu.id = menuId;
    menu.className = 'fk-action-menu';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', label);
    let suppressNextClick = false;
    let ignoreInitialDocumentScroll = false;

    groups.forEach((group, groupIndex) => {
      if (groupIndex) {
        const separator = document.createElement('div');
        separator.className = 'fk-action-menu-separator';
        separator.setAttribute('role', 'separator');
        menu.append(separator);
      }
      const groupElement = document.createElement('div');
      groupElement.className = 'fk-action-menu-group';
      groupElement.setAttribute('role', 'group');
      groupElement.setAttribute('aria-label', group.label);
      for (const option of group.items) {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = `button button-secondary fk-action-menu-item${option.danger ? ' button-danger' : ''}`;
        item.setAttribute('role', 'menuitem');
        item.textContent = option.label;
        item.disabled = Boolean(option.disabled);
        if (option.disabledReason) {
          item.title = option.disabledReason;
          item.setAttribute('aria-label', `${option.label}. ${option.disabledReason}`);
        }
        for (const [key, value] of Object.entries(option.data || {})) {
          item.dataset[key] = String(value);
        }
        item.addEventListener('click', () => {
          closeMenu();
          onSelect(item);
        });
        groupElement.append(item);
      }
      menu.append(groupElement);
    });

    function positionMenu() {
      const anchor = trigger.getBoundingClientRect();
      const gap = 8;
      const viewportWidth = document.documentElement.clientWidth;
      const viewportHeight = document.documentElement.clientHeight;
      menu.style.maxWidth = `${Math.max(120, viewportWidth - gap * 2)}px`;
      menu.style.maxHeight = `${Math.max(80, Math.min(460, viewportHeight * 0.7, viewportHeight - gap * 2))}px`;
      const height = menu.getBoundingClientRect().height;
      const width = menu.getBoundingClientRect().width;
      const below = viewportHeight - anchor.bottom - gap;
      const above = anchor.top - gap;
      const top = height > below && above > below
        ? anchor.top - height - gap
        : anchor.bottom + gap;
      const isRtl = document.documentElement.dir === 'rtl';
      let left = isRtl ? anchor.left : anchor.right - width;
      if (left + width > viewportWidth - gap) left = anchor.right - width;
      if (left < gap) left = anchor.left;
      menu.style.left = `${Math.max(gap, Math.min(left, viewportWidth - width - gap))}px`;
      menu.style.top = `${Math.max(gap, Math.min(top, viewportHeight - height - gap))}px`;
    }

    function closeMenu(restoreFocus = false) {
      menu.remove();
      trigger.setAttribute('aria-expanded', 'false');
      document.removeEventListener('pointerdown', closeOnOutside);
      document.removeEventListener('scroll', closeOnScroll, true);
      document.removeEventListener('wheel', closeOnWheel, true);
      document.removeEventListener('keydown', handleKeydown);
      window.removeEventListener('resize', closeOnScroll);
      if (activeActionMenu?.close === closeMenu) activeActionMenu = null;
      if (restoreFocus && trigger.isConnected) trigger.focus();
    }

    function closeOnOutside(event) {
      if (!menu.contains(event.target) && !trigger.contains(event.target)) closeMenu();
    }

    function closeOnScroll(event) {
      if ((event.target instanceof Node && menu.contains(event.target))
        || (ignoreInitialDocumentScroll && event.target === document && event.isTrusted)) return;
      closeMenu();
    }

    function closeOnWheel(event) {
      if (menu.contains(event.target)) return;
      closeMenu();
    }

    function handleKeydown(event) {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeMenu(true);
        return;
      }
      if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
      const items = [...menu.querySelectorAll('[role="menuitem"]:not(:disabled)')];
      const currentIndex = items.indexOf(document.activeElement);
      const direction = event.key === 'ArrowDown' ? 1 : -1;
      const nextIndex = currentIndex < 0
        ? (direction > 0 ? 0 : items.length - 1)
        : (currentIndex + direction + items.length) % items.length;
      event.preventDefault();
      items[nextIndex]?.focus();
    }

    function openMenu() {
      activeActionMenu?.close();
      document.body.append(menu);
      trigger.setAttribute('aria-expanded', 'true');
      positionMenu();
      activeActionMenu = { close: closeMenu };
      document.addEventListener('pointerdown', closeOnOutside);
      document.addEventListener('keydown', handleKeydown);
      ignoreInitialDocumentScroll = true;
      menu.querySelector('[role="menuitem"]:not(:disabled)')?.focus({ preventScroll: true });
      document.addEventListener('scroll', closeOnScroll, true);
      document.addEventListener('wheel', closeOnWheel, true);
      window.addEventListener('resize', closeOnScroll);
      requestAnimationFrame(() => requestAnimationFrame(() => { ignoreInitialDocumentScroll = false; }));
    }

    trigger.addEventListener('click', () => {
      if (suppressNextClick) {
        suppressNextClick = false;
        return;
      }
      if (trigger.getAttribute('aria-expanded') === 'true') closeMenu();
      else openMenu();
    });
    trigger.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        suppressNextClick = true;
        if (trigger.getAttribute('aria-expanded') === 'true') closeMenu();
        else openMenu();
        return;
      }
      if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      openMenu();
      if (event.key === 'ArrowUp') {
        const items = menu.querySelectorAll('[role="menuitem"]:not(:disabled)');
        items[items.length - 1]?.focus();
      }
    });
    trigger.addEventListener('keyup', (event) => {
      if (event.key === 'Enter') setTimeout(() => { suppressNextClick = false; }, 0);
    });

    return { trigger, close: closeMenu };
  }

  function initMobileFilterSheets() {
    const updateLabels = () => {
      const english = document.documentElement.lang === 'en';
      for (const element of document.querySelectorAll('[data-mobile-filter-label-ar]')) {
        element.textContent = element.dataset[english ? 'mobileFilterLabelEn' : 'mobileFilterLabelAr'] || '';
      }
      for (const element of document.querySelectorAll('[data-mobile-filter-open]')) {
        element.setAttribute('aria-label', element.dataset[english ? 'mobileFilterAriaEn' : 'mobileFilterAriaAr'] || '');
      }
      for (const element of document.querySelectorAll('[data-mobile-filter-close]')) {
        element.setAttribute('aria-label', element.dataset[english ? 'mobileFilterAriaEn' : 'mobileFilterAriaAr'] || '');
      }
    };

    function close(panel, restoreFocus = true) {
      if (!panel) return;
      const id = panel.id;
      const trigger = [...document.querySelectorAll('[data-mobile-filter-open]')]
        .find((element) => element.dataset.mobileFilterOpen === id);
      const backdrop = [...document.querySelectorAll('[data-mobile-filter-backdrop]')]
        .find((element) => element.dataset.mobileFilterBackdrop === id);
      panel.classList.remove('mobile-filter-sheet-open');
      panel.removeAttribute('aria-modal');
      if (panel.dataset.mobileFilterOriginalRole !== undefined) {
        if (panel.dataset.mobileFilterOriginalRole) panel.setAttribute('role', panel.dataset.mobileFilterOriginalRole);
        else panel.removeAttribute('role');
        delete panel.dataset.mobileFilterOriginalRole;
      }
      if (backdrop) backdrop.hidden = true;
      if (trigger) {
        trigger.setAttribute('aria-expanded', 'false');
        if (restoreFocus && trigger.isConnected) trigger.focus();
      }
      document.body.classList.remove('mobile-filter-sheet-active');
      delete document.body.dataset.mobileFilterPanelId;
    }

    document.addEventListener('click', (event) => {
      if (!(event.target instanceof Element)) return;
      const trigger = event.target.closest('[data-mobile-filter-open]');
      if (trigger) {
        const panel = document.getElementById(trigger.dataset.mobileFilterOpen);
        if (!panel) throw new Error(`Mobile filter panel "${trigger.dataset.mobileFilterOpen}" was not found.`);
        const activeId = document.body.dataset.mobileFilterPanelId;
        if (activeId && activeId !== panel.id) close(document.getElementById(activeId), false);
        panel.dataset.mobileFilterOriginalRole = panel.getAttribute('role') || '';
        panel.setAttribute('role', 'dialog');
        panel.setAttribute('aria-modal', 'true');
        panel.classList.add('mobile-filter-sheet-open');
        document.body.classList.add('mobile-filter-sheet-active');
        document.body.dataset.mobileFilterPanelId = panel.id;
        const backdrop = [...document.querySelectorAll('[data-mobile-filter-backdrop]')]
          .find((element) => element.dataset.mobileFilterBackdrop === panel.id);
        if (backdrop) backdrop.hidden = false;
        trigger.setAttribute('aria-expanded', 'true');
        updateLabels();
        panel.querySelector('[data-mobile-filter-close]')?.focus();
        return;
      }
      const closeButton = event.target.closest('[data-mobile-filter-close]');
      const backdrop = event.target.closest('[data-mobile-filter-backdrop]');
      if (closeButton || backdrop) {
        const panelId = closeButton?.dataset.mobileFilterClose || backdrop?.dataset.mobileFilterBackdrop;
        close(document.getElementById(panelId));
      }
    });

    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      const panelId = document.body.dataset.mobileFilterPanelId;
      if (panelId) close(document.getElementById(panelId));
    });

    new MutationObserver(updateLabels).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['lang']
    });
    updateLabels();
  }

  window.FKUI = Object.freeze({
    getPreference: preference,
    setPreference,
    setLanguage,
    setTheme,
    formatCompactNumber,
    toast,
    openModal,
    closeModal,
    setSkeleton,
    createAvatar,
    icon,
    createActionMenu,
    initMobileFilterSheets
  });

  initMobileFilterSheets();
})();
