#!/usr/bin/env node
/**
 * Local-only Web Push receiver for repeatable integration tests and manual
 * checks (RFC 8291 + RFC 8188 `aes128gcm` + VAPID). It keeps everything in
 * memory, binds loopback only, and never reads or writes live Morrow data.
 *
 * What it does on `POST <any path>`:
 *   1. matches a configured local subscription by endpoint path (`path`, or
 *      `new URL(endpoint).pathname + search`), falling back to the only
 *      subscription when exactly one is configured;
 *   2. verifies the VAPID `Authorization` JWT: `vapid t=<jwt>, k=<key>` (or
 *      legacy `WebPush <jwt>` + required `Crypto-Key: p256ecdsa=<key>`),
 *      ES256 signature against the supplied VAPID public key, `aud` equal to
 *      the subscription endpoint origin (or `--audience`), `exp` in
 *      `(now, now + 24h]`, optional `iat`/`nbf` no more than 60s in the future
 *      (clock skew), and a valid `https:`/`mailto:` `sub`;
 *   3. requires `Content-Encoding: aes128gcm` (Content-Type is optional) and
 *      decrypts the RFC 8291 payload with the subscription's `p256dh`,
 *      receiver EC `privateKey`, and `auth` secret;
 *   4. records the decrypted JSON notification and responds `201`.
 *
 * Receiver subscriptions need the receiver-side private key paired with the
 * subscription's `p256dh` public key (`p256dh` is derived and checked when
 * omitted). Configured `endpoint` values must be `https:` because VAPID `aud`
 * is an HTTPS origin. These are test/UA keys — never use production keys.
 *
 * HTTP surface:
 *   POST <any path>     accept a push request (subscription matching above)
 *   GET  /healthz       readiness and subscription count (no keys)
 *   GET  /__received    { count, notifications: [...] } accepted notifications
 *   DELETE /__received  clear accepted notifications and attempt log
 *
 * CLI usage:
 *   node scripts/push-receiver.mjs --generate-keys
 *   node scripts/push-receiver.mjs \
 *     --vapid-public-key <base64url> \
 *     --audience https://fcm.googleapis.com \
 *     --subscriptions '[{"id":"local","endpoint":"https://fcm.googleapis.com/fcm/send/local","p256dh":"<65-byte base64url>","privateKey":"<32-byte base64url>","auth":"<16-byte base64url>"}]' \
 *     [--port 8787] [--host 127.0.0.1] \
 *     [--tls-cert /path/cert.pem --tls-key /path/key.pem]
 *
 * `--subscriptions` (or PUSH_RECEIVER_SUBSCRIPTIONS) accepts inline JSON or a
 * path to a JSON file: an array of subscriptions, a single subscription
 * object, or `{ "subscriptions": [...] }`. `--audience` is optional when every
 * subscription has an `endpoint` (its origin is expected as VAPID `aud`).
 *
 * Environment equivalents:
 *   PUSH_RECEIVER_VAPID_PUBLIC_KEY (falls back to VAPID_PUBLIC_KEY)
 *   PUSH_RECEIVER_SUBSCRIPTIONS
 *   PUSH_RECEIVER_AUDIENCE
 *   PUSH_RECEIVER_PORT (default 8787)
 *   PUSH_RECEIVER_HOST (loopback only; default 127.0.0.1)
 *   PUSH_RECEIVER_TLS_CERT / PUSH_RECEIVER_TLS_KEY
 *
 * Programmatic use (see apps/server/test/push-local-receiver.test.ts):
 *   import { createPushReceiver } from "../../../scripts/push-receiver.mjs";
 *   const receiver = createPushReceiver({
 *     vapidPublicKey, audience, subscriptions,
 *     nowSeconds, // optional epoch-seconds number or () => seconds
 *   });
 *   https.createServer({ cert, key }, receiver.handler).listen(0, "127.0.0.1");
 *   receiver.setSubscriptionStatus(id, 410); // simulate a gone endpoint
 *   receiver.getNotifications(); receiver.getAttempts();
 *
 * Manual flow: run `--generate-keys`, put `vapidPublicKey`/`vapidPrivateKey`
 * on the sender, register the generated subscription (`p256dh` + `auth`) in
 * a local client, and start the receiver (with `--tls-cert/--tls-key` if the
 * client sends to `https://127.0.0.1:<port>/...`). `--help` prints this usage.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";

const MAX_BODY_BYTES = 1024 * 1024;
const TAG_LENGTH = 16;
const KEY_LENGTH = 16;
const NONCE_LENGTH = 12;
const EC_PUBLIC_KEY_LENGTH = 65;
const EC_PRIVATE_KEY_LENGTH = 32;
const DEFAULT_PORT = 8787;
const DEFAULT_HOST = "127.0.0.1";
export const VAPID_MAX_EXPIRATION_SECONDS = 24 * 60 * 60;
export const VAPID_CLOCK_SKEW_SECONDS = 60;

export class PushReceiverError extends Error {
  constructor(statusCode, code, message) {
    super(message);
    this.name = "PushReceiverError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

function decodeBase64UrlStrict(value, label) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    !/^[A-Za-z0-9_-]+$/.test(value)
  ) {
    throw new Error(`${label} must be unpadded base64url`);
  }
  return Buffer.from(value, "base64url");
}

function leftPad(buffer, length) {
  if (buffer.length === length) return buffer;
  if (buffer.length > length) return buffer.subarray(buffer.length - length);
  return Buffer.concat([Buffer.alloc(length - buffer.length, 0), buffer]);
}

export function generateVapidKeys() {
  const curve = crypto.createECDH("prime256v1");
  curve.generateKeys();
  return {
    publicKey: leftPad(curve.getPublicKey(), EC_PUBLIC_KEY_LENGTH).toString(
      "base64url",
    ),
    privateKey: leftPad(curve.getPrivateKey(), EC_PRIVATE_KEY_LENGTH).toString(
      "base64url",
    ),
  };
}

/**
 * Generate a browser-like receiver subscription. Only `p256dh` + `auth` go to
 * the sender/DB; `privateKey` stays with this receiver (the simulated UA).
 */
