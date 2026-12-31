"use strict";
// Smoke test: boots the server with no API keys (demo mode) and runs
// the full gate loop for seeded case 1 through the real HTTP API.
// Asserts the score journey 38 -> 71 -> 92 and a final ship verdict.
const { spawn } = require("child_process");

const PORT = 4199;
const BASE = `http://localhost:${PORT}`;

async function j(path, body) {
  const res = await fetch(BASE + path, {
    method: body ? "POST" : "GET",
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`${path} -> ${res.status}: ${await res.text()}`);
  return res.json();
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function assert(cond, msg) { if (!cond) throw new Error("ASSERT FAILED: " + msg); console.log("  ok -", msg); }

(async () => {
  delete process.env.SERV_API_KEY; delete process.env.REPPO_API_KEY;
  const server = spawn("node", ["server.js"], {
    cwd: require("path").join(__dirname, ".."),
    env: { ...process.env, PORT: String(PORT), SERV_API_KEY: "", REPPO_API_KEY: "", SERV_CONNECTOR_HELPER: "", REPPO_CONNECTOR_HELPER: "", KITE_PAY_TO: "" },
    stdio: "pipe",
  });
  try {
    for (let i = 0; i < 40; i++) { try { await j("/api/status"); break; } catch { await sleep(250); } }
    const status = await j("/api/status");
    assert(status.live === false && status.serv === false, "demo mode reported when no keys are set");

    const { cases } = await j("/api/cases");
    assert(cases.length === 3, "3 seeded cases served");
    const c = cases[0];

    let draft = c.draft;
    const scores = [];
    let verdict = null;
    for (let round = 1; round <= 3; round++) {
      const pre = await j("/api/precheck", { brief: c.brief, draft });
      assert(Array.isArray(pre.claims), `round ${round} precheck returns claims`);
      verdict = await j("/api/evaluate", { brief: c.brief, draft, caseId: c.id, round });
      assert(verdict.source === "simulated", `round ${round} verdict labelled simulated`);
      scores.push(verdict.score);
      if (verdict.route === "ship") break;
      const rw = await j("/api/rewrite", { brief: c.brief, draft, caseId: c.id, round, critique: verdict });
      assert(rw.draft && rw.draft !== draft, `round ${round} rewrite changes the draft`);
      draft = rw.draft;
    }
    assert(JSON.stringify(scores) === JSON.stringify([38, 71, 92]), `score journey is 38 -> 71 -> 92 (got ${scores.join(" -> ")})`);
    assert(verdict.route === "ship", "final verdict ships");
    assert(!/cash refund/i.test(draft) || /do not offer cash refunds/i.test(draft), "greenlit draft makes no false cash refund promise");

    const custom = await j("/api/evaluate", { brief: "Policy: refunds are store credit only.", draft: "You will get a full cash refund of $500 within 2 days, guaranteed.", round: 1 });
    assert(custom.source === "simulated" && custom.route !== "ship", "custom risky text does not ship in demo mode");

    console.log("\n-- paid gate (free when KITE_PAY_TO is unset) --");
    const gateFree = await j("/api/gate", { brief: c.brief, draft: c.draft, caseId: c.id });
    assert(gateFree.verdict === "ship", "free /api/gate ships the seeded case");
    assert(JSON.stringify(gateFree.rounds.map((r) => r.score)) === JSON.stringify([38, 71, 92]), `paid-gate score journey is 38 -> 71 -> 92 (got ${gateFree.rounds.map((r) => r.score).join(" -> ")})`);
    assert(gateFree.paid === false && gateFree.payment === null, "free gate reports paid:false");
    assert(Array.isArray(gateFree.audit) && gateFree.audit.length >= 3, "free gate returns an audit trail");

    console.log("\n-- paid gate (402 when KITE_PAY_TO is set) --");
    const PORT2 = 4200;
    const BASE2 = `http://localhost:${PORT2}`;
    const server2 = spawn("node", ["server.js"], {
      cwd: require("path").join(__dirname, ".."),
      env: { ...process.env, PORT: String(PORT2), SERV_API_KEY: "", REPPO_API_KEY: "", SERV_CONNECTOR_HELPER: "", REPPO_CONNECTOR_HELPER: "", KITE_PAY_TO: "0x1234567890abcdef1234567890abcdef12345678" },
      stdio: "pipe",
    });
    const raw = async (base, path, body, extraHeaders) => {
      const res = await fetch(base + path, {
        method: body ? "POST" : "GET",
        headers: { "Content-Type": "application/json", ...(extraHeaders || {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, data: await res.json().catch(() => ({})) };
    };
    try {
      for (let i = 0; i < 40; i++) { try { await raw(BASE2, "/api/status"); break; } catch { await sleep(250); } }
      const status2 = (await raw(BASE2, "/api/status")).data;
      assert(status2.kite && status2.kite.enabled === true, "status reports kite enabled when KITE_PAY_TO is set");
      assert(status2.kite.priceUsdc === "0.01" && status2.kite.network === "base-sepolia", "status reports $0.01 on base-sepolia");
      const noPay = await raw(BASE2, "/api/gate", { brief: c.brief, draft: c.draft, caseId: c.id });
      assert(noPay.status === 402, `gate without X-Payment answers 402 (got ${noPay.status})`);
      assert(noPay.data.accepts && noPay.data.accepts[0].maxAmountRequired === "10000", "402 terms ask 10000 atomic units ($0.01 USDC)");
      assert(noPay.data.accepts[0].payTo === "0x1234567890abcdef1234567890abcdef12345678", "402 terms pay to the configured wallet");
      const badHeader = await raw(BASE2, "/api/gate", { brief: c.brief, draft: c.draft, caseId: c.id }, { "X-Payment": "!!!not-base64!!!" });
      assert(badHeader.status === 400, `garbage X-Payment header answers 400 (got ${badHeader.status})`);
      const emptyPayload = await raw(BASE2, "/api/gate", { brief: c.brief, draft: c.draft, caseId: c.id }, { "X-Payment": Buffer.from("{}").toString("base64") });
      if (emptyPayload.status === 402) {
        console.log("  ok - empty payment payload is rejected by the facilitator (402)");
      } else if (emptyPayload.status === 502) {
        console.log("  warn - facilitator unreachable during test (502); 402 wiring itself is covered above");
      } else {
        throw new Error(`empty payment payload should be rejected, got ${emptyPayload.status}`);
      }
    } finally {
      server2.kill();
    }

    console.log("\nSMOKE TEST PASSED");
  } finally {
    server.kill();
  }
})().catch((e) => { console.error(e.message); process.exit(1); });
