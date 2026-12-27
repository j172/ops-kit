// Dispatch aid: compares the May-change lists of all OPEN tickets and reports any two that list the same path, or one path inside
// the other's directory or glob. The later ticket waits until the earlier PR is merged. Read-only, no dependency, no applier.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const norm = (p) => {
  const n = p.replace(/\\/g, '/').replace(/^\.\//, '');
  return n === 'package-lock.json' ? 'package.json' : n; // one unit
};
const looksLikePath = (p) => /[./]/.test(p) && !/\s/.test(p);

/** Paths named by one list item: every backticked path, else the first word of each comma-separated part. */
function itemPaths(text) {
  const item = text.replace(/\.\s+(?:Nothing|No|Not)\b.*$/i, '.'); // "Nothing in `src/`" names what is NOT changed
  const ticks = [...item.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim());
  const words = ticks.length
    ? ticks
    : item.replace(/(^|\s)\*\*|\*\*(?=\s|$|[,:])/g, '$1').replace(/\s\([^)]*\)/g, '').split(',')
        .map((p) => p.trim().split(/\s+/)[0].replace(/[.;:]+$/, ''))
        .filter((p) => /^[\w@./[\]()*?-]+$/.test(p));
  return words.filter(looksLikePath).map(norm);
}

/** All May-change paths of a ticket: `May change: a, b`, or a `May change` heading or bare label followed by list lines. */
export function mayChangePaths(text) {
  const lines = text.split(/\r?\n/);
  const paths = [];
  for (let i = 0; i < lines.length; i++) {
    const inline = /May change:(.*)$/i.exec(lines[i]);
    const heading = /^#{1,6}\s*May change\b/i.test(lines[i]);
    if (!inline && !heading) continue;
    const rest = heading ? '' : inline[1].replace(/\*\*/g, ' ').trim();
    if (rest) { paths.push(...itemPaths(inline[1].trim())); continue; }
    let seen = false;
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j].trim();
      if (!line) { if (seen) break; continue; }
      const bullet = /^(?:[-*]|\d+\.)\s+(.*)$/.exec(line);
      const found = bullet ? itemPaths(bullet[1]) : /^`[^`]+`|^\S+$/.test(line) ? itemPaths(line) : null;
      if (found === null) break;
      paths.push(...found);
      seen = true;
    }
  }
  return [...new Set(paths)];
}

const isGlob = (p) => /[*?]/.test(p);
const globRe = (g) => new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*') + '$');

/** True when two listed paths overlap: equal, one inside the other's directory, or one matches the other's glob. */
export function pathsOverlap(a, b) {
  if (a === b) return true;
  if (a.endsWith('/') && b.startsWith(a)) return true;
  if (b.endsWith('/') && a.startsWith(b)) return true;
  if (isGlob(a) && isGlob(b)) {
    const [sa, sb] = [a.split(/[*?]/)[0], b.split(/[*?]/)[0]];
    return sa.startsWith(sb) || sb.startsWith(sa);
  }
  if (isGlob(a)) return globRe(a).test(b);
  if (isGlob(b)) return globRe(b).test(a);
  return false;
}

/** @param {{id: string, paths: string[]}[]} tickets */
export function findOverlaps(tickets, exempt = []) {
  const skip = new Set(exempt);
  const out = [];
  for (let i = 0; i < tickets.length; i++) for (let j = i + 1; j < tickets.length; j++) {
    for (const pa of tickets[i].paths) for (const pb of tickets[j].paths) {
      if (!skip.has(pa) && !skip.has(pb) && pathsOverlap(pa, pb)) out.push({ a: tickets[i].id, b: tickets[j].id, pathA: pa, pathB: pb });
    }
  }
  return out;
}

/** One ticket's { id, paths }, or null when its Status line says it is closed or it lists no path. */
export function openTicket(id, text, closedRe) {
  // `Status:` at the start of a line (bullet or bold allowed) or after a `|` header separator
  const status = /(?:^[ \t]*(?:[-*][ \t]+)?|\|[ \t]*)(?:\*\*)?Status:(?:\*\*)?[ \t]*([^|\r\n]*)/im.exec(text)?.[1] ?? '';
  if (closedRe.test(status)) return null;
  const paths = mayChangePaths(text);
  return paths.length ? { id, paths } : null;
}

/** `*` in a ticketDirs entry stands for every folder at that level. */
function expand(root, pattern) {
  let dirs = [{ dir: root, names: [] }];
  for (const part of pattern.split('/').filter(Boolean)) {
    dirs = dirs.flatMap(({ dir, names }) => {
      if (part !== '*') return [{ dir: path.join(dir, part), names }];
      if (!existsSync(dir)) return [];
      return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => ({ dir: path.join(dir, e.name), names: [...names, e.name] }));
    });
  }
  return dirs.filter(({ dir }) => existsSync(dir) && statSync(dir).isDirectory());
}

export function loadTickets(repoRoot, config) {
  const tickets = [];
  for (const pattern of config.ticketDirs) {
    for (const { dir, names } of expand(repoRoot, pattern)) {
      for (const file of readdirSync(dir).filter((f) => f.endsWith('.md')).sort()) {
        const t = openTicket([...names, file].join('/'), readFileSync(path.join(dir, file), 'utf8'), config.closedRe);
        if (t) tickets.push(t);
      }
    }
  }
  return tickets;
}
