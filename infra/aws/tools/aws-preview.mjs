#!/usr/bin/env node
import {Resolver} from 'node:dns/promises';
import {closeSync, mkdirSync, mkdtempSync, openSync, unlinkSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {execute, guardAdminCidr, main as destroyLab} from './aws-lab.mjs';
import {account, cluster, guardIdentity, profile, region} from './foundation-guards.mjs';
import {createPreviewKubernetes} from './preview-kubernetes.mjs';
import {createPreviewTerraform, flowLogAddress, flowLogArn, flowLogName, flowLogOwnershipTags,
  previewHostname as hostname} from './preview-terraform.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const originGroupPrefix = 'CloudFront-VPCOrigins-Service-SG';
const curl = process.platform === 'win32' ? 'curl.exe' : 'curl';
const dnsResolver = new Resolver({timeout: 3_000, tries: 2});
const normalizeDnsName = name => name.toLowerCase().replace(/\.$/, '');
const usage = 'Usage: node infra/aws/tools/aws-preview.mjs up|down --confirm-account=206690614118 [--admin-ipv4-cidr=<public-IPv4>/32] [--receipt=<file>]';

export function parseArguments([command, ...flags]) {
  if (!['up', 'down'].includes(command)) throw new Error(usage);
  const options = new Map();
  for (const flag of flags) {
    const match = /^--(confirm-account|admin-ipv4-cidr|receipt)=(.+)$/.exec(flag);
    if (!match || options.has(match[1])) throw new Error(usage);
    options.set(match[1], match[2]);
  }
  if (options.get('confirm-account') !== account) throw new Error(usage);
  if (command === 'down' && options.has('receipt')) throw new Error(usage);
  return {
    command,
    adminCidr: options.has('admin-ipv4-cidr') ? guardAdminCidr(options.get('admin-ipv4-cidr')) : undefined,
    receiptPath: resolve(options.get('receipt') ?? join(root, '.validation/ecr-release.json')),
  };
}

export function resolveAdminCidr(adminCidr, run) {
  if (adminCidr) return adminCidr;
  try {
    const address = run(curl, ['--disable', '--ipv4', '--fail', '--silent', '--show-error',
      '--max-time', '10', '--max-filesize', '64', 'https://checkip.amazonaws.com']).trim();
    return guardAdminCidr(address + '/32');
  } catch (error) {
    throw new Error('Could not detect your public IPv4 via checkip.amazonaws.com. Retry or supply --admin-ipv4-cidr=<public-IPv4>/32.',
      {cause: error});
  }
}

export async function resolvePublicNameservers(name, run, lookup = hostname => dnsResolver.resolveNs(hostname)) {
  try {
    return await lookup(name);
  } catch {
    try {
      const url = 'https://dns.google/resolve?type=NS&name=' + encodeURIComponent(name);
      const response = JSON.parse(run(curl, ['--disable', '--fail', '--silent', '--show-error',
        '--max-time', '10', '--max-filesize', '16384', url]));
      const records = response.Answer?.filter(record => record.type === 2 && typeof record.data === 'string' &&
        normalizeDnsName(record.name) === normalizeDnsName(name));
      if (response.Status !== 0 || !records?.length) throw new Error('No public NS records returned.');
      return records.map(record => record.data);
    } catch (error) {
      throw new Error('Could not verify public DNS delegation for ' + name + '.', {cause: error});
    }
  }
}

function awsCommands(run, awsRegion) {
  return (...args) => JSON.parse(run('aws', [
    ...args, '--profile', profile, '--region', awsRegion, '--output', 'json', '--no-cli-pager',
  ]));
}

function localLabIdentity(state, aws) {
  const vpc = state.find(resource => resource.address === 'aws_vpc.lab')?.values.id;
  const recorded = state.find(resource => resource.address === 'aws_eks_cluster.lab')?.values;
  if (!aws('eks', 'list-clusters').clusters.includes(cluster)) return {vpc};
  const live = aws('eks', 'describe-cluster', '--name', cluster).cluster;
  const arn = `arn:aws:eks:${region}:${account}:cluster/${cluster}`;
  if (!vpc || !recorded || live.arn !== arn || live.arn !== recorded.arn || live.resourcesVpcConfig.vpcId !== vpc) {
    throw new Error('The live EKS cluster does not match the local lab state.');
  }
  const publisher = state.find(resource =>
    resource.address === 'aws_eks_pod_identity_association.tournament["publisher"]')?.values;
  return {vpc, lab: {account_id: account, region, cluster_name: cluster, cluster_arn: arn, vpc_id: vpc,
    fixture_publisher: publisher?.cluster_name === cluster && publisher.namespace === 'autoscaling-lab' ?
      publisher.service_account : undefined}};
}

function attachedInterfaces(aws, vpc) {
  return aws('ec2', 'describe-network-interfaces', '--filters', `Name=vpc-id,Values=${vpc}`).NetworkInterfaces;
}

function isCloudShell(eni) {
  return /cloudshell/i.test(eni.Description ?? '') ||
    eni.TagSet?.some(tag => tag.Key === 'ManagedByCloudShell') ||
    eni.Groups?.some(group => group.GroupName === `${cluster}-cloudshell`);
}

function cloudFrontGroups(aws, vpc) {
  return aws('ec2', 'describe-security-groups', '--filters',
    'Name=vpc-id,Values=' + vpc, 'Name=group-name,Values=' + originGroupPrefix + '*').SecurityGroups;
}

function canAdoptFlowLogGroup(aws, labState) {
  if (labState.some(resource => resource.address === flowLogAddress)) return false;
  const {logGroups} = aws('logs', 'describe-log-groups', '--log-group-name-prefix', flowLogName);
  const group = logGroups.find(item => item.logGroupName === flowLogName);
  if (!group) return false;
  const {tags} = aws('logs', 'list-tags-for-resource', '--resource-arn', flowLogArn);
  const owned = isDeepStrictEqual(tags, flowLogOwnershipTags) && group.retentionInDays === 7;
  const createdRecently = group.creationTime >= Date.now() - 7 * 86_400_000;
  const recreated = tags && Object.keys(tags).length === 0 && group.retentionInDays === undefined &&
    (createdRecently || group.storedBytes === 0);
  const {FlowLogs} = aws('ec2', 'describe-flow-logs', '--filter', 'Name=log-group-name,Values=' + flowLogName);
  if (group.logGroupArn !== flowLogArn || group.logGroupClass !== 'STANDARD' || group.kmsKeyId ||
      group.deletionProtectionEnabled || group.metricFilterCount || group.retentionPolicyName ||
      !(owned || recreated) || FlowLogs.length) {
    throw new Error('Review the existing ' + flowLogName + ' log group before continuing.');
  }
  return true;
}

async function waitForOriginRelease(aws, vpc, sleep) {
  if (!vpc) return;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (!cloudFrontGroups(aws, vpc).length && !attachedInterfaces(aws, vpc).some(eni => eni.Groups?.some(
      group => group.GroupName?.startsWith(originGroupPrefix)
    ))) return;
    await sleep(5_000);
  }
  throw new Error('CloudFront still has network resources in the lab VPC. Retry shutdown after AWS releases them.');
}

