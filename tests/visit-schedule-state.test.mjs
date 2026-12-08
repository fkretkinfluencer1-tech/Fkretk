import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isVisitDateTodayInRiyadh, publicVisitState, riyadhCalendarDate
} from '../data-access/visit-schedule-state.mjs';

test('public visits become not done 24 hours after their Riyadh start when no end is set', () => {
  const withoutEnd = {
    visit_date: '2026-03-01',
    start_time: '10:00',
    end_time: null,
    status_override: null
  };
  const start = Date.parse('2026-03-01T10:00:00+03:00');
  assert.equal(publicVisitState(withoutEnd, start + 24 * 60 * 60 * 1000 - 1), 'upcoming');
  assert.equal(publicVisitState(withoutEnd, start + 24 * 60 * 60 * 1000), 'not_done');
  assert.equal(publicVisitState(withoutEnd, start + 48 * 60 * 60 * 1000), 'not_done');
});

test('public visits become not done 24 hours after their explicit Riyadh end time', () => {
  const withoutEnd = {
    visit_date: '2026-03-01',
    start_time: '10:00',
    end_time: null,
    status_override: null
  };
  const withEnd = { ...withoutEnd, start_time: '10:00', end_time: '11:15' };
  const end = Date.parse('2026-03-01T11:15:00+03:00') + 24 * 60 * 60 * 1000;
  assert.equal(publicVisitState(withEnd, end - 1), 'upcoming');
  assert.equal(publicVisitState(withEnd, end), 'not_done');
});

test('manual visit statuses override automatic state and cancellation never changes automatically', () => {
  const row = {
    visit_date: '2026-03-01',
    start_time: '10:00',
    end_time: null,
    status_override: 'completed'
  };
  const afterAutomaticThreshold = Date.parse('2026-03-02T10:00:00+03:00');
  assert.equal(publicVisitState(row, afterAutomaticThreshold), 'completed');
  assert.equal(publicVisitState({ ...row, status_override: 'not_done' }, afterAutomaticThreshold), 'not_done');
  assert.equal(publicVisitState({ ...row, status_override: 'cancelled' }, afterAutomaticThreshold), 'cancelled');
});

test('a visit confirmation wins over the automatic deadline while a manual cancellation wins over confirmation', () => {
  const row = {
    visit_date: '2026-03-01',
    start_time: '10:00',
    end_time: null,
    status_override: null,
    confirmed_at: '2026-03-01T10:15:00.000Z'
  };
  const afterAutomaticThreshold = Date.parse('2026-03-02T10:00:00+03:00');
  assert.equal(publicVisitState(row, afterAutomaticThreshold), 'completed');
  assert.equal(publicVisitState({ ...row, status_override: 'cancelled' }, afterAutomaticThreshold), 'cancelled');
});

test('24-hour Riyadh threshold crosses midnight at the exact boundary', () => {
  const row = {
    visit_date: '2026-03-01',
    start_time: '23:30',
    end_time: null,
    status_override: null
  };
  assert.equal(publicVisitState(row, Date.parse('2026-03-02T20:29:59Z')), 'upcoming');
  assert.equal(publicVisitState(row, Date.parse('2026-03-02T20:30:00Z')), 'not_done');
});

test('visit-day validation uses Riyadh midnight, not the server local date', () => {
  const date = '2026-03-02';
  assert.equal(riyadhCalendarDate(Date.parse('2026-03-01T21:00:00Z')), date);
  assert.equal(isVisitDateTodayInRiyadh(date, Date.parse('2026-03-02T20:59:59Z')), true);
  assert.equal(isVisitDateTodayInRiyadh(date, Date.parse('2026-03-02T21:00:00Z')), false);
});
