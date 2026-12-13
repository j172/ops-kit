// mall／health 共用的部署互斥鎖（.scratch/vps-resilience/spec.md）。主機帳號共用 1 GB 記憶體，兩邊同時部署會 OOM。
// 鎖檔預設在家目錄 ~/.deploy-lock，內容：持有者、id（run id 或建置版本）、開始時間、預計結束時間。
// 取得用 'wx' 原子建立，兩方同時取得只有一方成功；持有超過 60 分鐘視為遺留，可以接管；只能釋放自己的鎖。
// CI 在檔案同步前就要用，所以可直接從標準輸入執行：ssh host "node - acquire mall <id>" < scripts/lib/deployLock.cjs
// CLI：acquire <owner> <id> [預計分鐘] [--no-takeover]（成功 0、被佔用 3）／release <owner> <id>／status
// --no-takeover：遇到逾時的鎖也只等不接管（health 端採用此模式，遺留的鎖交由持有方或人工處理）。
const fs = require('fs');
const path = require('path');

const STALE_MS = 60 * 60_000;
const defaultFile = () => process.env.DEPLOY_LOCK_FILE || path.join(process.env.HOME || '', '.deploy-lock');

function readLock(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return j && typeof j.owner === 'string' ? j : { owner: 'unknown', id: '', startedAt: fs.statSync(file).mtime.toISOString() };
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    // 內容壞掉：以檔案時間判斷是否逾時，避免壞檔永久擋住部署
    try {
      return { owner: 'unknown', id: '', startedAt: fs.statSync(file).mtime.toISOString() };
    } catch {
      return null;
    }
  }
}

const isStale = (lock, now) => !(Date.parse(lock.startedAt) + STALE_MS > now);

function activeLock(file = defaultFile(), now = Date.now()) {
  const lock = readLock(file);
  return lock && !isStale(lock, now) ? lock : null;
}

function create(file, lock) {
  try {
    fs.writeFileSync(file, JSON.stringify(lock), { flag: 'wx' });
    return true;
  } catch (e) {
    if (e.code === 'EEXIST') return false;
    throw e;
  }
}

function acquireLock(file = defaultFile(), { owner, id, now = Date.now(), expectedMinutes = 20, takeover = true } = {}) {
  const lock = {
    owner,
    id: String(id),
    startedAt: new Date(now).toISOString(),
    expectedEndAt: new Date(now + expectedMinutes * 60_000).toISOString(),
  };
  if (create(file, lock)) return { ok: true, lock };
  const holder = readLock(file);
  if (!holder) return create(file, lock) ? { ok: true, lock } : { ok: false, holder: readLock(file) };
  if (holder.owner === owner && holder.id === lock.id) return { ok: true, lock: holder };
  if (!takeover || !isStale(holder, now)) return { ok: false, holder };
  // 接管遺留的鎖：先改名移走，再確認移走的確實是剛才判定逾時的那一份（不是對方剛建立的新鎖）
  const moved = `${file}.stale-${process.pid}-${now}`;
  try {
    fs.renameSync(file, moved);
  } catch {
    return { ok: false, holder: readLock(file) };
  }
  const movedLock = readLock(moved);
  if (!movedLock || movedLock.startedAt !== holder.startedAt || movedLock.id !== holder.id) {
    if (!fs.existsSync(file)) fs.renameSync(moved, file);
    return { ok: false, holder: readLock(file) };
  }
  fs.rmSync(moved, { force: true });
  return create(file, lock) ? { ok: true, lock, takeover: holder } : { ok: false, holder: readLock(file) };
}

function releaseLock(file = defaultFile(), { owner, id } = {}) {
  const holder = readLock(file);
  if (!holder || holder.owner !== owner || holder.id !== String(id)) return false;
  fs.rmSync(file, { force: true });
  return true;
}

module.exports = { acquireLock, releaseLock, readLock, activeLock, STALE_MS };

if (require.main === module || process.argv[1] === '-') {
  const args = process.argv.slice(2);
  const noTakeover = args.includes('--no-takeover');
  const [cmd, owner, id, minutes] = args.filter((a) => a !== '--no-takeover');
  const file = defaultFile();
  if (cmd === 'acquire' && owner && id) {
    const r = acquireLock(file, { owner, id, expectedMinutes: Number(minutes) || 20, takeover: !noTakeover });
    if (r.ok) {
      if (r.takeover) console.log(`[deploy-lock] 接管逾時的鎖：${JSON.stringify(r.takeover)}`);
      console.log(`[deploy-lock] 取得：${owner} ${id}`);
    } else {
      console.error(`[deploy-lock] 被佔用：${JSON.stringify(r.holder)}`);
      process.exit(3);
    }
  } else if (cmd === 'release' && owner && id) {
    console.log(releaseLock(file, { owner, id }) ? `[deploy-lock] 釋放：${owner} ${id}` : '[deploy-lock] 不是自己持有的鎖，未釋放');
  } else if (cmd === 'status') {
    console.log(JSON.stringify({ active: activeLock(file), raw: readLock(file) }));
  } else {
    console.error('用法：deployLock.cjs acquire <owner> <id> [預計分鐘] [--no-takeover] | release <owner> <id> | status');
    process.exit(2);
  }
}