export function generateSubscriptionKeys() {
  const curve = crypto.createECDH("prime256v1");
  curve.generateKeys();
  return {
    p256dh: leftPad(curve.getPublicKey(), EC_PUBLIC_KEY_LENGTH).toString(
      "base64url",
    ),
    privateKey: leftPad(curve.getPrivateKey(), EC_PRIVATE_KEY_LENGTH).toString(
      "base64url",
    ),
    auth: crypto.randomBytes(KEY_LENGTH).toString("base64url"),
  };
}

function publicKeyObjectFromBase64Url(vapidPublicKey) {
  const bytes = decodeBase64UrlStrict(vapidPublicKey, "vapidPublicKey");
  if (bytes.length !== EC_PUBLIC_KEY_LENGTH || bytes[0] !== 0x04) {
    throw new Error("VAPID public key must be a 65-byte uncompressed P-256 point");
  }
  return crypto.createPublicKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: bytes.subarray(1, 33).toString("base64url"),
      y: bytes.subarray(33, 65).toString("base64url"),
    },
    format: "jwk",
  });
}

function parseVapidAuthorization(authorization, cryptoKeyHeader) {
  if (typeof authorization !== "string" || authorization.trim() === "") {
    throw new PushReceiverError(
      401,
      "missing_authorization",
      "Missing Authorization header",
    );
  }
  const header = authorization.trim();
  const vapidMatch = /^vapid\s+(.+)$/i.exec(header);
  if (vapidMatch) {
    const params = new Map();
    for (const part of vapidMatch[1].split(",")) {
      const eq = part.indexOf("=");
      if (eq <= 0) {
        throw new PushReceiverError(
          401,
          "invalid_authorization",
          "Malformed VAPID Authorization parameters",
        );
      }
      const key = part.slice(0, eq).trim().toLowerCase();
      const value = part.slice(eq + 1).trim();
      if (!key || !value) {
        throw new PushReceiverError(
          401,
          "invalid_authorization",
          "Malformed VAPID Authorization parameters",
        );
      }
      params.set(key, value);
    }
    const token = params.get("t");
    const headerPublicKey = params.get("k") ?? null;
    if (!token) {
      throw new PushReceiverError(
        401,
        "invalid_authorization",
        "VAPID Authorization is missing t=<jwt>",
      );
    }
    return { scheme: "vapid", token, headerPublicKey };
  }
  const legacyMatch = /^WebPush\s+(\S+)$/i.exec(header);
  if (legacyMatch) {
    let headerPublicKey = null;
    if (typeof cryptoKeyHeader === "string") {
      for (const part of cryptoKeyHeader.split(";")) {
        const eq = part.indexOf("=");
        if (eq > 0 && part.slice(0, eq).trim().toLowerCase() === "p256ecdsa") {
          headerPublicKey = part.slice(eq + 1).trim();
        }
      }
    }
    return { scheme: "WebPush", token: legacyMatch[1], headerPublicKey };
  }
  throw new PushReceiverError(
    401,
    "invalid_authorization",
    "Unsupported Authorization scheme",
  );
}

/**
 * Verify a VAPID Authorization header. Returns `{ publicKey, claims, scheme }`
 * or throws PushReceiverError(401, ...). `expectedAudience` pins the JWT `aud`
 * to the push-service origin (optional here; createPushReceiver always pins it).
 */
