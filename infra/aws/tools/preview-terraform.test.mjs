import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {account, cluster, region} from './foundation-guards.mjs';
import {createPreviewTerraform, flowLogAddress, flowLogArn, flowLogName, flowLogOwnershipTags,
  previewHostname} from './preview-terraform.mjs';

const oldCidr = '192.0.2.1/32';
const adminCidr = '192.0.2.2/32';
const originArn = `arn:aws:elasticloadbalancing:${region}:${account}:loadbalancer/app/reviewed/ab0123ef45cd6789`;
const eksAddress = 'aws_eks_cluster.lab';
const ipSetAddress = 'aws_wafv2_ip_set.preview[0]';
const zoneAddress = 'aws_route53_zone.app';
const ruleAddress = 'aws_vpc_security_group_ingress_rule.archive_alb_from_cloudfront[0]';
const groupAddress = 'aws_security_group.archive_alb[0]';
const cloudFrontGroup = 'sg-12345678';
const prefixList = {id: 'pl-112233', name: 'com.amazonaws.global.cloudfront.origin-facing'};
const tags = {Lab: cluster, ManagedBy: 'Terraform'};
const owned = (address, values) => ({address, mode: 'managed', values: {tags_all: tags, ...values}});
const acmAddresses = [region, 'us-east-1'].flatMap(r => [
  `aws_acm_certificate.site["${r}"]`, `aws_acm_certificate_validation.site["${r}"]`,
]);
const foundation = [
  owned(zoneAddress, {id: 'owned-zone', zone_id: 'owned-zone', name: previewHostname}),
  owned('aws_route53_record.certificate[0]', {id: 'validation', zone_id: 'owned-zone', name: '_token.' + previewHostname}),
  ...acmAddresses.map(address => ({
    ...owned(address, {id: address, domain_name: previewHostname}), type: address.split('.')[0],
  })),
];
const ipSet = owned(ipSetAddress, {id: 'ip-set', region: 'us-east-1', name: 'metronome-aws-kirbymoto-me-preview',
  scope: 'CLOUDFRONT', ip_address_version: 'IPV4', addresses: [oldCidr], lock_token: 'old-lock'});
const eks = owned(eksAddress, {id: cluster, name: cluster, region, version: '1.35',
  vpc_config: [{endpoint_private_access: true, endpoint_public_access: true, public_access_cidrs: [oldCidr]}]});
const planned = (r, actions, after, after_unknown) => ({address: r.address, mode: 'managed',
  change: {actions, before: r.values, after, after_unknown}});
const state = resources => ({values: {root_module: {resources}}});
const leftoverFlowLog = owned(flowLogAddress, {id: flowLogName, name: flowLogName, arn: flowLogArn, region,
  log_group_class: 'STANDARD', retention_in_days: 0, tags: {}, tags_all: {}, deletion_protection_enabled: false,
  skip_destroy: false});
const managedFlowLog = {...leftoverFlowLog, values: {...leftoverFlowLog.values, retention_in_days: 7,
  tags: {Name: 'metronome-lab-vpc-flow'}, tags_all: flowLogOwnershipTags}};

function flowLogImport(resource, actions, after, id = flowLogName) {
  const item = planned(resource, actions, after);
  item.change.importing = {id};
  return item;
}

