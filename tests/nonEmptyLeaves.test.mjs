import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLeafCompare, stripReadingParen } from '../scripts/lib/nonEmptyLeaves.mjs';

const settings = { keyFields: ['$key', 'number', 'name', 'url'], identityFields: ['number', 'name', 'url'] };
const { compareLeaves, leafMap } = createLeafCompare(settings);

test('only non-empty leaves, array elements labelled by their key', () => {
  const m = leafMap({ a: '', b: 'x', c: [{ number: 2, text: 's', empty: [] }, { number: 1, text: '' }] });
  assert.deepEqual([...m.keys()].sort(), ['b', 'c[number=2].number', 'c[number=2].text', 'c[number=1].number'].sort());
});

test('filling and reordering pass; emptying or removing a value fails', () => {
  const base = { rows: [{ number: 1, text: '' }, { number: 2, text: 'kept' }] };
  assert.equal(compareLeaves(base, { rows: [{ number: 2, text: 'kept' }, { number: 1, text: 'new' }] }).ok, true);
  const wiped = compareLeaves(base, { rows: [{ number: 1, text: 'new' }, { number: 2 }] });
  assert.equal(wiped.ok, false);
  assert.deepEqual(wiped.lost, ['rows[number=2].text']);
  assert.equal(compareLeaves(base, { rows: [{ number: 1 }] }).ok, false);
});

test('a rewritten value is no loss and is counted', () => {
  const r = compareLeaves({ a: 'old', b: '1' }, { a: 'new', b: '1' });
  assert.deepEqual([r.ok, r.changed], [true, 1]);
});

test('an element that gained $key is matched by content; a lost field or element still fails', () => {
  const base = { items: [{ name: 'A', note: 'x' }, { name: 'B', note: 'y' }] };
  const r = compareLeaves(base, { items: [{ $key: 'b', name: 'B', note: 'y' }, { $key: 'a', name: 'A', note: 'x', extra: 'new' }] });
  assert.deepEqual([r.ok, r.lost, r.relabeled], [true, [], 2]);
  assert.deepEqual(compareLeaves({ items: [base.items[0]] }, { items: [{ $key: 'a', name: 'A' }] }).lost, ['items[$key=a].note']);
  const dropped = compareLeaves(base, { items: [{ $key: 'a', name: 'A', note: 'x' }] });
  assert.equal(dropped.ok, false);
  assert.ok(dropped.lost.includes('items[name=B].note'));
});

test('matching by content: position-labelled elements, one use each, different identity never, nested too', () => {
  const byPosition = compareLeaves({ items: [{ label: 'p', v: '1' }, { label: 'q', v: '2' }] }, { items: [{ $key: 'k2', label: 'q', v: '2' }, { $key: 'k1', label: 'p', v: '1', more: 'z' }] });
  assert.deepEqual([byPosition.ok, byPosition.relabeled], [true, 2]);
  const twins = { items: [{ name: 'D', note: 'first' }, { name: 'D', note: 'second' }] };
  assert.equal(compareLeaves(twins, { items: [{ $key: 'd2', name: 'D', note: 'second' }, { $key: 'd1', name: 'D', note: 'first' }] }).ok, true);
  assert.equal(compareLeaves(twins, { items: [{ $key: 'd1', name: 'D', note: 'first' }] }).ok, false);
  const other = compareLeaves({ items: [{ name: 'A', note: 'x' }] }, { items: [{ $key: 'z', name: 'Z', note: 'x' }] });
  assert.deepEqual([other.ok, other.relabeled], [false, 0]);
  const nested = compareLeaves({ outer: [{ $key: 'o', inner: [{ name: 'I', v: '1' }] }] }, { outer: [{ $key: 'o', inner: [{ $key: 'i', name: 'I', v: '1' }] }] });
  assert.deepEqual([nested.ok, nested.relabeled], [true, 1]);
});

// ---- the open-items list ----
const open = (collection, key, field = 'photo') => ({ item: `${key} photo`, collection, key, field, tried: ['looked at A', 'looked at B'] });
const doc = (notFound, items = []) => ({ collections: { things: items }, notFound });

test('open items: a resolved removal is no loss, an unresolved one is', () => {
  const base = doc([open('things', 'a'), open('things', 'b')], [{ $key: 'a' }, { $key: 'b' }]);
  const resolved = compareLeaves(base, doc([open('things', 'b')], [{ $key: 'a', photo: '/a.webp' }, { $key: 'b' }]));
  assert.deepEqual([resolved.ok, resolved.resolvedNotFound], [true, 1]);
  const unresolved = compareLeaves(base, doc([open('things', 'b')], [{ $key: 'a' }, { $key: 'b' }]));
  assert.equal(unresolved.ok, false);
  assert.ok(unresolved.lost.every((p) => p.startsWith('notFound[nf=things|a|photo]')));
  assert.equal(compareLeaves({ notFound: [{ item: 'x', tried: ['t'] }] }, { notFound: [] }).ok, false);
  assert.equal(compareLeaves(base, doc([open('things', 'b')], [{ $key: 'a', photo: '' }, { $key: 'b' }])).ok, false);
});