export function verifyVapidAuthorization({
  authorization,
  cryptoKey,
  vapidPublicKey,
  expectedAudience,
  nowSeconds = Math.floor(Date.now() / 1000),
}) {
  const parsed = parseVapidAuthorization(authorization, cryptoKey);
  const configuredBytes = decodeBase64UrlStrict(vapidPublicKey, "vapidPublicKey");
  if (
    configuredBytes.length !== EC_PUBLIC_KEY_LENGTH ||
    configuredBytes[0] !== 0x04
  ) {
    throw new Error("VAPID public key must be a 65-byte uncompressed P-256 point");
  }
  if (parsed.headerPublicKey === null) {
    if (parsed.scheme === "vapid") {
      throw new PushReceiverError(
        401,
        "invalid_authorization",
        "VAPID Authorization is missing k=<public key>",
      );
    }
    throw new PushReceiverError(
      401,
      "missing_vapid_key",
      "Legacy WebPush Authorization requires Crypto-Key: p256ecdsa=<public key>",
    );
  }
  let headerBytes;
  try {
    headerBytes = decodeBase64UrlStrict(parsed.headerPublicKey, "k");
  } catch {
    throw new PushReceiverError(
      401,
      "invalid_vapid_key",
      "VAPID Authorization public key is not valid base64url",
    );
  }
  if (!headerBytes.equals(configuredBytes)) {
    throw new PushReceiverError(
      401,
      "vapid_key_mismatch",
      "VAPID Authorization public key does not match the configured key",
    );
  }

  const segments = parsed.token.split(".");
  if (segments.length !== 3 || segments.some((segment) => !segment)) {
    throw new PushReceiverError(401, "invalid_jwt", "Malformed JWT");
  }
  const [headerB64, payloadB64, signatureB64] = segments;
  let jwtHeader;
  let claims;
  let signature;
  try {
    jwtHeader = JSON.parse(
      Buffer.from(headerB64, "base64url").toString("utf8"),
    );
    claims = JSON.parse(
      Buffer.from(payloadB64, "base64url").toString("utf8"),
    );
    signature = decodeBase64UrlStrict(signatureB64, "signature");
  } catch {
    throw new PushReceiverError(401, "invalid_jwt", "Malformed JWT encoding");
  }
  if (!jwtHeader || typeof jwtHeader !== "object" || jwtHeader.alg !== "ES256") {
    throw new PushReceiverError(
      401,
      "invalid_jwt_alg",
      "VAPID JWT alg must be ES256",
    );
  }
  if (
    jwtHeader.typ !== undefined &&
    (typeof jwtHeader.typ !== "string" || jwtHeader.typ.toUpperCase() !== "JWT")
  ) {
    throw new PushReceiverError(401, "invalid_jwt_typ", "VAPID JWT typ must be JWT");
  }
  if (signature.length !== 64) {
    throw new PushReceiverError(
      401,
      "invalid_jwt_signature",
      "ES256 signature must be 64 bytes",
    );
  }
  if (!claims || typeof claims !== "object" || Array.isArray(claims)) {
    throw new PushReceiverError(401, "invalid_jwt_claims", "JWT payload must be an object");
  }

  let verified = false;
  try {
    verified = crypto.verify(
      "sha256",
      Buffer.from(`${headerB64}.${payloadB64}`, "ascii"),
      {
        key: publicKeyObjectFromBase64Url(vapidPublicKey),
        dsaEncoding: "ieee-p1363",
      },
      signature,
    );
  } catch {
    verified = false;
  }
  if (!verified) {
    throw new PushReceiverError(
      401,
      "invalid_vapid_signature",
      "VAPID JWT ES256 signature verification failed",
    );
  }

  if (typeof claims.aud !== "string" || claims.aud === "") {
    throw new PushReceiverError(401, "invalid_audience", "VAPID JWT is missing aud");
  }
  let audienceUrl;
  try {
    audienceUrl = new URL(claims.aud);
  } catch {
    throw new PushReceiverError(401, "invalid_audience", "VAPID JWT aud is not a URL");
  }
  if (audienceUrl.protocol !== "https:" || audienceUrl.origin !== claims.aud) {
    throw new PushReceiverError(
      401,
      "invalid_audience",
      "VAPID JWT aud must be an https origin",
    );
  }
  if (expectedAudience !== undefined && expectedAudience !== null) {
    let expectedOrigin;
    try {
      expectedOrigin = new URL(expectedAudience).origin;
    } catch {
      throw new Error("expectedAudience must be a valid URL");
    }
    if (audienceUrl.origin !== expectedOrigin) {
      throw new PushReceiverError(
        401,
        "audience_mismatch",
        `VAPID JWT aud ${claims.aud} does not match expected ${expectedOrigin}`,
      );
    }
  }

  if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp)) {
    throw new PushReceiverError(401, "invalid_expiration", "VAPID JWT exp must be a number");
  }
  if (claims.exp <= 0) {
    throw new PushReceiverError(
      401,
      "invalid_expiration",
      "VAPID JWT exp must be a positive epoch time",
    );
  }
  if (claims.exp <= nowSeconds) {
    throw new PushReceiverError(401, "expired_jwt", "VAPID JWT exp is in the past");
  }
  if (claims.exp - nowSeconds > VAPID_MAX_EXPIRATION_SECONDS) {
    throw new PushReceiverError(
      401,
      "expiration_too_far",
      "VAPID JWT exp must be no more than 24 hours in the future",
    );
  }
  if (claims.iat !== undefined) {
    if (typeof claims.iat !== "number" || !Number.isFinite(claims.iat)) {
      throw new PushReceiverError(
        401,
        "invalid_issued_at",
        "VAPID JWT iat must be a number when present",
      );
    }
    if (claims.iat > nowSeconds + VAPID_CLOCK_SKEW_SECONDS) {
      throw new PushReceiverError(
        401,
        "issued_in_future",
        `VAPID JWT iat is more than ${VAPID_CLOCK_SKEW_SECONDS}s in the future`,
      );
    }
  }
  if (claims.nbf !== undefined) {
    if (typeof claims.nbf !== "number" || !Number.isFinite(claims.nbf)) {
      throw new PushReceiverError(
        401,
        "invalid_not_before",
        "VAPID JWT nbf must be a number when present",
      );
    }
    if (claims.nbf > nowSeconds + VAPID_CLOCK_SKEW_SECONDS) {
      throw new PushReceiverError(
        401,
        "not_yet_valid",
        `VAPID JWT nbf is more than ${VAPID_CLOCK_SKEW_SECONDS}s in the future`,
      );
    }
  }

  if (typeof claims.sub !== "string" || claims.sub.trim() === "") {
    throw new PushReceiverError(401, "invalid_subject", "VAPID JWT is missing sub");
  }
  let subjectUrl;
  try {
    subjectUrl = new URL(claims.sub);
  } catch {
    throw new PushReceiverError(401, "invalid_subject", "VAPID JWT sub is not a URL");
  }
  if (subjectUrl.protocol === "mailto:") {
    if (subjectUrl.pathname.trim() === "") {
      throw new PushReceiverError(401, "invalid_subject", "VAPID JWT mailto sub is empty");
    }
  } else if (subjectUrl.protocol === "https:") {
    if (!subjectUrl.hostname) {
      throw new PushReceiverError(401, "invalid_subject", "VAPID JWT https sub has no host");
    }
  } else {
    throw new PushReceiverError(
      401,
      "invalid_subject",
      "VAPID JWT sub must be a mailto: or https: URL",
    );
  }

  return {
    scheme: parsed.scheme,
    publicKey: configuredBytes.toString("base64url"),
    claims: {
      aud: claims.aud,
      exp: claims.exp,
      sub: claims.sub,
    },
  };
}

