import assert from 'node:assert/strict';
import {test} from 'node:test';
import {parseArguments, resolveAdminCidr, resolvePublicNameservers, runPreview} from './aws-preview.mjs';
import {account, cluster, region} from './foundation-guards.mjs';
import {flowLogArn, flowLogName, previewHostname as hostname} from './preview-terraform.mjs';

const adminCidr = '203.0.113.4/32';
const accountFlag = '--confirm-account=' + account;
const addrFlag = '--admin-ipv4-cidr=' + adminCidr;
const names = ['ns-1.example.com', 'ns-2.example.com', 'ns-3.example.com', 'ns-4.example.com'];
const cert = location => 'arn:aws:acm:' + location + ':' + account + ':certificate/test';
const alb = 'arn:aws:elasticloadbalancing:' + region + ':' + account + ':loadbalancer/app/archive/0123456789abcdef';
const waf = 'arn:aws:wafv2:us-east-1:' + account + ':global/webacl/preview/test';
const groupId = 'sg-0123456789abcdef0';
const domain = 'd123.cloudfront.net';
const lab = {
  account_id: account, region, cluster_name: cluster, vpc_id: 'vpc-0123456789abcdef0',
  cluster_arn: 'arn:aws:eks:' + region + ':' + account + ':cluster/' + cluster,
};
const resource = (address, values) => ({address, values});
const certificates = [
  resource('aws_route53_zone.app', {name: hostname, zone_id: 'ZONE', name_servers: names}),
  resource('aws_acm_certificate.site["ap-southeast-1"]', {arn: cert(region)}),
  resource('aws_acm_certificate.site["us-east-1"]', {arn: cert('us-east-1')}),
];
const preview = [
  resource('aws_cloudfront_distribution.app[0]', {id: 'DIST'}),
  resource('aws_cloudfront_vpc_origin.app[0]', {id: 'ORIGIN'}),
  resource('aws_wafv2_web_acl.dashboard[0]', {arn: waf}),
];

function fixture({live = false, cloudShell = false, kubeBlocked = false, liveOrigin = false, publicDns = false,
  logGroup, logGroupTags = {}, flowLogs = [], fixtureReady = false} = {}) {
  const calls = [];
  let infraPresent = liveOrigin;
  const outputs = {lab, archive_alb: {}, tournament_persistence: {}};
  const aws = (service, operation, ...args) => {
    switch (operation) {
      case 'get-caller-identity': return {Account: account, Arn: 'arn:aws:iam::' + account + ':user/' + cluster};
      case 'list-clusters': return {clusters: live ? [cluster] : []};
      case 'describe-cluster': return {cluster: {arn: lab.cluster_arn, resourcesVpcConfig: {vpcId: lab.vpc_id}}};
      case 'describe-certificate': {
        assert.deepEqual(args, ['--certificate-arn', cert(region)]);
        return {Certificate: {Status: 'ISSUED', DomainName: hostname}};
      }
      case 'describe-network-interfaces':
        return {NetworkInterfaces: cloudShell ? [{Description: 'AWS CloudShell VPC'}] : []};
      case 'describe-security-groups':
        if (!infraPresent) return {SecurityGroups: []};
        return {SecurityGroups: [{GroupId: groupId}]};
      case 'describe-log-groups':
        assert.deepEqual(args, ['--log-group-name-prefix', flowLogName]);
        return {logGroups: logGroup ? [logGroup] : []};
      case 'list-tags-for-resource':
        assert.deepEqual(args, ['--resource-arn', flowLogArn]);
        return {tags: logGroupTags};
      case 'describe-flow-logs':
        assert.deepEqual(args, ['--filter', 'Name=log-group-name,Values=' + flowLogName]);
        return {FlowLogs: flowLogs};
      default: assert.fail('Unexpected AWS operation ' + service + ' ' + operation);
    }
  };
  const globalAws = (_service, operation, ...args) => {
    switch (operation) {
      case 'list-resource-record-sets':
        return {ResourceRecordSets: publicDns ? [{Name: hostname + '.', Type: 'A'}] : []};
      case 'describe-certificate': {
        assert.deepEqual(args, ['--certificate-arn', cert('us-east-1')]);
        return {Certificate: {Status: 'ISSUED', DomainName: hostname}};
      }
      case 'get-vpc-origin': return {VpcOrigin: {Status: 'Deployed',
        VpcOriginEndpointConfig: {Arn: alb, OriginProtocolPolicy: 'https-only', HTTPSPort: 443}}};
      case 'get-distribution': return {Distribution: {Status: 'Deployed', DomainName: domain, DistributionConfig: {
        Enabled: true, WebACLId: waf, Aliases: {Items: [hostname]},
        ViewerCertificate: {ACMCertificateArn: cert('us-east-1')},
        Origins: {Items: [{VpcOriginConfig: {VpcOriginId: 'ORIGIN'}}]},
      }}};
      default: assert.fail('Unexpected edge operation ' + operation);
    }
  };
  const record = name => () => { calls.push(name); };
  return {calls, aws, globalAws,
    tf: {
      initialize: record('init'),
      labState: () => live ? [
        resource('aws_vpc.lab', {id: lab.vpc_id}),
        resource('aws_eks_cluster.lab', {arn: lab.cluster_arn}),
        ...(liveOrigin ? [resource('aws_vpc_security_group_ingress_rule.archive_alb_from_cloudfront[0]',
          {referenced_security_group_id: groupId})] : []),
      ] : [],
      edgeState: () => infraPresent ? [...certificates, ...preview] : certificates,
      upLab: () => { calls.push('up-lab'); return outputs; },
      ensureAdminAccess: record('admin-access'),
      upEdge: origin => { assert.equal(origin, alb); infraPresent = true; calls.push('up-edge'); },
      downEdge: () => { infraPresent = false; calls.push('down-edge'); },
      setOriginGroup: value => { assert.equal(value, live ? null : groupId); calls.push('origin-rule'); },
    },
    kube: {
      checkTools: record('check-tools'),
      checkReceipt: record('receipt'),
      verifyArchive: (host, target) => {
        assert.equal(host, hostname);
        assert.equal(target, domain);
        calls.push('verify-archive');
        return fixtureReady;
      },
      connect: connected => { assert.equal(connected.cluster_arn, lab.cluster_arn); calls.push('connect'); },
      up: async input => {
        assert.deepEqual(input, {...outputs, certificateArn: cert(region), receiptPath: 'approved.json'});
        calls.push('up-kube');
        return alb;
      },
      assertSafeToRemove: () => {
        calls.push('check-kube');
        if (kubeBlocked) throw new Error('Unreviewed storage');
      },
      down: record('down-kube'),
    },
    nameservers: async () => names.map(value => value.toUpperCase() + '.').reverse(),
    run: (_binary, args) => { assert.deepEqual(args, ['--version']); return ''; },
    labDestroy: args => {
      assert.deepEqual(args, ['destroy', accountFlag, '--include-app-infrastructure', addrFlag]);
      calls.push('down-lab');
    },
    sleep: async () => assert.fail('Unexpected retry'),
    log: () => {},
  };
}

