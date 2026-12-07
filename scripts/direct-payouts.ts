/**
 * One-off: direct tagged payouts after Altana session expiry.
 * Never prints keys. Requires LIVE=1 to broadcast.
 */
import { encodeFunctionData, erc20Abi, formatUnits, parseUnits, type Hex } from "viem";
import * as textile from "../src/textile.ts";
import { allowance, balances } from "../src/balances.ts";
import { TOKENS, txUrl } from "../src/chain.ts";
import { pub } from "../src/identity.ts";
import { loadAdmin, EXPECTED_WALLET } from "../src/keys.ts";
import { ATTRIBUTION_CODE, taggedWalletClient, isTagged, SUFFIX } from "../src/attribution.ts";
import { writeFileSync, mkdirSync } from "node:fs";

const live = process.env.LIVE === "1";
const LAGOS = "0xceBab84B36620630859040261bA3E1Bae528b000" as const;
const JAKARTA = "0xFE73e70B8CC08fFC9F5d4D54Af2Ab48BFfC13B34" as const;
const REMOTE = "0x4BA98f11F6dA3d87A3E9840EB21253815206B838" as const;
const REACTOR = "0xa9AA0a64769cBed4d3B1Ceb4Df01CdE915C235b3" as const;

const results: any[] = [];
function rec(e: any) {
  results.push({ t: new Date().toISOString(), ...e });
  const safe = JSON.stringify(e, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2);
  console.log(safe);
}

async function confirm(hash: Hex, label: string) {
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 90_000 });
  const tx = await pub.getTransaction({ hash });
  const tagged = isTagged(tx.input as Hex);
  rec({ event: "confirmed", label, txHash: hash, celoscan: txUrl(hash), status: r.status, tagged, inputLen: (tx.input as string).length });
  if (r.status !== "success") throw new Error(`${label} reverted: ${hash}`);
  if (!tagged) throw new Error(`${label} confirmed but UNTAGGED: ${hash}`);
  return r;
}