function hmacSha256(key, data) {
  return crypto.createHmac("sha256", key).update(data).digest();
}

function hkdfExtract(salt, ikm) {
  return hmacSha256(salt, ikm);
}

function hkdfExpand(prk, info, length) {
  let output = Buffer.alloc(0);
  let previous = Buffer.alloc(0);
  let counter = 1;
  while (output.length < length) {
    previous = hmacSha256(
      prk,
      Buffer.concat([previous, info, Buffer.from([counter])]),
    );
    output = Buffer.concat([output, previous]);
    counter += 1;
  }
  return output.subarray(0, length);
}

function nonceForRecord(baseNonce, counter) {
  if (counter === 0) return Buffer.from(baseNonce);
  const sequence = Buffer.alloc(NONCE_LENGTH, 0);
  sequence.writeBigUInt64BE(BigInt(counter), NONCE_LENGTH - 8);
  const nonce = Buffer.alloc(NONCE_LENGTH);
  for (let i = 0; i < NONCE_LENGTH; i += 1) {
    nonce[i] = baseNonce[i] ^ sequence[i];
  }
  return nonce;
}

function unpadRecord(plaintext, isLast) {
  const delimiter = isLast ? 0x02 : 0x01;
  let index = plaintext.length - 1;
  while (index >= 0 && plaintext[index] === 0) index -= 1;
  if (index < 0 || plaintext[index] !== delimiter) {
    throw new PushReceiverError(
      400,
      "invalid_padding",
      `Record padding is missing its ${isLast ? "final" : "non-final"} delimiter`,
    );
  }
  return plaintext.subarray(0, index);
}

/**
 * Decrypt an RFC 8291 `aes128gcm` push body with the receiver subscription
 * keys (`p256dh`, receiver `privateKey`, `auth`).
 */
export function decryptAes128GcmPayload(body, subscription) {
  try {
    const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body);
    if (bytes.length < 21 + EC_PUBLIC_KEY_LENGTH + TAG_LENGTH) {
      throw new PushReceiverError(
        400,
        "truncated_payload",
        "Encrypted payload is too short for an aes128gcm header",
      );
    }
    const salt = bytes.subarray(0, KEY_LENGTH);
    const recordSize = bytes.readUInt32BE(KEY_LENGTH);
    if (recordSize <= TAG_LENGTH + 1) {
      throw new PushReceiverError(
        400,
        "invalid_record_size",
        "Encrypted payload record size is too small",
      );
    }
    const keyIdLength = bytes[20];
    if (keyIdLength !== EC_PUBLIC_KEY_LENGTH) {
      throw new PushReceiverError(
        400,
        "invalid_keyid",
        "aes128gcm keyid must be the 65-byte sender public key",
      );
    }
    const headerLength = 21 + keyIdLength;
    if (bytes.length <= headerLength + TAG_LENGTH) {
      throw new PushReceiverError(
        400,
        "truncated_payload",
        "Encrypted payload has no ciphertext record",
      );
    }
    const senderPublic = bytes.subarray(21, headerLength);
    if (senderPublic[0] !== 0x04) {
      throw new PushReceiverError(
        400,
        "invalid_sender_key",
        "Sender public key is not an uncompressed P-256 point",
      );
    }

    const receiverPublic = decodeBase64UrlStrict(subscription.p256dh, "p256dh");
    if (
      receiverPublic.length !== EC_PUBLIC_KEY_LENGTH ||
      receiverPublic[0] !== 0x04
    ) {
      throw new PushReceiverError(
        400,
        "invalid_subscription_key",
        "Subscription p256dh must be a 65-byte uncompressed P-256 point",
      );
    }
    const receiverPrivate = decodeBase64UrlStrict(
      subscription.privateKey,
      "privateKey",
    );
    if (receiverPrivate.length !== EC_PRIVATE_KEY_LENGTH) {
      throw new PushReceiverError(
        400,
        "invalid_subscription_key",
        "Subscription privateKey must be 32 bytes",
      );
    }
    const authSecret = decodeBase64UrlStrict(subscription.auth, "auth");
    if (authSecret.length !== KEY_LENGTH) {
      throw new PushReceiverError(
        400,
        "invalid_subscription_auth",
        "Subscription auth secret must be 16 bytes",
      );
    }

    const ecdh = crypto.createECDH("prime256v1");
    ecdh.setPrivateKey(receiverPrivate);
    if (!ecdh.getPublicKey().equals(receiverPublic)) {
      throw new PushReceiverError(
        400,
        "subscription_key_mismatch",
        "Subscription p256dh does not match the receiver privateKey",
      );
    }
    const sharedSecret = ecdh.computeSecret(senderPublic);

    // RFC 8291 key derivation, then RFC 8188 content encryption keys.
    const keyInfo = Buffer.concat([
      Buffer.from("WebPush: info\0", "ascii"),
      receiverPublic,
      senderPublic,
    ]);
    const inputKeyMaterial = hkdfExpand(
      hkdfExtract(authSecret, sharedSecret),
      keyInfo,
      32,
    );
    const contentPrk = hkdfExtract(salt, inputKeyMaterial);
    const contentEncryptionKey = hkdfExpand(
      contentPrk,
      Buffer.from("Content-Encoding: aes128gcm\0", "ascii"),
      KEY_LENGTH,
    );
    const nonceBase = hkdfExpand(
      contentPrk,
      Buffer.from("Content-Encoding: nonce\0", "ascii"),
      NONCE_LENGTH,
    );

    const plaintextParts = [];
    let offset = headerLength;
    let counter = 0;
    let lastEnd = headerLength;
    while (offset < bytes.length) {
      const end = Math.min(offset + recordSize, bytes.length);
      const isLast = end >= bytes.length;
      const record = bytes.subarray(offset, end);
      if (record.length <= TAG_LENGTH) {
        throw new PushReceiverError(
          400,
          "invalid_record",
          "Ciphertext record is too short",
        );
      }
      const nonce = nonceForRecord(nonceBase, counter);
      const decipher = crypto.createDecipheriv(
        "aes-128-gcm",
        contentEncryptionKey,
        nonce,
      );
      decipher.setAuthTag(record.subarray(record.length - TAG_LENGTH));
      const plaintext = Buffer.concat([
        decipher.update(record.subarray(0, record.length - TAG_LENGTH)),
        decipher.final(),
      ]);
      plaintextParts.push(unpadRecord(plaintext, isLast));
      lastEnd = end;
      offset = end;
      counter += 1;
      if (counter > 1_000_000) {
        throw new PushReceiverError(
          400,
          "invalid_record",
          "Too many encrypted records",
        );
      }
    }
    if (lastEnd !== bytes.length) {
      throw new PushReceiverError(
        400,
        "invalid_record",
        "Encrypted payload records did not consume the body",
      );
    }
    return Buffer.concat(plaintextParts);
  } catch (error) {
    if (error instanceof PushReceiverError) throw error;
    throw new PushReceiverError(
      400,
      "decrypt_failed",
      error instanceof Error ? `Could not decrypt payload: ${error.message}` : "Could not decrypt payload",
    );
  }
}

