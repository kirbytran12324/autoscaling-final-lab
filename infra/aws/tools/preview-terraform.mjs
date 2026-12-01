import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {guardAdminCidr} from './aws-lab.mjs';
import {account, cluster, guardState, isAllowedLabAddress, region, resources} from './foundation-guards.mjs';

export const previewHostname = 'aws.kirbymoto.me';
export const flowLogAddress = 'aws_cloudwatch_log_group.vpc_flow';
export const flowLogName = '/metronome/lab/vpc-flow';
export const flowLogArn = 'arn:aws:logs:' + region + ':' + account + ':log-group:' + flowLogName;
const flowLogTags = {Name: 'metronome-lab-vpc-flow'};
export const flowLogOwnershipTags = {...flowLogTags, Lab: cluster, ManagedBy: 'Terraform'};
const eksAddress = 'aws_eks_cluster.lab';
const originRuleAddress = 'aws_vpc_security_group_ingress_rule.archive_alb_from_cloudfront[0]';
const originGroupAddress = 'aws_security_group.archive_alb[0]';
const bootstrapPrefixListAddress = 'data.aws_ec2_managed_prefix_list.cloudfront_origin[0]';
const bootstrapPrefixListName = 'com.amazonaws.global.cloudfront.origin-facing';
const previewIpSetAddress = 'aws_wafv2_ip_set.preview[0]';
const previewAclAddress = 'aws_wafv2_web_acl.dashboard[0]';
const previewName = 'metronome-' + previewHostname.replaceAll('.', '-');
const previewAddresses = new Set([
  'aws_cloudfront_vpc_origin.app[0]',
  'aws_cloudfront_origin_request_policy.static[0]',
  'aws_cloudfront_distribution.app[0]',
  previewIpSetAddress,
  previewAclAddress,
]);
const dashboardAddresses = [
  'aws_route53_record.dashboard["A"]',
  'aws_route53_record.dashboard["AAAA"]',
];
const protectedEdgeAddresses = [
  'aws_route53_zone.app',
  'aws_route53_record.certificate[0]',
  ...[region, 'us-east-1'].flatMap(r => [
    'aws_acm_certificate.site["' + r + '"]',
    'aws_acm_certificate_validation.site["' + r + '"]',
  ]),
];
const edgeAddresses = new Set([...previewAddresses, ...dashboardAddresses, ...protectedEdgeAddresses]);
const optionalEdgeAddresses = new Set([...previewAddresses, ...dashboardAddresses]);
const clusterComputedFields = [
  ['arn'], ['certificate_authority'], ['cluster_id'], ['created_at'], ['endpoint'], ['id'],
  ['identity'], ['platform_version'], ['status'], ['vpc_config', 0, 'cluster_security_group_id'],
  ['vpc_config', 0, 'vpc_id'], ['kubernetes_network_config', 0, 'service_ipv6_cidr'],
];

const valuesAt = (state, address) => state.find(item => item.address === address)?.values;
const deny = message => { throw new Error(message); };

function guardEdgeState(state) {
  const managed = resources(state.values?.root_module).filter(item => item.mode === 'managed');
  for (const item of managed) {
    if (!edgeAddresses.has(item.address)) deny('Unreviewed edge state resource: ' + item.address);
    const values = item.values;
    const owner = values.arn?.startsWith('arn:aws:') && values.arn.split(':')[4];
    if (owner && owner !== account) deny('Unexpected edge resource account: ' + item.address);
    const expectedRegion = item.address.endsWith('["' + region + '"]') ? region : 'us-east-1';
    if (values.region && values.region !== expectedRegion) deny('Unexpected edge Region: ' + item.address);
    const tags = values.tags_all ?? values.tags;
    if (tags && (tags.Lab !== cluster || tags.ManagedBy !== 'Terraform')) {
      deny('Missing edge resource ownership tags: ' + item.address);
    }
  }
  const zone = valuesAt(managed, 'aws_route53_zone.app');
  if (zone && (zone.name?.replace(/\.$/, '') !== previewHostname || zone.vpc?.length)) {
    deny('The edge state must own the expected public dashboard hosted zone.');
  }
  for (const item of managed) {
    if (item.type === 'aws_acm_certificate' && item.values.domain_name !== previewHostname) {
      deny('Unexpected edge certificate hostname: ' + item.address);
    }
    if (item.type === 'aws_route53_record' && (!zone || item.values.zone_id !== zone.zone_id)) {
      deny('Unexpected edge DNS record zone: ' + item.address);
    }
    if (dashboardAddresses.includes(item.address) && item.values.name?.replace(/\.$/, '') !== previewHostname) {
      deny('Unexpected dashboard alias name: ' + item.address);
    }
    if (item.address === previewIpSetAddress && !validPreviewIpSet(item.values)) {
      deny('The edge state must own the reviewed CloudFront preview IP set.');
    }
  }
  return managed;
}

