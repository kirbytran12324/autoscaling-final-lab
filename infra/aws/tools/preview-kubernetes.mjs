import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { account, cluster, guardIdentity, profile, region } from './foundation-guards.mjs';
import { completedFixtureObjects, fixtureReportHash, fixtureRunId } from './preview-fixture.mjs';

const namespace = 'autoscaling-lab';
const ingress = 'metronome-archive';
const stack = `${namespace}/${ingress}`;
const hostname = 'aws.kirbymoto.me';
const controller = 'aws-load-balancer-controller';
const chartVersion = '3.6.2';
const chartSha256 = '9255bf39873b6cb31106dbe61dc87c3617bff4197783b5b94381811a13f99c3c';
const repository = 'https://aws.github.io/eks-charts';
const components = ['simulator', 'explorer-api', 'explorer-web'];
const workloads = components.map(component => `metronome-${component}`);
const web = 'metronome-explorer-web';
const readinessGate = 'target-health.elbv2.k8s.aws/';
const targetBindingResource = 'targetgroupbindings.elbv2.k8s.aws';
const controllerTags = {
  Lab: cluster,
  ManagedBy: controller,
  'elbv2.k8s.aws/cluster': cluster,
  'ingress.k8s.aws/stack': stack,
};

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

function sameValues(actual, expected) {
  if (!Array.isArray(actual) || !Array.isArray(expected) || actual.length !== expected.length) return false;
  const sortedExpected = [...expected].sort();
  return [...actual].sort().every((value, index) => value === sortedExpected[index]);
}

const handoffName = /^metronome-aws-handoff-[a-z0-9]{10}$/;

function isArchiveBinding(item) {
  return item.metadata.labels?.['ingress.k8s.aws/stack-namespace'] === namespace &&
    item.metadata.labels?.['ingress.k8s.aws/stack-name'] === ingress &&
    item.spec.serviceRef?.name === web && item.spec.serviceRef?.port === 80 && item.spec.targetType === 'ip';
}

function ownedBy(item, candidates) {
  return item.metadata.ownerReferences?.some(owner => owner.controller === true &&
    candidates.some(candidate => candidate.kind === owner.kind && candidate.metadata.name === owner.name &&
      candidate.metadata.uid === owner.uid));
}

export function guardNamespace(items, targetArns, publisher) {
  const fixture = completedFixtureObjects(items, publisher);
  const deployments = items.filter(item => item.kind === 'Deployment' && workloads.includes(item.metadata.name));
  const services = items.filter(item => item.kind === 'Service' && workloads.includes(item.metadata.name) &&
    item.spec.type === 'ClusterIP');
  const replicaSets = items.filter(item => item.kind === 'ReplicaSet' && ownedBy(item, deployments));
  for (const item of items) {
    const name = item.metadata.name;
    let known;
    switch (item.kind) {
      case 'Event':
        known = true;
        break;
      case 'ServiceAccount':
        known = (['default', 'metronome-explorer-api'].includes(name) || fixture.has(item)) && !item.secrets?.length;
        break;
      case 'ConfigMap':
        known = ['kube-root-ca.crt', 'metronome-explorer-web-runtime'].includes(name) ||
          handoffName.test(name) || fixture.has(item);
        break;
      case 'Service':
        known = services.includes(item);
        break;
      case 'Deployment':
        known = deployments.includes(item);
        break;
      case 'ReplicaSet':
        known = replicaSets.includes(item);
        break;
      case 'Pod':
        known = ownedBy(item, replicaSets) || fixture.has(item);
        break;
      case 'Job':
        known = fixture.has(item);
        break;
      case 'Endpoints':
        known = services.some(service => service.metadata.name === name);
        break;
      case 'EndpointSlice':
        known = ownedBy(item, services);
        break;
      case 'Ingress':
        known = name === ingress && item.spec.ingressClassName === 'alb' &&
          !item.metadata.annotations?.['alb.ingress.kubernetes.io/group.name'] &&
          item.spec.rules?.length === 1 && item.spec.rules[0].host === hostname &&
          item.spec.rules[0].http?.paths?.length === 1 &&
          item.spec.rules[0].http.paths[0].backend?.service?.name === web;
        break;
      case 'TargetGroupBinding':
        known = isArchiveBinding(item) &&
          (targetArns.has(item.spec.targetGroupARN) || (item.metadata.deletionTimestamp &&
            item.spec.targetGroupARN?.startsWith(`arn:aws:elasticloadbalancing:${region}:${account}:targetgroup/k8s-autoscal-`)));
        break;
      default:
        known = false;
    }
    requireValue(known, `Unreviewed Kubernetes object ${item.kind} ${namespace}/${name}. Review its data before retrying teardown.`);
    if (['Pod', 'Deployment', 'ReplicaSet', 'Job'].includes(item.kind)) {
      const pod = item.kind === 'Pod' ? item.spec : item.spec.template.spec;
      requireValue(!pod.volumes?.some(volume => volume.persistentVolumeClaim || volume.ephemeral || volume.hostPath || volume.csi),
        `Unreviewed storage on ${item.kind} ${namespace}/${name}.`);
    }
  }
}

