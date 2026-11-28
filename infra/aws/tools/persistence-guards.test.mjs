import assert from 'node:assert/strict';
import test from 'node:test';
import {guardState, guardDestroyPlan} from './foundation-guards.mjs';

test('neither teardown mode accepts legacy retained storage, repositories or account identity', () => {
  for (const address of [
    'aws_dynamodb_table.tournament[0]',
    'aws_s3_bucket.tournament_reports[0]',
    'aws_s3_bucket_versioning.tournament_reports[0]',
    'aws_s3_bucket_policy.tournament_reports[0]',
    'aws_ecr_repository.archive["simulator"]',
    'aws_iam_role.ecr_publish[0]',
    'aws_iam_openid_connect_provider.github',
    'aws_route53_zone.app',
  ]) {
    const resource = {address, mode: 'managed', values: {id: 'retained-evidence'}};
    const state = {values: {root_module: {resources: [resource]}}};
    const plan = {resource_changes: [{address, mode: 'managed',
      change: {actions: ['delete'], before: resource.values}}]};
    for (const includeAppInfrastructure of [false, true]) {
      assert.throws(() => guardState(state, includeAppInfrastructure), /Unreviewed state resource/);
      assert.throws(() => guardDestroyPlan(plan, [resource], includeAppInfrastructure), /Unexpected destroy action/);
    }
  }
});

test('only explicit app teardown accepts the reviewed lab attachments, even with retained read-only lookups', () => {
  const managed = [
    'aws_iam_role.tournament["runner"]',
    'aws_eks_pod_identity_association.tournament["explorer"]',
    'aws_vpc_endpoint.tournament_dynamodb[0]',
    'aws_vpc_endpoint.tournament_s3[0]',
    'aws_security_group.archive_alb[0]',
  ].map((address, index) => ({address, mode: 'managed', values: {id: `lab-${index}`}}));
  const lookups = ['data.aws_dynamodb_table.tournament[0]', 'data.aws_s3_bucket.tournament_reports[0]']
    .map(address => ({address, mode: 'data', values: {id: 'retained'}}));
  const state = {values: {root_module: {resources: [...managed, ...lookups]}}};
  const plan = {resource_changes: managed.map(({address, mode, values}) =>
    ({address, mode, change: {actions: ['delete'], before: values}}))};

  assert.throws(() => guardState(state), /Unreviewed state resource/);
  assert.throws(() => guardDestroyPlan(plan, managed), /Unexpected destroy action/);
  assert.deepEqual(guardState(state, true), managed);
  guardDestroyPlan(plan, managed, true);
  for (const change of plan.resource_changes) {
    const changed = {...change, change: {...change.change, actions: ['delete', 'create']}};
    assert.throws(() => guardDestroyPlan({resource_changes: [changed]}, managed, true), /Unexpected destroy action/);
  }
});
