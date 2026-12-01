'use strict';
const {isDeepStrictEqual} = require('node:util');
const {ControlError} = require('./errors');
const {validateInput} = require('./config');
const {buildJob, jobName, slotOwner, SLOT} = require('./jobs');

const SELECTOR = 'app.kubernetes.io/managed-by=metronome-control';
const recordName = id => `mt-run-${id}`;
const decode = object => object ? JSON.parse(object.data.record) : null;
const terminal = (job, type) => job?.status?.conditions?.some(condition => condition.type === type && condition.status === 'True');
const runnerJobName = record => jobName(record.input.runId, 'runner', record.runnerAttempt || 1);
// The runner CLI exits with 75 when its simulator transport retry budget is exhausted.
const SIMULATOR_UNAVAILABLE = 75;

class RunManager {
  constructor(kube, config, {fetchImpl = fetch} = {}) {
    Object.assign(this, {kube, config, fetchImpl});
  }
  resource(name, record) {
    return {apiVersion: 'v1', kind: 'ConfigMap', metadata: {name, namespace: this.config.namespace,
      labels: {'app.kubernetes.io/managed-by': 'metronome-control', 'metronome.kind': 'record'}},
    data: {record: JSON.stringify(record)}};
  }
  async read(id) {
    const object = await this.kube.get('configmaps', recordName(id));
    if (!object) throw new ControlError(404, 'RUN_NOT_FOUND', 'Run was not found.');
    return {object, record: decode(object)};
  }
  async update(object, changes) {
    const next = {...decode(object), ...changes};
    return this.kube.replace('configmaps', object.metadata.name,
      {...object, data: {record: JSON.stringify(next)}});
  }
  async create(body) {
    const input = validateInput(body, this.config.maxConcurrency);
    const existing = await this.kube.get('configmaps', recordName(input.runId));
    if (existing) {
      if (!isDeepStrictEqual(decode(existing).input, input)) throw new ControlError(409, 'RUN_ID_CONFLICT', 'Run ID already has different settings.');
      return this.status(input.runId);
    }
    // Creation of this one name is the atomic admission operation, including
    // across API restarts. Its payload recovers a crash before registry creation.
    const record = {input, phase: 'pending', desired: 'running', runnerAttempt: 1, publisherAttempt: 1,
      createdAt: new Date().toISOString(), config: {
        namespace: this.config.namespace, image: this.config.image,
        stateClaim: this.config.stateClaim, archiveClaim: this.config.archiveClaim,
        secretName: this.config.secretName, simulatorUrl: this.config.simulatorUrl,
        rulesVersion: this.config.rulesVersion, simulatorVersion: this.config.simulatorVersion,
        statusPort: this.config.statusPort,
        ...(this.config.storageBackend === 'dynamodb' ? {
          storageBackend: 'dynamodb', tableName: this.config.tableName,
          region: this.config.region, reportBucket: this.config.reportBucket,
          runnerServiceAccount: this.config.runnerServiceAccount,
          publisherServiceAccount: this.config.publisherServiceAccount,
        } : {}),
      }};
    try { await this.kube.create('configmaps', this.resource(SLOT, record)); }
    catch (error) {
      if (error.status !== 409) throw error;
      const slot = decode(await this.kube.get('configmaps', SLOT));
      if (!slot || !isDeepStrictEqual(slot.input, input)) throw new ControlError(409, 'RUNNER_BUSY', 'Another tournament owns the runner.');
    }
    await this.reconcile();
    return this.status(input.runId);
  }
  async ensure(kind, name, body) {
    let existing = await this.kube.get(kind, name);
    if (!existing) {
      try { return await this.kube.create(kind, body); }
      catch (error) {
        if (error.status !== 409) throw error;
        existing = await this.kube.get(kind, name);
        if (!existing) throw error;
      }
    }
    if (existing.metadata.labels?.['app.kubernetes.io/managed-by'] !== 'metronome-control') {
      throw new ControlError(409, 'RESOURCE_CONFLICT', 'A resource with this name is not managed by the control service.');
    }
    return existing;
  }
  async ensureRecord(slot, reserved) {
    const {draining, ...record} = reserved;
    const slotUid = slot.metadata.uid;
    const name = recordName(record.input.runId);
    const object = draining ? (await this.read(record.input.runId)).object : await this.ensure('configmaps', name,
      this.resource(name, {...record, slotUid}));
    const saved = decode(object);
    if ((saved.slotUid && saved.slotUid !== slotUid) || saved.createdAt !== record.createdAt ||
        !isDeepStrictEqual(saved.input, record.input) || !isDeepStrictEqual(saved.config, record.config)) {
      throw new ControlError(409, 'RESOURCE_CONFLICT', 'The saved run does not belong to the runner slot.');
    }
    // Reservations made by older versions have no slot UID in the registry.
    return saved.slotUid ? object : this.update(object, {slotUid});
  }
  async ownsSlot(slot, object) {
    const latest = await this.kube.get('configmaps', object.metadata.name);
    if (latest?.metadata.resourceVersion !== object.metadata.resourceVersion) return false;
    const active = await this.kube.get('configmaps', SLOT);
    return active?.metadata.uid === slot.metadata.uid && active.metadata.resourceVersion === slot.metadata.resourceVersion &&
      !active.metadata.deletionTimestamp && !decode(active).draining;
  }
  assertJobOwner(job, slot, record, kind) {
    const labels = job.metadata.labels || {};
    const uid = slot.metadata.uid;
    const owners = job.metadata.ownerReferences || [];
    const legacy = !labels['metronome.slot-uid'] && owners.length === 0;
    if (!['runner', 'publish'].includes(kind) || labels['app.kubernetes.io/managed-by'] !== 'metronome-control' ||
        labels['metronome.run-id'] !== record.input.runId ||
        labels['metronome.kind'] !== kind || job.spec.template.spec.containers[0]?.image !== record.config.image ||
        (!legacy && (labels['metronome.slot-uid'] !== uid || owners.length !== 1 ||
          !Object.entries(slotOwner(uid)).every(([key, value]) => owners[0][key] === value)))) {
      throw new ControlError(409, 'RESOURCE_CONFLICT', 'The Job does not belong to the runner slot.');
    }
  }
  async ensureJob(slot, object, kind, attempt, suspended) {
    const record = decode(object);
    if (!await this.ownsSlot(slot, object)) return null;
    const body = buildJob(record.input, record.config, kind, attempt, slot.metadata.uid);
    let job = await this.ensure('jobs', body.metadata.name, body);
    this.assertJobOwner(job, slot, record, kind);
    if (job.metadata.deletionTimestamp) return null;
    // Job creation and admission are separate Kubernetes writes. A stale
    // creator can leave a suspended Job, but can't start it after slot drain.
    if (Boolean(job.spec.suspend) !== suspended) {
      if (!await this.ownsSlot(slot, object)) return null;
      job = await this.kube.patch('jobs', job.metadata.name,
        {metadata: {resourceVersion: job.metadata.resourceVersion}, spec: {suspend: suspended}});
    }
    return job;
  }
  async pods(name) {
    return (await this.kube.list('pods', `job-name=${name}`)).items || [];
  }
  async drainedJob(name, job) {
    if (job) {
      // Foreground deletion releases completed Pod mounts before publishing.
      if (!job.metadata.deletionTimestamp) await this.kube.delete('jobs', name, job.metadata);
      return false;
    }
    return (await this.pods(name)).length === 0;
  }
  async release(slot) { await this.kube.delete('configmaps', SLOT, slot.metadata); }
  async drainSlot(slot, record) {
    // Mark draining before checking for absent Jobs. An older worker that
    // observes ownership before this mark must already have created its Job.
    if (!decode(slot).draining) slot = await this.update(slot, {draining: true});
    const selector = `metronome.slot-uid=${slot.metadata.uid}`;
    const owned = (await this.kube.list('jobs', selector)).items || [];
    const jobs = new Map(owned.map(job => [job.metadata.name, job]));
    const names = [[runnerJobName(record), 'runner'], [jobName(record.input.runId, 'publish', record.publisherAttempt), 'publish']];
    for (const [name, kind] of names) {
      const job = jobs.get(name) || await this.kube.get('jobs', name);
      if (job) {
        this.assertJobOwner(job, slot, record, kind);
        jobs.set(name, job);
      }
    }
    for (const [name, job] of jobs) {
      this.assertJobOwner(job, slot, record, job.metadata.labels?.['metronome.kind']);
      await this.drainedJob(name, job);
    }
    if (jobs.size || (await this.kube.list('pods', selector)).items?.length) return;
    for (const [name] of names) if ((await this.pods(name)).length) return;
    await this.release(slot);
  }
  async logsFor(name) {
    const pods = await this.pods(name);
    const pod = pods.sort((a, b) => (b.metadata.creationTimestamp || '').localeCompare(a.metadata.creationTimestamp || ''))[0];
    if (!pod) return '';
    try { return await this.kube.logs(pod.metadata.name); }
    catch { return 'Logs are not available yet.'; }
  }
  async reconcile() {
    if (this.reconciling) return this.reconciling;
    this.reconciling = this.tick().finally(() => { this.reconciling = null; });
    return this.reconciling;
  }
  async tick() {
    const slot = await this.kube.get('configmaps', SLOT);
    if (!slot) return;
    const reserved = decode(slot);
    const id = reserved.input.runId;
    let object = await this.ensureRecord(slot, reserved);
    let record = decode(object);
    const set = async changes => { object = await this.update(object, changes); record = decode(object); };
    const runnerName = runnerJobName(record);
    let runner = await this.kube.get('jobs', runnerName);
    if (record.phase === 'completed' || record.desired === 'released') return this.drainSlot(slot, record);
    if (reserved.draining || record.interrupted || record.phase === 'failed' || record.phase === 'publication-failed') return;
    if (runner) this.assertJobOwner(runner, slot, record, 'runner');
    if (terminal(runner, 'Complete')) {
      await set({phase: 'publishing', runnerLogs: await this.logsFor(runnerName)});
    } else if (terminal(runner, 'Failed')) {
      const pods = await this.pods(runnerName);
      const last = pods.flatMap(pod => (pod.status?.containerStatuses || [])
        .filter(container => container.name === 'runner' && container.state?.terminated)
        .map(container => container.state.terminated))
        .sort((a, b) => (b.finishedAt || '').localeCompare(a.finishedAt || ''))[0];
      const interrupted = last?.exitCode === SIMULATOR_UNAVAILABLE;
      await set({phase: interrupted ? 'paused' : 'failed', interrupted, runnerLogs: await this.logsFor(runnerName),
        error: interrupted ? 'Simulator unavailable. Resume to continue from accepted results.' :
          'Runner Job failed. Inspect logs; persisted tournament failure and Pod failure may require different recovery.'});
      return;
    }
    if (record.phase === 'publishing') {
      if (!await this.drainedJob(runnerName, runner)) return;
      const pubName = jobName(id, 'publish', record.publisherAttempt);
      const publisher = await this.ensureJob(slot, object, 'publish', record.publisherAttempt, false);
      if (!publisher) return;
      if (terminal(publisher, 'Complete')) {
        const publisherLogs = await this.logsFor(pubName);
        let progress = record.progress;
        for (const line of publisherLogs.split('\n')) {
          try {
            const result = JSON.parse(line.slice(line.indexOf('{')));
            if (result.runId === id && result.archived === true && result.checkpoint?.stage === 'complete' &&
                Number.isInteger(result.checkpoint.acceptedResultCount)) progress = result.checkpoint;
          } catch { /* regular output line */ }
        }
        await set({phase: 'completed', error: null, publisherLogs, ...(progress ? {progress} : {})});
      }
      else if (terminal(publisher, 'Failed')) await set({phase: 'publication-failed',
        publisherLogs: await this.logsFor(pubName), error: 'Tournament finished, but archive publication failed. Publication can be retried.'});
      return;
    }
    const suspended = record.desired === 'paused';
    runner = await this.ensureJob(slot, object, 'runner', record.runnerAttempt || 1, suspended);
    if (!runner) return;
    const pods = await this.pods(runnerName);
    const active = pods.some(p => !['Succeeded', 'Failed'].includes(p.status?.phase));
    let phase = suspended ? (active ? 'pausing' : 'paused') : (active ? 'running' : 'pending');
    const snapshot = await this.snapshot(id);
    if (!suspended && snapshot?.stopping) phase = 'resuming';
    const progress = snapshot?.checkpoint || record.progress;
    if (record.phase !== phase || !isDeepStrictEqual(record.progress, progress)) await set({phase, ...(progress ? {progress} : {})});
  }
  async snapshot(id) {
    try {
      const response = await this.fetchImpl(new URL('/status', this.config.statusUrl), {
        headers: {authorization: `Bearer ${this.config.statusToken}`}, signal: AbortSignal.timeout(3000)});
      if (!response.ok) return null;
      const value = await response.json();
      return value.runId === id ? value : null;
    } catch { return null; }
  }
  async status(id) {
    validateInput({runId: id, mode: 'sample', seed: 'check', concurrency: 1}, this.config.maxConcurrency);
    const {record} = await this.read(id);
    const live = ['running', 'pausing', 'resuming'].includes(record.phase) ? await this.snapshot(id) : null;
    return {...record.input, phase: record.phase, createdAt: record.createdAt,
      error: record.error || null, jobName: runnerJobName(record), progress: live?.checkpoint || record.progress || null,
      snapshot: live, archiveReady: record.phase === 'completed'};
  }
  async list() {
    const objects = (await this.kube.list('configmaps', SELECTOR)).items || [];
    return objects.filter(object => object.metadata.name.startsWith('mt-run-'))
      .map(object => { const record = decode(object); return {...record.input, phase: record.phase,
        createdAt: record.createdAt, archiveReady: record.phase === 'completed'}; })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  async action(id, action) {
    const slot = await this.kube.get('configmaps', SLOT);
    if (decode(slot)?.input.runId !== id || decode(slot).draining) throw new ControlError(409, 'RUN_NOT_ACTIVE', 'This run does not own the runner.');
    const {object, record} = await this.read(id);
    if (record.slotUid && record.slotUid !== slot.metadata.uid) throw new ControlError(409, 'RUN_NOT_ACTIVE', 'This run does not own the runner.');
    if (['pause', 'resume'].includes(action)) {
      if (!['pending', 'running', 'pausing', 'paused', 'resuming'].includes(record.phase)) {
        throw new ControlError(409, 'INVALID_TRANSITION', 'Only an unfinished tournament can be paused or resumed.');
      }
      if (action === 'resume' && record.interrupted) {
        const name = runnerJobName(record);
        const job = await this.kube.get('jobs', name);
        if (job) this.assertJobOwner(job, slot, record, 'runner');
        if (!await this.drainedJob(name, job)) {
          throw new ControlError(409, 'RUNNER_DRAINING', 'Previous runner is being removed. Retry after its Pods terminate.');
        }
        await this.update(object, {desired: 'running', phase: 'resuming', interrupted: false,
          runnerAttempt: (record.runnerAttempt || 1) + 1, error: null});
      } else await this.update(object, {desired: action === 'pause' ? 'paused' : 'running'});
    } else if (action === 'retry-publication') {
      if (record.phase !== 'publication-failed') throw new ControlError(409, 'INVALID_TRANSITION', 'Publication has not failed.');
      const name = jobName(id, 'publish', record.publisherAttempt);
      const job = await this.kube.get('jobs', name);
      if (job) this.assertJobOwner(job, slot, record, 'publish');
      if (!await this.drainedJob(name, job)) {
        throw new ControlError(409, 'PUBLICATION_DRAINING', 'Previous publisher is being removed. Retry after its Pods terminate.');
      }
      await this.update(object, {phase: 'publishing', publisherAttempt: record.publisherAttempt + 1, error: null});
    } else if (action === 'release-failed') {
      if (record.phase !== 'failed') throw new ControlError(409, 'INVALID_TRANSITION', 'Only a failed runner can release its slot.');
      await this.update(object, {desired: 'released'});
    } else throw new ControlError(404, 'NOT_FOUND', 'Unknown run action.');
    await this.reconcile();
    return this.status(id);
  }
  async logs(id) {
    const {record} = await this.read(id);
    const publisher = ['publishing', 'publication-failed', 'completed'].includes(record.phase);
    const current = await this.logsFor(publisher ? jobName(id, 'publish', record.publisherAttempt) : runnerJobName(record));
    return {logs: [record.runnerLogs || '', publisher ? record.publisherLogs || '' : '', current].filter(Boolean).join('\n')};
  }
}

module.exports = {RunManager, SLOT, recordName};
