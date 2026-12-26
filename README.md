# LunasOrbit — Agent-guarded milestone escrow for freelancers on Stellar

*Lunas* is Indonesian for "paid in full". LunasOrbit makes sure freelancers actually get there —
without a marketplace taking a big cut, and without either side having to trust the other with cash.

Built for **Stellar Hacks: Full Orbit** (DoraHacks). Everything below runs on **Stellar testnet**
with throwaway demo keys. No mainnet funds, no real secret keys.

## The problem

Indonesian freelancers (designers, developers, editors) live between two bad options:

- **Deliver first, chase payment later** — files sent, invoice ignored for weeks, sometimes forever.
- **Demand full payment upfront** — clients walk away, especially cross-border clients who don't
  know you yet.

Marketplaces solve the trust problem but charge heavily for it and own the client relationship.
Direct clients on WhatsApp/Instagram have no escrow at all.

## The solution

Per-milestone escrow built only from native Stellar primitives — no contract deployment:

1. **2-of-3 multisig escrow.** Client, payment agent and freelancer are signers (weight 1,
   threshold 2, master key weight **0**). The client cannot claw funds back alone, the freelancer
   cannot grab them early, the agent cannot run off with them. We prove the negative case on-chain:
   a single-signature clawback is rejected by the network with `tx_bad_auth`.
2. **Fingerprinted delivery.** The freelancer's browser computes the deliverable's SHA-256 and
   anchors it on Stellar as a **memo hash**. Swapping files after submission breaks the match.
3. **Honest agent checks.** A transparent rule engine verifies funded amount, deliverable URL
   shape, fingerprint format + recomputed match, deadline, and checklist — each check shows its
   evidence. No black-box "AI approved it".
4. **OrbitGuard policy limits.** The agent signer is fenced: per-milestone cap, daily release
   limit, recipient allowlist, human (client) approval required for auto-release above a threshold,
   and auto-block when checks fail. Blocked releases never even build a transaction, and the block
   is written to the audit timeline.
5. **Release / auto-release / hold.** Client approval releases immediately (client + agent co-sign).
   Silence past the review window auto-releases (agent + freelancer co-sign) — the classic
   "client disappeared" case. A dispute holds funds in escrow while the public evidence timeline
   shows exactly what happened.
6. **Claimable-balance payout.** The pot is released as a claimable balance only the freelancer can
   claim, with a time predicate letting the escrow reclaim after 7 days if untouched — funds can
   never get stuck.

## Why Stellar

- Milestone amounts are small and frequent; Stellar fees are sub-cent with ~5s finality.
- Native multisig + claimable balances give treasurer-free custody **today**, no Soroban deployment
  or gas-token juggling required for the core flow.
- Memo hashes anchor deliverable fingerprints for the cost of one stroop payment.
- Stablecoin-ready: the same flow denominates in USDC on Stellar for real cross-border clients,
  which is exactly how Indonesian freelancers want to be paid.

## Architecture

```
index.html / styles.css   Static UI (GitHub Pages-ready, no build step)
app.js                    Browser flow: setup → fund → submit → check → release → claim
logic.js                  Pure logic: validation, agent checks, OrbitGuard, release decision
tests/logic.test.mjs      Unit tests (node --test)
scripts/e2e-testnet.mjs   Headless end-to-end proof run on Stellar testnet
proof/testnet-proof.json  Public keys + tx hashes from the latest proof run (no secrets)
```

The browser uses a vendored `@stellar/stellar-sdk` 13.3.0 bundle (`vendor/`, Apache-2.0) so the demo has no CDN dependency; the e2e script uses the same SDK from npm.
Demo keys are generated in-browser and kept only in `sessionStorage`; proof exports contain public
keys and transaction hashes only.

## Run it

```bash
npm install        # only needed for tests / e2e; the web demo is static
npm start          # http://127.0.0.1:4173  (or any static server / GitHub Pages)
npm test           # unit tests
npm run e2e:testnet  # full testnet proof run with fresh accounts (~1 min, Friendbot)
```

