'use strict';

const SLOT = 'metronome-runner-slot';

function jobName(runId, kind = 'runner', attempt = 1) { return `mt-${kind}-${runId}-${attempt}`; }

function slotOwner(uid) { return {apiVersion: 'v1', kind: 'ConfigMap', name: SLOT, uid}; }

function buildJob(run, config, kind = 'runner', attempt = 1, slotUid) {
  const publisher = kind === 'publish';
  const database = config.storageBackend === 'dynamodb';
  const labels = {'app.kubernetes.io/managed-by': 'metronome-control',
    'metronome.run-id': run.runId, 'metronome.kind': kind,
    ...(slotUid ? {'metronome.slot-uid': slotUid} : {})};
  const env = {TOURNAMENT_RUN_ID: run.runId, TOURNAMENT_MODE: run.mode,
    TOURNAMENT_SEED: run.seed, RUNNER_CONCURRENCY: String(run.concurrency),
    ...(!database ? {TOURNAMENT_STATE_ROOT: '/state'} : {}), SIMULATOR_BASE_URL: config.simulatorUrl,
    RULES_VERSION: config.rulesVersion, SIMULATOR_VERSION: config.simulatorVersion,
    SIMULATOR_IMAGE: config.image};
  if (database) Object.assign(env, {TOURNAMENT_STORAGE_BACKEND: 'dynamodb',
    DYNAMODB_TABLE_NAME: config.tableName, AWS_REGION: config.region,
    TOURNAMENT_REPORT_BUCKET: config.reportBucket});
  if (publisher && !database) env.TOURNAMENT_ARCHIVE_ROOT = '/archive';
  if (!publisher) env.RUNNER_STATUS_PORT = String(config.statusPort);
  const container = {name: kind, image: config.image, imagePullPolicy: 'IfNotPresent',
    command: ['node'], args: [publisher ? 'src/publish-cli.js' : 'src/runner-cli.js'],
    env: Object.entries(env).map(([name, value]) => ({name, value})),
    securityContext: {allowPrivilegeEscalation: false, readOnlyRootFilesystem: true,
      capabilities: {drop: ['ALL']}},
    resources: {requests: {cpu: '100m', memory: '128Mi'}, limits: {cpu: '1', memory: '1Gi'}},
    volumeMounts: database ? [] : [{name: 'state', mountPath: '/state', readOnly: publisher}]};
  const volumes = database ? [] : [{name: 'state', persistentVolumeClaim: {claimName: config.stateClaim, readOnly: publisher}}];
  if (publisher && !database) {
    container.volumeMounts.push({name: 'archive', mountPath: '/archive'});
    volumes.push({name: 'archive', persistentVolumeClaim: {claimName: config.archiveClaim}});
  } else if (!publisher) {
    if (database) container.env.push({name: 'POD_UID', valueFrom: {fieldRef: {fieldPath: 'metadata.uid'}}});
    container.env.push({name: 'RUNNER_STATUS_TOKEN', valueFrom: {
      secretKeyRef: {name: config.secretName, key: 'runner-status-token'}}});
    container.ports = [{name: 'status', containerPort: config.statusPort}];
  }
  return {apiVersion: 'batch/v1', kind: 'Job', metadata: {name: jobName(run.runId, kind, attempt),
    namespace: config.namespace, labels, ...(slotUid ? {ownerReferences: [slotOwner(slotUid)]} : {})},
  spec: {completions: 1, parallelism: 1, suspend: true, backoffLimit: 2, podReplacementPolicy: 'Failed',
    template: {metadata: {labels}, spec: {restartPolicy: 'Never',
      ...(database ? {serviceAccountName: publisher ? config.publisherServiceAccount : config.runnerServiceAccount} : {}),
      automountServiceAccountToken: false, terminationGracePeriodSeconds: 180,
      securityContext: {runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000,
        fsGroup: 1000, seccompProfile: {type: 'RuntimeDefault'}}, containers: [container], volumes}}}};
}

module.exports = {buildJob, jobName, slotOwner, SLOT};
