# Reproduction: a wallet request's service tag does not survive a restart

Reproduces a defect in elizaOS/eliza at commit
`334fa822c88efa3b31202bbf18d382dac66abe47` (branch `develop`).

## The claim

In `packages/plugin-wallet/src/wallet.vibe`, the service a transfer request is asked for
is kept in an in-memory map, not with the request on the desk:

- `const requestServices = new Map<number, string>()`, created each time the wallet is opened
- `ask` records it with `requestServices.set(kept.id, …)`; the desk row carries no service
- `review` reads it back as `requestServices.get(id) ?? defaultService`

So after a restart, a request that was asked as `PayForService` for service X is reviewed,
approved and journaled as a default `AssetTransfer`, and charged against the default
service's budget rather than X's.

## The test

`test/request-service-kept.test.ts` uses only the plugin's public API and its own test harness:

1. Per-service budgets: `paidapi` may spend 5 ETH per request, the generic service 2 ETH.
2. The agent asks for 4 ETH with `service: "paidapi"`. Accepted (fits the `paidapi` budget).
3. The wallet is opened again on the same state directory (a restart).
4. The same, unchanged request is reviewed. It is refused with
   "The payment exceeds this wallet's per-request or daily spend limits."
5. Controls: a fresh request that names the service passes after the restart; the wallet
   that was never restarted reviews the original request; the same amount with no service
   is refused at ask time.

## Run it

Push this repository to GitHub and read the `repro` workflow run, or locally:

```sh
git clone https://github.com/elizaOS/eliza.git && cd eliza
git checkout 334fa822c88efa3b31202bbf18d382dac66abe47
pnpm install --frozen-lockfile && pnpm gen
cp <this repo>/test/request-service-kept.test.ts packages/plugin-wallet/test/
cd packages/plugin-wallet && pnpm exec vitest run test/request-service-kept.test.ts
```

Needs Node 26 and pnpm 10.24.0.
