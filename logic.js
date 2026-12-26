// LunasOrbit pure logic — no network, no keys. Unit-tested in tests/logic.test.mjs.

export function validateMilestone({ title, amountXlm, reviewHours }) {
  const errors = [];
  if (!title || String(title).trim().length < 5) errors.push('Milestone title needs at least 5 characters.');
  const amount = Number(amountXlm);
  if (!Number.isFinite(amount) || amount < 1 || amount > 10000) errors.push('Amount must be between 1 and 10,000 XLM (testnet).');
  const hours = Number(reviewHours);
  if (!Number.isFinite(hours) || hours < 1 || hours > 24 * 30) errors.push('Review window must be 1 hour to 30 days.');
  return errors;
}

export function isValidUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch { return false; }
}

export function isSha256Hex(value) {
  return /^[0-9a-f]{64}$/i.test(String(value || ''));
}

// Honest rule-based payment agent: every check is deterministic and explainable.
export function runAgentChecks({ fundedXlm, amountXlm, deliverableUrl, fingerprint, recomputedFingerprint, submittedAt, deadlineAt, checklist }) {
  const checks = [
    {
      id: 'funded', label: 'Escrow funded at or above milestone amount',
      pass: Number(fundedXlm) >= Number(amountXlm),
      detail: `${fundedXlm ?? 0} / ${amountXlm} XLM in escrow`,
    },
    {
      id: 'url', label: 'Deliverable URL is well-formed',
      pass: isValidUrl(deliverableUrl),
      detail: deliverableUrl || 'no URL submitted',
    },
    {
      id: 'hash-format', label: 'Fingerprint is a SHA-256 digest',
      pass: isSha256Hex(fingerprint),
      detail: fingerprint ? `${String(fingerprint).slice(0, 16)}…` : 'missing',
    },
    {
      id: 'hash-match', label: 'Fingerprint matches the submitted sample',
      pass: Boolean(fingerprint && recomputedFingerprint && fingerprint.toLowerCase() === recomputedFingerprint.toLowerCase()),
      detail: recomputedFingerprint ? 'recomputed in browser' : 'nothing to recompute',
    },
    {
      id: 'deadline', label: 'Submitted before the deadline',
      pass: Boolean(submittedAt && deadlineAt && submittedAt <= deadlineAt),
      detail: submittedAt ? new Date(submittedAt).toLocaleString('en-GB') : 'not submitted',
    },
    {
      id: 'checklist', label: 'Deliverable checklist complete',
      pass: Array.isArray(checklist) && checklist.length > 0 && checklist.every(Boolean),
      detail: Array.isArray(checklist) ? `${checklist.filter(Boolean).length}/${checklist.length} items` : 'no checklist',
    },
  ];
  return { checks, allPass: checks.every((c) => c.pass) };
}

export function releaseDecision({ phase, agentAllPass, clientApproved, disputeOpen, submittedAt, reviewHours, now = Date.now() }) {
  if (disputeOpen) return { action: 'hold', reason: 'Dispute open — funds stay in escrow until resolved.' };
  if (phase !== 'checked' && phase !== 'submitted') return { action: 'wait', reason: 'Milestone is not ready for release.' };
  if (clientApproved && agentAllPass) return { action: 'release', mode: 'client-approved', reason: 'Client approved and agent checks pass.' };
  const reviewEndsAt = submittedAt != null ? submittedAt + reviewHours * 3600 * 1000 : null;
  if (agentAllPass && reviewEndsAt && now >= reviewEndsAt) {
    return { action: 'release', mode: 'auto-release', reason: 'Review window expired with agent checks passing — auto-release.' };
  }
  if (!agentAllPass) return { action: 'hold', reason: 'Agent checks are not all passing.' };
  return { action: 'wait', reason: 'Waiting for client approval or review-window expiry.' };
}

export function shortenKey(publicKey) {
  if (!publicKey || publicKey.length < 12) return publicKey || '';
  return `${publicKey.slice(0, 6)}…${publicKey.slice(-4)}`;
}

export function formatXlm(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function invoiceId(seed = Date.now()) {
  return `LNS-${Number(seed).toString(36).toUpperCase().slice(-6)}`;
}

// ---------- OrbitGuard: payment-agent policy layer ----------
// The agent signer is powerful, so it is fenced by explicit limits.
// Every rule is deterministic and shown to the user before any release.
export const DEFAULT_GUARD_POLICY = {
  maxPerMilestoneXlm: 500,
  dailyLimitXlm: 1000,
  humanApprovalAboveXlm: 300,
  reviewWindowHours: 48,
};

export function evaluateGuardPolicy({ policy, amountXlm, releasedTodayXlm = 0, recipientPublicKey, allowlist = [], agentAllPass, mode }) {
  const violations = [];
  const amount = Number(amountXlm);
  if (!agentAllPass) violations.push('Agent checks failed — auto-blocked.');
  if (amount > policy.maxPerMilestoneXlm) violations.push(`Amount ${amount} XLM exceeds per-milestone limit ${policy.maxPerMilestoneXlm} XLM.`);
  if (releasedTodayXlm + amount > policy.dailyLimitXlm) violations.push(`Daily limit ${policy.dailyLimitXlm} XLM would be exceeded (${releasedTodayXlm} already released today).`);
  if (allowlist.length && !allowlist.includes(recipientPublicKey)) violations.push('Recipient is not on the allowlist.');
  if (mode === 'auto-release' && amount > policy.humanApprovalAboveXlm) {
    violations.push(`Auto-release blocked above ${policy.humanApprovalAboveXlm} XLM — human (client) approval required.`);
  }
  return { allowed: violations.length === 0, violations };
}
