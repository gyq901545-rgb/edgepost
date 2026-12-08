import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig, PROVIDER_ENV_MAP } from "../worker/src/config.js";
import { providerStatus } from "../worker/src/providers/index.js";

test("missing MAIL_DOMAIN yields an explicit invalid config", () => {
  const cfg = loadConfig({});
  assert.equal(cfg.invalid, true);
  assert.match(cfg.error, /MAIL_DOMAIN/);
});

test("domain, brand and default from are derived from env", () => {
  const cfg = loadConfig({ MAIL_DOMAIN: "mail.example.org", BRAND_TITLE: "My Mail" });
  assert.equal(cfg.invalid, false);
  assert.equal(cfg.domain, "mail.example.org");
  assert.equal(cfg.brandTitle, "My Mail");
  assert.match(cfg.defaultFrom, /hello@mail\.example\.org/);
});

test("forward targets parse from csv and lowercase", () => {
  const cfg = loadConfig({ MAIL_DOMAIN: "a.io", FORWARD_TARGETS: " A@x.com , b@y.com " });
  assert.deepEqual(cfg.forwardTargets, ["a@x.com", "b@y.com"]);
});

test("attachment limits follow R2 availability", () => {
  const noR2 = loadConfig({ MAIL_DOMAIN: "a.io" });
  assert.equal(noR2.limits.maxBytesPerAtt, 12 * 1024 * 1024);
  const withR2 = loadConfig({ MAIL_DOMAIN: "a.io", ATTACH_BUCKET: {} });
  assert.equal(withR2.limits.maxBytesPerAtt, 18 * 1024 * 1024);
  assert.equal(withR2.limits.maxBytesPerEmail, 18 * 1024 * 1024);
  assert.equal(withR2.r2, true);
});

test("users json enables multi-user mode", () => {
  const cfg = loadConfig({
    MAIL_DOMAIN: "a.io",
    USERS_JSON: JSON.stringify([{ email: "bob@a.io", password: "x", role: "admin" }]),
  });
  assert.equal(cfg.multiUser, true);
  assert.equal(cfg.users.length, 1);
  assert.equal(cfg.users[0].role, "admin");
});

test("provider status reports missing credentials per adapter", () => {
  const status = providerStatus({ RESEND_API_KEY: "k" });
  const resend = status.find((s) => s.key === "resend");
  const ses = status.find((s) => s.key === "ses");
  assert.equal(resend.configured, true);
  assert.equal(ses.configured, false);
  assert.deepEqual(ses.missing, PROVIDER_ENV_MAP.ses);
});

test("translate feature reflects AI binding and ENABLE_TRANSLATE kill switch", () => {
  assert.ok(loadConfig({ MAIL_DOMAIN: "a.io" }).features.includes("translate-disabled"));
  assert.equal(loadConfig({ MAIL_DOMAIN: "a.io" }).translateEnabled, false);
  assert.ok(loadConfig({ MAIL_DOMAIN: "a.io", AI: {} }).features.includes("auto-translate-multilang-zh"));
  assert.equal(loadConfig({ MAIL_DOMAIN: "a.io", AI: {} }).translateEnabled, true);
  assert.equal(loadConfig({ MAIL_DOMAIN: "a.io", AI: {}, ENABLE_TRANSLATE: "0" }).translateEnabled, false);
  assert.ok(loadConfig({ MAIL_DOMAIN: "a.io", AI: {}, ENABLE_TRANSLATE: "0" }).features.includes("translate-disabled"));
});
