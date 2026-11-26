// Serialized client mutation queue (spec §11.4): UUID command ids, expected revision, retry, visible
// saving/saved/failed state. Nothing is silently dropped: failed commands stay until retried or discarded.
import { api, uuid } from '../api.js';

export class MutationQueue {
  /**
   * @param {object} opts
   *  getRevision(): current known revision
   *  onApplied(item, response): apply server result to local state
   *  onConflict(item, error): called on a stale revision (should reload match state)
   *  onChange(): re-render status
   */
  constructor({ getRevision, onApplied, onConflict, onChange }) {
    this.items = [];
    this.getRevision = getRevision;
    this.onApplied = onApplied;
    this.onConflict = onConflict;
    this.onChange = onChange;
    this.running = false;
    this.lastSavedAt = null;
    window.addEventListener('beforeunload', (e) => {
      if (this.items.length) {
        e.preventDefault();
        e.returnValue = 'Some tags have not been saved yet.';
      }
    });
  }

  /** Enqueue a command. body gets commandId + expectedRevision at send time. */
  push({ method = 'POST', url, body = {}, label, kind = 'command', undoable = false, pending = null, query = false, idField = 'commandId' }) {
    const item = { id: uuid(), commandId: uuid(), idField, method, url, body, label, kind, undoable, pending, query, status: 'queued', error: null };
    item.done = new Promise((resolve, reject) => { item.resolve = resolve; item.reject = reject; });
    item.done.catch(() => {}); // failures stay visible in the queue; awaiting is optional
    this.items.push(item);
    this.onChange();
    this.run();
    return item;
  }

  get failed() {
    return this.items.filter((i) => i.status === 'failed');
  }

  get pendingCount() {
    return this.items.filter((i) => i.status !== 'failed').length;
  }

  async run() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.items.length) {
        const item = this.items[0];
        if (item.status === 'failed') break; // preserve order: wait for explicit retry/discard
        item.status = 'saving';
        this.onChange();
        try {
          const body = { ...item.body, [item.idField]: item.commandId, expectedRevision: this.getRevision() };
          let res;
          if (item.query) {
            const qs = new URLSearchParams(Object.entries(body).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)]));
            res = await api(item.method, `${item.url}?${qs}`);
          } else {
            res = await api(item.method, item.url, body);
          }
          this.items.shift();
          this.lastSavedAt = new Date();
          this.onApplied(item, res);
          item.resolve(res);
        } catch (e) {
          item.status = 'failed';
          item.error = e;
          if (e.code === 'STALE_REVISION') await this.onConflict(item, e);
          this.onChange();
          item.reject(e);
          break;
        }
        this.onChange();
      }
    } finally {
      this.running = false;
    }
  }

  retry(id = null) {
    for (const it of this.items) if (it.status === 'failed' && (!id || it.id === id)) { it.status = 'queued'; it.error = null; }
    this.onChange();
    this.run();
  }

  discard(id) {
    this.items = this.items.filter((i) => i.id !== id);
    this.onChange();
    this.run();
  }
}
