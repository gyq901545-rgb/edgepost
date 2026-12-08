import test from "node:test";
import assert from "node:assert/strict";
import { normalizeFqdn, mergeSpfValue, matchZoneForDomain, provisionDomain } from "../scripts/provision.mjs";

test("normalizeFqdn and matchZoneForDomain resolve relative names and subdomains", () => {
  assert.equal(normalizeFqdn("resend._domainkey", "example.com"), "resend._domainkey.example.com");
  assert.equal(normalizeFqdn("@", "example.com"), "example.com");
  assert.equal(normalizeFqdn("send.example.com", "example.com"), "send.example.com");

  const zones = [
    { id: "z1", name: "example.com", account: { id: "acc1" } },
    { id: "z2", name: "sub.example.com", account: { id: "acc1" } },
  ];
  assert.equal(matchZoneForDomain(zones, "mail.sub.example.com")?.id, "z2");
  assert.equal(matchZoneForDomain(zones, "mail.example.com")?.id, "z1");
  assert.equal(matchZoneForDomain(zones, "other.org"), null);
});

test("mergeSpfValue merges idempotently without duplicating mechanisms", () => {
  const fresh = mergeSpfValue("", "include:_spf.mx.cloudflare.net");
  assert.deepEqual(fresh, { value: "v=spf1 include:_spf.mx.cloudflare.net ~all", changed: true });

  const same = mergeSpfValue('"v=spf1 include:_spf.mx.cloudflare.net ~all"', "include:_spf.mx.cloudflare.net");
  assert.equal(same.changed, false);

  const merged = mergeSpfValue("v=spf1 include:amazonses.com -all", "include:_spf.mx.cloudflare.net");
  assert.deepEqual(merged, { value: "v=spf1 include:amazonses.com include:_spf.mx.cloudflare.net -all", changed: true });

  const redir = mergeSpfValue("v=spf1 redirect=_spf.example.com", "include:_spf.mx.cloudflare.net");
  assert.deepEqual(redir, { value: "v=spf1 redirect=_spf.example.com", changed: false, conflict: "spf_redirect" });
});

