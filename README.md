# Reproduction: a wallet request's service tag does not survive a restart

Reproduces a defect in elizaOS/eliza at commit
`334fa822c88efa3b31202bbf18d382dac66abe47` (branch `develop`).

## The claim

In `packages/plugin-wallet/src/wallet.vibe`, the service a transfer request is asked for
is kept in an in-memory map, not with the request on the desk (line numbers at the pinned commit):

- line 251: `const requestServices = new Map<number, string>()`, created each time the wallet is opened
- line 834: `ask` records it with `requestServices.set(kept.id, …)`; the desk row carries no service
- line 878: `review` reads it back as `requestServices.get(id) ?? defaultService`
- line 890: the operation is `"AssetTransfer"` when `service === defaultService`, else `"PayForService"`
- lines 977-978: `decide` deletes the entry before submitting, so a refused approval also drops it

So after a restart, a request that was asked for service X is reviewed against the default
service's budget, and on approval is journaled as a default `AssetTransfer` (line 932 writes the
service only when it is not the default). The first two effects are what the test shows; the
journaling is read from the code and was not exercised dynamically.

The rule it touches: `spec/wallet/requests.md`, "A request waits with the exact terms it was
asked with", together with the per-service budgets of `spec/wallet/index.md`.

## The test

`test/request-service-kept.test.ts` uses only the plugin's public API (`openWallet`, `create`, `ask`,
`requests`, `spendRoom`, `review`) with a local JSON-RPC stub and the real plugin source:

1. Per-service budgets: `paidapi` may spend 5 ETH per request, the generic service 2 ETH.
2. The agent asks for 4 ETH with `service: "paidapi"`. Accepted as request #1.
3. The wallet is opened again on the same state directory (a restart). The same request is still waiting, unchanged.
4. The original request is reviewed. It is refused with
   "The payment exceeds this wallet's per-request or daily spend limits."
5. Controls: after the restart, a fresh request that names the service reviews fine; the wallet that was
   never restarted reviews the original request fine; a request for the same amount with no service is
   refused with the same message.

## Recorded output

From the `repro` workflow run for commit `5f71459234`
(https://github.com/DSHCorrectover/eliza-wallet-request-service-repro/actions/runs/49019443507), account
addresses omitted:

```
0 create: an EVM and a Solana account, both connected
1 ask(service=paidapi, 4 ETH): request #1
2 waiting requests before the restart: [{"id":1,"family":"evm","asset":"native","symbol":"ETH","amount":"4","asker":"agent"}]
3 waiting requests after the restart: [{"id":1,"family":"evm","asset":"native","symbol":"ETH","amount":"4","asker":"agent"}]
4 budget left, paidapi: {"serviceRequest":"5000000000000000000","serviceDay":"50000000000000000000"}
5 budget left, default: {"serviceRequest":"2000000000000000000","serviceDay":"5000000000000000000"}
6 review of the original request after the restart: REFUSED The payment exceeds this wallet's per-request or daily spend limits.
7 ask again with the service, after the restart: request #2
8 review of the fresh request: opened intent 01ecb415868cae97…
9 review of the original request without a restart: opened intent 22c4159ff465fa0b…
10 ask with no service, 4 ETH: request #3
11 review of the no-service request: REFUSED The payment exceeds this wallet's per-request or daily spend limits.
```

Rows 2 and 3 also show the point directly: the waiting request as the desk lists it carries no service.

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