function fixture(t, {before = [], after = before, plan, workspace = 'default'}) {
  const directory = mkdtempSync(join(tmpdir(), 'metronome-preview-test-'));
  t.after(() => {
    for (const file of readdirSync(directory)) unlinkSync(join(directory, file));
    rmdirSync(directory);
  });
  const calls = [];
  let applied = false;
  let saved;
  let inputs;
  const run = (_binary, [_directory, command, ...args]) => {
    calls.push([command, ...args]);
    switch (command) {
      case 'init': return '';
      case 'workspace': return workspace;
      case 'show':
        assert.equal(args[0], '-json');
        if (args.length === 1) return JSON.stringify(state(applied ? after : before));
        assert.equal(args[1], saved);
        return JSON.stringify(plan);
      case 'plan':
        saved = args.find(arg => arg.startsWith('-out=')).slice('-out='.length);
        inputs = JSON.parse(readFileSync(args.find(arg => arg.startsWith('-var-file=')).slice('-var-file='.length), 'utf8'));
        return '';
      case 'apply':
        assert.equal(args.at(-1), saved);
        applied = true;
        return '';
      case 'output': return JSON.stringify({result: {value: 'unwrapped'}});
      default: assert.fail('Unexpected Terraform command ' + command);
    }
  };
  return {tf: createPreviewTerraform({run, directory, adminCidr, log() {}}), calls,
    applied: () => applied, inputs: () => inputs};
}

test('lifecycle requires the default Terraform workspace', t => {
  const attempt = fixture(t, {workspace: 'wrong'});
  assert.throws(() => attempt.tf.initialize(), /default lab workspace/);
  assert.deepEqual(attempt.calls.map(([command]) => command), ['init', 'workspace']);
});

test('lab startup applies the saved plan for the selected endpoint and preserves the origin security group', t => {
  const rule = owned(ruleAddress, {id: 'origin-rule', referenced_security_group_id: cloudFrontGroup});
  const update = structuredClone(eks.values);
  update.vpc_config[0].public_access_cidrs = [adminCidr];
  const plan = {resource_changes: [planned(eks, ['update'], update)]};
  const setup = fixture(t, {before: [eks, rule], plan});
  assert.deepEqual(setup.tf.upLab(), {result: 'unwrapped'});
  assert.equal(setup.inputs().cloudfront_vpc_origin_security_group_id, cloudFrontGroup);
  assert.equal(setup.inputs().enable_dynamodb_persistence, true);
  assert.ok(setup.applied());

  update.version = '1.36';
  const unsafe = fixture(t, {before: [eks, rule], plan});
  assert.throws(() => unsafe.tf.ensureAdminAccess(), /Unexpected Terraform action/);
  assert.equal(unsafe.applied(), false);
  assert.ok(unsafe.calls.some(args => args.includes('-target=' + eksAddress)));
});

test('lab startup adopts the exact flow-log group and applies imports without updates', t => {
  for (const item of [
    flowLogImport(leftoverFlowLog, ['update'], managedFlowLog.values),
    flowLogImport(managedFlowLog, ['no-op'], managedFlowLog.values),
  ]) {
    const setup = fixture(t, {plan: {resource_changes: [item]}});
    assert.deepEqual(setup.tf.upLab({adoptFlowLogGroup: true}), {result: 'unwrapped'});
    assert.equal(setup.inputs().adopt_preview_flow_log_group, true);
    assert.ok(setup.applied());
  }
});

test('lab startup refuses a flow-log import outside the reviewed plan', t => {
  const unapprovedImport = fixture(t, {plan: {resource_changes: [
    flowLogImport(leftoverFlowLog, ['update'], managedFlowLog.values),
  ]}});
  assert.throws(() => unapprovedImport.tf.upLab(), /imports/);
  assert.equal(unapprovedImport.inputs().adopt_preview_flow_log_group, false);
  assert.equal(unapprovedImport.applied(), false);

  for (const item of [
    flowLogImport(leftoverFlowLog, ['update'], managedFlowLog.values, '/different-log-group'),
    flowLogImport(leftoverFlowLog, ['update'], {...managedFlowLog.values, tags_all: {...flowLogOwnershipTags, Lab: 'other'}}),
    flowLogImport(leftoverFlowLog, ['delete'], null),
  ]) {
    const unsafe = fixture(t, {plan: {resource_changes: [item]}});
    assert.throws(() => unsafe.tf.upLab({adoptFlowLogGroup: true}), /Unexpected Terraform action/);
    assert.equal(unsafe.applied(), false);
  }
});

