'use strict';

// Failure alerts. Posts {"text": "..."} to ALERT_WEBHOOK_URL, which Slack, Microsoft Teams (incoming webhook),
// Discord (append /slack to its URL) and most monitoring tools accept. Without a URL, alerts only go to the log.
const config = require('../config');

async function send(text) {
  const message = `[Codex server] ${text}`;
  console.error(message);
  if (!config.alertWebhookUrl) return false;
  try {
    const res = await fetch(config.alertWebhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: message }),
      signal: AbortSignal.timeout(10000),
    });
    return res.ok;
  } catch (err) {
    console.error(`[alerts] could not deliver alert: ${err.message}`);
    return false;
  }
}

module.exports = { send };