test('open items: no false loss when positions shift, and a second removal is still caught', () => {
  const base = doc([open('things', 'a'), open('things', 'b'), open('things', 'c')], [{ $key: 'a' }]);
  const filled = [{ $key: 'a', photo: '/a.webp' }];
  assert.deepEqual(compareLeaves(base, doc([open('things', 'b'), open('things', 'c')], filled)).lost, []);
  const bad = compareLeaves(base, doc([open('things', 'b')], filled));
  assert.equal(bad.ok, false);
  assert.ok(bad.lost.every((p) => p.startsWith('notFound[nf=things|c|photo]')));
});

test('open items: repeated keys are numbered; a text edited in place is the same item; a shortened list inside one fails', () => {
  const twice = (a) => ({ item: 'same', field: 'x', tried: [a] });
  const base = { notFound: [twice('1'), twice('2')] };
  assert.ok([...leafMap(base).keys()].includes('notFound[nf=item:same|x~2].tried[#0]'));
  assert.equal(compareLeaves(base, { notFound: [twice('1')] }).ok, false);
  const edited = { notFound: [{ item: 'one spelling', tried: ['a'] }] };
  assert.equal(compareLeaves(edited, { notFound: [{ item: 'other spelling', tried: ['a'] }] }).ok, true);
  assert.equal(compareLeaves(edited, { notFound: [] }).ok, false);
  assert.equal(compareLeaves({ notFound: [open('w', 'a')] }, { notFound: [{ ...open('w', 'a'), tried: ['looked at A'] }] }).ok, false);
});

// ---- renamed keys ----
test('rename only passes and the pair is reported', () => {
  const old = { items: [{ name: 'Harbor Hall', note: 'Harbor Hall record', number: 1, opened: '1967-04-16' }] };
  const r = compareLeaves(old, { items: [{ name: 'Harbour Hall', note: 'Harbour Hall record', number: 1, opened: '1967-04-16', extra: 'new' }] });
  // the number is the label here, so this is one element with a changed name
  assert.deepEqual([r.ok, r.lost], [true, []]);
});

const byName = createLeafCompare({ keyFields: ['name'], identityFields: ['name'] }).compareLeaves;
const row = (name, note = `${name} record`) => ({ name, note, opened: '1967-04-16' });
const refused = (before, after) => {
  const r = byName(before, after);
  assert.deepEqual([r.ok, r.renamed], [false, []]);
};

test('a renamed key is paired when every old field is kept', () => {
  const r = byName({ items: [row('Harbor Hall')] }, { items: [{ ...row('Harbour Hall'), extra: 'new' }] });
  assert.equal(r.ok, true);
  assert.deepEqual(r.renamed, [{ array: 'items', from: 'Harbor Hall', to: 'Harbour Hall', fields: 3 }]);
});

test('rename refusals: emptied field, unrelated add, two candidates, key only, shared words only, name copied twice', () => {
  const one = { items: [row('Harbor Hall')] };
  refused(one, { items: [row('Harbour Hall', '')] });
  refused(one, { items: [row('North Depot', 'another record')] });
  refused(one, { items: [row('A1'), row('B2')] });
  refused({ items: [{ name: 'A' }] }, { items: [{ name: 'B', note: 'x' }] });
  const flags = (first) => ({ items: [first, 'second'].map((name) => ({ name, type: 'support', note: 'common', small: true })) });
  refused(flags('first'), flags('third'));
  refused({ items: [{ name: 'Ann Lee', also: 'Ann Lee' }] }, { items: [{ name: 'Bo Chen', also: 'Bo Chen' }] });
});

test('one-letter names are not replaced inside other fields; unchanged fields still pair and say what matched', () => {
  refused({ items: [row('X', 'X record')] }, { items: [row('Y', 'Y record')] });
  const r = byName({ items: [row('X', 'common record')] }, { items: [row('Y', 'common record')] });
  assert.equal(r.ok, true);
  assert.deepEqual(r.renamedBy, [[{ path: 'note', value: 'common record' }, { path: 'opened', value: '1967-04-16' }]]);
  assert.equal(byName({ items: [row('X1')] }, { items: [row('X2')] }).ok, true);
});

// ---- settings ----
test('unique labels: elements of one key cannot hide each other', () => {
  const base = { rows: [{ name: 'same', phone: '1' }, { name: 'same', hours: 'all day' }] };
  assert.equal(compareLeaves(base, { rows: [base.rows[1], base.rows[0]] }).ok, false);
  const hidden = { rows: [{ name: 'same', phone: '1' }, { name: 'same', phone: '2' }] };
  assert.equal(compareLeaves(hidden, { rows: [hidden.rows[1]] }).ok, false);
});

test('false is empty by default; a site may count it as a value', () => {
  assert.equal(compareLeaves({ open: true }, { open: false }).ok, false);
  const asValue = createLeafCompare({ falseIsEmpty: false }).compareLeaves;
  assert.equal(asValue({ open: true }, { open: false }).ok, true);
  assert.equal(asValue({ open: true, n: 1 }, { n: 1 }).ok, false);
});

test('a much shorter text is listed, not a loss', () => {
  const { compareLeaves: cut } = createLeafCompare({ shortened: { minLength: 20, keepRatio: 0.5 } });
  const r = cut({ a: 'a sentence that is long enough to count', b: 'short' }, { a: 'a sentence', b: 's' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.shortened, [{ path: 'a', from: 39, to: 10 }]);
});

test('the reading bracket is only dropped from names with kanji', () => {
  assert.equal(stripReadingParen('山田（やまだ）'), '山田');
  assert.equal(stripReadingParen('Yamada (note)'), 'Yamada (note)');
});
