// Apply a patch to the latest committed record, in input order for this id.
// Only successful writes become visible or participate in a library refresh.
export function createAnnotationStore(state, api) {
  const tails = new Map();
  const pending = new Set();
  const deleting = new Set();

  function track(work) {
    pending.add(work);
    const finish = () => pending.delete(work);
    work.then(finish, finish);
    return work;
  }

  function enqueue(id, operation) {
    const previous = tails.get(id) || Promise.resolve();
    const next = previous.then(operation, operation);
    tails.set(id, next);
    const clear = () => {
      if (tails.get(id) === next) tails.delete(id);
    };
    next.then(clear, clear);
    return track(next);
  }

  function publish(id, record, patch = record) {
    const items = state.annotations || [];
    if (!record) state.annotations = items.filter((item) => item.id !== id);
    else if (items.some((item) => item.id === id)) {
      state.annotations = items.map((item) => (item.id === id ? record : item));
    } else {
      state.annotations = [...items, record];
    }
    if (!state.refreshingAnnotations) return;
    state.annotationMutationSeq = (state.annotationMutationSeq || 0) + 1;
    state.annotationMutationLog.push({
      seq: state.annotationMutationSeq,
      annotationId: id,
      operation: record ? 'upsert' : 'delete',
      record,
      patch,
    });
  }

  function update(id, patch) {
    if (deleting.has(id)) return Promise.resolve(null);
    return enqueue(id, async () => {
      const current = state.annotations.find((item) => item.id === id);
      if (!current) return null;
      const saved = await api.upsertAnnotation({ ...current, ...patch, id });
      const latest = state.annotations.find((item) => item.id === id);
      const fields = Object.fromEntries(Object.keys(patch).map((key) => [key, saved[key]]));
      if (saved.updatedAt) fields.updatedAt = saved.updatedAt;
      const record = latest?.source === 'zotero' ? { ...latest, ...fields } : saved;
      publish(id, record, fields);
      return record;
    });
  }

  function create(record) {
    return track(
      api.upsertAnnotation(record).then((saved) => {
        publish(saved.id, saved);
        return saved;
      })
    );
  }

  function remove(id) {
    if (deleting.has(id)) return tails.get(id);
    deleting.add(id);
    return enqueue(id, async () => {
      try {
        await api.deleteAnnotation(id);
        publish(id, null);
      } finally {
        deleting.delete(id);
      }
    });
  }

  async function drain() {
    while (pending.size) await Promise.all([...pending]);
  }

  return { create, update, remove, track, drain };
}

// Keep only edits acknowledged while this particular snapshot was being read.
export async function refreshSnapshot(state, api) {
  const seq = ++state.libraryRefreshSeq;
  state.refreshingAnnotations = true;
  state.annotationMutationLog = [];
  try {
    const snapshot = await api.refreshLibrary();
    if (seq !== state.libraryRefreshSeq) return null;
    const records = new Map((snapshot.annotations || state.annotations).map((item) => [item.id, item]));
    for (const change of state.annotationMutationLog) {
      const { annotationId: id, record, patch } = change;
      if (change.operation === 'delete') records.delete(id);
      else if (record)
        records.set(id, records.has(id) ? { ...records.get(id), ...(patch || record) } : record);
    }
    state.annotations = [...records.values()];
    return snapshot;
  } finally {
    if (seq === state.libraryRefreshSeq) {
      state.refreshingAnnotations = false;
      state.annotationMutationLog = [];
    }
  }
}