test('edge startup changes only the tester address and refuses replacements or DNS publication', t => {
  const update = {...ipSet.values, addresses: [adminCidr]};
  delete update.lock_token;
  const change = planned(ipSet, ['update'], update, {lock_token: true});
  const setup = fixture(t, {before: [...foundation, ipSet], plan: {resource_changes: [change]}});
  setup.tf.upEdge(originArn);
  assert.equal(setup.inputs().preview_ipv4_cidr, adminCidr);
  assert.equal(setup.inputs().publish_dashboard_dns, false);
  assert.ok(setup.applied());

  for (const blocked of [
    planned(ipSet, ['delete', 'create'], update),
    planned(ipSet, ['update'], {...update, addresses: ['0.0.0.0/0']}),
    planned(owned('aws_route53_record.dashboard["A"]', {}), ['create'], {}),
    planned(owned('aws_wafv2_web_acl.dashboard[0]', {}), ['create'],
      {scope: 'CLOUDFRONT', default_action: [{allow: [{}]}]}),
  ]) {
    const attempt = fixture(t, {before: [...foundation, ipSet], plan: {resource_changes: [blocked]}});
    assert.throws(() => attempt.tf.upEdge(originArn), /Unexpected Terraform action/);
    assert.equal(attempt.applied(), false);
  }
});

test('edge stop deletes only the recorded preview and dashboard aliases', t => {
  const alias = owned('aws_route53_record.dashboard["A"]', {id: 'owned-alias', name: previewHostname, zone_id: 'owned-zone'});
  const plan = {resource_changes: [planned(ipSet, ['delete'], null), planned(alias, ['delete'], null)]};
  const stop = fixture(t, {before: [...foundation, ipSet, alias], after: foundation, plan});
  stop.tf.downEdge();
  assert.ok(stop.applied());
  assert.equal(stop.inputs().enable_certificates, true);
  assert.equal(stop.inputs().enable_distribution, false);
  assert.equal(stop.inputs().origin_alb_arn, null);

  const badPlan = {resource_changes: [...plan.resource_changes, planned(foundation[0], ['delete'], null)]};
  const unsafe = fixture(t, {before: [...foundation, ipSet, alias], plan: badPlan});
  assert.throws(() => unsafe.tf.downEdge(), /Unexpected Terraform action.*aws_route53_zone/);
  assert.equal(unsafe.applied(), false);
});

test('the origin HTTPS rule transitions between the AWS prefix list and CloudFront group only', t => {
  const group = owned(groupAddress, {id: 'sg-85113123'});
  const lookup = {address: 'data.aws_ec2_managed_prefix_list.cloudfront_origin[0]', mode: 'data', values: prefixList};
  const rule = owned(ruleAddress, {id: 'sgr-origin-rule', ip_protocol: 'tcp', from_port: 443, to_port: 443,
    security_group_id: group.values.id, prefix_list_id: prefixList.id});
  const scoped = {...rule, values: {...rule.values, prefix_list_id: null, referenced_security_group_id: cloudFrontGroup}};
  const replacement = planned(rule, ['create', 'delete'], scoped.values);
  const setup = fixture(t, {before: [group, rule, lookup], plan: {complete: false, resource_changes: [replacement]}});
  setup.tf.setOriginGroup(cloudFrontGroup);
  assert.ok(setup.applied());

  const restored = planned(scoped, ['create', 'delete'], rule.values);
  const prior_state = state([lookup]);
  const stop = fixture(t, {before: [group, scoped], plan: {prior_state, resource_changes: [restored]}});
  stop.tf.setOriginGroup(null);
  assert.ok(stop.applied());

  const tainted = {...replacement, action_reason: 'replace_because_tainted'};
  const unsafe = fixture(t, {before: [group, rule, lookup], plan: {resource_changes: [tainted]}});
  assert.throws(() => unsafe.tf.setOriginGroup(cloudFrontGroup), /Unexpected Terraform action/);
  assert.equal(unsafe.applied(), false);
});