function requireEdgeFoundation(state) {
  if (protectedEdgeAddresses.some(address => !valuesAt(state, address))) {
    deny('Complete the delegated zone and both validated certificates before managing the preview.');
  }
}

function changesIn(plan, {target, adoptFlowLogGroup}) {
  const allowTargeted = Boolean(target);
  if (plan.errored || (!allowTargeted && plan.complete === false) ||
      plan.deferred_changes?.length || plan.action_invocations?.length) {
    deny('Terraform did not produce a reviewable lifecycle plan.');
  }
  const managed = (plan.resource_changes ?? []).filter(resource => resource.mode !== 'data');
  if (managed.some(item => item.previous_address || item.deposed || (item.change.importing && !adoptFlowLogGroup))) {
    deny('State moves, imports and deposed resources require a separate Terraform plan.');
  }
  return managed.filter(item => item.change.importing || !isDeepStrictEqual(item.change.actions, ['no-op']));
}

function isFlowLogImport(item) {
  const {before, after, actions, importing} = item.change;
  if (item.address !== flowLogAddress || !isDeepStrictEqual(importing, {id: flowLogName}) ||
      !(isDeepStrictEqual(actions, ['no-op']) || isDeepStrictEqual(actions, ['update'])) ||
      before?.id !== flowLogName || before.name !== flowLogName || before.arn !== flowLogArn ||
      before.region !== region || before.log_group_class !== 'STANDARD' ||
      before.kms_key_id || before.deletion_protection_enabled || before.skip_destroy ||
      after?.retention_in_days !== 7 || !isDeepStrictEqual(after.tags, flowLogTags) ||
      !isDeepStrictEqual(after.tags_all, flowLogOwnershipTags)) return false;
  const owned = before.retention_in_days === 7 && isDeepStrictEqual(before.tags_all, flowLogOwnershipTags);
  const recreated = before.retention_in_days === 0 && !Object.keys(before.tags ?? {}).length &&
    !Object.keys(before.tags_all ?? {}).length;
  if (!owned && !recreated) return false;
  const current = {...before, retention_in_days: after.retention_in_days, tags: after.tags, tags_all: after.tags_all};
  return isDeepStrictEqual(current, after);
}

function parentAt(object, path) {
  return path.slice(0, -1).reduce((value, key) => value?.[key], object);
}

function updateOnly(change, path, expected, computedFields) {
  const before = structuredClone(change.before);
  const after = structuredClone(change.after);
  const key = path.at(-1);
  const destination = parentAt(after, path);
  const original = parentAt(before, path);
  if (!destination || !original || !isDeepStrictEqual(destination[key], expected)) return false;
  original[key] = expected;
  for (const field of computedFields) {
    const property = field.at(-1);
    if (!parentAt(change.after_unknown, field)?.[property]) continue;
    const beforeParent = parentAt(before, field);
    const afterParent = parentAt(after, field);
    if (beforeParent) delete beforeParent[property];
    if (afterParent) delete afterParent[property];
  }
  return isDeepStrictEqual(before, after);
}

function sameResource(change, state) {
  const current = valuesAt(state, change.address);
  return Boolean(current?.id && current.id === change.change.before?.id);
}

function ensureApprovedChange(condition, change) {
  if (!condition) deny('Unexpected Terraform action: ' + change.address + ' (' + change.change.actions.join(', ') + ').');
}

function validOriginSource(rule, groupId) {
  if (!rule || rule.ip_protocol !== 'tcp' || rule.from_port !== 443 || rule.to_port !== 443 ||
      rule.cidr_ipv4 || rule.cidr_ipv6) return false;
  return groupId
    ? rule.referenced_security_group_id === groupId && !rule.prefix_list_id
    : !rule.referenced_security_group_id && /^pl-[0-9a-f]+$/.test(rule.prefix_list_id ?? '');
}

function validPreviewIpSet(values) {
  return values?.name === previewName + '-preview' && values.scope === 'CLOUDFRONT' &&
    values.ip_address_version === 'IPV4';
}

function matchesBootstrapSource(prefixList, rule) {
  return prefixList?.name === bootstrapPrefixListName && rule?.prefix_list_id === prefixList.id;
}

