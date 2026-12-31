"use strict";

// Kite x402 seller for Greenlight's paid gate.
//
// One gated draft costs $0.01 USDC. The flow follows the x402 v1 spec:
//   1. caller POSTs /api/gate with no X-Payment header -> 402 + payment terms
//   2. caller (a Kite Passport agent, or any x402 client) signs an
//      EIP-3009 transferWithAuthorization and retries with the signature
//      as base64 JSON in the X-Payment header
//   3. we ask the facilitator to /verify, then /settle, then run the gate
//   4. the response carries a PAYMENT-RESPONSE header with the settlement,
//      and the payer + transaction hash go into the audit trail
//
// The server never touches a private key or a chain node. On the default
// testnet setup the public facilitator settles for free; mainnet needs a
// facilitator with an account (Coinbase CDP: 1,000 settlements/month free).
//
// Config (env vars, see .env.example):
//   KITE_PAY_TO          EVM wallet that receives the $0.01 (required to
//                        enable payments; without it the gate runs free)
//   KITE_FACILITATOR_URL default https://x402.org/facilitator/ (testnets)
//   KITE_NETWORK         default base-sepolia
//   KITE_ASSET           default USDC on Base Sepolia
//   KITE_PRICE_USDC      default 0.01
//   KITE_RESOURCE        default https://greenlight-gate.netlify.app/api/gate
//
// This is the GoKiteAI stack (gokite.ai), the Kite x SERV Builder Rewards
// partner. It is NOT Kite-01 (usekite.tech), a separate payments project.

const DEFAULT_FACILITATOR = "https://x402.org/facilitator/";
const DEFAULT_NETWORK = "base-sepolia";
// USDC on Base Sepolia (6 decimals). Verified on-chain: this address
// holds the Circle USDC contract (name/symbol USDC, 6 decimals). The
// similar-looking ...7c address has no code — never use it.
const DEFAULT_ASSET = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const DEFAULT_PRICE_USDC = "0.01";
const DEFAULT_RESOURCE = "https://greenlight-gate.netlify.app/api/gate";
const USDC_DECIMALS = 6;

function config() {
  const payTo = (process.env.KITE_PAY_TO || "").trim();
  return {
    payTo,
    facilitator: (process.env.KITE_FACILITATOR_URL || DEFAULT_FACILITATOR).replace(/\/$/, "") + "/",
    network: (process.env.KITE_NETWORK || DEFAULT_NETWORK).trim(),
    asset: (process.env.KITE_ASSET || DEFAULT_ASSET).trim(),
    priceUsdc: (process.env.KITE_PRICE_USDC || DEFAULT_PRICE_USDC).trim(),
    resource: (process.env.KITE_RESOURCE || DEFAULT_RESOURCE).trim(),
  };
}

function kiteEnabled() {
  const { payTo } = config();
  return /^0x[0-9a-fA-F]{40}$/.test(payTo);
}

function kiteStatus() {
  const c = config();
  return {
    enabled: kiteEnabled(),
    priceUsdc: c.priceUsdc,
    network: c.network,
    asset: c.asset,
    payTo: c.payTo || null,
    facilitator: c.facilitator,
  };
}

// "$0.01" -> "10000" atomic units (USDC has 6 decimals).
function priceAtomic(priceUsdc) {
  const [whole, frac = ""] = String(priceUsdc).split(".");
  const padded = (frac + "000000").slice(0, USDC_DECIMALS);
  return String(BigInt(whole || "0") * 10n ** BigInt(USDC_DECIMALS) + BigInt(padded || "0"));
}

function paymentRequirements() {
  const c = config();
  return {
    scheme: "exact",
    network: c.network,
    maxAmountRequired: priceAtomic(c.priceUsdc),
    resource: c.resource,
    description: "Greenlight verification — one gated draft, checked claim by claim and scored out of 100",
    mimeType: "application/json",
    payTo: c.payTo,
    maxTimeoutSeconds: 300,
    asset: c.asset,
    // extra.name must be the token's ON-CHAIN name: the facilitator
    // verifies the signature against a domain built from this name AND
    // checks it against the contract's name(). Base Sepolia USDC's
    // on-chain name is "USDC" (mainnet USDC is "USD Coin" — using that
    // here makes every correctly-signed payment fail verification).
    extra: { name: "USDC", version: "2" },
  };
}

function paymentRequired() {
  return {
    x402Version: 1,
    error: "X-Payment header is required",
    accepts: [paymentRequirements()],
  };
}

function parsePaymentHeader(headers) {
  const raw = headers["x-payment"] || headers["X-Payment"];
  if (!raw) return null;
  return JSON.parse(Buffer.from(String(raw), "base64").toString("utf8"));
}

async function callFacilitator(path, body) {
  const { facilitator } = config();
  // Public testnet facilitators are slow and bursty (15s–90s+ per call);
  // the timeout is env-configurable so a slow facilitator fails late
  // rather than mid-settlement. Default 90s.
  const timeoutMs = Number(process.env.KITE_FACILITATOR_TIMEOUT_MS || "90000");
  let res;
  try {
    res = await fetch(facilitator + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const cause = err.cause ? ` (cause: ${err.cause.code || err.cause.message || err.cause})` : "";
    throw new Error(`facilitator ${path} unreachable: ${err.message}${cause}`);
  }
  const data = await res.json().catch(() => ({}));
  // The facilitator answers invalid payments with isValid:false, sometimes
  // on a non-200 status. Return the body either way so the caller can
  // read isValid; only a network failure throws.
  return data;
}

async function verifyAndSettle(paymentPayload) {
  const requirements = paymentRequirements();
  const body = { x402Version: 1, paymentPayload, paymentRequirements: requirements };
  const verified = await callFacilitator("verify", body);
  if (!verified.isValid) {
    return { ok: false, error: verified.invalidReason || verified.error || "payment could not be verified" };
  }
  const settled = await callFacilitator("settle", body);
  if (!settled.success) {
    return { ok: false, error: settled.errorReason || settled.error || "payment could not be settled" };
  }
  return {
    ok: true,
    payer: settled.payer || verified.payer || null,
    transaction: settled.transaction || null,
    network: settled.network || requirements.network,
    settlement: settled,
  };
}

function paymentResponseHeader(settlement) {
  return Buffer.from(JSON.stringify(settlement)).toString("base64");
}

module.exports = {
  config,
  kiteEnabled,
  kiteStatus,
  priceAtomic,
  paymentRequirements,
  paymentRequired,
  parsePaymentHeader,
  verifyAndSettle,
  paymentResponseHeader,
};