async function checkCertificates(aws, globalAws, edge, nameservers) {
  const zone = edge.find(resource => resource.address === 'aws_route53_zone.app')?.values;
  if (zone?.name?.replace(/\.$/, '') !== hostname || !zone.zone_id || zone.name_servers?.length !== 4) {
    throw new Error('The local edge state must contain the delegated preview hosted zone.');
  }
  const records = globalAws('route53', 'list-resource-record-sets', '--hosted-zone-id', zone.zone_id).ResourceRecordSets;
  if (records.some(record => record.Name === `${hostname}.` && ['A', 'AAAA'].includes(record.Type))) {
    throw new Error('The dashboard already has public DNS records. Review its deployment before starting a restricted preview.');
  }
  const normalize = values => values.map(normalizeDnsName).sort();
  if (JSON.stringify(normalize(await nameservers(hostname))) !== JSON.stringify(normalize(zone.name_servers))) {
    throw new Error('Public DNS does not delegate to the hosted zone in local edge state.');
  }
  const certificate = (where, awsApi) => {
    const arn = edge.find(resource => resource.address === `aws_acm_certificate.site["${where}"]`)?.values.arn;
    if (!arn?.startsWith(`arn:aws:acm:${where}:${account}:certificate/`)) {
      throw new Error(`The edge state must contain the ${where} certificate.`);
    }
    const info = awsApi('acm', 'describe-certificate', '--certificate-arn', arn).Certificate;
    if (info.Status !== 'ISSUED' || info.DomainName !== hostname) {
      throw new Error(`The ${where} certificate must be issued for ${hostname}.`);
    }
    return arn;
  };
  return {origin: certificate(region, aws), viewer: certificate('us-east-1', globalAws)};
}

