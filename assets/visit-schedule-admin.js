'use strict';

(() => {
  const section = document.querySelector('#client-prep-section');
  const list = document.querySelector('#visit-schedule-list');
  const form = document.querySelector('#visit-schedule-create-form');
  const feedback = document.querySelector('#visit-schedule-feedback');
  const keyWarning = document.querySelector('#link-key-warning');
  if (!section || !list || !form || !window.FKUI) return;

  const state = {
    schedules: [], expandedId: '', selections: new Map(), preview: null, searchTimer: 0,
    keyConfigured: false, visitQrEnabled: false
  };
  const statusLabels = {
    matched: 'مطابق', duplicate: 'مكرر', unmatched: 'غير موجود',
    ambiguous: 'ملتبس للمراجعة', invalid: 'بيانات غير صالحة',
    'already-in-schedule': 'موجود في الجدول',
    upcoming: 'قادمة', completed: 'تم تأكيد الزيارة', not_done: 'لم تتم الزيارة', cancelled: 'ملغاة',
    accepted: 'مقبولة', already_confirmed: 'مؤكدة مسبقًا', rejected: 'مرفوضة'
  };

  async function api(path, options = {}) {
    const response = await fetch(path, {
      method: options.method || 'GET',
      credentials: 'same-origin',
      headers: options.body ? { 'Content-Type': 'application/json' } : {},
      body: options.body ? JSON.stringify(options.body) : undefined
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || 'تعذر إكمال العملية.');
    return result;
  }

  function say(message, error = false) {
    feedback.textContent = message || '';
    feedback.dataset.error = String(error);
  }

  function element(tag, className, value) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (value !== undefined) node.textContent = value;
    return node;
  }

  function riyadhInputDateTime(date = new Date()) {
    const parts = new Intl.DateTimeFormat('en-CA-u-ca-gregory', {
      timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).formatToParts(date);
    const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}T${values.hour}:${values.minute}`;
  }

  function riyadhDateTimeLabel(value) {
    if (!value) return 'غير متاح';
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return 'غير متاح';
    return new Intl.DateTimeFormat('ar-SA-u-ca-gregory', {
      timeZone: 'Asia/Riyadh', weekday: 'long', year: 'numeric', month: 'long',
      day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true
    }).format(date);
  }

  function appointmentLabel(date, startTime, endTime = '') {
    if (!date || !startTime) return 'غير مجدولة';
    const dateLabel = new Intl.DateTimeFormat('ar-SA-u-ca-gregory', {
      timeZone: 'Asia/Riyadh', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric'
    }).format(new Date(`${date}T12:00:00+03:00`));
    const formatTime = (time) => new Intl.DateTimeFormat('ar-SA-u-ca-gregory', {
      timeZone: 'Asia/Riyadh', hour: 'numeric', minute: '2-digit', hour12: true
    }).format(new Date(`${date}T${time}:00+03:00`));
    const times = endTime ? `${formatTime(startTime)} – ${formatTime(endTime)}` : formatTime(startTime);
    return `${dateLabel} · ${times}`;
  }

  function actionButton(label, action, scheduleId, className = 'button button-secondary') {
    const button = element('button', className, label);
    button.type = 'button';
    button.dataset.action = action;
    button.dataset.scheduleId = scheduleId;
    return button;
  }

  function showIssuedUrl(url) {
    const absolute = new URL(url, location.origin).href;
    say('تم إصدار الرابط الجديد. انسخه واحفظه في مكان آمن.');
    window.prompt('رابط جدول الزيارات الجديد:', absolute);
  }

  async function copyScheduleLink(scheduleId) {
    const result = await api(`/api/visit-schedules/${encodeURIComponent(scheduleId)}/link`);
    const absolute = new URL(result.url, location.origin).href;
    try {
      await navigator.clipboard.writeText(absolute);
      say('تم نسخ الرابط الحالي دون تغييره.');
    } catch {
      window.prompt('تعذر النسخ تلقائيًا؛ انسخ الرابط الحالي:', absolute);
    }
  }

  function csvCell(value) {
    const text = String(value ?? '');
    return `"${text.replace(/"/g, '""')}"`;
  }

  function downloadUnmatched(rows, scheduleId) {
    const unmatched = rows.filter((row) => row.status === 'unmatched');
    if (!unmatched.length) {
      say('لا توجد يوزرات غير موجودة للتنزيل.');
      return;
    }
    const csv = ['Username,Date,Time,End Time', ...unmatched.map((row) =>
      [row.originalUsername, row.date, row.startTime, row.endTime].map(csvCell).join(',')
    )].join('\r\n');
    const url = URL.createObjectURL(new Blob(['\uFEFF', csv], { type: 'text/csv;charset=utf-8' }));
    const anchor = element('a');
    anchor.href = url;
    anchor.download = `visit-schedule-unmatched-${scheduleId}.csv`;
    anchor.click();
    URL.revokeObjectURL(url);
  }

  function addLabelledInput(parent, labelText, type, value, key) {
    const label = element('label', 'form-field');
    label.append(element('span', '', labelText));
    const input = element('input', 'field-control');
    input.type = type;
    input.value = value || '';
    input.dataset.field = key;
    label.append(input);
    parent.append(label);
    return input;
  }

  function addLabelledTextarea(parent, labelText, value, key) {
    const label = element('label', 'form-field');
    label.append(element('span', '', labelText));
    const input = element('textarea', 'field-control');
    input.rows = 2;
    input.maxLength = key === 'internalNotes' ? 2000 : 1000;
    input.dataset.field = key;
    input.value = value || '';
    label.append(input);
    parent.append(label);
    return input;
  }

  function createVisitEntry(visit, scheduleId, selected = false) {
    const row = element('div', selected ? 'visit-schedule-entry visit-schedule-selected-row' : 'visit-schedule-entry');
    row.dataset.influencerId = visit.influencerId || visit.id;
    if (!selected) row.dataset.visitId = visit.id;
    row.append(element('strong', '', `${visit.name || 'المؤثر'} · @${String(visit.username || '').replace(/^@/, '')} · ${visit.platform || '—'}`));
    addLabelledInput(row, 'التاريخ', 'date', visit.date, 'date');
    addLabelledInput(row, 'وقت البداية', 'time', visit.startTime, 'startTime');
    addLabelledInput(row, 'وقت النهاية (اختياري)', 'time', visit.endTime, 'endTime');
    addLabelledInput(row, 'العميل أو الفرع (اختياري)', 'text', visit.branchName, 'branchName');
    addLabelledTextarea(row, 'ملاحظة داخلية (اختيارية)', visit.internalNotes, 'internalNotes');
    if (selected) {
      row.append(actionButton('إزالة', 'remove-selected', scheduleId));
      return row;
    }
    const scan = element('div', 'visit-scan-summary');
    scan.append(element('strong', '', visit.confirmedAt
      ? `${visit.confirmationSource === 'qr' ? 'تم المسح' : 'تم التأكيد يدويًا'} · ${riyadhDateTimeLabel(visit.confirmedAt)}`
      : 'لم يُمسح'));
    if (visit.confirmationSource === 'qr' && visit.arrivalDeltaMinutes !== null) {
      const difference = visit.arrivalDeltaMinutes;
      scan.append(element('span', '', difference < 0
        ? `وصل مبكرًا ${Math.abs(difference)} د`
        : difference > 0 ? `وصل متأخرًا ${difference} د` : 'وصل على الموعد'));
    }
    if (visit.confirmationScheduleChanged) {
      scan.append(element('span', 'visit-scan-alert', 'عُدّل الموعد بعد تأكيد الزيارة؛ بقي التأكيد كما هو.'));
    }
    if (visit.scanAttemptCount) {
      scan.append(element('span', visit.confirmedAt ? '' : 'visit-scan-alert', `محاولات المسح: ${visit.scanAttemptCount}`));
    }
    if (visit.lastScan?.mapUrl) {
      const map = element('a', 'visit-scan-map', visit.lastScan.geolocationStatus === 'available' ? 'موقع المسح · فتح الخريطة' : 'موقع المسح غير متاح');
      map.href = visit.lastScan.mapUrl;
      map.target = '_blank';
      map.rel = 'noopener noreferrer';
      scan.append(map);
      if (visit.lastScan.geolocationStatus === 'available') {
        scan.append(element('span', '', `دقة ±${Math.round(visit.lastScan.accuracy)} م`));
        if (visit.lastScan.distanceMeters !== null) {
          scan.append(element('span', '', `المسافة عن العميل: ${new Intl.NumberFormat('ar-SA-u-ca-gregory').format(visit.lastScan.distanceMeters)} م`));
        }
      }
    } else if (visit.confirmedAt && visit.lastScan?.geolocationStatus === 'unavailable') {
      scan.append(element('span', 'visit-scan-map', 'الموقع غير متاح'));
    }
    row.append(scan);
    const override = element('label', 'form-field');
    override.append(element('span', '', 'الحالة'));
    const select = element('select', 'field-control');
    select.dataset.field = 'statusOverride';
    for (const [value, label] of [
      ['', `تلقائية (${statusLabels[visit.status] || statusLabels.upcoming})`],
      ['not_done', 'لم تتم الزيارة يدويًا'], ['cancelled', 'ملغاة']
    ]) select.add(new Option(label, value, false, value === visit.statusOverride));
    override.append(select);
    row.append(override);
    addLabelledTextarea(row, 'سبب تغيير الحالة يدويًا', visit.confirmationReason, 'reason');
    const actions = element('div', 'visit-schedule-entry-actions');
    actions.append(actionButton('حفظ', 'save-visit', scheduleId), actionButton('حذف', 'delete-visit', scheduleId, 'button button-danger'));
    if (state.visitQrEnabled) {
      const menuItems = visit.hasQr
        ? [
          { label: 'عرض QR', data: { action: 'view-qr', scheduleId, visitId: visit.id } },
          { label: 'تنزيل QR بصيغة PNG', data: { action: 'download-qr-png', scheduleId, visitId: visit.id } },
          { label: 'تنزيل QR بصيغة SVG', data: { action: 'download-qr-svg', scheduleId, visitId: visit.id } },
          { label: 'نسخ رابط المسح', disabled: !visit.qrEnabled, disabledReason: 'الكود متوقف.', data: { action: 'copy-checkin-link', scheduleId, visitId: visit.id } },
          { label: 'إعادة إصدار الكود', data: { action: 'reissue-checkin', scheduleId, visitId: visit.id } },
          { label: visit.qrEnabled ? 'تعطيل الكود' : 'تفعيل الكود', data: { action: visit.qrEnabled ? 'disable-checkin' : 'enable-checkin', scheduleId, visitId: visit.id } }
        ]
        : [{
          label: 'إصدار كود الزيارة',
          disabled: !state.keyConfigured,
          disabledReason: 'اضبط FIKRATAK_LINK_KEY أولاً.',
          data: { action: 'reissue-checkin', scheduleId, visitId: visit.id }
        }];
      menuItems.push(
        { label: 'سجل محاولات المسح', data: { action: 'visit-scan-history', scheduleId, visitId: visit.id } },
        { label: 'تأكيد يدوي', disabled: Boolean(visit.confirmedAt || visit.status === 'cancelled'), disabledReason: 'الزيارة مؤكدة أو ملغاة.', data: { action: 'show-manual-confirm', scheduleId, visitId: visit.id } }
      );
      const menu = window.FKUI.createActionMenu({
        label: 'المزيد ⋯',
        groups: [{ label: 'إدارة الزيارة', items: menuItems }],
        onSelect: handleAction
      });
      actions.append(menu.trigger);
    }
    row.append(actions);
    return row;
  }

  function renderPreview(host, scheduleId) {
    const preview = state.preview?.scheduleId === scheduleId ? state.preview : null;
    if (!preview) return;
    const wrapper = element('section', 'visit-schedule-preview');
    if (preview.usernameColumn) {
      const sourceInfo = `أُخذت اليوزرات من العمود ${preview.usernameColumn}.`;
      wrapper.append(element('p', '', preview.ignoredColumns?.length
        ? `${sourceInfo} تُجاهلت الأعمدة الإضافية: ${preview.ignoredColumns.join('، ')}.`
        : sourceInfo));
    }
    const counts = Object.entries(preview.counts).map(([key, count]) => `${statusLabels[key] || key}: ${count}`).join(' · ');
    wrapper.append(element('p', '', counts));
    const table = element('table');
    const head = element('thead');
    const headRow = element('tr');
    for (const title of ['الصف', 'اليوزر', 'المؤثر', 'التاريخ والموعد', 'النتيجة']) headRow.append(element('th', '', title));
    head.append(headRow);
    table.append(head);
    const body = element('tbody');
    preview.rows.forEach((row) => {
      const tr = element('tr');
      tr.dataset.status = row.status;
      const values = [
        row.rowNumber,
        row.originalUsername,
        row.name || row.candidateInfluencers.map((item) => item.name).filter(Boolean).join('، ') || '—',
        row.date ? `${row.date} ${row.startTime}${row.endTime ? `–${row.endTime}` : ''}` : 'غير مجدول',
        row.reason || statusLabels[row.status] || row.status
      ];
      values.forEach((value) => tr.append(element('td', '', value)));
      body.append(tr);
    });
    table.append(body);
    wrapper.append(table);
    const buttons = element('div', 'visit-schedule-actions');
    buttons.append(actionButton('تنزيل غير الموجود', 'download-unmatched', scheduleId));
    if (preview.counts.matched > 0) buttons.append(actionButton('تأكيد إضافة المطابق فقط', 'confirm-import', scheduleId, 'button button-primary'));
    wrapper.append(buttons);
    host.append(wrapper);
  }

  function renderEditor(schedule) {
    const editor = element('section', 'visit-schedule-editor');
    const editFields = element('div', 'visit-schedule-edit-fields');
    const title = addLabelledInput(editFields, 'عنوان الجدول', 'text', schedule.title, 'title');
    title.maxLength = 150;
    const noteLabel = element('label', 'form-field');
    noteLabel.append(element('span', '', 'ملاحظة داخلية للجدول'));
    const note = element('textarea', 'field-control');
    note.rows = 2;
    note.maxLength = 2000;
    note.dataset.field = 'clientNote';
    note.value = schedule.clientNote || '';
    noteLabel.append(note);
    editFields.append(noteLabel);
    if (state.visitQrEnabled) {
      const latitude = addLabelledInput(editFields, 'خط عرض موقع العميل (اختياري)', 'number', schedule.clientLatitude, 'clientLatitude');
      latitude.step = 'any';
      latitude.min = '-90';
      latitude.max = '90';
      const longitude = addLabelledInput(editFields, 'خط طول موقع العميل (اختياري)', 'number', schedule.clientLongitude, 'clientLongitude');
      longitude.step = 'any';
      longitude.min = '-180';
      longitude.max = '180';
    }
    editFields.append(actionButton('حفظ بيانات الجدول', 'save-schedule', schedule.id, 'button button-primary'));
    editor.append(editFields);

    const searchRow = element('div', 'visit-schedule-search-row');
    const search = element('input', 'field-control');
    search.type = 'search';
    search.placeholder = 'ابحث عن مؤثر أو يوزر';
    search.setAttribute('aria-label', 'ابحث عن مؤثر أو يوزر');
    search.dataset.scheduleSearch = schedule.id;
    const choose = actionButton('بحث', 'search-influencers', schedule.id);
    searchRow.append(search, choose);
    editor.append(searchRow);
    const candidates = element('div', 'visit-schedule-candidates');
    candidates.dataset.candidatesFor = schedule.id;
    editor.append(candidates);
    const selected = element('div', 'visit-schedule-selected');
    selected.dataset.selectedFor = schedule.id;
    const selection = state.selections.get(schedule.id) || [];
    selection.forEach((entry) => selected.append(createVisitEntry(entry, schedule.id, true)));
    if (selection.length) selected.append(actionButton('إضافة المؤثرين المحددين', 'save-selected-visits', schedule.id, 'button button-primary'));
    editor.append(selected);

    const importRow = element('div', 'visit-schedule-import-row');
    const importButton = actionButton('معاينة شيت Excel أو CSV', 'choose-visit-sheet', schedule.id);
    const file = element('input');
    file.type = 'file';
    file.accept = '.xlsx,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv';
    file.hidden = true;
    file.dataset.visitFile = schedule.id;
    importRow.append(importButton, file, element('span', 'visit-schedule-template-help', 'الأعمدة: Username، Date، Time، End Time؛ التاريخ والموعد اختياريان معًا.'));
    editor.append(importRow);
    const previewHost = element('div');
    renderPreview(previewHost, schedule.id);
    editor.append(previewHost);

    const visits = element('div', 'visit-schedule-visits');
    schedule.visits.forEach((visit) => visits.append(createVisitEntry(visit, schedule.id)));
    if (!schedule.visits.length) visits.append(element('p', 'muted', 'لم تُضف زيارات بعد.'));
    editor.append(visits);
    return editor;
  }

  function visitQrPath(scheduleId, visitId, format, download = false) {
    const suffix = format === 'link' ? 'checkin-link' : `qr.${format}`;
    return `/api/visit-schedules/${encodeURIComponent(scheduleId)}/visits/${encodeURIComponent(visitId)}/${suffix}${download ? '?download=1' : ''}`;
  }

  function downloadFile(path) {
    const anchor = element('a');
    anchor.href = path;
    anchor.download = '';
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
  }

  async function copyCheckinLink(scheduleId, visitId) {
    const result = await api(visitQrPath(scheduleId, visitId, 'link'));
    const absolute = new URL(result.checkinPath, location.origin).href;
    try {
      await navigator.clipboard.writeText(absolute);
      say('تم نسخ رابط المسح الحالي.');
    } catch {
      window.prompt('انسخ رابط المسح:', absolute);
    }
  }

  function showManualConfirmForm(button) {
    const row = button.closest('.visit-schedule-entry');
    if (!row) return;
    row.querySelector('.visit-manual-confirm')?.remove();
    const form = element('form', 'visit-manual-confirm');
    const reason = element('label', 'form-field');
    reason.append(element('span', '', 'سبب التأكيد اليدوي (إلزامي)'));
    const reasonInput = element('textarea', 'field-control');
    reasonInput.required = true;
    reasonInput.maxLength = 1000;
    reasonInput.dataset.manualReason = '';
    reason.append(reasonInput);
    const time = element('label', 'form-field');
    time.append(element('span', '', 'وقت التأكيد بتوقيت الرياض'));
    const timeInput = element('input', 'field-control');
    timeInput.type = 'datetime-local';
    timeInput.required = true;
    timeInput.value = riyadhInputDateTime();
    timeInput.dataset.confirmedAt = '';
    time.append(timeInput);
    const actions = element('div', 'visit-schedule-entry-actions');
    const submit = actionButton('تأكيد الزيارة', 'submit-manual-confirm', button.dataset.scheduleId, 'button button-primary');
    submit.dataset.visitId = button.dataset.visitId;
    const cancel = actionButton('إلغاء', 'cancel-manual-confirm', button.dataset.scheduleId);
    actions.append(submit, cancel);
    form.append(reason, time, actions);
    row.append(form);
    reasonInput.focus();
  }

  async function showVisitHistory(scheduleId, visitId) {
    const result = await api(`/api/visit-schedules/${encodeURIComponent(scheduleId)}/visits/${encodeURIComponent(visitId)}/attempts`);
    const dialog = element('dialog', 'visit-scan-log-dialog');
    const title = element('h2', '', 'سجل المسح وتغييرات الزيارة');
    title.id = `visit-scan-log-title-${visitId}`;
    dialog.setAttribute('aria-labelledby', title.id);
    const close = element('button', 'button button-secondary', 'إغلاق');
    close.type = 'button';
    close.addEventListener('click', () => dialog.close());
    dialog.append(title, close);

    const attemptsTitle = element('h3', '', 'محاولات المسح');
    dialog.append(attemptsTitle);
    if (!result.attempts.length) dialog.append(element('p', 'muted', 'لا توجد محاولات مسجلة.'));
    result.attempts.forEach((attempt) => {
      const item = element('article', 'visit-history-item');
      const outcome = attempt.outcome === 'accepted' ? 'مقبولة'
        : attempt.outcome === 'already_confirmed' ? 'مكررة بعد التأكيد' : 'مرفوضة';
      item.append(element('strong', '', `${outcome} · ${riyadhDateTimeLabel(attempt.attemptedAt)}`));
      item.append(element('p', '', `السبب: ${attempt.reason || '—'} · الجهاز: ${attempt.deviceType} · الموقع: ${attempt.geolocationStatus === 'available' ? `متاح (دقة ±${Math.round(attempt.accuracy)} م)` : 'غير متاح'}`));
      if (attempt.latitude !== null && attempt.longitude !== null) {
        item.append(element('p', '', `الإحداثيات: ${attempt.latitude}, ${attempt.longitude}`));
        const map = element('a', '', 'فتح موقع المسح في الخرائط');
        map.href = attempt.mapUrl;
        map.target = '_blank';
        map.rel = 'noopener noreferrer';
        item.append(map);
      }
      dialog.append(item);
    });

    const changesTitle = element('h3', '', 'تغييرات الموعد والحالة');
    dialog.append(changesTitle);
    if (!result.changes.length) dialog.append(element('p', 'muted', 'لا توجد تغييرات مسجلة.'));
    result.changes.forEach((change) => {
      const labels = {
        appointment_updated: 'تعديل الموعد', status_updated: 'تغيير الحالة',
        manual_confirm: 'تأكيد يدوي', qr_confirm: 'تأكيد QR',
        qr_reissued: 'إعادة إصدار الكود', qr_disabled: 'تعطيل الكود'
      };
      const item = element('article', 'visit-history-item');
      item.append(element('strong', '', `${labels[change.eventType] || change.eventType} · ${riyadhDateTimeLabel(change.eventAt)}`));
      if (change.oldDate || change.newDate) {
        item.append(element('p', '', `من: ${appointmentLabel(change.oldDate, change.oldStartTime, change.oldEndTime)} · إلى: ${appointmentLabel(change.newDate, change.newStartTime, change.newEndTime)}`));
      }
      if (change.oldStatus || change.newStatus) {
        item.append(element('p', '', `الحالة: ${statusLabels[change.oldStatus] || change.oldStatus || '—'} ← ${statusLabels[change.newStatus] || change.newStatus || '—'}`));
      }
      item.append(element('p', '', `بواسطة: ${change.actorUsername}${change.reason ? ` · السبب: ${change.reason}` : ''}`));
      dialog.append(item);
    });

    document.body.append(dialog);
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    dialog.showModal();
  }

  function renderSchedules() {
    list.replaceChildren();
    if (!state.schedules.length) {
      list.append(element('p', 'muted', 'لا توجد جداول زيارات بعد.'));
      return;
    }
    for (const schedule of state.schedules) {
      const card = element('article', 'visit-schedule-item');
      const header = element('div', 'visit-schedule-card-head');
      const info = element('div');
      info.append(element('h3', 'visit-schedule-card-title', schedule.title));
      const meta = element('div', 'visit-schedule-meta');
      for (const value of [
        schedule.status === 'published' ? 'منشور' : 'مسودة',
        schedule.active ? 'الرابط مفعّل' : 'الرابط متوقف',
        schedule.clientName || 'بدون اسم عميل',
        schedule.campaignName || 'بدون حملة',
        `${schedule.visits.length} زيارة`
      ]) meta.append(element('span', 'visit-schedule-chip', value));
      info.append(meta);
      header.append(info);
      card.append(header);
      const actions = element('div', 'visit-schedule-actions');
      const manage = actionButton(state.expandedId === schedule.id ? 'إخفاء الزيارات' : 'إدارة الزيارات', 'toggle-editor', schedule.id, 'button button-primary');
      const copy = actionButton('نسخ الرابط', 'copy-link', schedule.id);
      copy.classList.add('visit-schedule-copy');
      copy.disabled = schedule.status !== 'published' || !schedule.hasLink;
      copy.title = copy.disabled ? 'انشر الجدول أولاً لإصدار رابط.' : 'نسخ الرابط الحالي دون تغييره.';
      actions.append(manage, copy);
      const menu = window.FKUI.createActionMenu({
        label: 'المزيد ⋯',
        groups: [
          { label: 'نسخ', items: [
            { label: 'نسخ الرابط', disabled: !schedule.hasLink, disabledReason: 'انشر الجدول لإصدار رابط، أو أعد إصداره بعد ضبط المفتاح.', data: { action: 'copy-link', scheduleId: schedule.id } }
          ] },
          ...(state.visitQrEnabled ? [{ label: 'أكواد الزيارات', items: [
            { label: 'تنزيل كل أكواد QR (ZIP)', disabled: !state.keyConfigured, disabledReason: 'اضبط FIKRATAK_LINK_KEY أولاً.', data: { action: 'download-qr-bundle', scheduleId: schedule.id } }
          ] }] : []),
          { label: 'إدارة', items: [
            { label: 'تعديل الاسم', data: { action: 'rename-schedule', scheduleId: schedule.id } },
            { label: schedule.status === 'published' ? 'تحويل إلى مسودة' : 'نشر الجدول', data: { action: 'toggle-publish', scheduleId: schedule.id } },
            { label: 'إعادة إصدار الرابط', data: { action: 'reissue-link', scheduleId: schedule.id } }
          ] },
          { label: 'خطر', items: [
            { label: schedule.active ? 'إيقاف الرابط' : 'تفعيل الرابط', data: { action: 'toggle-active', scheduleId: schedule.id } },
            { label: 'حذف الجدول', danger: true, data: { action: 'delete-schedule', scheduleId: schedule.id } }
          ] }
        ],
        onSelect: handleAction
      });
      actions.append(menu.trigger);
      card.append(actions);
      if (state.expandedId === schedule.id) card.append(renderEditor(schedule));
      list.append(card);
    }
  }

  async function loadSchedules() {
    if (section.hidden) return;
    try {
      const result = await api('/api/visit-schedules');
      state.schedules = result.schedules;
      state.keyConfigured = result.keyConfigured;
      state.visitQrEnabled = result.visitQrEnabled;
      keyWarning.hidden = result.keyConfigured;
      fillSelect(form.elements.campaignId, result.campaigns, 'بدون حملة');
      renderSchedules();
    } catch (error) {
      keyWarning.hidden = true;
      say(error.message, true);
    }
  }

  function fillSelect(select, options, emptyLabel) {
    const selected = select.value;
    select.replaceChildren(new Option(emptyLabel, ''));
    options.forEach((option) => select.add(new Option(option.name, option.id)));
    if ([...select.options].some((option) => option.value === selected)) select.value = selected;
  }

  async function handleAction(button) {
    const scheduleId = button.dataset.scheduleId;
    const schedule = state.schedules.find((item) => item.id === scheduleId);
    if (!schedule) return;
    const action = button.dataset.action;
    try {
      if (action === 'toggle-editor') {
        state.expandedId = state.expandedId === scheduleId ? '' : scheduleId;
        state.preview = null;
        renderSchedules();
      } else if (action === 'copy-link') {
        await copyScheduleLink(scheduleId);
      } else if (action === 'download-qr-bundle') {
        downloadFile(`/api/visit-schedules/${encodeURIComponent(scheduleId)}/qr-bundle.zip`);
      } else if (action === 'view-qr') {
        window.open(visitQrPath(scheduleId, button.dataset.visitId, 'svg'), '_blank', 'noopener,noreferrer');
      } else if (action === 'download-qr-png') {
        downloadFile(visitQrPath(scheduleId, button.dataset.visitId, 'png', true));
      } else if (action === 'download-qr-svg') {
        downloadFile(visitQrPath(scheduleId, button.dataset.visitId, 'svg', true));
      } else if (action === 'copy-checkin-link') {
        await copyCheckinLink(scheduleId, button.dataset.visitId);
      } else if (action === 'reissue-checkin') {
        if (!confirm('سيُصدر هذا الإجراء كودًا جديدًا ويبطل القديم بعد نجاح الحفظ. هل تريد المتابعة؟')) return;
        const result = await api(`/api/visit-schedules/${encodeURIComponent(scheduleId)}/visits/${encodeURIComponent(button.dataset.visitId)}/qr/reissue`, {
          method: 'POST', body: {}
        });
        await loadSchedules();
        window.prompt('رابط المسح الجديد:', new URL(result.checkinPath, location.origin).href);
        say('تم إصدار كود QR جديد.');
      } else if (action === 'disable-checkin') {
        if (!confirm('سيُوقف هذا الكود ولن يقبل أي مسح لاحق. هل تريد المتابعة؟')) return;
        await api(`/api/visit-schedules/${encodeURIComponent(scheduleId)}/visits/${encodeURIComponent(button.dataset.visitId)}/qr/disable`, {
          method: 'POST', body: {}
        });
        await loadSchedules();
        say('تم تعطيل كود الزيارة.');
      } else if (action === 'enable-checkin') {
        await api(`/api/visit-schedules/${encodeURIComponent(scheduleId)}/visits/${encodeURIComponent(button.dataset.visitId)}/qr/enable`, {
          method: 'POST', body: {}
        });
        await loadSchedules();
        say('تم تفعيل كود الزيارة.');
      } else if (action === 'visit-scan-history') {
        await showVisitHistory(scheduleId, button.dataset.visitId);
      } else if (action === 'show-manual-confirm') {
        showManualConfirmForm(button);
      } else if (action === 'cancel-manual-confirm') {
        button.closest('.visit-manual-confirm')?.remove();
      } else if (action === 'submit-manual-confirm') {
        const form = button.closest('.visit-manual-confirm');
        if (!form?.reportValidity()) return;
        await api(`/api/visit-schedules/${encodeURIComponent(scheduleId)}/visits/${encodeURIComponent(button.dataset.visitId)}/confirm`, {
          method: 'POST',
          body: {
            reason: form.querySelector('[data-manual-reason]').value,
            confirmedAt: form.querySelector('[data-confirmed-at]').value
          }
        });
        await loadSchedules();
        say('تم تأكيد الزيارة يدويًا.');
      } else if (action === 'rename-schedule') {
        const title = window.prompt('عنوان جدول الزيارات:', schedule.title);
        if (title === null) return;
        await api(`/api/visit-schedules/${scheduleId}`, { method: 'PATCH', body: { title } });
        await loadSchedules();
        say('تم تعديل اسم الجدول.');
      } else if (action === 'toggle-publish') {
        if (schedule.status === 'published') {
          if (!confirm('تحويل الجدول إلى مسودة سيوقف الرابط الحالي. هل تريد المتابعة؟')) return;
          await api(`/api/visit-schedules/${scheduleId}/draft`, { method: 'POST' });
          await loadSchedules();
          say('تم تحويل الجدول إلى مسودة وإيقاف الرابط السابق.');
        } else {
          const result = await api(`/api/visit-schedules/${scheduleId}/publish`, { method: 'POST' });
          await loadSchedules();
          showIssuedUrl(result.url);
        }
      } else if (action === 'reissue-link') {
        if (!confirm('سيُصدر رابط جديد ويُبطل الرابط الحالي بعد نجاح الإصدار. هل تريد المتابعة؟')) return;
        const result = await api(`/api/visit-schedules/${scheduleId}/reissue`, { method: 'POST' });
        await loadSchedules();
        showIssuedUrl(result.url);
      } else if (action === 'toggle-active') {
        await api(`/api/visit-schedules/${scheduleId}`, { method: 'PATCH', body: { active: !schedule.active } });
        await loadSchedules();
        say(schedule.active ? 'تم إيقاف الرابط. يمكنك تفعيله لاحقًا.' : 'تم تفعيل الرابط.');
      } else if (action === 'delete-schedule') {
        if (!confirm('هل أنت متأكد؟ سيتم حذف جدول الزيارات وزياراته.')) return;
        await api(`/api/visit-schedules/${scheduleId}`, { method: 'DELETE' });
        state.expandedId = '';
        await loadSchedules();
        say('تم حذف جدول الزيارات.');
      } else if (action === 'search-influencers') {
        await searchInfluencers(scheduleId);
      } else if (action === 'select-influencer') {
        const selected = state.selections.get(scheduleId) || [];
        if (!selected.some((item) => item.id === button.dataset.influencerId)) {
          const query = document.querySelector(`[data-schedule-search="${scheduleId}"]`)?.value || '';
          selected.push({ id: button.dataset.influencerId, name: button.dataset.name,
            username: button.dataset.username, platform: button.dataset.platform });
          state.selections.set(scheduleId, selected);
          renderSchedules();
          const search = document.querySelector(`[data-schedule-search="${scheduleId}"]`);
          if (search) search.value = query;
          await searchInfluencers(scheduleId);
        }
      } else if (action === 'remove-selected') {
        const current = state.selections.get(scheduleId) || [];
        state.selections.set(scheduleId, current.filter((item) => item.id !== button.closest('[data-influencer-id]')?.dataset.influencerId));
        renderSchedules();
      } else if (action === 'save-selected-visits') {
        await saveSelectedVisits(scheduleId);
      } else if (action === 'choose-visit-sheet') {
        document.querySelector(`[data-visit-file="${scheduleId}"]`)?.click();
      } else if (action === 'download-unmatched') {
        if (state.preview?.scheduleId === scheduleId) downloadUnmatched(state.preview.rows, scheduleId);
      } else if (action === 'confirm-import') {
        const result = await api('/api/visit-schedules/import-confirm', { method: 'POST', body: { previewId: state.preview?.previewId } });
        state.preview = null;
        await loadSchedules();
        say(`أُضيفت ${result.added} زيارة، وتُركت ${result.alreadyScheduled} مكررة.`);
      } else if (action === 'save-schedule') {
        const editor = button.closest('.visit-schedule-editor');
        await api(`/api/visit-schedules/${scheduleId}`, {
          method: 'PATCH',
          body: {
            title: editor.querySelector('[data-field="title"]').value,
            clientNote: editor.querySelector('[data-field="clientNote"]').value,
            ...(state.visitQrEnabled ? {
              clientLatitude: editor.querySelector('[data-field="clientLatitude"]').value,
              clientLongitude: editor.querySelector('[data-field="clientLongitude"]').value
            } : {})
          }
        });
        await loadSchedules();
        say('تم حفظ بيانات الجدول.');
      } else if (action === 'save-visit') {
        await saveVisit(button);
      } else if (action === 'delete-visit') {
        if (!confirm('هل أنت متأكد من حذف هذه الزيارة؟')) return;
        const visitId = button.closest('[data-influencer-id]').dataset.influencerId;
        await api(`/api/visit-schedules/${scheduleId}/visits/${visitId}`, { method: 'DELETE' });
        await loadSchedules();
        say('تم حذف الزيارة.');
      }
    } catch (error) {
      say(error.message, true);
    }
  }

  async function searchInfluencers(scheduleId) {
    const search = document.querySelector(`[data-schedule-search="${scheduleId}"]`);
    const result = await api(`/api/visit-schedules/${scheduleId}/influencer-search?q=${encodeURIComponent(search?.value || '')}`);
    const host = document.querySelector(`[data-candidates-for="${scheduleId}"]`);
    host.replaceChildren();
    const schedule = state.schedules.find((item) => item.id === scheduleId);
    const existing = new Set(schedule?.visits.map((visit) => visit.id) || []);
    const selected = state.selections.get(scheduleId) || [];
    const selectedIds = new Set(selected.map((item) => item.id));
    for (const candidate of result.candidates) {
      if (existing.has(candidate.id) || selectedIds.has(candidate.id)) continue;
      const row = element('div', 'visit-schedule-candidate');
      row.append(element('strong', '', `${candidate.name || 'المؤثر'} · @${candidate.username || '—'} · ${candidate.platform || '—'}`));
      const add = actionButton('اختيار', 'select-influencer', scheduleId);
      add.dataset.influencerId = candidate.id;
      add.dataset.name = candidate.name;
      add.dataset.username = candidate.username;
      add.dataset.platform = candidate.platform;
      row.append(add);
      host.append(row);
    }
    if (!host.children.length) host.append(element('p', 'muted', 'لا توجد نتائج جديدة.'));
  }

  async function saveSelectedVisits(scheduleId) {
    const host = document.querySelector(`[data-selected-for="${scheduleId}"]`);
    const visits = [...host.querySelectorAll('.visit-schedule-selected-row')].map((row) => ({
      influencerId: row.dataset.influencerId,
      date: row.querySelector('[data-field="date"]').value,
      startTime: row.querySelector('[data-field="startTime"]').value,
      endTime: row.querySelector('[data-field="endTime"]').value,
      branchName: row.querySelector('[data-field="branchName"]').value,
      internalNotes: row.querySelector('[data-field="internalNotes"]').value
    }));
    const result = await api(`/api/visit-schedules/${scheduleId}/visits`, { method: 'POST', body: { visits } });
    state.selections.delete(scheduleId);
    await loadSchedules();
    say(`أُضيفت ${result.added} زيارة، وتُركت ${result.alreadyScheduled} مكررة.`);
  }

  async function saveVisit(button) {
    const row = button.closest('.visit-schedule-entry');
    const scheduleId = button.dataset.scheduleId;
    await api(`/api/visit-schedules/${scheduleId}/visits/${row.dataset.influencerId}`, {
      method: 'PATCH',
      body: {
        date: row.querySelector('[data-field="date"]').value,
        startTime: row.querySelector('[data-field="startTime"]').value,
        endTime: row.querySelector('[data-field="endTime"]').value,
        branchName: row.querySelector('[data-field="branchName"]').value,
        internalNotes: row.querySelector('[data-field="internalNotes"]').value,
        statusOverride: row.querySelector('[data-field="statusOverride"]').value,
        reason: row.querySelector('[data-field="reason"]').value
      }
    });
    await loadSchedules();
    say('تم تحديث الزيارة وحالتها.');
  }

  function fileToBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('تعذر قراءة الملف.'));
      reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
      reader.readAsDataURL(file);
    });
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const data = new FormData(form);
    try {
      const result = await api('/api/visit-schedules', {
        method: 'POST',
        body: Object.fromEntries(data.entries())
      });
      form.reset();
      state.expandedId = result.schedule.id;
      await loadSchedules();
      say('تم إنشاء المسودة. أضف الزيارات ثم انشرها عند جاهزيتها.');
    } catch (error) { say(error.message, true); }
  });

  list.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-action]');
    if (button) {
      await handleAction(button);
      return;
    }
  });

  list.addEventListener('input', (event) => {
    const search = event.target.closest('[data-schedule-search]');
    if (!search) return;
    clearTimeout(state.searchTimer);
    state.searchTimer = setTimeout(() => {
      const button = search.closest('.visit-schedule-editor')?.querySelector('[data-action="search-influencers"]');
      if (button) void handleAction(button);
    }, 250);
  });

  list.addEventListener('change', async (event) => {
    const input = event.target.closest('[data-visit-file]');
    if (!input || !input.files?.[0]) return;
    const file = input.files[0];
    try {
      const fileBase64 = await fileToBase64(file);
      const result = await api(`/api/visit-schedules/${input.dataset.visitFile}/import-preview`, {
        method: 'POST', body: { fileName: file.name, fileBase64 }
      });
      state.preview = { ...result, scheduleId: input.dataset.visitFile };
      renderSchedules();
      say('تمت المعاينة. لن يُضاف أي مؤثر قبل تأكيدك.');
    } catch (error) { say(error.message, true); }
    input.value = '';
  });

  const observer = new MutationObserver(() => {
    if (!section.hidden) void loadSchedules();
  });
  observer.observe(section, { attributes: true, attributeFilter: ['hidden'] });
  if (!section.hidden) void loadSchedules();
})();
