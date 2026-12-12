// Reproduction: a request's service is not kept with it across a restart.
// Rule: spec/wallet/requests.md, "A request waits with the exact terms it was asked with"
//       spec/wallet/index.md, "The payment must fit each budget before it spends"
// Every step is recorded, so one run shows the whole picture even where a step is refused.
import { createServer } from "node:http";
import { appendFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect } from "effect";
import { expect, test, vi } from "vitest";
import * as custodyRules from "../gen/wallet__custody.effect.vibe";
import { openWallet, type WalletHost } from "../src/wallet.vibe";

const e18 = (n: number): string => (BigInt(n) * 10n ** 18n).toString();
const evmRecipient = "0x000000000000000000000000000000000000b2b2";
const logFile = process.env.REPRO_LOG ?? join(tmpdir(), "repro-steps.log");
const results: Record<string, string> = {};

function note(step: string, value: unknown): void {
  const line = `${step}: ${typeof value === "string" ? value : JSON.stringify(value)}`;
  appendFileSync(logFile, line + "\n");
  results[step] = line;
}

// Runs a step and records either its result or the wallet's refusal, without stopping.
async function step<T>(name: string, run: () => Promise<T>, show: (value: T) => string = (value) => JSON.stringify(value)): Promise<T | undefined> {
  try {
    const value = await run();
    note(name, show(value));
    return value;
  } catch (error) {
    note(name, `REFUSED ${reasonOf(error)}`);
    return undefined;
  }
}

const reasonOf = (error: unknown): string =>
  typeof error === "object" && error !== null && "reason" in error && typeof error.reason === "string" ? error.reason : String(error).slice(0, 200);

const opened = (review: { intentId: string }): string => (review.intentId === "" ? "not opened" : `opened intent ${review.intentId.slice(0, 16)}…`);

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
        case "WALLET_EVM_RPC_URL": case "WALLET_SOLANA_RPC_URL": return url;
        case "WALLET_EVM_CHAIN_ID": case "WALLET_SOLANA_CHAIN_ID": return "1";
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

test("a request asked for a service keeps it across a restart", async () => {
  const rpcUrl = await stubRpc();
  const dir = await mkdtemp(join(tmpdir(), "wallet-request-service-"));
  const open = () => Effect.runPromise(Effect.provide(openWallet(hostOf(dir, rpcUrl)), NodeServices.layer));
  const ask = (wallet: Awaited<ReturnType<typeof open>>, service?: string) =>
    Effect.runPromise(wallet.ask({ family: "Evm", recipient: evmRecipient, amount: "4", ...(service === undefined ? {} : { service }) }, "AgentAsks"));
  const review = (wallet: Awaited<ReturnType<typeof open>>, id: number) => Effect.runPromise(wallet.review(id));
  const list = (wallet: Awaited<ReturnType<typeof open>>) => Effect.runPromise(wallet.requests());
  const rows = (value: unknown) => JSON.stringify(value);

  const first = await open();
  const status = await step("0 create", () => Effect.runPromise(first.create()), (made) => JSON.stringify(made.accounts));
  if (status === undefined) throw new Error("the wallet could not be created");

  const evm = status.accounts.find((account) => account.family === "evm");
  await step("D status", () => Effect.runPromise(first.status()), (held) => JSON.stringify(held.accounts));
  await step("D quote 1 ETH", () => Effect.runPromise(first.quote({ family: "Evm", token: "", recipient: evmRecipient, amount: "1" })), (quoted) => "quoted");
  await step("D ask 1 ETH, token empty", () => Effect.runPromise(first.ask({ family: "Evm", token: "", recipient: evmRecipient, amount: "1" }, "OwnerAsks")), (made) => `request #${made.request.id}`);
  if (evm !== undefined) {
    await step("D ask 1 ETH, token empty, account from status", () => Effect.runPromise(first.ask({ family: "Evm", account: evm.address, token: "", recipient: evmRecipient, amount: "1" }, "OwnerAsks")), (made) => `request #${made.request.id}`);
    await step("D ask 1 ETH, token empty, account lower-cased", () => Effect.runPromise(first.ask({ family: "Evm", account: evm.address.toLowerCase(), token: "", recipient: evmRecipient, amount: "1" }, "OwnerAsks")), (made) => `request #${made.request.id}`);
  }

  const spy = vi.spyOn(custodyRules, "walletAccountHeld");
  await Effect.runPromise(first.quote({ family: "Evm", token: "", recipient: evmRecipient, amount: "1" })).catch(() => undefined);
  note("D calls seen by walletAccountHeld", JSON.stringify(spy.mock.calls.map((call) => [call[0]?.held, call[0]?.on, call[0]?.evmAccount === "" ? "" : "set", call[1], call[2]?.slice(0, 12), call[3]])));
  spy.mockRestore();

  const asked = await step("1 ask(service=paidapi, 4 ETH)", () => ask(first, "paidapi"), (made) => `request #${made.request.id}`);
  if (asked === undefined) throw new Error("the request could not be asked");
  await step("2 waiting requests before the restart", () => list(first), rows);

  // A restart: the same state directory, opened again.
  const second = await open();
  await step("3 waiting requests after the restart", () => list(second), rows);
  await step("4 budget left, paidapi", () => Effect.runPromise(second.spendRoom({ family: "Evm", service: "paidapi" })), (room) => JSON.stringify(room.remaining));
  await step("5 budget left, default", () => Effect.runPromise(second.spendRoom({ family: "Evm" })), (room) => JSON.stringify(room.remaining));
  await step("6 review of the original request after the restart", () => review(second, asked.request.id), opened);

  // Control A: in the reopened wallet, a fresh request that names the service passes the budget.
  const fresh = await step("7 ask again with the service, after the restart", () => ask(second, "paidapi"), (made) => `request #${made.request.id}`);
  if (fresh !== undefined) await step("8 review of the fresh request", () => review(second, fresh.request.id), opened);

  // Control B: the wallet that was never restarted reviews the original request.
  await step("9 review of the original request without a restart", () => review(first, asked.request.id), opened);

  // Control C: a request with no service, for the same amount, is reviewed against the generic budget.
  const plain = await step("10 ask with no service, 4 ETH", () => ask(first), (made) => `request #${made.request.id}`);
  if (plain !== undefined) await step("11 review of the no-service request", () => review(first, plain.request.id), opened);

  console.log(results["6 review of the original request after the restart"]);
  expect(results["6 review of the original request after the restart"]).toContain("spend limits");
}, 60_000);
