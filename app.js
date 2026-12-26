import {
  validateMilestone, runAgentChecks, releaseDecision,
  shortenKey, formatXlm, invoiceId, evaluateGuardPolicy,
} from './logic.js';

const Sdk = window.StellarSdk;
const HORIZON = 'https://horizon-testnet.stellar.org';
const EXPERT = 'https://stellar.expert/explorer/testnet';
const RECLAIM_AFTER_SECONDS = 7 * 24 * 60 * 60;
const STORE_KEY = 'lunasorbit-demo-v1';

const server = new Sdk.Horizon.Server(HORIZON);
const $ = (id) => document.getElementById(id);
let state = loadState();
let busy = false;

function loadState() {
  try { return JSON.parse(sessionStorage.getItem(STORE_KEY)) || null; } catch { return null; }
}
function saveState() {
  if (state) sessionStorage.setItem(STORE_KEY, JSON.stringify(state));
  else sessionStorage.removeItem(STORE_KEY);
}
function setStatus(html) { $('status').innerHTML = html; }
const txLink = (hash) => `${EXPERT}/tx/${hash}`;
const accountLink = (key) => `${EXPERT}/account/${key}`;

function timeline(what, hash = null) {
  state.timeline.push({ what, hash, url: hash ? txLink(hash) : null, at: new Date().toISOString() });
  saveState(); renderTimeline();
}

async function friendbot(publicKey) {
  const res = await fetch(`https://friendbot.stellar.org?addr=${encodeURIComponent(publicKey)}`);
  if (!res.ok) throw new Error(`Friendbot failed (${res.status})`);
  return res.json();
}
async function balanceOf(publicKey) {
  const account = await server.loadAccount(publicKey);
  return account.balances.find((b) => b.asset_type === 'native')?.balance ?? '0';
}
const builder = (account) => new Sdk.TransactionBuilder(account, {
  fee: Sdk.BASE_FEE, networkPassphrase: Sdk.Networks.TESTNET,
}).setTimeout(120);
async function submit(tx, signers) {
  signers.forEach((kp) => tx.sign(kp));
  return server.submitTransaction(tx);
}
async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
const kpOf = (party) => Sdk.Keypair.fromSecret(party.secret);

// ---------- 1 · setup ----------
async function setup(config) {
  const mk = (role, label) => {
    const kp = Sdk.Keypair.random();
    return { role, label, publicKey: kp.publicKey(), secret: kp.secret(), balance: null };
  };
  const escrowKp = Sdk.Keypair.random();
  state = {
    config, invoice: invoiceId(), phase: 'created', createdAt: Date.now(),
    deadlineAt: Date.now() + config.deadlineDays * 864e5,
    client: mk('client', 'Client'), freelancer: mk('freelancer', 'Freelancer (Riski Design)'),
    agent: mk('agent', 'Payment agent'),
    escrow: { publicKey: escrowKp.publicKey(), secret: escrowKp.secret(), balance: null },
    fundedXlm: 0, deliverable: null, checks: null, claimableBalanceId: null,
    disputeOpen: false, timeline: [],
  };
  saveState(); render();
  timeline(`Milestone created: “${config.title}” — ${config.amountXlm} XLM, review ${config.reviewHours}h`);

  setStatus('Funding Client, Freelancer, Agent and Escrow with Friendbot…');
  for (const p of [state.client, state.freelancer, state.agent]) await friendbot(p.publicKey);
  const funded = await friendbot(escrowKp.publicKey());
  timeline('Escrow account funded (Friendbot)', funded.hash);

  setStatus('Locking escrow: 2-of-3 multisig (client · agent · freelancer), master weight 0…');
  const account = await server.loadAccount(escrowKp.publicKey());
  const tx = builder(account);
  [state.client, state.agent, state.freelancer].forEach((p) => tx.addOperation(Sdk.Operation.setOptions({
    signer: { ed25519PublicKey: p.publicKey, weight: 1 },
  })));
  tx.addOperation(Sdk.Operation.setOptions({ masterWeight: 0, lowThreshold: 2, medThreshold: 2, highThreshold: 2 }));
  const result = await submit(tx.build(), [escrowKp]);
  timeline('Escrow locked: 2-of-3 multisig, master weight 0', result.hash);
  state.phase = 'awaiting-funding';
  saveState();
  await refreshBalances();
  setStatus('<strong>Escrow live.</strong> Nobody can move funds alone now. Next: client funds the milestone.');
  render();
}