async function main() {
  const admin = loadAdmin();
  if (admin.address.toLowerCase() !== EXPECTED_WALLET.toLowerCase()) throw new Error("unexpected wallet");
  const wc = taggedWalletClient(admin.account);
  const b0 = await balances(admin.address);
  rec({ event: "start", live, wallet: admin.address, attribution: ATTRIBUTION_CODE, suffix: SUFFIX, balances: Object.fromEntries(Object.entries(b0).map(([k, v]) => [k, v.fmt])), nonce: await pub.getTransactionCount({ address: admin.address }) });
  if (Number(b0.USDT.fmt) < 6.5) throw new Error("USDT balance too low");
  if (Number(b0.CELO.fmt) < 1) throw new Error("CELO too low for gas");

  const approveAmt = parseUnits("5", 6);
  const have = await allowance(TOKENS.USDT.address, admin.address, REACTOR);
  if (have < approveAmt) {
    rec({ event: "plan", step: "approve USDT to Textile reactor", amount: "5" });
    if (live) {
      const h = await wc.sendTransaction({
        to: TOKENS.USDT.address,
        data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [REACTOR, approveAmt] }),
      });
      rec({ event: "sent", label: "approve-usdt-reactor", txHash: h, celoscan: txUrl(h) });
      await confirm(h, "approve-usdt-reactor");
    }
  } else {
    rec({ event: "skip-approve", have: formatUnits(have, 6) });
  }

  // 1. Direct 1.00 USDT to contractor-remote-usd
  {
    const amount = parseUnits("1", 6);
    rec({ event: "plan", step: "USDT transfer", to: "contractor-remote-usd", address: REMOTE, amount: "1.00" });
    if (live) {
      const h = await wc.sendTransaction({
        to: TOKENS.USDT.address,
        data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [REMOTE, amount] }),
      });
      rec({ event: "sent", label: "payout-remote-usdt-1.00", txHash: h, celoscan: txUrl(h), amount: "1.00", token: "USDT", recipient: "contractor-remote-usd" });
      await confirm(h, "payout-remote-usdt-1.00");
    }
  }

  // helper: Textile swap USDT -> token, then transfer to contractor
  async function fxPayout(opts: { label: string; buy: "cNGN" | "IDRX"; usdt: string; to: `0x${string}`; contractor: string }) {
    const sell = parseUnits(opts.usdt, 6);
    const token = TOKENS[opts.buy];
    const pv = await textile.preview(TOKENS.USDT.address, token.address, sell);
    rec({ event: "textile.preview", label: opts.label, status: pv.status, buyAmount: pv.buyAmount, buyFmt: `${formatUnits(BigInt(pv.buyAmount ?? 0), token.decimals)} ${opts.buy}`, reason: pv.reason, takerPays: pv.takerPays });
    if (pv.status !== "preview") {
      rec({ event: "skip", label: opts.label, reason: `no preview: ${pv.reason}` });
      return false;
    }
    if (!live) return true;
    const firm = await textile.requestFirm(admin.account, TOKENS.USDT.address, token.address, sell);
    if (firm.status !== "quoted" || !firm.quote || !firm.transactions) {
      rec({ event: "skip", label: opts.label, reason: `no firm quote: ${firm.reason}`, rfqId: firm.rfqId });
      return false;
    }
    const q = firm.quote;
    rec({ event: "textile.firm", label: opts.label, rfqId: firm.rfqId, takerPays: q.takerPays, buyAmount: q.buyAmount, buyFmt: `${formatUnits(BigInt(q.buyAmount), token.decimals)} ${opts.buy}`, expiresAt: q.expiresAt, reactor: q.reactor, taker: q.taker });
    if (q.taker.toLowerCase() !== admin.address.toLowerCase()) throw new Error("quote bound to different taker");
    if (BigInt(q.takerPays) > sell) throw new Error("takerPays exceeds requested");
    if (Date.now() >= Date.parse(q.expiresAt) - 3000) {
      await textile.cancel(firm.rfqId, firm.claimToken);
      rec({ event: "skip", label: opts.label, reason: "quote already near expiry" });
      return false;
    }
    const sh = await wc.sendTransaction({
      to: firm.transactions.swap.to,
      data: firm.transactions.swap.data,
      value: BigInt(firm.transactions.swap.value || "0"),
    });
    rec({ event: "sent", label: `${opts.label}-swap`, txHash: sh, celoscan: txUrl(sh), amount: opts.usdt, token: "USDT", buy: opts.buy, buyAmount: formatUnits(BigInt(q.buyAmount), token.decimals) });
    await textile.submit(firm.rfqId, firm.claimToken, sh);
    await confirm(sh, `${opts.label}-swap`);
    const th = await wc.sendTransaction({
      to: token.address,
      data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [opts.to, BigInt(q.buyAmount)] }),
    });
    rec({ event: "sent", label: `${opts.label}-transfer`, txHash: th, celoscan: txUrl(th), amount: formatUnits(BigInt(q.buyAmount), token.decimals), token: opts.buy, recipient: opts.contractor });
    await confirm(th, `${opts.label}-transfer`);
    return true;
  }

  const cngnOk = await fxPayout({ label: "payout-lagos-cngn", buy: "cNGN", usdt: "2.00", to: LAGOS, contractor: "contractor-lagos" });
  const idrxOk = await fxPayout({ label: "payout-jakarta-idrx", buy: "IDRX", usdt: "2.00", to: JAKARTA, contractor: "contractor-jakarta" });

  // If IDRX failed, do a second cNGN payout of 1.50 instead (still under 6).
  if (!idrxOk) {
    await fxPayout({ label: "payout-lagos-cngn-2", buy: "cNGN", usdt: "1.50", to: LAGOS, contractor: "contractor-lagos" });
  }

  // Another small USD payout to reach 4 payouts if we have room (1+2+2=5, plus 1 = 6).
  if (idrxOk && cngnOk && live) {
    const amount = parseUnits("1", 6);
    rec({ event: "plan", step: "USDT transfer 2", to: "contractor-remote-usd", amount: "1.00" });
    const h = await wc.sendTransaction({
      to: TOKENS.USDT.address,
      data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [REMOTE, amount] }),
    });
    rec({ event: "sent", label: "payout-remote-usdt-1.00-b", txHash: h, celoscan: txUrl(h), amount: "1.00", token: "USDT", recipient: "contractor-remote-usd" });
    await confirm(h, "payout-remote-usdt-1.00-b");
  }

  const b1 = await balances(admin.address);
  rec({ event: "done", balances: Object.fromEntries(Object.entries(b1).map(([k, v]) => [k, v.fmt])), nonce: await pub.getTransactionCount({ address: admin.address }) });
}

main()
  .catch((e) => {
    rec({ event: "error", message: String(e?.message ?? e).slice(0, 800) });
    process.exitCode = 1;
  })
  .finally(() => {
    mkdirSync("/workspace/celo-hackathon/rigbase-payout/runs/live", { recursive: true });
    const path = `/workspace/celo-hackathon/rigbase-payout/runs/live/2026-12-07-direct-payouts.json`;
    writeFileSync(path, JSON.stringify(results, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2));
    console.log("wrote", path);
  });