test('preview requires the correct account and validates an IPv4 /32 override', () => {
  assert.equal(parseArguments(['up', accountFlag, addrFlag]).adminCidr, adminCidr);
  assert.equal(parseArguments(['up', accountFlag]).adminCidr, undefined);
  assert.throws(() => parseArguments(['down', addrFlag]), /Usage/);
  assert.throws(() => parseArguments(['down', accountFlag, '--admin-ipv4-cidr=0.0.0.0/0']), /IPv4/);
  assert.throws(() => parseArguments(['down', accountFlag, addrFlag, addrFlag]), /Usage/);
  assert.throws(() => parseArguments(['down', accountFlag, addrFlag, '--receipt=other']), /Usage/);
});

test('public IPv4 detection forces IPv4 and returns a single-address CIDR', () => {
  const resolved = resolveAdminCidr(undefined, (binary, args) => {
    assert.match(binary, /^curl(?:\.exe)?$/);
    assert.equal(args[0], '--disable');
    assert.ok(args.includes('--ipv4'));
    assert.equal(args.at(-1), 'https://checkip.amazonaws.com');
    return '203.0.113.4\r\n';
  });
  assert.equal(resolved, adminCidr);
  assert.equal(resolveAdminCidr(adminCidr, () => assert.fail('Unexpected address lookup')), adminCidr);
});

test('public IPv4 detection requires an explicit override if the lookup fails', () => {
  for (const response of ['2001:db8::1', '203.0.113.4/0', '203.0.113.4\n203.0.113.5', '']) {
    assert.throws(() => resolveAdminCidr(undefined, () => response), /supply --admin-ipv4-cidr/);
  }
  assert.throws(() => resolveAdminCidr(undefined, () => { throw new Error('timeout'); }), /supply --admin-ipv4-cidr/);
});

test('public DNS checks can fall back to HTTPS when the local DNS query fails', async () => {
  const unavailable = async () => { throw new Error('ECONNREFUSED'); };
  assert.deepEqual(await resolvePublicNameservers(hostname, () => assert.fail('Unexpected HTTPS lookup'),
    async () => names), names);
  const answer = await resolvePublicNameservers(hostname, (_binary, args) => {
    assert.equal(args.at(-1), 'https://dns.google/resolve?type=NS&name=' + hostname);
    return JSON.stringify({Status: 0, Answer: [
      ...names.map(data => ({name: hostname + '.', type: 2, data})),
      {name: hostname + '.', type: 1, data: '203.0.113.4'},
      {name: 'other.example.', type: 2, data: 'different.example.'},
    ]});
  }, unavailable);
  assert.deepEqual(answer, names);
  await assert.rejects(resolvePublicNameservers(hostname, () => '{"Status":3}', unavailable),
    /Could not verify public DNS delegation/);
});

