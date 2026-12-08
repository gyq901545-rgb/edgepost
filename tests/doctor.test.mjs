import test from "node:test";
import assert from "node:assert/strict";
import { parseSemver, semverGte, runDoctor } from "../scripts/doctor.mjs";

test("parseSemver and semverGte enforce Node >= 22.12.0", () => {
  assert.deepEqual(parseSemver("v22.23.5"), [22, 23, 5]);
  assert.equal(semverGte(parseSemver("v22.12.0"), [22, 12, 0]), true);
  assert.equal(semverGte(parseSemver("v22.11.9"), [22, 12, 0]), false);
  assert.equal(semverGte(parseSemver("v20.18.0"), [22, 12, 0]), false);
});

test("runDoctor detects missing Zone Settings Write, SPF redirect=, and Resend 1-domain quota upfront", async () => {
  const mockFetch = async (url) => {
    const jsonResp = (data, status = 200) =>
      new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

    if (url.includes("/zones?per_page=50")) {
      return jsonResp({ success: true, result: [{ id: "z1", name: "xyz.test", account: { id: "acc1" } }] });
    }
    if (url.includes("/zones/z1/dns_records")) {
      return jsonResp({
        success: true,
        result: [{ id: "spf1", type: "TXT", name: "xyz.test", content: '"v=spf1 redirect=_spf.other.test"' }],
      });
    }
    if (url.endsWith("/zones/z1/email/routing")) {
      return jsonResp({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, 403);
    }
    if (url.includes("/zones/z1/email/routing/rules/catch_all")) {
      return jsonResp({ success: true, result: { enabled: false, actions: [{ type: "drop" }] } });
    }
    if (url.includes("/accounts/acc1/workers/scripts")) {
      return jsonResp({ success: true, result: [{ id: "edgepost" }] });
    }
    if (url.includes("/accounts/acc1/d1/database")) {
      return jsonResp({ success: true, result: [{ uuid: "db1", name: "edgepost" }] });
    }
    if (url.includes("/accounts/acc1/workers/domains")) {
      return jsonResp({ success: true, result: [] });
    }
    if (url === "https://api.resend.com/domains") {
      return jsonResp({ object: "list", data: [{ id: "d1", name: "other.test", status: "verified" }] });
    }
    return jsonResp({ success: false }, 500);
  };

  const report = await runDoctor({
    nodeVersion: "v22.23.5",
    cfToken: "cf-tok",
    domain: "xyz.test",
    workerName: "edgepost",
    customDomain: "mail.xyz.test",
    resendApiKey: "re_test",
    fetchImpl: mockFetch,
  });

  assert.equal(report.ok, false);
  assert.equal(report.blockers.length, 1);
  assert.equal(report.blockers[0].id, "cf_email_routing_settings");
  assert.match(report.blockers[0].fix, /Zone → Zone Settings → Edit/);
  assert.ok(report.warnings.some((w) => w.id === "cf_dns_spf" && /redirect=/.test(w.summary)));
  assert.ok(report.warnings.some((w) => w.id === "resend_api" && /other\.test/.test(w.summary)));
});

test("runDoctor passes cleanly when Node, all Cloudflare permissions, and Resend domain are ready", async () => {
  const mockFetch = async (url) => {
    const jsonResp = (data, status = 200) =>
      new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

    if (url.includes("/zones?per_page=50")) {
      return jsonResp({ success: true, result: [{ id: "z1", name: "ready.test", account: { id: "acc1" } }] });
    }
    if (url.includes("/zones/z1/dns_records")) {
      return jsonResp({ success: true, result: [] });
    }
    if (url.endsWith("/zones/z1/email/routing")) {
      return jsonResp({ success: true, result: { enabled: true, status: "ready" } });
    }
    if (url.includes("/zones/z1/email/routing/rules/catch_all")) {
      return jsonResp({ success: true, result: { enabled: true, actions: [{ type: "worker", value: ["edgepost"] }] } });
    }
    if (url.includes("/accounts/acc1/workers/scripts")) {
      return jsonResp({ success: true, result: [{ id: "edgepost" }] });
    }
    if (url.includes("/accounts/acc1/d1/database")) {
      return jsonResp({ success: true, result: [{ uuid: "db1", name: "edgepost" }] });
    }
    if (url.includes("/accounts/acc1/workers/domains")) {
      return jsonResp({ success: true, result: [{ hostname: "mail.ready.test", service: "edgepost" }] });
    }
    if (url === "https://api.resend.com/domains") {
      return jsonResp({ object: "list", data: [{ id: "d1", name: "ready.test", status: "verified" }] });
    }
    return jsonResp({ success: false }, 500);
  };

  const report = await runDoctor({
    nodeVersion: "v22.12.0",
    cfToken: "cf-tok",
    domain: "ready.test",
    workerName: "edgepost",
    customDomain: "mail.ready.test",
    resendApiKey: "re_test",
    fetchImpl: mockFetch,
  });

  assert.equal(report.ok, true);
  assert.equal(report.blockers.length, 0);
  assert.equal(report.warnings.length, 0);
});
