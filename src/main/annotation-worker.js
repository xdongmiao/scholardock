'use strict';

const { Worker, parentPort, workerData } = require('node:worker_threads');
const { AnnotationRepository, validAnnotations } = require('./annotation-repository');
const { JsonFiles } = require('./json-files');

// Transfer the initial snapshot once. Each subsequent edit crosses the thread
// boundary as a single record. If the worker exits unexpectedly before close(),
// respawn lazily from the latest durable disk snapshot on the next request.
function startAnnotationWorker(file, version, initial) {
  let sequence = 0;
  let worker = null;
  let closed = false;
  const pending = new Map();

  function spawn(seedVersion, seedSnapshot) {
    const instance = new Worker(__filename, {
      workerData: { file, version: seedVersion, initial: seedSnapshot },
    });

    function handleStop(error) {
      if (worker === instance) worker = null;
      const reason = error || new Error('批注存储进程已结束，请重试。');
      for (const entry of pending.values()) entry.reject(reason);
      pending.clear();
    }

    instance.on('error', (err) => handleStop(err));
    instance.on('exit', (code) => {
      if (closed) {
        handleStop(new Error('批注存储已关闭。'));
      } else if (code !== 0 || pending.size > 0 || worker === instance) {
        handleStop(new Error('批注存储进程异常退出，将在下次操作时自动恢复。'));
      }
    });
    instance.on('message', ({ id, value, error }) => {
      const entry = pending.get(id);
      if (!entry) return;
      pending.delete(id);
      if (error) entry.reject(new Error(error));
      else entry.resolve(value);
      if (!pending.size && worker === instance) instance.unref();
    });
    instance.unref();
    worker = instance;
    return instance;
  }

  spawn(version, initial);

  function ensureWorker() {
    if (closed) throw new Error('批注存储已关闭。');
    if (worker) return worker;
    const recoveryFiles = new JsonFiles();
    const recovered = recoveryFiles.read(file, { items: {}, tombstones: {} }, validAnnotations);
    recovered.tombstones ??= {};
    return spawn(recoveryFiles.versions.get(file), recovered);
  }

  function request(method, arg = undefined) {
    let active;
    try {
      active = ensureWorker();
    } catch (error) {
      return Promise.reject(error);
    }
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      active.postMessage({ id, method, arg });
      active.ref();
      pending.set(id, { resolve, reject });
    });
  }

  return {
    upsert: (record) => request('upsert', record),
    remove: (id) => request('remove', id),
    merge: (sources) => request('merge', sources),
    read: () => request('read'),
    flush: () => (closed && !worker ? Promise.resolve(null) : request('flush')),
    close: async () => {
      closed = true;
      const active = worker;
      worker = null;
      if (!active) return 0;
      return active.terminate();
    },
  };
}

if (parentPort && workerData?.file) {
  const { file, version, initial } = workerData;
  const files = new JsonFiles();
  files.versions.set(file, version);
  const repo = new AnnotationRepository(initial, (next) => files.write(file, next));
  parentPort.on('message', ({ id, method, arg }) => {
    try {
      const value = method === 'flush' ? null : repo[method](arg);
      parentPort.postMessage({ id, value });
    } catch (error) {
      parentPort.postMessage({ id, error: error.message });
    }
  });
}

module.exports = { startAnnotationWorker };
