'use strict';

class SummaryCache {
  constructor(limit = 256, ttlMs = 30000, now = Date.now) {
    Object.assign(this, {limit, ttlMs, now});
    this.entries = new Map();
  }

  get(id) {
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    this.entries.delete(id);
    if (entry.expiresAt <= this.now()) return undefined;
    this.entries.set(id, entry);
    return entry;
  }

  set(id, value) {
    this.entries.delete(id);
    this.entries.set(id, {...value, expiresAt: this.now() + this.ttlMs});
    if (this.entries.size > this.limit) this.entries.delete(this.entries.keys().next().value);
  }

  delete(id) { this.entries.delete(id); }
}

module.exports = {SummaryCache};