export function normalizeLoopbackHost(host) {
  return host.trim().replace(/^\[|\]$/g, "").toLowerCase();
}

function isLoopbackHost(host) {
  const normalized = normalizeLoopbackHost(host);
  if (normalized === "localhost" || normalized === "::1") return true;
  if (net.isIPv4(normalized) && normalized.startsWith("127.")) return true;
  return false;
}

function normalizeSubscription(input, index) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error(`subscription ${index + 1} must be an object`);
  }
  if (typeof input.privateKey !== "string" || input.privateKey === "") {
    throw new Error(
      `subscription ${index + 1} requires privateKey (the receiver P-256 private key paired with p256dh)`,
    );
  }
  const privateKey = decodeBase64UrlStrict(
    input.privateKey,
    `subscriptions[${index}].privateKey`,
  );
  if (privateKey.length !== EC_PRIVATE_KEY_LENGTH) {
    throw new Error(`subscription ${index + 1} privateKey must be 32 bytes`);
  }
  if (typeof input.auth !== "string" || input.auth === "") {
    throw new Error(`subscription ${index + 1} requires auth`);
  }
  const auth = decodeBase64UrlStrict(input.auth, `subscriptions[${index}].auth`);
  if (auth.length !== KEY_LENGTH) {
    throw new Error(`subscription ${index + 1} auth must be 16 bytes`);
  }
  const curve = crypto.createECDH("prime256v1");
  curve.setPrivateKey(privateKey);
  const derivedPublic = leftPad(
    curve.getPublicKey(),
    EC_PUBLIC_KEY_LENGTH,
  );
  if (input.p256dh !== undefined) {
    const given = decodeBase64UrlStrict(
      input.p256dh,
      `subscriptions[${index}].p256dh`,
    );
    if (
      given.length !== EC_PUBLIC_KEY_LENGTH ||
      !given.equals(derivedPublic)
    ) {
      throw new Error(
        `subscription ${index + 1} p256dh does not match its privateKey`,
      );
    }
  }

  let endpoint = null;
  let pathMatch = null;
  let origin = null;
  if (input.endpoint !== undefined && input.endpoint !== null && input.endpoint !== "") {
    let endpointUrl;
    try {
      endpointUrl = new URL(input.endpoint);
    } catch {
      throw new Error(`subscription ${index + 1} endpoint is not a valid URL`);
    }
    if (endpointUrl.protocol !== "https:") {
      throw new Error(
        `subscription ${index + 1} endpoint must be https: (VAPID aud requires an https origin)`,
      );
    }
    endpoint = endpointUrl.toString();
    origin = endpointUrl.origin;
    pathMatch = `${endpointUrl.pathname}${endpointUrl.search}`;
  }
  if (input.path !== undefined) {
    if (typeof input.path !== "string" || !input.path.startsWith("/")) {
      throw new Error(`subscription ${index + 1} path must start with /`);
    }
    pathMatch = input.path;
  }
  return {
    id:
      typeof input.id === "string" && input.id.trim() !== ""
        ? input.id.trim()
        : `subscription-${index + 1}`,
    endpoint,
    origin,
    path: pathMatch,
    p256dh: derivedPublic.toString("base64url"),
    privateKey: privateKey.toString("base64url"),
    auth: auth.toString("base64url"),
  };
}

function normalizeHeaders(headers) {
  const out = {};
  for (const [key, value] of Object.entries(headers ?? {})) {
    out[key.toLowerCase()] = Array.isArray(value)
      ? value.join(", ")
      : String(value ?? "");
  }
  return out;
}

async function readRequestBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > MAX_BODY_BYTES) {
      throw new PushReceiverError(
        413,
        "payload_too_large",
        `Push request body exceeds ${MAX_BODY_BYTES} bytes`,
      );
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function writeJson(res, statusCode, body, extraHeaders = {}, requestMethod) {
  const payload = JSON.stringify(body);
  if (res.writableEnded) return;
  res.writeHead(statusCode, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
    ...extraHeaders,
  });
  if (requestMethod === "HEAD") res.end();
  else res.end(payload);
}

