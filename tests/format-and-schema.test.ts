import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { formatTicketCard, formatUserSummary } from "../src/telegram-format.js";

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
