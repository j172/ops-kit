// Non-empty leaf comparison: flatten JSON into "path -> non-empty value" and compare the old side with the new one.
// Every path that held a value before and is empty or gone now is listed. Array elements are labelled by the first key field they
// carry (site settings), else by their position. Items of the open-items list are labelled by collection|key|field, never by position.

export const DEFAULTS = Object.freeze({
  keyFields: ['$key', 'id', 'key', 'slug', 'name', 'url'],
  /** Fields that must agree when an element without $key is matched to one that gained it. */
  identityFields: ['id', 'slug', 'name', 'url'],
  /** Fields that never tell a renamed record apart. */
  labelFields: ['type', 'kind', 'category', 'level', 'tier', 'region', 'checkedAt', 'accessedAt'],
  /** Name of the arrays that list things still to be found; an item whose field is filled now may leave. null = none. */
  openItemsList: 'notFound',
  /** A trailing bracket with a Japanese kana reading is ignored in labels of names written with kanji. */
  stripJapaneseReading: false,
  /** Two elements of one array with the same label get ~2, ~3, so neither hides the other. */
  uniqueLabels: true,
  /** false, like null and "", counts as no value. */
  falseIsEmpty: true,
});

const emptyValue = (v, falseIsEmpty) => v === null || v === undefined || (falseIsEmpty && v === false) || (typeof v === 'string' && v.trim() === '') || (Array.isArray(v) && v.length === 0) || (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0);

