// Headless end-to-end proof on Stellar testnet:
// 2-of-3 multisig escrow (client/agent/freelancer) -> client funds ->
// freelancer anchors SHA-256 deliverable fingerprint (memo hash) ->
// agent rule checks -> auto-release co-signed by agent+freelancer as
// claimable balance -> freelancer claims. Also proves a single signer
// cannot drain the escrow. Prints/writes ONLY public data, never secrets.
import * as Sdk from '@stellar/stellar-sdk';
import { createHash } from 'node:crypto';
import { writeFileSync, mkdirSync } from 'node:fs';
import { runAgentChecks, releaseDecision, invoiceId, evaluateGuardPolicy, DEFAULT_GUARD_POLICY } from '../logic.js';

const server = new Sdk.Horizon.Server('https://horizon-testnet.stellar.org');
const AMOUNT = 250;
const invoice = invoiceId();
const proof = [];
const builder = (account) => new Sdk.TransactionBuilder(account, {
  fee: Sdk.BASE_FEE, networkPassphrase: Sdk.Networks.TESTNET,
}).setTimeout(120);
async function submit(tx, signers) {
  signers.forEach((kp) => tx.sign(kp));
  return server.submitTransaction(tx);
}
async function fund(publicKey) {
  const res = await fetch(`https://friendbot.stellar.org?addr=${publicKey}`);
  if (!res.ok) throw new Error(`Friendbot ${res.status}`);
  return res.json();
}
const record = (what, hash) => {
  proof.push({ what, hash, url: `https://stellar.expert/explorer/testnet/tx/${hash}` });
  console.log(`${what}\n  ${hash}`);
};

const client = Sdk.Keypair.random();
const freelancer = Sdk.Keypair.random();
const agent = Sdk.Keypair.random();
const escrow = Sdk.Keypair.random();
console.log('Invoice:', invoice);
console.log('Client    :', client.publicKey());
console.log('Freelancer:', freelancer.publicKey());
console.log('Agent     :', agent.publicKey());
console.log('Escrow    :', escrow.publicKey());

for (const kp of [client, freelancer, agent]) await fund(kp.publicKey());
record('Escrow funded (Friendbot)', (await fund(escrow.publicKey())).hash);

{
  const account = await server.loadAccount(escrow.publicKey());
  const tx = builder(account);
  [client, agent, freelancer].forEach((kp) => tx.addOperation(Sdk.Operation.setOptions({
    signer: { ed25519PublicKey: kp.publicKey(), weight: 1 },
  })));
  tx.addOperation(Sdk.Operation.setOptions({ masterWeight: 0, lowThreshold: 2, medThreshold: 2, highThreshold: 2 }));
  record('Escrow locked 2-of-3 multisig, master weight 0', (await submit(tx.build(), [escrow])).hash);
}

{
  const account = await server.loadAccount(client.publicKey());
  const tx = builder(account)
    .addOperation(Sdk.Operation.payment({ destination: escrow.publicKey(), asset: Sdk.Asset.native(), amount: String(AMOUNT) }))
    .addMemo(Sdk.Memo.text(invoice))
    .build();
  record(`Client funded escrow ${AMOUNT} XLM (${invoice})`, (await submit(tx, [client])).hash);
}

// Negative check: client alone cannot claw the milestone back.
{
  const account = await server.loadAccount(escrow.publicKey());
  const tx = builder(account).addOperation(Sdk.Operation.payment({
    destination: client.publicKey(), asset: Sdk.Asset.native(), amount: String(AMOUNT),
  })).build();
  try {
    await submit(tx, [client]);
    throw new Error('UNEXPECTED: single-signature clawback succeeded');
  } catch (err) {
    const codes = err?.response?.data?.extras?.result_codes;
    if (!codes) throw err;
    console.log(`Single-signature clawback correctly rejected: ${JSON.stringify(codes)}`);
    proof.push({ what: 'Single-signature clawback rejected by network', resultCodes: codes });
  }
}

const sample = 'logo-final.svg + brand-sheet.pdf + source-files.zip — Riski Design, milestone 1';
const fingerprint = createHash('sha256').update(sample).digest('hex');
const submittedAt = Date.now();
{
  const account = await server.loadAccount(freelancer.publicKey());
  const tx = builder(account)
    .addOperation(Sdk.Operation.payment({ destination: escrow.publicKey(), asset: Sdk.Asset.native(), amount: '0.0000001' }))
    .addMemo(Sdk.Memo.hash(fingerprint))
    .build();
  record(`Freelancer anchored deliverable SHA-256 ${fingerprint.slice(0, 16)}…`, (await submit(tx, [freelancer])).hash);
}