Demo flow in the UI: **1** create escrow → **2** client funds → **3** freelancer submits + anchors
hash → **4** agent checks → **5a** client approves *or* **5b** simulate review-window expiry for
auto-release → **6** freelancer claims. Try raising the amount above the OrbitGuard human-approval
threshold and hitting auto-release: it blocks, on the record. Toggle the dispute switch to see the
hold path.

## Testnet proof (latest verified run, 2026-12-26)

Invoice `LNS-3V6MZP`, milestone 250 XLM, escrow
`GDXNNFBYH4AWKH7FRNTZFL6RPZ6NOHZOP2A5I44BNOTGDHPEEXBJGEYB`.
Full machine-readable record: [`proof/testnet-proof.json`](proof/testnet-proof.json).

| Step | Transaction |
|---|---|
| Escrow locked 2-of-3 multisig, master weight 0 | [`524c52d7…`](https://stellar.expert/explorer/testnet/tx/524c52d7403da24b877f97f2c47577e61c468c0ba228f3af2f9aea12e4758255) |
| Client funded escrow 250 XLM | [`59be883c…`](https://stellar.expert/explorer/testnet/tx/59be883cbe0172728ca4fd532c14f325027189a25cd24af23456b0e25fb78096) |
| Single-signature clawback | rejected by network: `tx_bad_auth` |
| Deliverable SHA-256 anchored (memo hash) | [`45dfa4f3…`](https://stellar.expert/explorer/testnet/tx/45dfa4f374c043acbd0c8b8fa4c0ec5e3507611e9ffe7d88dab8e05a361b1249) |
| Agent checks | 6/6 pass (funded, URL, hash format, hash match, deadline, checklist) |
| OrbitGuard | 600 XLM auto-release blocked (over limit + human approval); 250 XLM allowed |
| Auto-release claimable balance (agent + freelancer) | [`249fac18…`](https://stellar.expert/explorer/testnet/tx/249fac1878897d1451bf2684cdba763b6e0d112038d8f6167ed69911e94f3c59) |
| Freelancer claimed 250 XLM | [`415c6bb5…`](https://stellar.expert/explorer/testnet/tx/415c6bb5e33f0e433974ba2bd1a4034781cc89c497c66e98091835d4e0bb1153) |

## Judging criteria mapping

- **Working product (30):** full flow executes on testnet from one click or one command; negative
  cases (clawback, over-limit release) are proven, not just claimed.
- **Innovation (25):** agent-guarded escrow from native primitives — multisig custody, memo-hash
  deliverable anchoring, policy-fenced agent signer (OrbitGuard), claimable-balance auto-release.
  Not another paywall, registry, or mixer.
- **Market fit (25):** built from a real Indonesian freelancer workflow (design milestones, direct
  clients, late-payment pain), stablecoin-ready for cross-border work.
- **Code quality (20):** pure logic separated and unit-tested, honest limitations below, no secrets
  in repo or proof files, static hosting with zero backend cost.

## Limitations (honest)

- Testnet demo: all parties' keys live in one browser tab for the walkthrough. Production needs
  per-party wallets (e.g. Freighter / passkeys) and the agent signer in isolated infrastructure.
- The agent verifies fingerprints, funding, deadlines and checklist state — it cannot judge design
  quality. That's what the review window + dispute hold are for.
- Deliverable URL liveness is format-checked in the demo, not fetched (CORS); production would
  fetch and hash the actual file server-side or via the freelancer's signed upload.
- Amounts are XLM testnet; production denominates in USDC with trustlines.

## Roadmap

1. USDC milestones + Freighter/passkey signing per party.
2. Soroban escrow contract for programmable splits (multi-milestone, partial release, arbitration).
3. Agent signer service with OrbitGuard policy API + audit log export.
4. WhatsApp/Telegram notifications for funded/submitted/auto-release events — where Indonesian
   freelancers and clients already talk.
5. Reputation from on-chain completion history (paid-on-time, dispute rate).

## Safety

Testnet only. Never paste a real secret key into the demo, never use mainnet funds with demo code.
MIT licensed.