// ---------- 2 · client funds ----------
async function fundEscrow() {
  setStatus('Client is funding the escrow…');
  const account = await server.loadAccount(state.client.publicKey);
  const tx = builder(account)
    .addOperation(Sdk.Operation.payment({
      destination: state.escrow.publicKey, asset: Sdk.Asset.native(),
      amount: String(state.config.amountXlm),
    }))
    .addMemo(Sdk.Memo.text(state.invoice))
    .build();
  const result = await submit(tx, [kpOf(state.client)]);
  state.fundedXlm = state.config.amountXlm;
  state.phase = 'funded';
  timeline(`Client funded escrow: ${state.config.amountXlm} XLM (${state.invoice})`, result.hash);
  saveState(); await refreshBalances();
  setStatus('<strong>Funded.</strong> The freelancer can now deliver against locked funds, not a promise.');
  render();
}

// ---------- 3 · freelancer submits + anchors fingerprint ----------
async function submitDeliverable() {
  const url = $('d-url').value.trim();
  const sample = $('d-sample').value;
  const fingerprint = await sha256Hex(sample);
  $('d-hash').textContent = fingerprint;
  setStatus('Anchoring deliverable fingerprint as a Stellar memo hash…');
  const account = await server.loadAccount(state.freelancer.publicKey);
  const tx = builder(account)
    .addOperation(Sdk.Operation.payment({
      destination: state.escrow.publicKey, asset: Sdk.Asset.native(), amount: '0.0000001',
    }))
    .addMemo(Sdk.Memo.hash(fingerprint))
    .build();
  const result = await submit(tx, [kpOf(state.freelancer)]);
  state.deliverable = {
    url, sample, fingerprint, submittedAt: Date.now(),
    checklist: [...document.querySelectorAll('.check-item')].map((c) => c.checked),
  };
  state.phase = 'submitted';
  timeline(`Freelancer submitted deliverable; SHA-256 ${fingerprint.slice(0, 16)}… anchored`, result.hash);
  saveState(); await refreshBalances();
  setStatus('<strong>Submitted.</strong> Fingerprint is on-chain; swapping files later would break the match.');
  render();
}

// ---------- 4 · agent checks ----------
async function agentCheck() {
  const recomputed = await sha256Hex(state.deliverable.sample);
  const { checks, allPass } = runAgentChecks({
    fundedXlm: state.fundedXlm, amountXlm: state.config.amountXlm,
    deliverableUrl: state.deliverable.url, fingerprint: state.deliverable.fingerprint,
    recomputedFingerprint: recomputed, submittedAt: state.deliverable.submittedAt,
    deadlineAt: state.deadlineAt, checklist: state.deliverable.checklist,
  });
  state.checks = checks;
  state.phase = 'checked';
  timeline(`Agent checks ${allPass ? 'ALL PASS' : 'FAILED'} (${checks.filter((c) => c.pass).length}/${checks.length})`);
  saveState();
  setStatus(allPass
    ? '<strong>Agent: all checks pass.</strong> Client can approve now, or auto-release fires after the review window.'
    : '<strong>Agent: some checks fail.</strong> Release stays blocked until fixed.');
  render();
}