function checkDistribution(globalAws, edge, originArn, viewerCertificate) {
  const resourceId = address => edge.find(resource => resource.address === address)?.values.id;
  const distributionId = resourceId('aws_cloudfront_distribution.app[0]');
  const originId = resourceId('aws_cloudfront_vpc_origin.app[0]');
  if (!originId || !distributionId) throw new Error('The preview is missing its recorded distribution or VPC origin.');
  const {Distribution: distribution} = globalAws('cloudfront', 'get-distribution', '--id', distributionId);
  const {VpcOrigin: origin} = globalAws('cloudfront', 'get-vpc-origin', '--id', originId);
  const configuration = distribution.DistributionConfig;
  const expectedWaf = edge.find(resource => resource.address === 'aws_wafv2_web_acl.dashboard[0]')?.values.arn;
  if (distribution.Status !== 'Deployed' || !configuration.Enabled || !expectedWaf ||
      configuration.WebACLId !== expectedWaf || configuration.Aliases.Items?.join(',') !== hostname ||
      configuration.ViewerCertificate.ACMCertificateArn !== viewerCertificate ||
      configuration.Origins.Items?.length !== 1 ||
      configuration.Origins.Items[0].VpcOriginConfig?.VpcOriginId !== originId ||
      origin.Status !== 'Deployed' || origin.VpcOriginEndpointConfig.Arn !== originArn ||
      origin.VpcOriginEndpointConfig.OriginProtocolPolicy !== 'https-only' ||
      origin.VpcOriginEndpointConfig.HTTPSPort !== 443 || !/^d[a-z0-9]+\.cloudfront\.net$/.test(distribution.DomainName)) {
    throw new Error('The live CloudFront preview does not match the reviewed distribution, certificate, WAF, and ALB.');
  }
  return distribution.DomainName;
}

async function smokePreview(kube, distributionDomain, sleep) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      return kube.verifyArchive(hostname, distributionDomain);
    } catch (error) {
      if (attempt === 7) throw new Error('The CloudFront smoke test failed from your current IPv4 address. ' + error.message);
      await sleep(5_000);
    }
  }
}