/**
 * Create an in-memory push receiver request handler plus inspection helpers.
 * `handler` is a standard Node `(req, res)` listener.
 */
export function createPushReceiver({
  vapidPublicKey,
  audience,
  subscriptions,
  nowSeconds,
} = {}) {
  if (typeof vapidPublicKey !== "string" || vapidPublicKey === "") {
    throw new Error("vapidPublicKey is required");
  }
  // Validate eagerly so misconfiguration fails at startup, not first POST.
  publicKeyObjectFromBase64Url(vapidPublicKey);
  if (!Array.isArray(subscriptions) || subscriptions.length === 0) {
    throw new Error("At least one subscription is required");
  }
  const normalizedSubscriptions = subscriptions.map(normalizeSubscription);
  const ids = new Set();
  for (const subscription of normalizedSubscriptions) {
    if (ids.has(subscription.id)) {
      throw new Error(`Duplicate subscription id: ${subscription.id}`);
    }
    ids.add(subscription.id);
  }
  let expectedAudience = null;
  if (audience !== undefined && audience !== null && audience !== "") {
    let url;
    try {
      url = new URL(audience);
    } catch {
      throw new Error("audience must be a valid URL");
    }
    if (url.protocol !== "https:" || url.origin !== audience) {
      throw new Error("audience must be an https origin (for example https://fcm.googleapis.com)");
    }
    expectedAudience = url.origin;
  }
  if (
    expectedAudience === null &&
    normalizedSubscriptions.some((subscription) => subscription.origin === null)
  ) {
    throw new Error(
      "audience is required when a configured subscription has no endpoint",
    );
  }
  let clock;
  if (typeof nowSeconds === "function") {
    clock = nowSeconds;
  } else if (typeof nowSeconds === "number") {
    if (!Number.isFinite(nowSeconds)) {
      throw new Error("nowSeconds must be a finite epoch-seconds number");
    }
    clock = () => nowSeconds;
  } else if (nowSeconds === undefined) {
    clock = () => Math.floor(Date.now() / 1000);
  } else {
    throw new Error("nowSeconds must be an epoch-seconds number or function");
  }

  const notifications = [];
  const attempts = [];
  const statusOverrides = new Map();
  let nextNotificationId = 1;

  function matchSubscription(rawUrl) {
    let requestPath = rawUrl || "/";
    try {
      const parsed = new URL(requestPath, "http://push-receiver.invalid");
      requestPath = `${parsed.pathname}${parsed.search}`;
    } catch {
      // Keep raw path for mismatch handling.
    }
    const matches = normalizedSubscriptions.filter(
      (subscription) =>
        subscription.path !== null && subscription.path === requestPath,
    );
    if (matches.length === 1) return { subscription: matches[0], requestPath };
    if (matches.length > 1) {
      throw new PushReceiverError(
        409,
        "ambiguous_subscription",
        `Multiple subscriptions match ${requestPath}`,
      );
    }
    if (normalizedSubscriptions.length === 1) {
      return { subscription: normalizedSubscriptions[0], requestPath };
    }
    return { subscription: null, requestPath };
  }

  async function handlePost(req, res, rawUrl) {
    let statusCode = 500;
    let errorMessage = null;
    let errorCode = null;
    let accepted = false;
    let matched = null;
    let bodyBytes = 0;
    try {
      const body = await readRequestBody(req);
      bodyBytes = body.length;
      const match = matchSubscription(rawUrl);
      matched = match.subscription;
      if (!matched) {
        throw new PushReceiverError(
          404,
          "unknown_subscription",
          `No subscription configured for ${match.requestPath}`,
        );
      }

      const authorization = req.headers.authorization;
      const vapid = verifyVapidAuthorization({
        authorization,
        cryptoKey: req.headers["crypto-key"],
        vapidPublicKey,
        expectedAudience: expectedAudience ?? matched.origin,
        nowSeconds: Math.floor(clock()),
      });

      const override = statusOverrides.get(matched.id);
      if (override !== undefined && (override < 200 || override >= 300)) {
        throw new PushReceiverError(
          override,
          "simulated_subscription_status",
          `Subscription ${matched.id} simulated response ${override}`,
        );
      }

      const contentEncoding = String(
        req.headers["content-encoding"] ?? "",
      ).toLowerCase();
      if (contentEncoding !== "aes128gcm") {
        throw new PushReceiverError(
          415,
          "unsupported_content_encoding",
          "Only Content-Encoding: aes128gcm is supported",
        );
      }
      const plaintext = decryptAes128GcmPayload(body, matched);
      const plaintextText = plaintext.toString("utf8");
      let payload = null;
      try {
        payload = JSON.parse(plaintextText);
      } catch {
        throw new PushReceiverError(
          400,
          "invalid_payload_json",
          "Decrypted push payload is not valid JSON",
        );
      }

      const notification = {
        id: nextNotificationId,
        receivedAt: new Date().toISOString(),
        subscriptionId: matched.id,
        endpoint: matched.endpoint,
        path: match.requestPath,
        tls: Boolean(req.socket?.encrypted),
        headers: normalizeHeaders(req.headers),
        encryptedBytes: body.length,
        ciphertextSha256: crypto
          .createHash("sha256")
          .update(body)
          .digest("hex"),
        vapid: {
          verified: true,
          scheme: vapid.scheme,
          publicKey: vapid.publicKey,
          claims: vapid.claims,
        },
        plaintext: plaintextText,
        payload,
      };
      nextNotificationId += 1;
      notifications.push(notification);
      statusCode = 201;
      accepted = true;
      writeJson(res, 201, { id: notification.id });
    } catch (error) {
      if (error instanceof PushReceiverError) {
        statusCode = error.statusCode;
        errorCode = error.code;
        errorMessage = error.message;
      } else {
        statusCode = 500;
        errorCode = "internal_error";
        errorMessage = error instanceof Error ? error.message : String(error);
      }
      writeJson(res, statusCode, {
        error: errorMessage,
        code: errorCode,
      });
    } finally {
      attempts.push({
        receivedAt: new Date().toISOString(),
        method: "POST",
        path: rawUrl,
        tls: Boolean(req.socket?.encrypted),
        statusCode,
        accepted,
        subscriptionId: matched?.id ?? null,
        bodyBytes,
        error: errorMessage,
      });
    }
  }

  async function handler(req, res) {
    const method = (req.method ?? "GET").toUpperCase();
    const rawUrl = req.url ?? "/";
    let pathname = rawUrl;
    try {
      pathname = new URL(rawUrl, "http://push-receiver.invalid").pathname;
    } catch {
      // Keep raw URL.
    }

    if (method === "POST") {
      await handlePost(req, res, rawUrl);
      return;
    }
    if ((method === "GET" || method === "HEAD") && pathname === "/healthz") {
      writeJson(
        res,
        200,
        {
          ok: true,
          received: notifications.length,
          subscriptions: normalizedSubscriptions.map((subscription) => ({
            id: subscription.id,
            path: subscription.path,
            endpoint: subscription.endpoint,
          })),
        },
        {},
        method,
      );
      return;
    }
    if (pathname === "/__received" && (method === "GET" || method === "HEAD")) {
      writeJson(
        res,
        200,
        { count: notifications.length, notifications },
        { "cache-control": "no-store" },
        method,
      );
      return;
    }
    if (pathname === "/__received" && method === "DELETE") {
      const cleared = notifications.length;
      notifications.length = 0;
      attempts.length = 0;
      writeJson(res, 200, { cleared });
      return;
    }
    if (method !== "POST" && method !== "GET" && method !== "HEAD" && method !== "DELETE") {
      writeJson(
        res,
        405,
        { error: "Method not allowed" },
        { allow: "GET, HEAD, POST, DELETE" },
        method,
      );
      return;
    }
    writeJson(res, 404, { error: "Not found" });
  }

  return {
    handler,
    subscriptions: normalizedSubscriptions.map((subscription) => ({
      id: subscription.id,
      endpoint: subscription.endpoint,
      path: subscription.path,
    })),
    getNotifications() {
      return notifications.slice();
    },
    getAttempts() {
      return attempts.slice();
    },
    clear() {
      notifications.length = 0;
      attempts.length = 0;
    },
    setSubscriptionStatus(subscriptionId, statusCode) {
      const exists = normalizedSubscriptions.some(
        (subscription) => subscription.id === subscriptionId,
      );
      if (!exists) {
        throw new Error(`Unknown subscription id: ${subscriptionId}`);
      }
      if (!Number.isInteger(statusCode) || statusCode < 100 || statusCode > 599) {
        throw new Error("statusCode must be an HTTP status integer");
      }
      statusOverrides.set(subscriptionId, statusCode);
    },
    clearSubscriptionStatus(subscriptionId) {
      statusOverrides.delete(subscriptionId);
    },
  };
}

