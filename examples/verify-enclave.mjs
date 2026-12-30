#!/usr/bin/env node
/**
 * Zero-dependency Node 20+ verifier for Hinkal-API-Enclave.
 * Cross-checks production/digest.txt + production/bundle.json (Sigstore)
 * against a live GET https://api.hinkal.io/attestation?nonce=<uuid> token.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const prodDir = path.resolve(__dirname, "..", "production");

const DIGEST_URL =
  "https://raw.githubusercontent.com/Hinkal-Protocol/Hinkal-API-Enclave/main/production/digest.txt";
const BUNDLE_URL =
  "https://raw.githubusercontent.com/Hinkal-Protocol/Hinkal-API-Enclave/main/production/bundle.json";
const GCP_JWKS_URL =
  "https://www.googleapis.com/service_accounts/v1/metadata/jwk/signer@confidentialspace-sign.iam.gserviceaccount.com";

async function loadText(localPath, remoteUrl) {
  if (fs.existsSync(localPath)) return fs.readFileSync(localPath, "utf8");
  const res = await fetch(remoteUrl);
  if (!res.ok) throw new Error(`Failed to fetch ${remoteUrl}: HTTP ${res.status}`);
  return res.text();
}

const nonce = `hinkal-verify-${crypto.randomUUID()}`;

const [digestTxt, bundleTxt, attRes, jwksRes] = await Promise.all([
  loadText(path.join(prodDir, "digest.txt"), DIGEST_URL),
  loadText(path.join(prodDir, "bundle.json"), BUNDLE_URL),
  fetch(`https://api.hinkal.io/attestation?nonce=${encodeURIComponent(nonce)}`).then((r) => {
    if (!r.ok) throw new Error(`Attestation endpoint returned HTTP ${r.status}`);
    return r.json();
  }),
  fetch(GCP_JWKS_URL).then((r) => {
    if (!r.ok) throw new Error(`Google JWKS returned HTTP ${r.status}`);
    return r.json();
  }),
]);

const bundleJson = JSON.parse(bundleTxt);
const [expectedDigest, expectedCommit] = digestTxt.trim().split(/\r?\n/);

// 1. Verify Sigstore leaf certificate signature over LF-normalized digest.txt
const certPem = Buffer.from(bundleJson.cert, "base64").toString("utf8");
const cert = new crypto.X509Certificate(certPem);
const digestBytes = Buffer.from(digestTxt.replace(/\r\n/g, "\n"), "utf8");
const blobSigOk = crypto.verify(
  "sha256",
  digestBytes,
  cert.publicKey,
  Buffer.from(bundleJson.base64Signature, "base64"),
);

// 2. Verify live GCP Confidential Space JWT (RS256)
const [hdrB64, payB64, sigB64] = attRes.jwt.split(".");
const header = JSON.parse(Buffer.from(hdrB64, "base64url").toString("utf8"));
const payload = JSON.parse(Buffer.from(payB64, "base64url").toString("utf8"));

const jwk = jwksRes.keys.find((k) => k.kid === header.kid);
if (!jwk) {
  throw new Error(`Signing key kid=${header.kid} not found in Google Confidential Space JWKS`);
}

const pubKey = crypto.createPublicKey({ key: jwk, format: "jwk" });
const rs256Ok = crypto.verify(
  "sha256",
  Buffer.from(`${hdrB64}.${payB64}`),
  pubKey,
  Buffer.from(sigB64, "base64url"),
);

const audList = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
const checks = {
  sigstoreBlobSignatureOk: blobSigOk,
  rs256SignatureOk: rs256Ok,
  issuerOk: payload.iss === "https://confidentialcomputing.googleapis.com",
  hwmodelOk: payload.hwmodel === "GCP_AMD_SEV" || payload.hwmodel === "GCP_AMD_SEV_SNP",
  secbootOk: payload.secboot === true,
  dbgstatOk: payload.dbgstat === "disabled-since-boot",
  nonceMatched: payload.eat_nonce === nonce && attRes.nonce === nonce,
  verificationKeyBoundToAud:
    typeof attRes.verificationPublicKey === "string" &&
    audList.some((a) => typeof a === "string" && a.trim() === attRes.verificationPublicKey.trim()),
  imageDigestMatched:
    payload.submods?.container?.image_digest === expectedDigest &&
    attRes.imageDigest === expectedDigest,
};

console.log(
  JSON.stringify(
    {
      expectedDigest,
      expectedCommit,
      hwmodel: payload.hwmodel,
      rekorLogIndex: bundleJson.rekorBundle?.Payload?.logIndex ?? null,
      checks,
    },
    null,
    2,
  ),
);

if (!Object.values(checks).every((v) => v === true)) {
  process.exit(1);
}