test("provisionDomain automates MX/SPF, Catch-all, Resend DKIM/SPF/DMARC, verify, and Custom Domain", async () => {
  /** @type {Array<{ method: string, url: string, body: any }>} */
  const calls = [];
  const dnsStore = [
    { id: "rec-spf", type: "TXT", name: "newmail.test", content: '"v=spf1 include:other.net ~all"', proxied: false },
  ];

  const mockFetch = async (url, init = {}) => {
    const method = (init.method || "GET").toUpperCase();
    const body = init.body ? JSON.parse(String(init.body)) : null;
    calls.push({ method, url: String(url), body });

    const jsonResp = (data, status = 200) =>
      new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

    if (url.includes("/zones?per_page=50")) {
      return jsonResp({ success: true, result: [{ id: "z-new", name: "newmail.test", account: { id: "acc-1" } }] });
    }
    if (url.includes("/zones/z-new/dns_records") && method === "GET") {
      return jsonResp({ success: true, result: dnsStore });
    }
    if (url.includes("/zones/z-new/email/routing/dns") && method === "POST") {
      // Simulate token without optional Email Routing Settings permission -> must fall back to DNS MX creation
      return jsonResp({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, 403);
    }
    if (url.includes("/zones/z-new/dns_records") && method === "POST") {
      const rec = { id: `new-${calls.length}`, ...body };
      dnsStore.push(rec);
      return jsonResp({ success: true, result: rec });
    }
    if (url.includes("/zones/z-new/dns_records/") && method === "PUT") {
      return jsonResp({ success: true, result: { id: "rec-spf", ...body } });
    }
    if (url.includes("/zones/z-new/email/routing/rules/catch_all") && method === "GET") {
      return jsonResp({ success: true, result: { enabled: false, actions: [{ type: "drop" }] } });
    }
    if (url.includes("/zones/z-new/email/routing/rules/catch_all") && method === "PUT") {
      return jsonResp({ success: true, result: body });
    }
    if (url === "https://api.resend.com/domains" && method === "GET") {
      return jsonResp({ object: "list", data: [] });
    }
    if (url === "https://api.resend.com/domains" && method === "POST") {
      return jsonResp({
        id: "dom-123",
        name: "newmail.test",
        status: "not_started",
        records: [
          { record: "DKIM", name: "resend._domainkey", type: "TXT", value: "p=MIIBIjAN..." },
          { record: "SPF", name: "send", type: "CNAME", value: "send.forge.rmta.net" },
        ],
      });
    }
    if (url === "https://api.resend.com/domains/dom-123/verify" && method === "POST") {
      return jsonResp({ object: "domain", id: "dom-123" });
    }
    if (url.includes("/accounts/acc-1/workers/domains") && method === "GET") {
      return jsonResp({ success: true, result: [] });
    }
    if (url.includes("/accounts/acc-1/workers/domains") && method === "PUT") {
      return jsonResp({ success: true, result: { id: "wd-1", ...body } });
    }
    return jsonResp({ success: false, errors: [{ message: `unexpected ${method} ${url}` }] }, 500);
  };

  const report = await provisionDomain({
    cfToken: "cf-test-token",
    domain: "newmail.test",
    workerName: "edgepost",
    customDomain: "mail.newmail.test",
    resendApiKey: "re_test_key",
    fetchImpl: mockFetch,
  });

  assert.equal(report.ok, true);
  assert.equal(report.warnings.length, 1);
  assert.match(report.warnings[0], /Zone -> Zone Settings -> Edit/);

  // Verify 3 Cloudflare MX records created (proxied=false)
  const mxCreates = calls.filter((c) => c.method === "POST" && c.url.endsWith("/dns_records") && c.body.type === "MX");
  assert.equal(mxCreates.length, 3);
  assert.ok(mxCreates.every((c) => c.body.proxied === false));

  // Verify existing SPF was merged via PUT instead of duplicated
  const spfPut = calls.find((c) => c.method === "PUT" && c.url.includes("/dns_records/rec-spf"));
  assert.ok(spfPut);
  assert.equal(spfPut.body.content, "v=spf1 include:other.net include:_spf.mx.cloudflare.net ~all");

  // Verify Catch-all PUT points to edgepost
  const caPut = calls.find((c) => c.method === "PUT" && c.url.endsWith("/catch_all"));
  assert.deepEqual(caPut.body.actions, [{ type: "worker", value: ["edgepost"] }]);
  assert.equal(caPut.body.enabled, true);

  // Verify Resend DKIM, CNAME, DMARC created + verify triggered
  assert.ok(calls.some((c) => c.method === "POST" && c.body?.name === "resend._domainkey.newmail.test" && c.body?.proxied === false));
  assert.ok(calls.some((c) => c.method === "POST" && c.body?.name === "send.newmail.test" && c.body?.type === "CNAME"));
  assert.ok(calls.some((c) => c.method === "POST" && c.body?.name === "_dmarc.newmail.test" && /v=DMARC1/.test(c.body?.content)));
  assert.ok(calls.some((c) => c.method === "POST" && c.url === "https://api.resend.com/domains/dom-123/verify"));

  // Verify Worker Custom Domain attached
  const wdPut = calls.find((c) => c.method === "PUT" && c.url.endsWith("/workers/domains"));
  assert.equal(wdPut.body.hostname, "mail.newmail.test");
  assert.equal(wdPut.body.service, "edgepost");
});

test("provisionDomain protects existing live worker catch-all and honors dryRun (zero writes)", async () => {
  /** @type {Array<{ method: string, url: string }>} */
  const writes = [];
  const mockFetch = async (url, init = {}) => {
    const method = (init.method || "GET").toUpperCase();
    if (method !== "GET") writes.push({ method, url: String(url) });
    const jsonResp = (data) => new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });

    if (url.includes("/zones?per_page=50")) {
      return jsonResp({ success: true, result: [{ id: "z-live", name: "live.test", account: { id: "acc-1" } }] });
    }
    if (url.includes("/dns_records")) {
      return jsonResp({
        success: true,
        result: [
          { id: "1", type: "MX", name: "live.test", content: "route1.mx.cloudflare.net", proxied: false },
          { id: "2", type: "TXT", name: "live.test", content: '"v=spf1 include:_spf.mx.cloudflare.net ~all"', proxied: false },
          { id: "3", type: "TXT", name: "_dmarc.live.test", content: '"v=DMARC1; p=reject;"', proxied: false },
        ],
      });
    }
    if (url.includes("/catch_all")) {
      return jsonResp({ success: true, result: { enabled: true, actions: [{ type: "worker", value: ["qsafe-mail"] }] } });
    }
    if (url.includes("/workers/domains")) {
      return jsonResp({ success: true, result: [] });
    }
    return jsonResp({ success: true, result: {} });
  };

  const report = await provisionDomain({
    cfToken: "cf-test",
    domain: "live.test",
    workerName: "edgepost",
    customDomain: "post.live.test",
    dryRun: true,
    fetchImpl: mockFetch,
  });

  assert.equal(writes.length, 0, "dryRun must not execute any write HTTP calls");
  const caStep = report.steps.find((s) => s.step === "email_routing_catch_all");
  assert.equal(caStep.action, "skip_conflict");
  assert.equal(caStep.current_worker, "qsafe-mail");
  assert.ok(report.warnings.some((w) => w.includes("qsafe-mail")));
  const wdStep = report.steps.find((s) => s.step === "custom_domain");
  assert.equal(wdStep.action, "would_attach");
});
