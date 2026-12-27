// Apply a patch to the latest committed record, in input order for this id.
// Only successful writes become visible or participate in a library refresh;
// failed creates and updates remain retryable on drain() before tab/window close.
export function createAnnotationStore(state, api, { onRecovered = null } = {}) {
  const tails = new Map();
  const pending = new Set();
  const deleting = new Set();
  const failed = new Map();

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
      const priorFailure = failed.get(id);
      if (priorFailure?.kind === 'create') {
        const candidate = { ...priorFailure.record, ...patch, id };
        try {
          const saved = await api.upsertAnnotation(candidate);
          failed.delete(id);
          failed.delete(saved.id);
          publish(saved.id, saved);
          return saved;
        } catch (error) {
          if (!deleting.has(id)) failed.set(id, { kind: 'create', record: candidate });
          throw error;
        }
      }
      const mergedPatch =
        priorFailure?.kind === 'update' ? { ...priorFailure.patch, ...patch } : { ...patch };
      const current = state.annotations.find((item) => item.id === id);
      if (!current) {
        failed.delete(id);
        return null;
      }
      try {
        const saved = await api.upsertAnnotation({ ...current, ...mergedPatch, id });
        failed.delete(id);
        const latest = state.annotations.find((item) => item.id === id);
        const fields = Object.fromEntries(Object.keys(mergedPatch).map((key) => [key, saved[key]]));
        if (saved.updatedAt) fields.updatedAt = saved.updatedAt;
        const record = latest?.source === 'zotero' ? { ...latest, ...fields } : saved;
        publish(id, record, fields);
        return record;
      } catch (error) {
        if (!deleting.has(id)) failed.set(id, { kind: 'update', patch: mergedPatch });
        throw error;
      }
    });
  }

  function create(record, retryKey = record.id || `create:${globalThis.crypto.randomUUID()}`) {
    return enqueue(retryKey, async () => {
      const priorFailure = failed.get(retryKey);
      const payload =
        priorFailure?.kind === 'create' ? { ...priorFailure.record, ...record } : { ...record };
      try {
        const saved = await api.upsertAnnotation(payload);
        failed.delete(retryKey);
        failed.delete(saved.id);
        publish(saved.id, saved);
        return saved;
      } catch (error) {
        if (!deleting.has(retryKey)) failed.set(retryKey, { kind: 'create', record: payload });
        throw error;
      }
    });
  }

  function remove(id) {
    if (deleting.has(id)) return tails.get(id);
    deleting.add(id);
    return enqueue(id, async () => {
      try {
        await api.deleteAnnotation(id);
        failed.delete(id);
        publish(id, null);
      } finally {
        deleting.delete(id);
      }
    });
  }

  function pendingDraft(id) {
    const entry = failed.get(id);
    if (!entry) return null;
    return entry.kind === 'create' ? entry.record : entry.patch;
  }

  async function drain() {
    while (pending.size) await Promise.all([...pending]);
    for (const [id, entry] of [...failed.entries()]) {
      const saved =
        entry.kind === 'create' ? await create(entry.record, id) : await update(id, entry.patch);
      if (saved) onRecovered?.(saved);
    }
    while (pending.size) await Promise.all([...pending]);
  }

  return { create, update, remove, track, drain, pendingDraft };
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