function usage() {
  return `Local Web Push receiver (loopback only, in-memory, no live data)

Usage:
  node scripts/push-receiver.mjs --generate-keys
  node scripts/push-receiver.mjs --vapid-public-key <base64url> \\
    [--subscriptions '<json or path>'] [--audience <https-origin>] \\
    [--port 8787] [--host 127.0.0.1] \\
    [--tls-cert <pem> --tls-key <pem>]

Required:
  --vapid-public-key <key>   VAPID public key (65-byte base64url); env
                             PUSH_RECEIVER_VAPID_PUBLIC_KEY or VAPID_PUBLIC_KEY
  --subscriptions <json|path>
                             JSON array/object of local subscriptions:
                             { id?, endpoint?, path?, p256dh, privateKey, auth }
                             (privateKey is the receiver P-256 key for p256dh;
                             endpoint must be https); env PUSH_RECEIVER_SUBSCRIPTIONS

Optional:
  --audience <https-origin>  Expected VAPID JWT aud origin; defaults to the
                             matched subscription endpoint's origin
  --port <n>                 Listen port (default 8787; env PUSH_RECEIVER_PORT)
  --host <addr>              Loopback host only (default 127.0.0.1)
  --tls-cert <pem>           TLS certificate; requires --tls-key
  --tls-key <pem>            TLS private key; requires --tls-cert
  --generate-keys            Print a fresh VAPID keypair and subscription keys
  --help, -h                 Show this help

Endpoints:
  POST <any path>   Verify VAPID, decrypt aes128gcm, record, return 201
  GET  /healthz     Readiness and subscription count
  GET  /__received  Accepted notifications with decrypted payload
  DELETE /__received Clear recorded notifications and attempts

Never binds non-loopback hosts. All state is memory-only.`;
}

