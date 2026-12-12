// Reproduction: a request's service is not kept with it across a restart.
// Rule: spec/wallet/requests.md, "A request waits with the exact terms it was asked with"
//       spec/wallet/index.md, "The payment must fit each budget before it spends"
import { createServer } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect } from "effect";
import { expect, test } from "vitest";
import { openWallet, type WalletHost } from "../src/wallet.vibe";

const e18 = (n: number): string => (BigInt(n) * 10n ** 18n).toString();
const evmRecipient = "0x000000000000000000000000000000000000b2b2";

async function stubRpc(): Promise<string> {
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => { body += chunk; });
    req.on("end", () => {
      const parsed = JSON.parse(body || "{}") as { id?: unknown; method?: string };
      const id = parsed.id ?? 1;
      let result: unknown = null;
      switch (parsed.method) {
        case "eth_chainId": result = "0x1"; break;
        case "eth_getBalance": result = `0x${(BigInt(100) * 10n ** 18n).toString(16)}`; break;
        case "eth_gasPrice": case "eth_maxPriorityFeePerGas": result = "0x1"; break;
        case "eth_estimateGas": result = "0x5208"; break;
        case "eth_blockNumber": result = "0x1"; break;
        case "eth_getTransactionCount": result = "0x0"; break;
        case "getGenesisHash": result = "1"; break;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return `http://127.0.0.1:${port}`;
}

function hostOf(dir: string, url: string): WalletHost {
  return {
    agentId: "1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d",
    ownerId: "6f1c2a52-8a4e-4b7d-9c1e-2f3a4b5c6d7e",
    stateDirectory: dir,
    storageKey: new Uint8Array(32).fill(7),
    setting: (name) => {
      switch (name) {
        case "WALLET_EVM_RPC_URL": return url;
        case "WALLET_EVM_CHAIN_ID": return "1";
        case "WALLET_SOLANA_RPC_URL": return url;
        case "WALLET_SOLANA_CHAIN_ID": return "1";
        // the generic per-service budget, which is what the "default" service gets
        case "WALLET_EVM_SERVICE_MAX_REQUEST_ATOMIC": return e18(2);
        case "WALLET_EVM_SERVICE_MAX_DAILY_ATOMIC": return e18(5);
        // the budget of the service the request is asked for
        case "WALLET_EVM_SERVICE_PAIDAPI_MAX_REQUEST_ATOMIC": return e18(5);
        case "WALLET_EVM_SERVICE_PAIDAPI_MAX_DAILY_ATOMIC": return e18(50);
        case "WALLET_EVM_MAX_REQUEST_ATOMIC": return e18(100);
        case "WALLET_EVM_MAX_DAILY_ATOMIC": return e18(1000);
        default: return "";
      }
    },
    ownerPresent: () => Promise.resolve(true),
  };
}

const reasonOf = (error: unknown): string =>
  typeof error === "object" && error !== null && "reason" in error && typeof error.reason === "string" ? error.reason : String(error).slice(0, 200);

test("a request asked for a service keeps it across a restart", async () => {
  const rpcUrl = await stubRpc();
  const dir = await mkdtemp(join(tmpdir(), "wallet-request-service-"));
  const open = () => Effect.runPromise(Effect.provide(openWallet(hostOf(dir, rpcUrl)), NodeServices.layer));

  const first = await open();
  const status = await Effect.runPromise(first.create());
  const evmAccount = status.accounts.find((account) => account.family === "evm")?.address ?? "";
  if (evmAccount === "") throw new Error("the created wallet holds no EVM account");
  const request = { family: "Evm" as const, account: evmAccount, recipient: evmRecipient, amount: "4", service: "paidapi" };

  const asked = await Effect.runPromise(first.ask(request, "AgentAsks"));
  console.log("1 ask(service=paidapi, 4 ETH) accepted as request", asked.request.id, "amount", asked.request.amount);
  console.log("2 the listed waiting request:", JSON.stringify(await Effect.runPromise(first.requests())));

  // A restart: the same state directory, opened again.
  const second = await open();
  console.log("3 after restart, same waiting request:", JSON.stringify(await Effect.runPromise(second.requests())));
  console.log("4 budget left under paidapi:", JSON.stringify((await Effect.runPromise(second.spendRoom({ family: "Evm", service: "paidapi" }))).remaining));
  console.log("5 budget left under default:", JSON.stringify((await Effect.runPromise(second.spendRoom({ family: "Evm" }))).remaining));

  let restarted = "";
  try {
    const review = await Effect.runPromise(second.review(asked.request.id));
    console.log("6 review of the original request after restart: opened", review.intentId !== "");
  } catch (error) {
    restarted = reasonOf(error);
    console.log("6 review of the original request after restart: refused -", restarted);
  }

  // Control A: in the same reopened wallet, a fresh request that names the service passes the budget.
  const fresh = await Effect.runPromise(second.ask(request, "AgentAsks"));
  try {
    const review = await Effect.runPromise(second.review(fresh.request.id));
    console.log("7 control: fresh request with the service, review after restart opened", review.intentId !== "");
  } catch (error) {
    console.log("7 control: fresh request with the service, review after restart refused -", reasonOf(error));
  }

  // Control B: the wallet that was never restarted reviews the original request.
  try {
    const review = await Effect.runPromise(first.review(asked.request.id));
    console.log("8 control: original request reviewed without a restart: opened", review.intentId !== "");
  } catch (error) {
    console.log("8 control: original request reviewed without a restart: refused -", reasonOf(error));
  }

  // Control C: the same amount with no service is refused at ask time, under the generic budget.
  try {
    await Effect.runPromise(first.ask({ family: "Evm", account: evmAccount, recipient: evmRecipient, amount: "4" }, "AgentAsks"));
    console.log("9 control: ask without a service for 4 ETH accepted");
  } catch (error) {
    console.log("9 control: ask without a service for 4 ETH refused -", reasonOf(error));
  }

  expect(restarted).toContain("spend limits");
}, 60_000);