// ---------- 5 · release (approve or auto) ----------
async function release(mode) {
  const decision = releaseDecision({
    phase: state.phase, agentAllPass: state.checks?.every((c) => c.pass),
    clientApproved: mode === 'client-approved', disputeOpen: state.disputeOpen,
    submittedAt: state.deliverable?.submittedAt, reviewHours: state.config.reviewHours,
    now: mode === 'auto-release' ? Date.now() + state.config.reviewHours * 3600 * 1000 + 1 : Date.now(),
  });
  showDecision(decision);
  const guardPolicy = {
    maxPerMilestoneXlm: Number($('g-max').value),
    dailyLimitXlm: Number($('g-daily').value),
    humanApprovalAboveXlm: Number($('g-human').value),
    reviewWindowHours: state.config.reviewHours,
  };
  const guard = evaluateGuardPolicy({
    policy: guardPolicy, amountXlm: state.config.amountXlm,
    releasedTodayXlm: Number($('g-spent').value),
    recipientPublicKey: state.freelancer.publicKey,
    allowlist: [state.freelancer.publicKey],
    agentAllPass: state.checks?.every((c) => c.pass), mode,
  });
  const gr = $('guard-result');
  gr.hidden = false;
  gr.innerHTML = guard.allowed
    ? '<strong>OrbitGuard: allowed.</strong> Within per-milestone/daily limits, recipient allowlisted, checks passing.'
    : `<strong>OrbitGuard: BLOCKED.</strong> ${guard.violations.join(' ')}`;
  if (!guard.allowed) {
    timeline(`OrbitGuard blocked release: ${guard.violations.join(' ')}`);
    setStatus('<strong>Blocked by OrbitGuard.</strong> No transaction was built.');
    render();
    return;
  }
  if (decision.action !== 'release') {
    timeline(`Release blocked: ${decision.reason}`);
    setStatus(`<strong>Held.</strong> ${decision.reason}`);
    render();
    return;
  }
  // Co-signers: approval = client + agent; auto-release = agent + freelancer.
  const signers = mode === 'client-approved'
    ? [kpOf(state.client), kpOf(state.agent)]
    : [kpOf(state.agent), kpOf(state.freelancer)];
  setStatus(`Releasing payout as claimable balance (${decision.mode})…`);
  const account = await server.loadAccount(state.escrow.publicKey);
  const tx = builder(account)
    .addOperation(Sdk.Operation.createClaimableBalance({
      asset: Sdk.Asset.native(),
      amount: String(state.config.amountXlm),
      claimants: [
        new Sdk.Claimant(state.freelancer.publicKey, Sdk.Claimant.predicateUnconditional()),
        new Sdk.Claimant(state.escrow.publicKey,
          Sdk.Claimant.predicateNot(Sdk.Claimant.predicateBeforeRelativeTime(String(RECLAIM_AFTER_SECONDS)))),
      ],
    }))
    .addMemo(Sdk.Memo.text(`${state.invoice}:PAYOUT`.slice(0, 28)))
    .build();
  const result = await submit(tx, signers);
  timeline(`Payout released (${decision.mode}): ${state.config.amountXlm} XLM claimable by freelancer`, result.hash);
  const balances = await server.claimableBalances().claimant(state.freelancer.publicKey).limit(10).call();
  state.claimableBalanceId = balances.records.find((r) => Number(r.amount) === Number(state.config.amountXlm))?.id ?? null;
  state.phase = 'released';
  saveState(); await refreshBalances();
  setStatus('<strong>Released.</strong> Only the freelancer can claim it; escrow reclaims after 7 days if untouched.');
  render();
}

// ---------- 6 · claim ----------
async function claim() {
  if (!state.claimableBalanceId) {
    const balances = await server.claimableBalances().claimant(state.freelancer.publicKey).limit(10).call();
    state.claimableBalanceId = balances.records[0]?.id ?? null;
  }
  if (!state.claimableBalanceId) throw new Error('Claimable balance not visible on Horizon yet — retry in a few seconds.');
  setStatus('Freelancer is claiming the payout…');
  const account = await server.loadAccount(state.freelancer.publicKey);
  const tx = builder(account)
    .addOperation(Sdk.Operation.claimClaimableBalance({ balanceId: state.claimableBalanceId }))
    .addMemo(Sdk.Memo.text(`${state.invoice}:CLAIM`.slice(0, 28)))
    .build();
  const result = await submit(tx, [kpOf(state.freelancer)]);
  timeline(`Freelancer claimed ${state.config.amountXlm} XLM — lunas!`, result.hash);
  state.phase = 'paid';
  state.claimableBalanceId = null;
  saveState(); await refreshBalances();
  setStatus('<strong>Lunas.</strong> Milestone paid in full, with a public evidence trail.');
  render();
}

async function refreshBalances() {
  if (!state) return;
  for (const p of [state.client, state.freelancer, state.agent]) p.balance = await balanceOf(p.publicKey).catch(() => p.balance);
  state.escrow.balance = await balanceOf(state.escrow.publicKey).catch(() => state.escrow.balance);
  saveState();
}

function showDecision(decision) {
  const el = $('decision');
  el.hidden = false;
  el.innerHTML = `<strong>Agent decision:</strong> ${decision.action}${decision.mode ? ` (${decision.mode})` : ''} — ${decision.reason}`;
}

// ---------- rendering ----------
function renderTimeline() {
  const el = $('timeline');
  if (!state || state.timeline.length === 0) {
    el.innerHTML = '<li class="empty">No milestone yet — create the escrow above.</li>';
    return;
  }
  el.innerHTML = state.timeline.map((t) => `<li><span class="dot"></span><span>${t.what}</span>
    ${t.hash ? `<a href="${t.url}" target="_blank" rel="noopener">${t.hash.slice(0, 10)}…${t.hash.slice(-6)} ↗</a>` : ''}
    <span class="when">${new Date(t.at).toLocaleTimeString()}</span></li>`).join('');
}

