import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

process.env.BOT_TOKEN ||= "test-bot-token";
process.env.TELEGRAM_WEBHOOK_SECRET ||= "test-webhook-secret";
process.env.MANAGER_GROUP_ID ||= "-1001234567890";
process.env.SUPABASE_URL ||= "https://example.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY ||= "test-service-role";
process.env.PUBLIC_BASE_URL ||= "https://example.com";
process.env.ADMIN_SECRET ||= "test-admin-secret";

const { formatTicketCard, formatUserSummary } = await import("../src/telegram-format.js");
const { buildWelcomeFrames, isMissingForumTopicError, renderWelcomeFrame } = await import("../src/handlers.js");
const { TelegramApiError } = await import("../src/lib/telegram.js");

test("formatUserSummary escapes user-controlled html", () => {
  const output = formatUserSummary({
    from: { id: 123, first_name: "<A>", last_name: "&B" },
    chat: { id: 456 },
    text: "<script>alert(1)</script>"
  });

  assert.match(output, /&lt;A&gt; &amp;B/);
  assert.match(output, /User ID: <code>123<\/code>/);
  assert.doesNotMatch(output, /alert/);
});

test("formatTicketCard contains ticket identity and recent messages", () => {
  const output = formatTicketCard(
    {
      ticket_no: "T202606110001",
      status: "open",
      full_name: "Minh",
      username: "minh",
      telegram_user_id: 1,
      chat_id: 2,
      subject: "Help"
    },
    [{ direction: "user_to_admin", text: "Need help" }]
  );

  assert.match(output, /T202606110001/);
  assert.match(output, /Need help/);
});

test("schema includes production hardening tables", () => {
  const schema = readFileSync(new URL("../supabase/schema.sql", import.meta.url), "utf8");
  assert.match(schema, /processed_updates/);
  assert.match(schema, /events/);
  assert.match(schema, /ticket_no/);
  assert.match(schema, /app_settings/);
});

test("welcome frame presets expand into expected runtime frames", () => {
  assert.deepEqual(buildWelcomeFrames("Xin chao", "dots", ""), ["Xin chao", "Xin chao ...", "Xin chao ..", "Xin chao ."]);
  assert.deepEqual(buildWelcomeFrames("Xin chao", "pulse", ""), ["Xin chao ●○○", "Xin chao ○●○", "Xin chao ○○●", "Xin chao ○●○"]);
  assert.deepEqual(buildWelcomeFrames("Xin chao", "typing", ""), ["Xin chao _", "Xin chao __", "Xin chao ___", "Xin chao __"]);
  assert.deepEqual(buildWelcomeFrames("Xin chao", "custom", "{message} 1\n{message} 2"), ["Xin chao 1", "Xin chao 2"]);
  assert.equal(renderWelcomeFrame("Hello", "{message} !!!"), "Hello !!!");
});

test("missing forum topic errors are detected precisely", () => {
  assert.equal(isMissingForumTopicError(new TelegramApiError("sendMessage", 400, "Bad Request: message thread not found")), true);
  assert.equal(isMissingForumTopicError(new TelegramApiError("sendMessage", 400, "Bad Request: message thread is closed")), true);
  assert.equal(isMissingForumTopicError(new TelegramApiError("sendMessage", 400, "Bad Request: chat not found")), false);
  assert.equal(isMissingForumTopicError(new Error("message thread not found")), false);
});
