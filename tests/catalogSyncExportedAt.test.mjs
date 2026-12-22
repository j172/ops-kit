import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exportedAtFromNames, importCmd } from '../scripts/lib/catalogSyncOps.mjs';

const sales = 'mass_update_sales_info_877698_20261222105440.xlsx';
const basic = 'mass_update_basic_info_877698_20261222110002.xlsx';
const media = 'mass_update_media_info_877698_20261201000000.xlsx';

test('the oldest of the sales and basic files, as Taiwan time; the media file is ignored', () => {
  assert.equal(exportedAtFromNames([basic, media, sales, 'notes.txt']), '2026-12-22T10:54:40+08:00');
});

test('no readable time means none is passed', () => {
  assert.equal(exportedAtFromNames([media]), null);
  assert.equal(exportedAtFromNames([sales, 'mass_update_basic_info_copy.xlsx']), null);
  assert.equal(exportedAtFromNames(['mass_update_sales_info_1_20261322105440.xlsx']), null);
});

test('the import command carries the time only when there is one, and refuses anything else', () => {
  const at = '2026-12-22T10:54:40+08:00';
  assert.ok(importCmd('/srv/mall', 'run1', ['1.2'], '/n', at).endsWith(' --only 1.2 --exported-at ' + at));
  assert.ok(importCmd('/srv/mall', 'run1', ['1.2'], '/n').endsWith(' --only 1.2'));
  assert.throws(() => importCmd('/srv/mall', 'run1', ['1.2'], '/n', at + '; rm -rf /'), /unsafe export time/);
});
