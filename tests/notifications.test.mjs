import test from "node:test";
import assert from "node:assert/strict";
import { buildWebhookRequest, detectWebhookPlatform, dispatchNotifications } from "../worker/src/helpers.js";

const SAMPLE_MAIL = {
  id: 42,
  recipient: "login@example.com",
  sender: "noreply@github.com",
  subject: "Your login code",
  subject_zh: "你的登录验证码",
  otp_code: "739104",
  primary_link: "https://github.com/login/verify?token=abc",
  attachment_count: 1,
  received_at: 1770000000000,
};

test("detectWebhookPlatform identifies Feishu, Lark, DingTalk, WeCom, Discord, Bark, ntfy, Slack, and generic", () => {
  assert.equal(detectWebhookPlatform("https://open.feishu.cn/open-apis/bot/v2/hook/abc"), "feishu");
  assert.equal(detectWebhookPlatform("https://open.larksuite.com/open-apis/bot/v2/hook/abc"), "feishu");
  assert.equal(detectWebhookPlatform("https://oapi.dingtalk.com/robot/send?access_token=abc"), "dingtalk");
  assert.equal(detectWebhookPlatform("https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc"), "wecom");
  assert.equal(detectWebhookPlatform("https://discord.com/api/webhooks/123/xyz"), "discord");
  assert.equal(detectWebhookPlatform("https://api.day.app/myDeviceKey"), "bark");
  assert.equal(detectWebhookPlatform("https://bark.example.com/myDeviceKey"), "bark");
  assert.equal(detectWebhookPlatform("https://ntfy.sh/edgepost-alerts"), "ntfy");
  assert.equal(detectWebhookPlatform("https://ntfy.example.com/alerts"), "ntfy");
  assert.equal(detectWebhookPlatform("https://hooks.slack.com/services/T00/B00/XXX"), "slack");
  assert.equal(detectWebhookPlatform("https://n8n.example.com/webhook/mail"), "generic");
});

test("buildWebhookRequest formats platform-native payloads accurately", () => {
  const msg = { title: "新邮件: 你的登录验证码", text: "📩 新邮件 · login@example.com\n🔑 验证码：739104" };

  const feishu = buildWebhookRequest("https://open.feishu.cn/open-apis/bot/v2/hook/abc", SAMPLE_MAIL, msg);
  assert.equal(feishu.platform, "feishu");
  assert.deepEqual(JSON.parse(feishu.body), { msg_type: "text", content: { text: msg.text } });

  const ding = buildWebhookRequest("https://oapi.dingtalk.com/robot/send?access_token=abc", SAMPLE_MAIL, msg);
  assert.equal(ding.platform, "dingtalk");
  assert.deepEqual(JSON.parse(ding.body), { msgtype: "text", text: { content: msg.text } });

  const wecom = buildWebhookRequest("https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc", SAMPLE_MAIL, msg);
  assert.equal(wecom.platform, "wecom");
  assert.deepEqual(JSON.parse(wecom.body), { msgtype: "text", text: { content: msg.text } });

  const discord = buildWebhookRequest("https://discord.com/api/webhooks/1/2", SAMPLE_MAIL, {
    title: msg.title,
    text: "x".repeat(2500),
  });
  assert.equal(discord.platform, "discord");
  assert.equal(JSON.parse(discord.body).content.length, 1990);

  const bark = buildWebhookRequest("https://api.day.app/devkey123", SAMPLE_MAIL, msg);
  assert.equal(bark.platform, "bark");
  const barkJson = JSON.parse(bark.body);
  assert.equal(barkJson.title, msg.title);
  assert.equal(barkJson.body, msg.text);
  assert.equal(barkJson.group, "EdgePost");
  assert.equal(barkJson.url, SAMPLE_MAIL.primary_link);
  assert.equal(barkJson.copy, "739104");
  assert.equal(barkJson.autoCopy, "1");

  const ntfy = buildWebhookRequest("https://ntfy.sh/my-topic", SAMPLE_MAIL, msg);
  assert.equal(ntfy.platform, "ntfy");
  assert.equal(ntfy.headers["Content-Type"], "text/plain; charset=utf-8");
  assert.equal(ntfy.headers.Title, "EdgePost OTP: 739104");
  assert.equal(ntfy.headers.Click, SAMPLE_MAIL.primary_link);
  assert.equal(ntfy.body, msg.text);

  const slack = buildWebhookRequest("https://hooks.slack.com/services/T1/B1/X1", SAMPLE_MAIL, msg);
  assert.equal(slack.platform, "slack");
  assert.deepEqual(JSON.parse(slack.body), { text: msg.text });

  const generic = buildWebhookRequest("https://hooks.example.com/edgepost", SAMPLE_MAIL, msg);
  assert.equal(generic.platform, "generic");
  const genJson = JSON.parse(generic.body);
  assert.equal(genJson.event, "mail.received");
  assert.equal(genJson.otp_code, "739104");
  assert.equal(genJson.text, msg.text);
});

test("dispatchNotifications reports bot-level JSON errors for Feishu/DingTalk while keeping Bark code:200 ok", async () => {
  const origFetch = globalThis.fetch;
  try {
    // 1. Feishu HTTP 200 with business error code
    globalThis.fetch = async () => new Response(JSON.stringify({ code: 19024, msg: "Key Words Not Found" }), { status: 200 });
    const rFeishu = await dispatchNotifications(
      { notify_webhook_enabled: "1", notify_webhook_url: "https://open.feishu.cn/open-apis/bot/v2/hook/test" },
      SAMPLE_MAIL
    );
    assert.equal(rFeishu[0].platform, "feishu");
    assert.equal(rFeishu[0].ok, false);
    assert.equal(rFeishu[0].error, "Key Words Not Found");

    // 2. DingTalk HTTP 200 with errcode 0 (success) and non-zero (failure)
    globalThis.fetch = async () => new Response(JSON.stringify({ errcode: 0, errmsg: "ok" }), { status: 200 });
    const rDingOk = await dispatchNotifications(
      { notify_webhook_enabled: "1", notify_webhook_url: "https://oapi.dingtalk.com/robot/send?access_token=t" },
      SAMPLE_MAIL
    );
    assert.equal(rDingOk[0].platform, "dingtalk");
    assert.equal(rDingOk[0].ok, true);

    globalThis.fetch = async () => new Response(JSON.stringify({ errcode: 310000, errmsg: "keywords not in content" }), { status: 200 });
    const rDingErr = await dispatchNotifications(
      { notify_webhook_enabled: "1", notify_webhook_url: "https://oapi.dingtalk.com/robot/send?access_token=t" },
      SAMPLE_MAIL
    );
    assert.equal(rDingErr[0].ok, false);
    assert.equal(rDingErr[0].error, "keywords not in content");

    // 3. Bark HTTP 200 with { code: 200, message: "success" } must stay ok: true
    globalThis.fetch = async () => new Response(JSON.stringify({ code: 200, message: "success" }), { status: 200 });
    const rBark = await dispatchNotifications(
      { notify_webhook_enabled: "1", notify_webhook_url: "https://api.day.app/mykey" },
      SAMPLE_MAIL
    );
    assert.equal(rBark[0].platform, "bark");
    assert.equal(rBark[0].ok, true);
  } finally {
    globalThis.fetch = origFetch;
  }
});