function parseCliArgs(argv) {
  const args = {};
  const booleanFlags = new Set(["help", "h", "generate-keys"]);
  const valueFlags = new Set([
    "vapid-public-key",
    "subscriptions",
    "audience",
    "port",
    "host",
    "tls-cert",
    "tls-key",
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "-h") {
      args.help = true;
      continue;
    }
    if (!token.startsWith("--")) {
      throw new Error(`Unexpected argument: ${token}`);
    }
    const eq = token.indexOf("=");
    const name = (eq >= 0 ? token.slice(2, eq) : token.slice(2)).trim();
    if (booleanFlags.has(name)) {
      if (eq >= 0) {
        throw new Error(`--${name} does not take a value`);
      }
      if (name === "generate-keys") args.generateKeys = true;
      else args.help = true;
      continue;
    }
    if (!valueFlags.has(name)) {
      throw new Error(`Unknown argument: --${name || "<empty>"}`);
    }
    let value;
    if (eq >= 0) {
      value = token.slice(eq + 1);
      if (value === "") {
        throw new Error(`--${name} requires a value`);
      }
    } else {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error(`--${name} requires a value`);
      }
      value = next;
      i += 1;
    }
    const key = name.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    args[key] = value;
  }
  return args;
}

function loadSubscriptionsInput(raw) {
  const trimmed = raw.trim();
  let text = trimmed;
  if (!trimmed.startsWith("[") && !trimmed.startsWith("{")) {
    text = fs.readFileSync(path.resolve(trimmed), "utf8");
  }
  const parsed = JSON.parse(text);
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === "object") {
    if (Array.isArray(parsed.subscriptions)) return parsed.subscriptions;
    return [parsed];
  }
  throw new Error("subscriptions JSON must be an array or object");
}

async function main() {
  let args;
  try {
    args = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error("\n");
    console.error(usage());
    process.exitCode = 2;
    return;
  }
  if (args.help) {
    console.log(usage());
    return;
  }
  if (args.generateKeys) {
    const vapid = generateVapidKeys();
    const subscription = generateSubscriptionKeys();
    console.log(
      JSON.stringify(
        {
          vapidPublicKey: vapid.publicKey,
          vapidPrivateKey: vapid.privateKey,
          subscription,
          note: "Local test keys only. Receiver config needs subscription p256dh/privateKey/auth; sender subscription uses p256dh/auth.",
        },
        null,
        2,
      ),
    );
    return;
  }

  const envValue = (name) => {
    const value = process.env[name];
    return typeof value === "string" && value.trim() !== "" ? value : undefined;
  };
  const requestedHost = (
    args.host ??
    envValue("PUSH_RECEIVER_HOST") ??
    DEFAULT_HOST
  ).trim();
  if (!isLoopbackHost(requestedHost)) {
    throw new Error(
      `Refusing to bind non-loopback host "${requestedHost}". The receiver is local-only.`,
    );
  }
  const host = normalizeLoopbackHost(requestedHost);
  const portRaw =
    args.port ?? envValue("PUSH_RECEIVER_PORT") ?? String(DEFAULT_PORT);
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port: ${portRaw}`);
  }
  const vapidPublicKey =
    args.vapidPublicKey ??
    envValue("PUSH_RECEIVER_VAPID_PUBLIC_KEY") ??
    envValue("VAPID_PUBLIC_KEY");
  if (!vapidPublicKey) {
    throw new Error(
      "Missing VAPID public key. Pass --vapid-public-key or run --help / --generate-keys.",
    );
  }
  const subscriptionsRaw =
    args.subscriptions ?? envValue("PUSH_RECEIVER_SUBSCRIPTIONS");
  if (!subscriptionsRaw) {
    throw new Error(
      "Missing subscriptions. Pass --subscriptions or set PUSH_RECEIVER_SUBSCRIPTIONS.",
    );
  }
  const subscriptions = loadSubscriptionsInput(subscriptionsRaw);
  const audience = args.audience ?? envValue("PUSH_RECEIVER_AUDIENCE");
  const receiver = createPushReceiver({
    vapidPublicKey,
    subscriptions,
    ...(audience ? { audience } : {}),
  });

  const certPath = args.tlsCert ?? envValue("PUSH_RECEIVER_TLS_CERT");
  const keyPath = args.tlsKey ?? envValue("PUSH_RECEIVER_TLS_KEY");
  if (Boolean(certPath) !== Boolean(keyPath)) {
    throw new Error("--tls-cert and --tls-key must be provided together");
  }
  const onRequest = async (req, res) => {
    const before = receiver.getAttempts().length;
    await receiver.handler(req, res);
    if ((req.method ?? "").toUpperCase() === "POST") {
      const attempts = receiver.getAttempts();
      if (attempts.length > before) {
        const attempt = attempts[attempts.length - 1];
        console.log(
          JSON.stringify({
            event: "push",
            method: attempt.method,
            path: attempt.path,
            statusCode: attempt.statusCode,
            accepted: attempt.accepted,
            subscriptionId: attempt.subscriptionId,
            bodyBytes: attempt.bodyBytes,
            error: attempt.error,
          }),
        );
      }
    }
  };
  const server = certPath
    ? https.createServer(
        {
          cert: fs.readFileSync(path.resolve(certPath)),
          key: fs.readFileSync(path.resolve(keyPath)),
        },
        onRequest,
      )
    : http.createServer(onRequest);

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  const address = server.address();
  const actualPort =
    typeof address === "object" && address ? address.port : port;
  const scheme = certPath ? "https" : "http";
  const printableHost = host.includes(":") ? `[${host}]` : host;

  console.log(
    JSON.stringify({
      event: "listening",
      url: `${scheme}://${printableHost}:${actualPort}`,
      loopbackOnly: true,
      tls: Boolean(certPath),
      subscriptions: receiver.subscriptions.map((subscription) => ({
        id: subscription.id,
        path: subscription.path,
        endpoint: subscription.endpoint,
      })),
    }),
  );

  const shutdown = () => {
    server.close(() => {
      process.exitCode = 0;
    });
    server.closeAllConnections?.();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

const isMain =
  Boolean(process.argv[1]) &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