const { checks, allPass } = runAgentChecks({
  fundedXlm: AMOUNT, amountXlm: AMOUNT,
  deliverableUrl: 'https://example.com/deliverables/logo-pack-final.zip',
  fingerprint, recomputedFingerprint: createHash('sha256').update(sample).digest('hex'),
  submittedAt, deadlineAt: submittedAt + 3 * 864e5, checklist: [true, true, true],
});
console.log('Agent checks:', checks.map((c) => `${c.pass ? '✓' : '✗'} ${c.id}`).join(' '));
if (!allPass) throw new Error('Agent checks failed unexpectedly');
proof.push({ what: 'Agent checks all pass', checks });

const decision = releaseDecision({
  phase: 'checked', agentAllPass: allPass, clientApproved: false, disputeOpen: false,
  submittedAt, reviewHours: 48, now: submittedAt + 49 * 3600 * 1000,
});
console.log('Release decision (client silent past review window):', decision);
if (decision.mode !== 'auto-release') throw new Error('Expected auto-release decision');
proof.push({ what: 'Auto-release decision', decision });

const guardBlocked = evaluateGuardPolicy({
  policy: DEFAULT_GUARD_POLICY, amountXlm: 600, releasedTodayXlm: 0,
  recipientPublicKey: freelancer.publicKey(), allowlist: [freelancer.publicKey()],
  agentAllPass: true, mode: 'auto-release',
});
console.log('OrbitGuard over-limit attempt:', guardBlocked);
if (guardBlocked.allowed) throw new Error('OrbitGuard should block 600 XLM auto-release');
proof.push({ what: 'OrbitGuard blocked over-limit auto-release (no tx built)', guard: guardBlocked });

const guardAllowed = evaluateGuardPolicy({
  policy: DEFAULT_GUARD_POLICY, amountXlm: AMOUNT, releasedTodayXlm: 0,
  recipientPublicKey: freelancer.publicKey(), allowlist: [freelancer.publicKey()],
  agentAllPass: allPass, mode: 'auto-release',
});
console.log('OrbitGuard actual release:', guardAllowed);
if (!guardAllowed.allowed) throw new Error('OrbitGuard should allow the milestone release');
proof.push({ what: 'OrbitGuard allowed milestone release', guard: guardAllowed, policy: DEFAULT_GUARD_POLICY });

{
  const account = await server.loadAccount(escrow.publicKey());
  const tx = builder(account)
    .addOperation(Sdk.Operation.createClaimableBalance({
      asset: Sdk.Asset.native(), amount: String(AMOUNT),
      claimants: [
        new Sdk.Claimant(freelancer.publicKey(), Sdk.Claimant.predicateUnconditional()),
        new Sdk.Claimant(escrow.publicKey(),
          Sdk.Claimant.predicateNot(Sdk.Claimant.predicateBeforeRelativeTime(String(7 * 24 * 3600)))),
      ],
    }))
    .addMemo(Sdk.Memo.text(`${invoice}:PAYOUT`))
    .build();
  record(`Auto-release: ${AMOUNT} XLM claimable by freelancer (agent+freelancer co-sign)`,
    (await submit(tx, [agent, freelancer])).hash);
}

{
  const balances = await server.claimableBalances().claimant(freelancer.publicKey()).limit(10).call();
  const entry = balances.records.find((r) => Number(r.amount) === AMOUNT);
  if (!entry) throw new Error('Claimable balance not found');
  console.log('Claimable balance ID:', entry.id);
  proof.push({ what: 'Claimable balance ID', id: entry.id });
  const account = await server.loadAccount(freelancer.publicKey());
  const tx = builder(account)
    .addOperation(Sdk.Operation.claimClaimableBalance({ balanceId: entry.id }))
    .addMemo(Sdk.Memo.text(`${invoice}:CLAIM`))
    .build();
  record(`Freelancer claimed ${AMOUNT} XLM — lunas`, (await submit(tx, [freelancer])).hash);
}

mkdirSync(new URL('../proof/', import.meta.url), { recursive: true });
writeFileSync(new URL('../proof/testnet-proof.json', import.meta.url), JSON.stringify({
  app: 'LunasOrbit', network: 'stellar-testnet', generatedAt: new Date().toISOString(),
  invoice, amountXlm: AMOUNT, deliverableFingerprintSha256: fingerprint,
  escrow: escrow.publicKey(),
  parties: { client: client.publicKey(), freelancer: freelancer.publicKey(), agent: agent.publicKey() },
  proof,
}, null, 2));
console.log('Wrote proof/testnet-proof.json');