export async function runPreview(options, {
  tf, kube, aws, globalAws, run, labDestroy = destroyLab,
  nameservers = name => resolvePublicNameservers(name, run), sleep = delay, log = console.log,
}) {
  guardIdentity(aws('sts', 'get-caller-identity'));
  tf.initialize();
  const currentLab = tf.labState();
  const {vpc, lab: liveLab} = localLabIdentity(currentLab, aws);
  const currentEdge = tf.edgeState();
  if (options.command === 'up') {
    run(curl, ['--version']);
    const certs = await checkCertificates(aws, globalAws, currentEdge, nameservers);
    await kube.checkReceipt(options.receiptPath);
    const adoptFlowLogGroup = canAdoptFlowLogGroup(aws, currentLab);
    if (adoptFlowLogGroup) log('Reusing the lab VPC flow log group with seven-day retention.');
    log('Setting up the EKS lab.');
    const outputs = tf.upLab({adoptFlowLogGroup});
    await kube.connect(outputs.lab);
    log('Rolling out the internal archive dashboard.');
    const alb = await kube.up({...outputs, certificateArn: certs.origin, receiptPath: options.receiptPath});
    log('Setting up the restricted CloudFront preview.');
    tf.upEdge(alb);
    const domain = checkDistribution(globalAws, tf.edgeState(), alb, certs.viewer);
    const originGroups = cloudFrontGroups(aws, outputs.lab.vpc_id);
    if (originGroups.length !== 1) throw new Error('Expected one CloudFront service-managed security group in the lab VPC.');
    tf.setOriginGroup(originGroups[0].GroupId);
    const verified = await smokePreview(kube, domain, sleep);
    log(verified ? 'Restricted preview is ready. The known fixture and report digest passed through CloudFront.' :
      'Restricted preview infrastructure is ready. The known fixture has not been imported, so archive verification is pending.');
    log(`CloudFront connection target for ${hostname} HTTPS tests is ${domain}.`);
    return;
  }

  if (vpc && attachedInterfaces(aws, vpc).some(isCloudShell)) {
    throw new Error('Remove the lab VPC CloudShell environment in the AWS console. Retry shutdown after AWS releases its network interface.');
  }
  if (liveLab) {
    log('Checking that the archive workloads can be safely removed.');
    kube.checkTools();
    tf.ensureAdminAccess();
    await kube.connect(liveLab);
    await kube.assertSafeToRemove();
  }
  if (currentLab.some(resource =>
    resource.address === 'aws_vpc_security_group_ingress_rule.archive_alb_from_cloudfront[0]' &&
    resource.values.referenced_security_group_id
  )) tf.setOriginGroup(null);
  log('Removing the CloudFront preview and waiting for its VPC connections.');
  tf.downEdge();
  await waitForOriginRelease(aws, vpc, sleep);
  if (liveLab) {
    log('Removing the archive Ingress, its load balancer, and the controller.');
    await kube.down();
  }
  log('Running the guarded lab teardown.');
  await labDestroy(['destroy', '--confirm-account=' + account, '--include-app-infrastructure',
    '--admin-ipv4-cidr=' + options.adminCidr], run);
  log('Waiting for delayed VPC Flow Logs delivery before checking the exact lab log group.');
  await sleep(30_000);
  if (canAdoptFlowLogGroup(aws, [])) {
    throw new Error(`The ${flowLogName} log group exists after teardown. Review and export required logs before deleting this group explicitly, or reuse it on the next preview.`);
  }
  log('Temporary preview shutdown is complete. Retained storage and DNS can still incur charges.');
}

export async function main(args = process.argv.slice(2), run = execute) {
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage);
    return;
  }
  const parsed = parseArguments(args);
  const validationDir = join(root, '.validation');
  mkdirSync(validationDir, {recursive: true});
  const lock = join(validationDir, 'aws-preview-lifecycle.lock');
  let handle;
  try {
    handle = openSync(lock, 'wx');
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error('A preview lifecycle lock already exists. Confirm no lifecycle process is running before removing the lock.');
  }
  try {
    const options = {...parsed, adminCidr: resolveAdminCidr(parsed.adminCidr, run)};
    const directory = mkdtempSync(join(validationDir, 'aws-preview-'));
    const aws = awsCommands(run, region);
    const globalAws = awsCommands(run, 'us-east-1');
    const tf = createPreviewTerraform({run, directory, adminCidr: options.adminCidr, log: console.log});
    const kube = createPreviewKubernetes({run, aws, directory, log: console.log});
    await runPreview(options, {tf, kube, aws, globalAws, run});
  } finally {
    closeSync(handle);
    unlinkSync(lock);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { await main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