test('startup verifies the receipt, deploys lab then edge, and checks the archive over HTTPS', async () => {
  for (const fixtureReady of [true, false]) {
    const testbed = fixture({fixtureReady});
    const messages = [];
    await runPreview({command: 'up', adminCidr, receiptPath: 'approved.json'}, {...testbed, log: message => messages.push(message)});
    assert.deepEqual(testbed.calls, ['init', 'receipt', 'up-lab', 'connect', 'up-kube', 'up-edge',
      'origin-rule', 'verify-archive']);
    assert.ok(messages.some(message => fixtureReady ? message.includes('report digest passed') : message.includes('archive verification is pending')));
  }
});

test('startup refuses public dashboard DNS before changing the lab', async () => {
  const testbed = fixture({publicDns: true});
  await assert.rejects(runPreview({command: 'up', adminCidr}, testbed), /public DNS/);
  assert.deepEqual(testbed.calls, ['init']);
});

test('startup reuses only the verified leftover lab flow log group', async () => {
  const logGroup = {logGroupName: flowLogName, logGroupArn: flowLogArn, logGroupClass: 'STANDARD', storedBytes: 0};
  const tester = {command: 'up', adminCidr, receiptPath: 'approved.json'};
  const allowed = fixture({logGroup});
  const start = allowed.tf.upLab;
  allowed.tf.upLab = options => {
    assert.deepEqual(options, {adoptFlowLogGroup: true});
    return start();
  };
  await runPreview(tester, allowed);
  for (const overrides of [{logGroupTags: {Owner: 'other'}}, {flowLogs: [{FlowLogStatus: 'ACTIVE'}]},
    {logGroup: {...logGroup, deletionProtectionEnabled: true}}]) {
    const blocked = fixture({logGroup, ...overrides});
    await assert.rejects(runPreview(tester, blocked), /Review the existing .* log group/);
    assert.deepEqual(blocked.calls, ['init', 'receipt']);
  }
});

test('shutdown stops early with a CloudShell interface or unreviewed cluster objects', async () => {
  const cloudshell = fixture({live: true, cloudShell: true});
  await assert.rejects(runPreview({command: 'down', adminCidr}, cloudshell), /CloudShell/);
  assert.deepEqual(cloudshell.calls, ['init']);
  const kubernetes = fixture({live: true, kubeBlocked: true});
  await assert.rejects(runPreview({command: 'down', adminCidr}, kubernetes), /Unreviewed storage/);
  assert.deepEqual(kubernetes.calls, ['init', 'check-tools', 'admin-access', 'connect', 'check-kube']);
});

test('shutdown checks local tools before changing the EKS endpoint', async () => {
  const testbed = fixture({live: true});
  testbed.kube.checkTools = () => { throw new Error('Set HELM_BIN to the full executable path.'); };
  await assert.rejects(runPreview({command: 'down', adminCidr}, testbed), /HELM_BIN/);
  assert.deepEqual(testbed.calls, ['init']);
});

test('shutdown detaches CloudFront and verifies release before removing Kubernetes and the lab', async () => {
  const testbed = fixture({live: true, liveOrigin: true});
  const request = testbed.aws;
  let groups = 0;
  testbed.aws = (...args) => {
    if (args[1] === 'describe-security-groups' && groups++ === 0) return {SecurityGroups: [{GroupId: groupId}]};
    return request(...args);
  };
  testbed.sleep = async time => { testbed.calls.push(time === 5_000 ? 'wait-for-edge' : `wait-${time}`); };
  await runPreview({command: 'down', adminCidr}, testbed);
  assert.deepEqual(testbed.calls, ['init', 'check-tools', 'admin-access', 'connect', 'check-kube', 'origin-rule',
    'down-edge', 'wait-for-edge', 'down-kube', 'down-lab', 'wait-30000']);
});

test('shutdown checks for late flow log delivery and stops when the exact lab group remains', async () => {
  const logGroup = {logGroupName: flowLogName, logGroupArn: flowLogArn, logGroupClass: 'STANDARD', storedBytes: 0};
  const testbed = fixture({logGroup});
  const messages = [];
  testbed.sleep = async time => { assert.equal(time, 30_000); testbed.calls.push('wait-flow-logs'); };
  await assert.rejects(runPreview({command: 'down', adminCidr}, {...testbed, log: message => messages.push(message)}),
    /log group exists after teardown/);
  assert.deepEqual(testbed.calls, ['init', 'down-edge', 'down-lab', 'wait-flow-logs']);
  assert.ok(!messages.some(message => message.includes('shutdown is complete')));
});
