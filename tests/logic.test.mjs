import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateMilestone, isValidUrl, isSha256Hex, runAgentChecks, releaseDecision, invoiceId } from '../logic.js';

const HASH = 'a'.repeat(64);

test('validateMilestone', () => {
  assert.deepEqual(validateMilestone({ title: 'Logo pack final', amountXlm: 250, reviewHours: 48 }), []);
  assert.equal(validateMilestone({ title: 'x', amountXlm: 0, reviewHours: 0 }).length, 3);
});

test('url and hash validators', () => {
  assert.equal(isValidUrl('https://example.com/file.zip'), true);
  assert.equal(isValidUrl('not a url'), false);
  assert.equal(isSha256Hex(HASH), true);
  assert.equal(isSha256Hex('xyz'), false);
});

test('agent checks pass only when everything is honest', () => {
  const good = runAgentChecks({
    fundedXlm: 250, amountXlm: 250, deliverableUrl: 'https://example.com/a.zip',
    fingerprint: HASH, recomputedFingerprint: HASH, submittedAt: 1000, deadlineAt: 2000,
    checklist: [true, true, true],
  });
  assert.equal(good.allPass, true);
  const bad = runAgentChecks({
    fundedXlm: 10, amountXlm: 250, deliverableUrl: 'nope',
    fingerprint: HASH, recomputedFingerprint: 'b'.repeat(64), submittedAt: 3000, deadlineAt: 2000,
    checklist: [true, false],
  });
  assert.equal(bad.allPass, false);
  assert.equal(bad.checks.filter((c) => !c.pass).length, 5);
});

test('release decision: approve, auto-release, dispute hold', () => {
  const base = { phase: 'checked', agentAllPass: true, clientApproved: false, disputeOpen: false, submittedAt: 0, reviewHours: 1 };
  assert.equal(releaseDecision({ ...base, clientApproved: true, now: 10 }).mode, 'client-approved');
  assert.equal(releaseDecision({ ...base, now: 3600 * 1000 + 1 }).mode, 'auto-release');
  assert.equal(releaseDecision({ ...base, now: 10 }).action, 'wait');
  assert.equal(releaseDecision({ ...base, disputeOpen: true, clientApproved: true, now: 99999999 }).action, 'hold');
  assert.equal(releaseDecision({ ...base, agentAllPass: false, clientApproved: true, now: 99999999 }).action, 'hold');
});

test('invoice id shape', () => {
  assert.match(invoiceId(123456789), /^LNS-[0-9A-Z]+$/);
});

import { evaluateGuardPolicy, DEFAULT_GUARD_POLICY } from '../logic.js';

test('OrbitGuard blocks over-limit, non-allowlisted, failed checks, big auto-release', () => {
  const base = {
    policy: DEFAULT_GUARD_POLICY, amountXlm: 250, releasedTodayXlm: 0,
    recipientPublicKey: 'GFREELANCER', allowlist: ['GFREELANCER'],
    agentAllPass: true, mode: 'auto-release',
  };
  assert.equal(evaluateGuardPolicy(base).allowed, true);
  assert.equal(evaluateGuardPolicy({ ...base, amountXlm: 600 }).allowed, false);
  assert.equal(evaluateGuardPolicy({ ...base, releasedTodayXlm: 900 }).allowed, false);
  assert.equal(evaluateGuardPolicy({ ...base, recipientPublicKey: 'GSTRANGER' }).allowed, false);
  assert.equal(evaluateGuardPolicy({ ...base, agentAllPass: false }).allowed, false);
  // 400 XLM: within milestone limit, but auto-release needs human approval; client-approved passes.
  assert.equal(evaluateGuardPolicy({ ...base, amountXlm: 400 }).allowed, false);
  assert.equal(evaluateGuardPolicy({ ...base, amountXlm: 400, mode: 'client-approved' }).allowed, true);
});