export function createPreviewTerraform({run, directory, adminCidr, log = console.log}) {
  const terraform = process.env.TERRAFORM_BIN ?? 'terraform';
  guardAdminCidr(adminCidr);
  const tf = (stack, ...args) => run(terraform, ['-chdir=infra/aws/' + stack, ...args]);
  const readState = stack => JSON.parse(tf(stack, 'show', '-json'));
  const labState = () => guardState(readState('lab'), true);
  const edgeState = () => guardEdgeState(readState('edge'));
  const outputs = stack => Object.fromEntries(
    Object.entries(JSON.parse(tf(stack, 'output', '-json'))).map(([name, record]) => [name, record.value]),
  );
  const labOutputs = () => outputs('lab');
  const groupInState = state => valuesAt(state, originRuleAddress)?.referenced_security_group_id || null;
  const labInputs = groupId => ({
    aws_account_id: account, aws_region: region, admin_ipv4_cidr: adminCidr,
    enable_archive_alb: true, enable_dynamodb_persistence: true,
    adopt_preview_flow_log_group: false,
    cloudfront_vpc_origin_security_group_id: groupId,
    tournament_table_name: 'metronome-lab-tournaments', tournament_namespace: 'autoscaling-lab',
    tournament_service_accounts: {
      runner: 'metronome-runner', publisher: 'metronome-publisher', explorer: 'metronome-explorer-api',
    },
  });
  const edgeInputs = (enabled, originArn = null) => ({
    aws_account_id: account, app_hostname: previewHostname, enable_certificates: true,
    enable_distribution: enabled, publish_dashboard_dns: false, origin_alb_arn: originArn,
    preview_ipv4_cidr: enabled ? adminCidr : null,
  });

  function initialize() {
    for (const stack of ['lab', 'edge']) {
      tf(stack, 'init', '-backend=false', '-lockfile=readonly', '-input=false', '-no-color');
      if (tf(stack, 'workspace', 'show').trim() !== 'default') deny('Use the default ' + stack + ' workspace.');
    }
  }

  function applyReviewed(stack, name, inputs, guard, options = {}) {
    const {target} = options;
    const inputsFile = join(directory, name + '.tfvars.json');
    const planFile = join(directory, name + '.tfplan');
    writeFileSync(inputsFile, JSON.stringify(inputs) + '\n', {flag: 'wx', mode: 0o600});
    log('Planning ' + name + '.');
    tf(stack, 'plan', '-input=false', '-refresh=true', '-lock-timeout=60s', '-no-color', '-var-file=' + inputsFile,
      ...(target ? ['-target=' + target] : []), '-out=' + planFile);
    const plan = JSON.parse(tf(stack, 'show', '-json', planFile));
    const changes = changesIn(plan, options);
    guard(changes, plan);
    if (!changes.length) {
      log('No changes needed for ' + name + '.');
      return;
    }
    if (plan.applyable === false) deny('Terraform marked the reviewed plan as inapplicable.');
    log('Applying ' + name + ' with ' + changes.length + ' reviewed resource changes.');
    run(terraform, ['-chdir=infra/aws/' + stack, 'apply', '-input=false', '-no-color', planFile],
      {stdio: ['ignore', 'inherit', 'inherit']});
  }

  function expectedAdminEndpoint(values) {
    const vpc = values?.vpc_config?.[0];
    return values?.name === cluster && vpc?.endpoint_private_access === true &&
      vpc.endpoint_public_access === true && isDeepStrictEqual(vpc.public_access_cidrs, [adminCidr]);
  }

  function isAdminUpdate(item, state) {
    return item.address === eksAddress && isDeepStrictEqual(item.change.actions, ['update']) &&
      sameResource(item, state) && expectedAdminEndpoint(item.change.after) && updateOnly(item.change,
        ['vpc_config', 0, 'public_access_cidrs'], [adminCidr], clusterComputedFields);
  }

  function upLab({adoptFlowLogGroup = false} = {}) {
    const state = labState();
    if (adoptFlowLogGroup && valuesAt(state, flowLogAddress)) deny('The VPC flow log group is already in lab state.');
    const inputs = {...labInputs(groupInState(state)), adopt_preview_flow_log_group: adoptFlowLogGroup};
    applyReviewed('lab', 'start-lab', inputs, changes => {
      if (adoptFlowLogGroup && changes.filter(item => item.change.importing).length !== 1) {
        deny('Terraform must import exactly one reviewed VPC flow log group.');
      }
      for (const item of changes) {
        if (item.change.importing) {
          ensureApprovedChange(isFlowLogImport(item), item);
          continue;
        }
        const allowedCreate = isDeepStrictEqual(item.change.actions, ['create']) &&
          (item.address !== eksAddress || expectedAdminEndpoint(item.change.after));
        ensureApprovedChange(isAllowedLabAddress(item.address, true) &&
          (allowedCreate || isAdminUpdate(item, state)), item);
      }
    }, {adoptFlowLogGroup});
    return labOutputs();
  }

  function ensureAdminAccess() {
    const state = labState();
    if (!valuesAt(state, eksAddress)) deny('The EKS cluster must be recorded in the lab state.');
    applyReviewed('lab', 'refresh-admin-cidr', labInputs(groupInState(state)), changes => {
      if (changes.length > 1) deny('Terraform planned more than one administrator endpoint action.');
      for (const item of changes) ensureApprovedChange(isAdminUpdate(item, state), item);
    }, {target: eksAddress});
  }

  function upEdge(originArn) {
    if (!new RegExp('^arn:aws:elasticloadbalancing:' + region + ':' + account +
      ':loadbalancer/app/[A-Za-z0-9-]+/[0-9a-f]{16}$').test(originArn)) {
      deny('Supply the reviewed internal ALB ARN in the lab account and Region.');
    }
    const state = edgeState();
    requireEdgeFoundation(state);
    applyReviewed('edge', 'start-edge-preview', edgeInputs(true, originArn), changes => {
      for (const item of changes) {
        const {actions, after} = item.change;
        const allowsOnlyTester = item.address !== previewIpSetAddress ||
          (validPreviewIpSet(after) && isDeepStrictEqual(after.addresses, [adminCidr]));
        const blocksByDefault = item.address !== previewAclAddress ||
          (after?.scope === 'CLOUDFRONT' && after.default_action?.[0]?.block?.length === 1 &&
            !after.default_action[0].allow?.length);
        const allowedCreate = isDeepStrictEqual(actions, ['create']) && allowsOnlyTester && blocksByDefault;
        const ipUpdate = item.address === previewIpSetAddress && sameResource(item, state) &&
          isDeepStrictEqual(actions, ['update']) &&
          updateOnly(item.change, ['addresses'], [adminCidr], [['arn'], ['id'], ['lock_token']]);
        ensureApprovedChange(previewAddresses.has(item.address) && (allowedCreate || ipUpdate), item);
      }
    });
  }

  function downEdge() {
    const state = edgeState();
    if (!state.some(item => optionalEdgeAddresses.has(item.address))) return;
    requireEdgeFoundation(state);
    applyReviewed('edge', 'stop-edge-preview', edgeInputs(false), changes => {
      for (const item of changes) {
        ensureApprovedChange(optionalEdgeAddresses.has(item.address) &&
          isDeepStrictEqual(item.change.actions, ['delete']) && sameResource(item, state), item);
      }
    });
    const remaining = edgeState();
    requireEdgeFoundation(remaining);
    if (remaining.some(item => optionalEdgeAddresses.has(item.address))) {
      deny('Preview resources remain in edge state.');
    }
  }

  function setOriginGroup(groupId) {
    if (groupId !== null && !/^sg-(?:[0-9a-f]{8}|[0-9a-f]{17})$/.test(groupId)) {
      deny('Supply the reviewed CloudFront service-managed security group.');
    }
    const snapshot = readState('lab');
    const state = guardState(snapshot, true);
    const current = groupInState(state);
    if (current === groupId) return;
    const rule = valuesAt(state, originRuleAddress);
    const group = valuesAt(state, originGroupAddress);
    const currentPrefixList = valuesAt(resources(snapshot.values?.root_module), bootstrapPrefixListAddress);
    if (!group?.id || !validOriginSource(rule, current) || rule.security_group_id !== group.id) {
      deny('The live archive ALB HTTPS rule is outside the reviewed scope.');
    }
    if (!current && !matchesBootstrapSource(currentPrefixList, rule)) {
      deny('The archive ALB HTTPS rule must use the CloudFront origin-facing prefix list.');
    }
    applyReviewed('lab', groupId ? 'restrict-origin-to-cloudfront-group' : 'restore-origin-prefix-list',
      labInputs(groupId), (changes, plan) => {
        if (changes.length !== 1) deny('Terraform must plan exactly one origin rule transition.');
        const prefixList = valuesAt(resources(plan.prior_state?.values?.root_module), bootstrapPrefixListAddress) ??
          valuesAt(resources(plan.planned_values?.root_module), bootstrapPrefixListAddress);
        const [item] = changes;
        const {before, after, actions} = item.change;
        const hasExpectedPrefixList = groupId ? matchesBootstrapSource(currentPrefixList, before)
          : matchesBootstrapSource(prefixList, after);
        ensureApprovedChange(item.address === originRuleAddress && sameResource(item, state) &&
          item.action_reason !== 'replace_because_tainted' &&
          isDeepStrictEqual(actions, ['create', 'delete']) && validOriginSource(before, current) &&
          validOriginSource(after, groupId) && hasExpectedPrefixList &&
          before.security_group_id === group.id && after.security_group_id === group.id &&
          before.region === after.region && before.description === after.description &&
          isDeepStrictEqual(before.tags, after.tags), item);
      }, {target: originRuleAddress});
  }

  return {initialize, labState, edgeState, upLab, ensureAdminAccess, upEdge, downEdge, setOriginGroup};
}
