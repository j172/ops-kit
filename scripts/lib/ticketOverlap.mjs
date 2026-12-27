// Dispatch aid: compares the May-change lists of all OPEN tickets and reports any two that list the same path, or one path inside
// the other's directory or glob. The later ticket waits until the earlier PR is merged. Read-only, no dependency, no applier.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const norm = (p) => {
  const n = p.replace(/\\/g, '/').replace(/^\.\//, '');
  return n === 'package-lock.json' ? 'package.json' : n; // one unit
};
const looksLikePath = (p) => /[./]/.test(p) && !/\s/.test(p);

/** Paths named by one list item: every backticked path, plus the first word of each comma-separated part that has none. */
function itemPaths(text) {
  const item = text.replace(/\.\s+(?:Nothing|No|Not)\b.*$/i, '.'); // "Nothing in `src/`" names what is NOT changed
  const ticks = [...item.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim());
  const bare = item
    .replace(/(^|\s)\*\*|\*\*(?=\s|$|[,:])/g, '$1')
    .replace(/(^|\s)\([^)]*\)/g, '$1')
    .split(',')
    .filter((p) => !p.includes('`'))
    .map((p) => p.trim().split(/\s+/)[0].replace(/[.;:]+$/, ''))
    // a slash or a real extension, so "e.g." in prose is not a path
    .filter((p) => /^[\w@./[\]()*?-]+$/.test(p) && /\/|\.[A-Za-z0-9]{2,}$/.test(p));
  return [...ticks.filter(looksLikePath), ...bare].map(norm);
}

const unbold = (line) => line.replace(/\*\*(May change:?)\*\*/i, '$1');
const INLINE = /May change:(.*)$/i;
const HEADING = /^#{1,6}\s*May change\b/i;

/** True when the ticket has a May-change label at all, readable or not. */
export function hasMayChange(text) {
  return text.split(/\r?\n/).map(unbold).some((l) => INLINE.test(l) || HEADING.test(l));
}

/** All May-change paths of a ticket: `May change: a, b`, or a `May change` heading or bare label followed by list lines. */
export function mayChangePaths(text) {
  const lines = text.split(/\r?\n/).map(unbold);
  const paths = [];
  for (let i = 0; i < lines.length; i++) {
    const inline = INLINE.exec(lines[i]);
    const heading = HEADING.test(lines[i]);
    if (!inline && !heading) continue;
    const rest = heading ? '' : inline[1].replace(/\*\*/g, ' ').trim();
    if (rest) { paths.push(...itemPaths(inline[1].trim())); continue; }
    let seen = false;
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j].trim();
      if (!line) { if (seen) break; continue; }
      const bullet = /^(?:[-*]|\d+\.)\s+(.*)$/.exec(line);
      const found = bullet ? itemPaths(bullet[1]) : /^`[^`]+`|^\S+$/.test(line) ? itemPaths(line) : null;
      // a line that is no bullet must name a path, else it is the next label ("Done:") and the list has ended
      if (found === null || (!bullet && !found.length)) break;
      paths.push(...found);
      seen = true;
    }
  }
  return [...new Set(paths)];
}

const isGlob = (p) => /[*?]/.test(p);
const globRe = (g) => {
  const body = g
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\/|\*\*|\*|\?/g, (m) => ({ '**/': '(?:.*/)?', '**': '.*', '*': '[^/]*', '?': '[^/]' })[m]);
  return new RegExp(`^${body}$`);
};
const prefix = (g) => g.split(/[*?]/)[0];
/** `a` is a directory (written with or without the slash) that holds `b`. */
const holds = (a, b) => b.startsWith(a.endsWith('/') ? a : `${a}/`);

/** True when two listed paths overlap: equal, one inside the other's directory, or one matches the other's glob. */
export function pathsOverlap(a, b) {
  if (a === b || holds(a, b) || holds(b, a)) return true;
  if (isGlob(a) && isGlob(b)) return prefix(a).startsWith(prefix(b)) || prefix(b).startsWith(prefix(a));
  if (isGlob(a)) return globRe(a).test(b) || (b.endsWith('/') && (prefix(a).startsWith(b) || b.startsWith(prefix(a))));
  if (isGlob(b)) return pathsOverlap(b, a);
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

/** One ticket's { id, paths } (paths may be empty: a list nothing could be read from), or null when closed or without a list. */
export function openTicket(id, text, closedRe) {
  // `Status:` at the start of a line (bullet or bold allowed) or after a `|` header separator
  const status = /(?:^[ \t]*(?:[-*][ \t]+)?|\|[ \t]*)(?:\*\*)?Status:(?:\*\*)?[ \t]*([^|\r\n]*)/im.exec(text)?.[1] ?? '';
  if (closedRe.test(status) || !hasMayChange(text)) return null;
  return { id, paths: mayChangePaths(text) };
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