function parseManifest(run, python, rendered) {
  return JSON.parse(run(python, ['-c', 'import json, sys, yaml; print(json.dumps(list(yaml.safe_load_all(sys.stdin))))'],
    { input: rendered })).filter(Boolean);
}

function receiptInfo(receiptPath) {
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8').replace(/^\uFEFF/, ''));
  const source = receipt?.sourceRelease;
  const runId = /^https:\/\/github\.com\/kirbytran12324\/autoscaling-final-lab\/actions\/runs\/([1-9][0-9]*)$/.exec(source?.workflowRun)?.[1];
  requireValue(runId && /^[a-f0-9]{40}$/.test(source.commit) && typeof source.workflowAttempt === 'string' &&
    /^[1-9][0-9]*$/.test(source.workflowAttempt), 'Specify a valid ECR receipt for a canonical repository workflow run.');
  return { receipt, runId };
}

function localExecutable(override, fallback, windowsPath) {
  if (override) return override;
  const path = fileURLToPath(new URL('../../../' + windowsPath, import.meta.url));
  if (process.platform === 'win32' && existsSync(path)) return path;
  return fallback;
}

export function createPreviewKubernetes({ run, aws, directory, log = console.log, sleep = delay }) {
  const kubectl = process.env.KUBECTL_BIN || 'kubectl';
  const helm = localExecutable(process.env.HELM_BIN, 'helm', '.validation/alb-tools/windows-amd64/helm.exe');
  const python = localExecutable(process.env.PYTHON_BIN, process.platform === 'win32' ? 'python' : 'python3',
    '.validation/manifest-venv/Scripts/python.exe');
  const config = resolve(directory, 'archive-kubeconfig.json');
  let connectedLab;

  const k = (...args) => {
    requireValue(connectedLab, 'Connect to the reviewed preview cluster first.');
    return run(kubectl, ['--kubeconfig', config, '--context', cluster, ...args]);
  };
  const get = (...args) => JSON.parse(k('--request-timeout=30s', 'get', ...args, '-o', 'json') || 'null');
  const h = (...args) => run(helm, ['--kubeconfig', config, '--kube-context', cluster, ...args]);

  function renderReceipt(receiptPath, settings, output) {
    const { receipt, runId } = receiptInfo(receiptPath);
    const source = receipt.sourceRelease;
    run(python, ['scripts/aws_ecr_release.py', 'overlay', receiptPath, '--commit', source.commit, '--run', runId,
      '--attempt', source.workflowAttempt, '--account', account, '--settings', settings, '--output', output]);
    return receipt;
  }

  function checkTools() {
    for (const [binary, args, override] of [
      [helm, ['version', '--short'], 'HELM_BIN'],
      [kubectl, ['version', '--client', '-o', 'json'], 'KUBECTL_BIN'],
    ]) {
      try {
        run(binary, args);
      } catch (error) {
        throw new Error(error.message + ' Set ' + override + ' to the full executable path.', {cause: error});
      }
    }
  }

  function verifyArchive(host, domain) {
    const result = run(python, ['scripts/verify-aws-archive.py', '--url', `https://${host}`,
      '--run-id', fixtureRunId, '--report-sha256', fixtureReportHash, '--connect-to', domain, '--allow-missing']);
    requireValue(result.startsWith(`Verified ${fixtureRunId},`) || result.startsWith(`Awaiting ${fixtureRunId} fixture`),
      'Unexpected archive verification response.');
    return result.startsWith(`Verified ${fixtureRunId},`);
  }

  function checkReceipt(receiptPath) {
    checkTools();
    run(python, ['-c', 'import yaml']);
    const scratch = mkdtempSync(join(directory, 'receipt-'));
    const settings = join(scratch, 'example.env');
    writeFileSync(settings, readFileSync('k8s/aws/archive/deployment.env.example', 'utf8').replaceAll('123456789012', account));
    checkImages(renderReceipt(receiptPath, settings, join(scratch, 'deployment.env')));
  }

  function checkImages(receipt) {
    for (const component of components) {
      const { imageDetails } = aws('ecr', 'describe-images', '--registry-id', account,
        '--repository-name', `metronome-${component}`, '--image-ids', `imageTag=${receipt.sourceRelease.commit}`);
      requireValue(imageDetails.length === 1 && receipt.images[component].endsWith(`@${imageDetails[0].imageDigest}`),
        `ECR did not confirm the reviewed image digest for ${component}.`);
    }
  }

  async function waitFor(description, check, attempts = 60) {
    log(`Waiting for ${description}.`);
    for (let attempt = 0; attempt < attempts; attempt++) {
      const result = check();
      if (result) return result;
      if (attempt + 1 < attempts) await sleep(5000);
    }
    throw new Error(`Timed out waiting for ${description}.`);
  }

  function connect(lab) {
    connectedLab = undefined;
    guardIdentity(aws('sts', 'get-caller-identity'));
    requireValue(lab?.account_id === account && lab.region === region && lab.cluster_name === cluster &&
      lab.cluster_arn === `arn:aws:eks:${region}:${account}:cluster/${cluster}` && /^vpc-[a-f0-9]{17}$/.test(lab.vpc_id),
    'Terraform output does not identify the reviewed preview cluster and VPC.');
    const actual = aws('eks', 'describe-cluster', '--name', cluster).cluster;
    requireValue(actual?.status === 'ACTIVE' && actual.arn === lab.cluster_arn && actual.name === cluster &&
      actual.resourcesVpcConfig?.vpcId === lab.vpc_id &&
      /^https:\/\/[a-z0-9.-]+\.eks\.amazonaws\.com$/i.test(actual.endpoint) &&
      /^[a-z0-9+/]+={0,2}$/i.test(actual.certificateAuthority?.data),
    'The live EKS cluster does not match the reviewed Terraform output.');
    writeFileSync(config, JSON.stringify({
      apiVersion: 'v1', kind: 'Config', 'current-context': cluster,
      clusters: [{ name: cluster, cluster: { server: actual.endpoint, 'certificate-authority-data': actual.certificateAuthority.data } }],
      contexts: [{ name: cluster, context: { cluster, user: cluster } }],
      users: [{ name: cluster, user: { exec: {
        apiVersion: 'client.authentication.k8s.io/v1beta1', command: process.env.AWS_BIN || 'aws',
        args: ['eks', 'get-token', '--cluster-name', cluster, '--region', region, '--profile', profile, '--output', 'json', '--no-cli-pager'],
        interactiveMode: 'Never',
      } } }],
    }), { mode: 0o600 });
    connectedLab = lab;
    return k;
  }

  function checkedRelease() {
    const releases = JSON.parse(h('list', '--all', '--namespace', 'kube-system', '--filter', `^${controller}$`, '-o', 'json'));
    requireValue(releases.length < 2, 'Unexpected Helm controller releases.');
    const release = releases[0];
    if (!release) return;
    const values = JSON.parse(h('get', 'values', controller, '--namespace', 'kube-system', '-o', 'json'));
    requireValue(release.name === controller && release.namespace === 'kube-system' &&
      release.chart === `${controller}-${chartVersion}` && values?.clusterName === cluster && values.region === region &&
      values.watchNamespace === namespace && values.vpcId === connectedLab.vpc_id && values.serviceAccount?.name === controller &&
      values.enableBackendSecurityGroup === false && values.enableServiceMutatorWebhook === false &&
      values.controllerConfig?.featureGates?.EnableServiceController === false,
    'The installed load balancer controller does not match the reviewed preview release.');
    return release;
  }

  function readAlbResources() {
    const { vpc_id: vpcId } = connectedLab;
    const loadBalancers = aws('elbv2', 'describe-load-balancers').LoadBalancers.filter(item => item.VpcId === vpcId);
    const groups = aws('elbv2', 'describe-target-groups').TargetGroups.filter(item => item.VpcId === vpcId);
    const arns = [...loadBalancers.map(item => item.LoadBalancerArn), ...groups.map(item => item.TargetGroupArn)];
    requireValue(loadBalancers.length <= 1 && arns.length <= 20, 'Unexpected load balancer or target group inventory in the preview VPC.');
    if (arns.length) {
      const { TagDescriptions } = aws('elbv2', 'describe-tags', '--resource-arns', ...arns);
      for (const arn of arns) {
        const entry = TagDescriptions.find(item => item.ResourceArn === arn);
        const tags = Object.fromEntries((entry?.Tags ?? []).map(tag => [tag.Key, tag.Value]));
        requireValue(Object.entries(controllerTags).every(([key, value]) => tags[key] === value),
          `Unreviewed load balancer resource in the preview VPC: ${arn}.`);
      }
    }
    requireValue(loadBalancers.every(item => item.Scheme === 'internal' && item.Type === 'application') &&
      groups.every(item => item.TargetType === 'ip' && (item.LoadBalancerArns ?? []).every(arn => arns.includes(arn))),
    'Load balancer or target group does not match the internal archive.');
    return { loadBalancers, groups };
  }

  function archiveBindings() {
    return get(targetBindingResource, '-n', namespace).items.filter(item => !item.metadata.deletionTimestamp &&
      isArchiveBinding(item));
  }

  function prepareOverlay({ archive_alb: alb, tournament_persistence: storage, certificateArn, receiptPath }) {
    requireValue(alb?.controller_service_account === controller &&
      sameValues(alb.private_subnet_ids, connectedLab.private_subnet_ids) && alb.private_subnet_ids.length === 2 &&
      storage?.namespace === namespace && storage.backend === 'dynamodb' && storage.region === region &&
      storage.service_accounts?.explorer === 'metronome-explorer-api' && storage.report_prefix === 'artifacts/sha256/',
    'Terraform outputs do not match the archive ALB and storage contract.');
    const overlayRoot = mkdtempSync(join(directory, 'archive-'));
    for (const path of ['base', 'explorer', join('aws', 'archive')]) {
      cpSync(join('k8s', path), join(overlayRoot, path), { recursive: true, filter: file => basename(file) !== 'deployment.env' });
    }
    const overlay = join(overlayRoot, 'aws', 'archive');
    const settings = join(overlayRoot, 'settings.env');
    writeFileSync(settings, [
      `APP_HOSTNAME=${hostname}`, `ALB_CERTIFICATE_ARN=${certificateArn}`,
      `ALB_SECURITY_GROUP_ID=${alb.security_group_id}`, `ALB_PRIVATE_SUBNET_IDS=${alb.private_subnet_ids.join(',')}`,
      `DYNAMODB_TABLE_NAME=${storage.table_name}`, `TOURNAMENT_REPORT_BUCKET=${storage.report_bucket}`, '',
    ].join('\n'));
    const receipt = renderReceipt(receiptPath, settings, join(overlay, 'deployment.env'));
    checkImages(receipt);
    const manifest = parseManifest(run, python, k('kustomize', overlay));
    const bootstrap = manifest.filter(item => ['Namespace', 'Service', 'Ingress'].includes(item.kind));
    const ids = manifest.map(item => {
      const name = item.metadata.name;
      return `${item.kind}/${item.kind === 'ConfigMap' && handoffName.test(name) ? 'metronome-aws-handoff' : name}`;
    });
    requireValue(sameValues(ids, [
      `Namespace/${namespace}`, `Ingress/${ingress}`, 'ServiceAccount/metronome-explorer-api',
      'ConfigMap/metronome-aws-handoff', 'ConfigMap/metronome-explorer-web-runtime',
      ...workloads.map(name => `Service/${name}`), ...workloads.map(name => `Deployment/${name}`),
    ]) &&
      manifest.every(item => item.kind === 'Namespace' || item.metadata.namespace === namespace),
    'The rendered archive overlay contains unexpected objects.');
    const save = (name, items) => {
      const path = join(overlayRoot, `${name}.json`);
      writeFileSync(path, JSON.stringify({ apiVersion: 'v1', kind: 'List', items }));
      return path;
    };
    log(`Reviewed archive settings for fixture import: ${join(overlay, 'deployment.env')}`);
    return { bootstrap: save('bootstrap', bootstrap), manifest: save('manifest', manifest), images: receipt.images };
  }

  async function up({ lab, archive_alb, tournament_persistence, certificateArn, receiptPath }) {
    if (connectedLab?.vpc_id !== lab.vpc_id) connect(lab);
    const rendered = prepareOverlay({ archive_alb, tournament_persistence, certificateArn, receiptPath });
    const release = checkedRelease();
    await waitFor('both EKS workers to be Ready', () => {
      const nodes = get('nodes').items;
      return nodes.length === 2 && nodes.every(node => node.status.conditions.some(condition => condition.type === 'Ready' && condition.status === 'True'));
    });
    const chartDir = mkdtempSync(join(directory, 'helm-'));
    run(helm, ['pull', controller, '--repo', repository, '--version', chartVersion, '--destination', chartDir]);
    const chart = join(chartDir, `${controller}-${chartVersion}.tgz`);
    requireValue(createHash('sha256').update(readFileSync(chart)).digest('hex') === chartSha256, 'Unexpected Helm chart checksum.');
    if (release?.status === 'uninstalling') throw new Error('The Helm controller is being removed. Finish teardown before trying setup again.');
    h('upgrade', '--install', controller, chart, '--namespace', 'kube-system', '--values', 'k8s/aws/controller/values.yaml',
      '--set-string', `vpcId=${lab.vpc_id}`, '--wait', '--timeout', '5m');
    await waitFor('the load balancer webhook', () => get('endpointslices', '-n', 'kube-system',
      '-l', 'kubernetes.io/service-name=aws-load-balancer-webhook-service').items.some(slice =>
      slice.endpoints.some(endpoint => endpoint.conditions?.ready && endpoint.addresses.length)));
    k('--request-timeout=30s', 'apply', '-f', rendered.bootstrap);
    await waitFor('the archive web target group binding', () => archiveBindings().length === 1);
    k('--request-timeout=30s', 'apply', '--dry-run=server', '-f', rendered.manifest);
    k('--request-timeout=30s', 'apply', '-f', rendered.manifest);
    for (const workload of workloads) {
      k('rollout', 'status', `deployment/${workload}`, '-n', namespace, '--timeout=5m');
    }
    const pods = get('pods', '-n', namespace).items.filter(pod => !pod.metadata.deletionTimestamp);
    for (const image of Object.values(rendered.images)) {
      requireValue(pods.some(pod => pod.status.conditions?.some(condition => condition.type === 'Ready' && condition.status === 'True') &&
        pod.spec.containers.some(container => container.image === image)), `No Ready archive pod uses ${image}.`);
    }
    const webPod = pods.find(pod => pod.spec.containers.some(container => container.image === rendered.images['explorer-web']) &&
      pod.spec.readinessGates?.some(gate => gate.conditionType.startsWith(readinessGate) &&
        pod.status.conditions?.some(condition => condition.type === gate.conditionType && condition.status === 'True')));
    requireValue(webPod, 'The explorer web pod is missing the healthy ALB readiness gate.');
    return waitFor('the internal HTTPS archive load balancer and healthy target', () => {
      const host = get(`ingress/${ingress}`, '-n', namespace).status?.loadBalancer?.ingress?.[0]?.hostname;
      if (!host) return;
      const { loadBalancers, groups } = readAlbResources();
      const alb = loadBalancers.find(item => item.DNSName === host && item.State?.Code === 'active');
      if (!alb) return;
      if (!sameValues(alb.SecurityGroups, [archive_alb.security_group_id]) ||
        !sameValues(alb.AvailabilityZones.map(zone => zone.SubnetId), archive_alb.private_subnet_ids)) return;
      const binding = archiveBindings().find(item => webPod.spec.readinessGates.some(gate => gate.conditionType === `${readinessGate}${item.metadata.name}`));
      const group = groups.find(item => item.TargetGroupArn === binding?.spec.targetGroupARN &&
        item.LoadBalancerArns?.includes(alb.LoadBalancerArn) && item.HealthCheckPath === '/health/ready');
      if (!group) return;
      const { Listeners } = aws('elbv2', 'describe-listeners', '--load-balancer-arn', alb.LoadBalancerArn);
      if (Listeners.length !== 1 || Listeners[0].Protocol !== 'HTTPS' || Listeners[0].Port !== 443 ||
        !Listeners[0].Certificates?.some(certificate => certificate.CertificateArn === certificateArn)) return;
      const { TargetHealthDescriptions } = aws('elbv2', 'describe-target-health', '--target-group-arn', group.TargetGroupArn);
      if (TargetHealthDescriptions.some(target => target.Target.Id === webPod.status.podIP &&
        target.Target.Port === 8080 && target.TargetHealth.State === 'healthy')) return alb.LoadBalancerArn;
    });
  }

  function checkNamespace(targetArns) {
    const archiveNamespace = get(`namespace/${namespace}`, '--ignore-not-found');
    if (archiveNamespace) {
      const resourceTypes = k('--request-timeout=30s', 'api-resources', '--namespaced=true', '--verbs=list', '-o', 'name')
        .trim().split(/\s+/).filter(Boolean);
      requireValue(resourceTypes.includes('persistentvolumeclaims') && resourceTypes.includes('jobs.batch'),
        'Kubernetes discovery did not include PVCs and Jobs.');
      const inventory = get([...new Set(resourceTypes)].join(','), '-n', namespace).items;
      guardNamespace(inventory, targetArns, connectedLab.fixture_publisher);
    }
    requireValue(get('persistentvolumes').items.length === 0, 'PersistentVolumes exist. Review their data before retrying teardown.');
    return archiveNamespace;
  }

  function assertSafeToRemove() {
    requireValue(connectedLab, 'Connect to the reviewed preview cluster first.');
    const release = checkedRelease();
    const existing = readAlbResources();
    const archiveNamespace = checkNamespace(new Set(existing.groups.map(item => item.TargetGroupArn)));
    requireValue(!(existing.loadBalancers.length || existing.groups.length) || release?.status === 'deployed',
      'The preview load balancer resources still exist and their controller is unavailable. Restore the controller before retrying teardown.');
    return { release, archiveNamespace };
  }

  async function down() {
    const { archiveNamespace } = assertSafeToRemove();
    if (archiveNamespace) {
      k('delete', `ingress/${ingress}`, '-n', namespace, '--ignore-not-found', '--wait=true', '--timeout=5m');
    }
    await waitFor('the controller to remove the archive ALB and target group', () => {
      const { loadBalancers, groups } = readAlbResources();
      return loadBalancers.length === 0 && groups.length === 0;
    });
    if (checkNamespace(new Set())) {
      k('delete', `namespace/${namespace}`, '--ignore-not-found', '--wait=true', '--timeout=5m');
    }
    if (checkedRelease()) {
      h('uninstall', controller, '--namespace', 'kube-system', '--wait', '--timeout', '5m');
    }
  }

  return { checkTools, checkReceipt, verifyArchive, connect, up, assertSafeToRemove, down };
}