function render() {
  const dash = $('dashboard');
  if (!state) { dash.hidden = true; renderTimeline(); return; }
  dash.hidden = false;
  $('s-invoice').textContent = state.invoice;
  $('s-amount').textContent = `${formatXlm(state.config.amountXlm)} XLM`;
  $('s-funded').textContent = `${formatXlm(state.fundedXlm)} XLM`;
  $('s-phase').textContent = state.phase;
  $('s-deadline').textContent = new Date(state.deadlineAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  $('s-review').textContent = `${state.config.reviewHours}h`;
  $('escrow-key').textContent = shortenKey(state.escrow.publicKey);
  $('escrow-link').href = accountLink(state.escrow.publicKey);
  if (state.deliverable) $('d-hash').textContent = state.deliverable.fingerprint;

  $('parties').innerHTML = [state.client, state.freelancer, state.agent].map((p) => `
    <article class="member">
      <h3>${p.label}</h3>
      <div class="key"><a href="${accountLink(p.publicKey)}" target="_blank" rel="noopener">${shortenKey(p.publicKey)} ↗</a></div>
      <div class="bal">${p.balance ? `${formatXlm(p.balance)} XLM` : '…'}</div>
      <div class="meta">Escrow signer · weight 1 of threshold 2</div>
    </article>`).join('');

  $('checks').innerHTML = (state.checks || []).map((c) => `
    <li class="${c.pass ? 'pass' : 'fail'}"><span class="mark">${c.pass ? '✓' : '✗'}</span>
    <span>${c.label}</span><span class="detail">${c.detail}</span></li>`).join('');

  $('btn-setup').disabled = busy;
  $('btn-fund').disabled = busy || state.phase !== 'awaiting-funding';
  $('btn-submit').disabled = busy || state.phase !== 'funded';
  $('btn-check').disabled = busy || state.phase !== 'submitted';
  const canRelease = state.phase === 'checked';
  $('btn-approve').disabled = busy || !canRelease;
  $('btn-auto').disabled = busy || !canRelease;
  $('btn-claim').disabled = busy || state.phase !== 'released';
  $('dispute').checked = state.disputeOpen;
  renderTimeline();
}

async function guard(fn) {
  if (busy) return;
  busy = true; render();
  try { await fn(); }
  catch (err) {
    console.error(err);
    const detail = err?.response?.data?.extras?.result_codes
      ? JSON.stringify(err.response.data.extras.result_codes) : err.message;
    setStatus(`<strong>Something failed:</strong> ${detail}. Timeline shows exactly what did land on-chain.`);
  } finally { busy = false; render(); }
}

$('milestone-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const config = {
    title: $('f-title').value.trim(),
    amountXlm: Number($('f-amount').value),
    reviewHours: Number($('f-review').value),
    deadlineDays: Number($('f-deadline').value),
  };
  const errors = validateMilestone(config);
  $('form-errors').textContent = errors.join(' ');
  if (!errors.length) guard(() => setup(config));
});
$('btn-fund').addEventListener('click', () => guard(fundEscrow));
$('btn-submit').addEventListener('click', () => guard(submitDeliverable));
$('btn-check').addEventListener('click', () => guard(agentCheck));
$('btn-approve').addEventListener('click', () => guard(() => release('client-approved')));
$('btn-auto').addEventListener('click', () => guard(() => release('auto-release')));
$('btn-claim').addEventListener('click', () => guard(claim));
$('dispute').addEventListener('change', (e) => {
  if (!state) return;
  state.disputeOpen = e.target.checked;
  timeline(state.disputeOpen ? 'Dispute opened — payout held in escrow' : 'Dispute closed');
  saveState(); render();
});
$('btn-reset').addEventListener('click', () => { state = null; saveState(); setStatus(''); $('decision').hidden = true; render(); });
$('btn-export').addEventListener('click', () => {
  if (!state) return;
  const payload = {
    app: 'LunasOrbit', network: 'stellar-testnet', invoice: state.invoice,
    config: state.config, phase: state.phase, escrow: state.escrow.publicKey,
    parties: [state.client, state.freelancer, state.agent].map(({ role, publicKey }) => ({ role, publicKey })),
    deliverable: state.deliverable && { url: state.deliverable.url, fingerprint: state.deliverable.fingerprint },
    checks: state.checks, timeline: state.timeline,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = 'lunasorbit-proof.json'; a.click();
  URL.revokeObjectURL(a.href);
});
$('d-sample').addEventListener('input', async (e) => { $('d-hash').textContent = await sha256Hex(e.target.value); });

render();
sha256Hex($('d-sample').value).then((h) => { if (!state?.deliverable) $('d-hash').textContent = h; });
if (state) refreshBalances().then(render).catch(() => {});
