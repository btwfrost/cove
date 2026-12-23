// Capture module for the closed-app alert check. Everything except delivery
// goes through the real web-push 4 library: VAPID signing, aes128gcm
// encryption and the endpoint path.
import crypto from 'node:crypto';
import fs from 'node:fs';
import * as real from '../../node_modules/web-push/src/index.js';

export function setVapidDetails(subject, publicKey, privateKey) {
  real.setVapidDetails(subject, publicKey, privateKey);
}

export function generateVAPIDKeys() {
  return real.generateVAPIDKeys();
}

export async function sendNotification(subscription, payload, options) {
  const details = real.generateRequestDetails(subscription, payload, options);
  const body = Buffer.isBuffer(details.body) ? details.body : Buffer.from(details.body);
  const target = process.env.COVE_PUSH_CAPTURE;
  if (target) {
    fs.appendFileSync(
      target,
      `${JSON.stringify({
        subscription: { endpoint: subscription.endpoint },
        payload: JSON.parse(payload),
        endpoint: details.endpoint,
        headers: details.headers,
        bodyLength: body.length,
        bodySha256: crypto.createHash('sha256').update(body).digest('hex'),
      })}\n`,
    );
  }
  return { statusCode: 201, body: '', headers: {} };
}
