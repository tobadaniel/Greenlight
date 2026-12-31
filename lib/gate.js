"use strict";

// The gate as one server-side call: POST /api/gate runs the whole loop
// (pre-check -> evaluate -> rewrite, up to 3 rounds) and returns the
// verdict, the score journey and the full audit trail in a single
// response. The browser UI's step-by-step loop calls the same handlers
// one stage at a time; this is the API any agent framework calls before
// `send`, and the call the Kite x402 payment attaches to.
//
// Thresholds match the console graph: ship at 80+, rewrite below 80,
// stop after three rounds without a ship.

const { handlePrecheck, handleEvaluate, handleRewrite } = require("./handlers");
const kite = require("./kite");

const SHIP_SCORE = 80;
const MAX_ROUNDS = 3;

function stamp() {
  return new Date().toISOString();
}

async function handleGate(body) {
  const { brief, draft, caseId } = body || {};
  if (!brief || !draft) throw new Error("brief and draft are required");
  let current = draft;
  const rounds = [];
  const audit = [{ time: stamp(), event: "gate_started", detail: "brief and draft received" }];
  for (let round = 1; round <= MAX_ROUNDS; round++) {
    const pre = await handlePrecheck({ brief, draft: current });
    const flagged = (pre.claims || []).filter((c) => !c.supported);
    const verdict = await handleEvaluate({ brief, draft: current, caseId, round });
    const score = typeof verdict.score === "number" ? verdict.score : 0;
    const route = verdict.route || (score >= SHIP_SCORE ? "ship" : "block");
    rounds.push({
      round,
      claims: pre.claims || [],
      flagged: flagged.map((c) => c.text),
      score,
      route,
      decision: verdict.decision || (route === "ship" ? "accept" : "reject"),
      confidence: verdict.confidence ?? null,
      rubric: verdict.rubric || null,
      source: verdict.source || null,
    });
    audit.push({ time: stamp(), event: "round_evaluated", detail: `round ${round}: score ${score}, ${route}` });
    if (route === "ship") {
      audit.push({ time: stamp(), event: "gate_shipped", detail: `draft passed in ${round} of max ${MAX_ROUNDS} rounds` });
      return { verdict: "ship", roundsUsed: round, rounds, finalDraft: current, audit };
    }
    if (round === MAX_ROUNDS) break;
    const rw = await handleRewrite({ brief, draft: current, caseId, round, critique: verdict, flaggedClaims: flagged });
    if (!rw.draft) throw new Error("rewrite returned no draft");
    audit.push({ time: stamp(), event: "round_rewritten", detail: `round ${round} draft rewritten for re-check` });
    current = rw.draft;
  }
  audit.push({ time: stamp(), event: "gate_stopped", detail: `no ship after ${MAX_ROUNDS} rounds — draft never went out` });
  return { verdict: "stop_after_three", roundsUsed: MAX_ROUNDS, rounds, finalDraft: current, audit };
}

// POST /api/gate with Kite payments attached. Returns { status, headers, body }.
// When KITE_PAY_TO is not set the gate runs free (demo mode) and the
// result says so. When it is set, a missing or unverifiable X-Payment
// header gets a 402 with the payment terms; a settled payment runs the
// gate and the payer + transaction hash join the audit trail.
async function handlePaidGate(headers, body) {
  if (!kite.kiteEnabled()) {
    const result = await handleGate(body);
    return {
      status: 200,
      headers: {},
      body: { ...result, paid: false, payment: null, note: "Kite payments not configured — gate ran free." },
    };
  }
  let payload = null;
  try {
    payload = kite.parsePaymentHeader(headers || {});
  } catch {
    return { status: 400, headers: {}, body: { error: "Invalid X-Payment header: expected base64 JSON" } };
  }
  if (!payload) {
    return { status: 402, headers: {}, body: kite.paymentRequired() };
  }
  let settled;
  try {
    settled = await kite.verifyAndSettle(payload);
  } catch (err) {
    return { status: 502, headers: {}, body: { error: `Payment facilitator unreachable: ${err.message}` } };
  }
  if (!settled.ok) {
    return { status: 402, headers: {}, body: { ...kite.paymentRequired(), error: settled.error } };
  }
  const result = await handleGate(body);
  const payment = {
    payer: settled.payer,
    transaction: settled.transaction,
    network: settled.network,
    amountUsdc: kite.config().priceUsdc,
    asset: kite.config().asset,
    scheme: "exact",
  };
  result.audit.push({ time: stamp(), event: "payment_settled", detail: `paid ${payment.amountUsdc} USDC by ${payment.payer || "unknown payer"} (tx ${payment.transaction || "pending"})` });
  return {
    status: 200,
    headers: { "PAYMENT-RESPONSE": kite.paymentResponseHeader(settled.settlement) },
    body: { ...result, paid: true, payment },
  };
}

module.exports = { SHIP_SCORE, MAX_ROUNDS, handleGate, handlePaidGate };
