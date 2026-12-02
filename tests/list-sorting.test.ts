import assert from 'node:assert/strict';
import test from 'node:test';
import { getDateRangeForLastDays, sortListItems } from '../src/lib/list-sorting';

test('last-30-day range includes today and the preceding 29 calendar days using local dates', () => {
  assert.deepEqual(getDateRangeForLastDays(30, new Date(2026, 10, 28, 23, 59)), {
    startDate: '2026-10-30',
    endDate: '2026-11-28',
  });
  assert.deepEqual(getDateRangeForLastDays(1, new Date(2024, 1, 29, 12)), {
    startDate: '2024-02-29',
    endDate: '2024-02-29',
  });
});

test('list sorting handles numeric strings, Chinese labels, and remains stable for equal values', () => {
  const rows = [
    { id: 'b', value: '10' },
    { id: 'a', value: '2' },
    { id: 'c', value: '2' },
  ];
  assert.deepEqual(sortListItems(rows, (row) => row.value, 'asc').map((row) => row.id), ['a', 'c', 'b']);
  assert.deepEqual(sortListItems(rows, (row) => row.value, 'desc').map((row) => row.id), ['b', 'a', 'c']);
});

test('empty sort values stay at the end in either direction', () => {
  const rows = [{ value: 3 }, { value: null }, { value: 1 }];
  assert.deepEqual(sortListItems(rows, (row) => row.value, 'asc').map((row) => row.value), [1, 3, null]);
  assert.deepEqual(sortListItems(rows, (row) => row.value, 'desc').map((row) => row.value), [3, 1, null]);
});