const norm = (v) => String(v ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ');
const hasText = (v) => typeof v === 'string' && v.trim() !== '';

const HAS_KANJI = /[一-鿿々〆ヶ𠮷]/;
const READING_PAREN = /\s*[（(][ぁ-ゖァ-ヺーー・･\s　]*[ぁ-ゖ][ぁ-ゖァ-ヺーー・･\s　]*[）)]/g;
export const stripReadingParen = (v) => (typeof v === 'string' && HAS_KANJI.test(v) ? v.replace(READING_PAREN, '').trim() : v);

/** The comparison with one site's settings (see DEFAULTS; `shortened: { minLength, keepRatio }` also lists cut-down texts). */
export function createLeafCompare(options = {}) {
  const settings = { ...DEFAULTS, ...options };
  const KEY_FIELDS = settings.keyFields;
  const IDENTITY_FIELDS = settings.identityFields;
  const LABEL_FIELDS = new Set(settings.labelFields);
  const isEmpty = (v) => emptyValue(v, settings.falseIsEmpty);
  const strip = (v) => (settings.stripJapaneseReading ? stripReadingParen(v) : v);
  const isOpenList = (name) => settings.openItemsList !== null && name === settings.openItemsList;

  /** Stable key of an open item: collection|key|field, else its item text; null = use the position. */
  function notFoundIdentity(el) {
    if (!el || typeof el !== 'object' || Array.isArray(el)) return null;
    if (el.collection !== undefined || el.key !== undefined) return `nf=${norm(el.collection)}|${norm(strip(el.key))}|${norm(el.field)}`;
    if (hasText(el.item)) return `nf=item:${norm(el.item)}${hasText(el.field) ? `|${norm(el.field)}` : ''}`;
    return null;
  }

  function keyField(el) {
    return isObj(el) ? KEY_FIELDS.find((k) => el[k] !== undefined && el[k] !== null && el[k] !== '') : undefined;
  }

  function elementKey(el, i) {
    if (el && typeof el === 'object' && !Array.isArray(el)) {
      for (const k of KEY_FIELDS) if (el[k] !== undefined && el[k] !== null && el[k] !== '') return `${k}=${strip(el[k])}`;
    }
    return `#${i}`;
  }

  // Labels the open-item pass rewrote (an item whose text was edited in place keeps one identity).
  const NF_LABEL = new WeakMap();

  /** One label per element. */
  function arrayLabels(arr, name) {
    if (!isOpenList(name)) {
      const counts = new Map();
      return arr.map((el, i) => {
        const label = elementKey(el, i);
        if (!settings.uniqueLabels) return label;
        const n = (counts.get(label) ?? 0) + 1;
        counts.set(label, n);
        return n === 1 ? label : `${label}~${n}`;
      });
    }
    const seen = new Map();
    return arr.map((el, i) => {
      const id = notFoundIdentity(el);
      if (id === null) return elementKey(el, i);
      const n = (seen.get(id) ?? 0) + 1;
      seen.set(id, n);
      if (NF_LABEL.has(el)) return NF_LABEL.get(el);
      return n === 1 ? id : `${id}~${n}`;
    });
  }

  /** Map<path, value> of the non-empty leaves only. */
  function leafMap(value) {
    const out = new Map();
    (function walk(v, path, name) {
      if (Array.isArray(v)) { const labels = arrayLabels(v, name); v.forEach((el, i) => walk(el, `${path}[${labels[i]}]`, '')); }
      else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k, k);
      else if (!isEmpty(v)) out.set(path, v);
    })(value, '', '');
    return out;
  }

  // An element that gained a $key would get a new label and look lost: match it by content first and give the old side the same $key.
  const hasVal = (v) => v !== undefined && v !== null && v !== '';
  const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
  const sameScalar = (x, y) => JSON.stringify(x) === JSON.stringify(y);

  /** How well an old element fits a new one that carries $key; -1 = not at all. */
  function matchScore(el, cand) {
    const ids = IDENTITY_FIELDS.filter((k) => hasVal(el[k]));
    // every identity field the old element has must be the same
    for (const k of ids) if (!sameScalar(el[k], cand[k])) return -1;
    let score = 0;
    let total = 0;
    for (const [k, v] of Object.entries(el)) {
      if (isEmpty(v) || v === undefined || typeof v === 'object') continue;
      total++;
      if (sameScalar(cand[k], v)) score++;
    }
    // with no identity field, every non-empty scalar must be the same, and there must be one
    if (ids.length === 0 && (total === 0 || score < total)) return -1;
    return score;
  }

  /** { value: copy of the old side with the matched $keys added, relabeled: how many }. */
  function alignKeys(base, now) {
    let relabeled = 0;
    const go = (b, n, name = '') => {
      if (Array.isArray(b) && Array.isArray(n)) {
        const claimed = new Set();
        const pair = new Array(b.length).fill(-1);
        // 1) same $key
        b.forEach((el, i) => {
          if (!isObj(el) || !hasVal(el.$key)) return;
          const j = n.findIndex((x, jj) => !claimed.has(jj) && isObj(x) && x.$key === el.$key);
          if (j > -1) { claimed.add(j); pair[i] = j; }
        });
        // 2) old without $key, new with one: best content match, each new element once
        b.forEach((el, i) => {
          if (pair[i] > -1 || !isObj(el) || hasVal(el.$key)) return;
          let best = -1;
          let bestScore = -1;
          n.forEach((x, j) => {
            if (claimed.has(j) || !isObj(x) || !hasVal(x.$key)) return;
            const s = matchScore(el, x);
            if (s > bestScore) { best = j; bestScore = s; }
          });
          if (best > -1) { claimed.add(best); pair[i] = best; relabeled++; }
        });
        // 3) same label, for the recursion
        const bl = arrayLabels(b, name);
        const nl = arrayLabels(n, name);
        if (isOpenList(name)) {
          const nset = new Set(nl);
          const bset = new Set(bl);
          b.forEach((el, i) => {
            if (nset.has(bl[i]) || i >= n.length || bset.has(nl[i]) || !isObj(el) || !isObj(n[i]) || isResolved(el, now)) return;
            bl[i] = nl[i];
          });
        }
        b.forEach((el, i) => {
          if (pair[i] > -1 || !isObj(el)) return;
          const j = n.findIndex((x, jj) => !claimed.has(jj) && isObj(x) && nl[jj] === bl[i]);
          if (j > -1) { claimed.add(j); pair[i] = j; }
        });
        return b.map((el, i) => {
          if (pair[i] < 0) return el;
          const nel = n[pair[i]];
          const out = go(el, nel);
          const res = hasVal(nel.$key) && !hasVal(el.$key) ? { $key: nel.$key, ...out } : out;
          if (isOpenList(name) && res !== el && isObj(res)) NF_LABEL.set(res, bl[i]);
          return res;
        });
      }
      if (isObj(b) && isObj(n)) {
        const out = {};
        for (const [k, v] of Object.entries(b)) out[k] = k in n ? go(v, n[k], k) : v;
        return out;
      }
      return b;
    };
    const value = go(base, now);
    return { value, relabeled };
  }

  /**
   * An open item counts as resolved only when it names collection, key and field, and the same file now has, in
   * collections[collection] (or [collection]), an element with that key whose field is filled.
   */
  function isResolved(entry, now) {
    if (!isObj(entry) || !hasText(entry.collection) || !hasText(String(entry.key ?? '')) || !hasText(entry.field)) return false;
    const list = [now?.collections?.[entry.collection], now?.[entry.collection]].find(Array.isArray);
    if (!list) return false;
    const key = norm(entry.key);
    return list.some((el) => isObj(el) && KEY_FIELDS.some((k) => hasVal(el[k]) && norm(el[k]) === key) && !isEmpty(el[entry.field]));
  }

  /** Path prefixes of the open items that left because they were resolved. */
  function resolvedNotFoundPrefixes(base, now) {
    const prefixes = [];
    (function walk(b, n, path) {
      if (!isObj(b)) return;
      for (const [k, v] of Object.entries(b)) {
        const p = path ? `${path}.${k}` : k;
        if (isOpenList(k) && Array.isArray(v)) {
          const bl = arrayLabels(v, k);
          const nl = new Set(isObj(n) && Array.isArray(n[k]) ? arrayLabels(n[k], k) : []);
          v.forEach((el, i) => { if (bl[i].startsWith('nf=') && !nl.has(bl[i]) && isResolved(el, now)) prefixes.push(`${p}[${bl[i]}]`); });
        } else if (isObj(v)) walk(v, isObj(n) ? n[k] : undefined, p);
      }
    })(base, now, '');
    return prefixes;
  }

  // Renamed keys. Runs after normal matching, on the elements of one array that found no partner.
  // A pair (old key A, new key B) is accepted only when every old leaf is in the new element at the same path with the same value,
  // the one allowed difference being the string A replaced by B. One-to-one only.
  // At least one other old field must also tell this record apart: unchanged text without the old name, not a label field,
  // and held by no other old row of the same array. So an element with nothing but its key never pairs.

  /**
   * { fields, by } if fresh keeps all of old under the rename, else null. by: the fields that identify the record.
   * shared(path, value): other old rows hold it too. A one-character old name is never replaced inside other fields.
   */
  function renameMatch(old, fresh, shared) {
    const k = keyField(old);
    if (!k || keyField(fresh) !== k) return null;
    const [from, to] = [old[k], fresh[k]];
    if (typeof from !== 'string' || typeof to !== 'string') return null;
    const before = leafMap(old);
    const after = leafMap(fresh);
    const substitute = [...from].length >= 2;
    const by = [];
    for (const [p, v] of before) {
      if (!after.has(p)) return null;
      const w = after.get(p);
      if (JSON.stringify(w) === JSON.stringify(v)) {
        if (p !== k && typeof v === 'string' && !v.includes(from) && !LABEL_FIELDS.has(p.slice(p.lastIndexOf('.') + 1)) && !shared(p, v)) by.push({ path: p, value: v });
        continue;
      }
      if (p === k ? w !== to : !substitute || typeof v !== 'string' || w !== v.split(from).join(to)) return null;
    }
    return by.length ? { fields: before.size, by } : null;
  }

  /** Accepted renames: [{ array, from, to, fields, by, prefix }]; prefix is the old element's leaf-path prefix. */
  function renamedPairs(base, now) {
    const pairs = [];
    (function walk(b, n, path, name) {
      if (Array.isArray(b) && Array.isArray(n)) {
        const bl = arrayLabels(b, name);
        const nl = arrayLabels(n, name);
        const inBase = new Set(bl);
        const inNow = new Map(nl.map((label, j) => [label, j]));
        b.forEach((el, i) => { if (inNow.has(bl[i])) walk(el, n[inNow.get(bl[i])], `${path}[${bl[i]}]`, ''); });
        if (isOpenList(name)) return;
        const olds = b.map((el, i) => i).filter((i) => !inNow.has(bl[i]));
        const news = n.map((el, j) => j).filter((j) => !inBase.has(nl[j]));
        const held = new Map();
        for (const el of b) for (const [p, v] of leafMap(el)) held.set(`${p}\n${v}`, (held.get(`${p}\n${v}`) ?? 0) + 1);
        const shared = (p, v) => held.get(`${p}\n${v}`) > 1;
        const fit = [];
        for (const i of olds) for (const j of news) { const match = renameMatch(b[i], n[j], shared); if (match) fit.push({ i, j, ...match }); }
        for (const { i, j, fields, by } of fit) {
          if (fit.filter((x) => x.i === i).length !== 1 || fit.filter((x) => x.j === j).length !== 1) continue;
          const k = keyField(b[i]);
          pairs.push({ array: path, from: b[i][k], to: n[j][k], fields, by, prefix: `${path}[${bl[i]}].` });
        }
      } else if (isObj(b) && isObj(n)) {
        for (const [k, v] of Object.entries(b)) if (k in n) walk(v, n[k], path ? `${path}.${k}` : k, k);
      }
    })(base, now, '', '');
    return pairs;
  }

  /** { before, after, lost: [path], shortened: [...], changed, relabeled, resolvedNotFound, renamed, renamedBy, ok } */
  function compareLeaves(base, now) {
    const aligned = alignKeys(base, now);
    const a = leafMap(aligned.value);
    const b = leafMap(now);
    const resolvedPrefixes = resolvedNotFoundPrefixes(aligned.value, now);
    for (const p of [...a.keys()]) if (resolvedPrefixes.some((x) => p.startsWith(`${x}.`))) a.delete(p);
    const renamed = renamedPairs(aligned.value, now);
    const lost = [];
    const shortened = [];
    let changed = 0;
    for (const [p, v] of a) {
      if (renamed.some((r) => p.startsWith(r.prefix))) continue;
      if (!b.has(p)) lost.push(p);
      else if (JSON.stringify(b.get(p)) !== JSON.stringify(v)) {
        changed++;
        const w = b.get(p);
        const limit = settings.shortened;
        if (limit && typeof v === 'string' && typeof w === 'string' && v.length >= limit.minLength && w.length < v.length * limit.keepRatio) shortened.push({ path: p, from: v.length, to: w.length });
      }
    }
    return { before: a.size, after: b.size, lost, shortened, changed, relabeled: aligned.relabeled, resolvedNotFound: resolvedPrefixes.length, renamed: renamed.map(({ prefix, by, ...r }) => r), renamedBy: renamed.map((r) => r.by), ok: b.size >= a.size && lost.length === 0 };
  }

  return { compareLeaves, leafMap, notFoundIdentity, isEmpty };
}
