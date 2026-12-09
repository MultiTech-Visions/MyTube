/**
 * Watch history, without a size limit.
 *
 * One record per video in IndexedDB ({ videoId, at, watched, duration, channelId, off }), mirrored
 * in memory so the rest of the app reads it synchronously. A change writes that one record; the
 * list is never rewritten as a whole, so it stays cheap however long it gets. localStorage (where
 * the settings and the taste profiles live) tops out at a few megabytes and rewrites everything on
 * each save, which is why the history is not kept there.
 *
 *   at        when it last played or was marked (ms)
 *   watched   furthest position the TV reported, seconds (absent: never reported)
 *   duration  the video's length, seconds (with watched)
 *   off       true: "already watched" was pressed; keep it off Home, Subs and Search
 */
const DB_NAME = 'mytube';
const STORE = 'watched';
const mem = new Map();
const offSet = new Set();
let db = null;
let onError = (e) => { throw e; };

function request(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function open() {
  const req = indexedDB.open(DB_NAME, 1);
  req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'videoId' });
  return request(req);
}
function index(rec) {
  mem.set(rec.videoId, rec);
  if (rec.off === true) offSet.add(rec.videoId);
  else offSet.delete(rec.videoId);
}
function persist(rec) {
  const tx = db.transaction(STORE, 'readwrite');
  tx.objectStore(STORE).put(rec);
  tx.onerror = () => onError(new Error(`Could not save the watch history entry for ${rec.videoId}: ${tx.error && tx.error.message}`));
  tx.onabort = () => onError(new Error(`Saving the watch history was aborted (storage full?): ${tx.error && tx.error.message}`));
}

/** Resolves once the history is loaded. Everything below is only valid after it. */
export const ready = (async () => {
  db = await open();
  for (const rec of await request(db.transaction(STORE).objectStore(STORE).getAll())) index(rec);
  // Ask the browser not to evict this origin's data under storage pressure (granted for installed apps).
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
})();

/** Failures of the background writes are reported here (the app shows them); by default they throw. */
export function setErrorHandler(fn) {
  onError = fn;
}
export const get = (videoId) => mem.get(videoId);
export const has = (videoId) => mem.has(videoId);
export const size = () => mem.size;
export const offCount = () => offSet.size;
export const offIds = () => offSet;
export const ids = () => mem.keys();

/**
 * Adds to what is known about a video. `watched` only ever goes up; `at` moves to the newest time;
 * `channelId` is kept once known; `off` changes only when given.
 */
export function note(entry) {
  const rec = merge(entry);
  index(rec);
  persist(rec);
  return rec;
}
function merge({ videoId, at, watched, duration, channelId, off }) {
  if (typeof videoId !== 'string' || !videoId) throw new Error('history.note needs a videoId');
  const before = mem.get(videoId);
  const rec = before ? { ...before } : { videoId, at: 0 };
  if (typeof at === 'number' && at > rec.at) rec.at = at;
  if (channelId && !rec.channelId) rec.channelId = channelId;
  if (typeof watched === 'number' && duration > 0 && !(typeof rec.watched === 'number' && rec.watched / rec.duration >= watched / duration)) {
    rec.watched = watched;
    rec.duration = duration;
  }
  if (off !== undefined) rec.off = off === true;
  return rec;
}
/** Many entries in ONE database transaction; resolves when they are safely stored. */
export function noteMany(entries) {
  const tx = db.transaction(STORE, 'readwrite');
  const os = tx.objectStore(STORE);
  for (const entry of entries) {
    const rec = merge(entry);
    index(rec);
    os.put(rec);
  }
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve(entries.length);
    tx.onerror = () => reject(new Error(`Could not save ${entries.length} watch history entries: ${tx.error && tx.error.message}`));
    tx.onabort = () => reject(new Error(`Saving ${entries.length} watch history entries was aborted (storage full?): ${tx.error && tx.error.message}`));
  });
}
/** Removes one video from the history altogether (undo of a mark on a video that was not in it). */
export function remove(videoId) {
  mem.delete(videoId);
  offSet.delete(videoId);
  const tx = db.transaction(STORE, 'readwrite');
  tx.objectStore(STORE).delete(videoId);
  tx.onerror = () => onError(new Error(`Could not remove ${videoId} from the watch history: ${tx.error && tx.error.message}`));
}
/** Deletes the whole history (app reset). */
export async function wipe() {
  mem.clear();
  offSet.clear();
  await request(db.transaction(STORE, 'readwrite').objectStore(STORE).clear());
}
/** Lets every "already watched" video show up in the feeds again (the history itself stays). */
export function clearOff() {
  return noteMany([...offSet].map((videoId) => ({ videoId, off: false })));
}
/** Everything, newest first, for a backup file. */
export function exportAll() {
  return [...mem.values()].sort((a, b) => b.at - a.at);
}
/** Merges a backup into the history (never removes or lowers anything). Returns how many records were read. */
export function importAll(list) {
  if (!Array.isArray(list)) throw new Error('The backup must be a list of history entries');
  for (const r of list) if (!r || typeof r.videoId !== 'string') throw new Error(`Not a history entry: ${JSON.stringify(r).slice(0, 80)}`);
  return noteMany(list.map((r) => ({ videoId: r.videoId, at: r.at, watched: r.watched, duration: r.duration, channelId: r.channelId, ...(r.off === true ? { off: true } : {}) })));
}
