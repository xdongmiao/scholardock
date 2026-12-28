'use strict';

const annotations = require('./annotations');
const { isRecord } = require('./json-files');

function validAnnotations(value) {
  return (
    isRecord(value.items) &&
    Object.values(value.items).every(isRecord) &&
    (value.tombstones === undefined || isRecord(value.tombstones))
  );
}

// Only publish the next snapshot after its durable write succeeds. The same
// repository runs inline in tools and on a dedicated thread in the desktop app.
class AnnotationRepository {
  constructor(snapshot, commit) {
    this.snapshot = snapshot;
    this.commit = commit;
  }

  upsert(record) {
    const { next, saved } = annotations.upsert(this.snapshot, record);
    this.commit(next);
    this.snapshot = next;
    return saved;
  }

  remove(id) {
    const next = annotations.remove(this.snapshot, id);
    this.commit(next);
    this.snapshot = next;
    return { ok: true, id: String(id).trim() };
  }

  merge(sources) {
    return annotations.merge(this.snapshot, sources);
  }
  read() {
    const { items, tombstones } = this.snapshot;
    return { items: { ...items }, tombstones: { ...tombstones } };
  }
}

module.exports = { AnnotationRepository, validAnnotations };
