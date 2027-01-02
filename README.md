# Hinkal API Enclave - Attestations

This repository is published automatically on every production deployment of Hinkal's enclave-api. Everything for the currently deployed version is in the `production/` folder:

- `production/digest.txt` — SHA256 digest of the deployed Docker image + the git commit SHA it was built from (both signed together)
- `production/bundle.json` — Sigstore/cosign signature bundle proving the image was built by Hinkal's GitHub Actions
- `production/enclave-api-src/` — Full TypeScript source of the enclave-api at that commit
- `production/enclave-api-dist/` — Compiled JavaScript bundle (enclave-api + all shared libraries)
- `production/enclaveApiGcp.yaml` — The GitHub Actions workflow used to build, sign, and deploy

Each production deployment is also recorded as a [release](https://github.com/Hinkal-Protocol/Hinkal-API-Enclave/releases) with that deployment's `digest.txt` and `bundle.json` attached, so earlier deployments can be verified too.

The `audits/` folder holds external review reports.

---

## Running locally

You can run the enclave-api locally from the compiled bundle to inspect its behavior.

### Prerequisites

- Node.js 20+
- A running MongoDB instance (local or remote)
- Your own API keys for the RPC providers the server reads chain data from: Alchemy, Helius, NodeReal and TronGrid

### 1. Install dependencies

```bash
cd production/enclave-api-dist
npm install
```

Run the remaining steps from this folder.

### 2. Generate a local RSA key

The enclave-api encrypts sensitive data at rest (such as user mnemonics) using RSA-OAEP. In local mode it uses a local RSA key instead of GCP KMS.

```bash
openssl genrsa -out local-rsa.pem 2048
```

### 3. Create `.env`

This writes a `.env` file with fresh random seeds and your local RSA key. Replace the MongoDB URL and the four provider keys with your own values.

```bash
cat > .env <<EOF
PORT=8000
DEPLOYMENT_MODE=development
MONGODB_URL=mongodb://127.0.0.1:27017/enclave-api-local
LOCAL_RSA_PRIVATE_KEY_PEM=$(base64 < local-rsa.pem | tr -d '\n')
ENCLAVE_API_HMAC_SEED=$(openssl rand -hex 32)
API_KEY_ACCOUNT_SEED=$(openssl rand -hex 32)
ENCLAVE_HMAC_SEED=$(openssl rand -hex 32)
PARTNER_INTERNAL_KEY=$(openssl rand -hex 32)
TRANSFER_SETTLE_COMMUNICATION_KEY=$(openssl rand -hex 32)
RELAYER_COMMUNICATION_KEY=$(openssl rand -hex 32)
ALCHEMY_API_KEY=your-alchemy-key
HELIUS_API_KEY=your-helius-key
NODEREAL_API_KEY=your-nodereal-key
TRON_GRID_API_KEY=your-trongrid-key
EOF
```

| Setting | What it is |
|---------|------------|
| `PORT` | Port the server listens on |
| `DEPLOYMENT_MODE` | `development` makes the server use the local RSA key instead of GCP KMS |
| `MONGODB_URL` | Connection string of your MongoDB instance |
| `LOCAL_RSA_PRIVATE_KEY_PEM` | Your local RSA private key: either the base64 of the PEM file, or the PEM itself with literal `\n` for newlines |
| `ENCLAVE_API_HMAC_SEED` | 64 hex characters. Used to HMAC-sign database documents for integrity |
| `API_KEY_ACCOUNT_SEED` | 64 hex characters. Used to derive the keypairs behind API-key addresses |
| `ENCLAVE_HMAC_SEED` | Hex string. Used to HMAC-sign recipient-info pool documents |
| `PARTNER_INTERNAL_KEY`, `RELAYER_COMMUNICATION_KEY` | Shared keys that sign the server's calls to other Hinkal backend services |
| `TRANSFER_SETTLE_COMMUNICATION_KEY` | Shared key that authenticates incoming transfer-settle calls |
| `ALCHEMY_API_KEY`, `HELIUS_API_KEY`, `NODEREAL_API_KEY`, `TRON_GRID_API_KEY` | Keys for the RPC providers |

Every setting above is required: the server exits at startup if one is missing.

Random values work for the seeds and shared keys. With random shared keys, the local server's calls to Hinkal's other backend services are rejected. The provider keys must be real: the server only starts listening after its chain listeners have initialised, and they keep retrying while the Alchemy key is rejected.

**Why is the RSA key needed?**
The enclave-api never stores plaintext secrets. Every user's wallet mnemonic is RSA-OAEP encrypted before being written to MongoDB. In production this uses GCP KMS. Locally, `DEPLOYMENT_MODE=development` switches to the RSA key you provide here.

### 4. Start the server

```bash
node -r dotenv/config main.js
```

The server connects to MongoDB, initialises its chain listeners, and then listens on `http://localhost:8000`. The startup message about `DATA_SERVER_SERVICE_KEY` can be ignored for a local run.

Check that it is up:

```bash
curl http://localhost:8000/ping
```

---

## Verifying the deployment

Every production deployment produces two files that together prove what code is running in the Hinkal enclave.

Run the commands in this section from the `production/` folder.

### Files

| File | Purpose |
|------|---------|
| `digest.txt` | SHA256 digest of the Docker image + the git commit SHA it was built from (both signed together) |
| `bundle.json` | Sigstore bundle: signature + Fulcio certificate + Rekor inclusion proof |

### How it works

1. **Hinkal's GitHub Actions** builds the Docker image from the source at the commit recorded in `digest.txt` line 2, and records the resulting image digest in `digest.txt` line 1
2. **cosign** signs `digest.txt` using GitHub's OIDC token — Fulcio issues a short-lived certificate binding the signature to the `Hinkal-Protocol` GitHub Actions identity, and Rekor records it in a public transparency log
3. The signed digest, certificate, and Rekor inclusion proof are saved in `bundle.json`
4. When the enclave starts, **GCP Confidential Space** issues a JWT containing the digest of the actually running image in `submods.container.image_digest`

A user can verify the full chain:

```
Source code (enclave-api-src/ at commit SHA in digest.txt line 2)
    ↓ built by Hinkal-Protocol GitHub Actions (proven by bundle.json)
digest.txt (sha256:...)
    ↓ matches running enclave (proven by GCP JWT)
GET https://api.hinkal.io/attestation?nonce=<any-uuid> → imageDigest
```

### Step 1 — Verify the cosign bundle

Install cosign: https://docs.sigstore.dev/cosign/system_config/installation/

```bash
cosign verify-blob \
  --bundle bundle.json \
  --certificate-identity-regexp "https://github.com/Hinkal-Protocol/.*" \
  --certificate-oidc-issuer "https://token.actions.githubusercontent.com" \
  digest.txt
```

**What this verifies:**
- Both the image digest and the commit SHA in `digest.txt` are exactly what was signed (not tampered with)
- The signature was produced by a GitHub Actions workflow in the `Hinkal-Protocol` org
- The Fulcio certificate was valid at signing time
- The signing event is recorded in Rekor's public transparency log

A successful result confirms: *Hinkal's GitHub Actions built the image whose digest is in `digest.txt` from the commit on line 2.*

### Step 2 — Verify the running enclave matches the digest

Call the attestation endpoint with any nonce (a UUID you generate yourself):

```bash
curl "https://api.hinkal.io/attestation?nonce=$(uuidgen)"
```

The response contains `imageDigest`, extracted from the `submods.container.image_digest` field of the decoded JWT, `verificationPublicKey` — the enclave's EC P-256 public key generated at startup and embedded in the JWT's `aud` claim — and `nonce`, echoing your request nonce back (covered by `x-hinkal-response-signature`, proving the response was not replayed):

```json
{
  "imageDigest": "sha256:01c6cb76481dd3601c5cdbd899d95c95a75e5874998360187219819b511767c4",
  "jwt": "<google-signed-jwt>",
  "verificationPublicKey": "-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE...\n-----END PUBLIC KEY-----\n",
  "nonce": "06B7204C-6FF2-4BF4-A4DE-6DFB09E2EFEA"
}
```

You can confirm `verificationPublicKey` is genuine by decoding the JWT and checking that its `aud` claim matches the returned `verificationPublicKey` — since the JWT is signed by Google, this proves the key was generated inside the TEE:

```bash
node -e "const p='<jwt>'.split('.')[1]; console.log(JSON.parse(Buffer.from(p,'base64url').toString()).aud)"
```

Compare `imageDigest` to line 1 of `digest.txt` in this repository:

```bash
cat digest.txt
# sha256:01c6cb76481dd3601c5cdbd899d95c95a75e5874998360187219819b511767c4
# <git-commit-sha>
```

Or do it in one command:

```bash
EXPECTED=$(head -1 digest.txt)
ACTUAL=$(curl -s "https://api.hinkal.io/attestation?nonce=$(uuidgen)" | jq -r '.imageDigest')

if [ "$EXPECTED" = "$ACTUAL" ]; then
  echo "✓ Digest matches: $ACTUAL"
else
  echo "✗ Mismatch — expected: $EXPECTED, got: $ACTUAL"
fi
```

If they match, the running enclave is the image whose provenance you verified in Step 1.

### Step 3 — Verify the JWT signature

The `jwt` field is signed by Google's Confidential Space attestation service using RS256. You can verify the signature in Node.js:

```js
import { createVerify } from 'crypto';

const jwt = '<jwt from /attestation response>';
const [header64, payload64, sig64] = jwt.split('.');

// find the key by kid
const { kid } = JSON.parse(Buffer.from(header64, 'base64url').toString());
const { keys } = await fetch(
  'https://www.googleapis.com/service_accounts/v1/metadata/jwk/signer@confidentialspace-sign.iam.gserviceaccount.com'
).then(r => r.json());
const jwk = keys.find(k => k.kid === kid);
if (!jwk) throw new Error('signing key not found');

// verify
const { createPublicKey } = await import('crypto');
const key = createPublicKey({ key: jwk, format: 'jwk' });
const verify = createVerify('SHA256');
verify.update(`${header64}.${payload64}`);
const valid = verify.verify(key, sig64, 'base64url');

// inspect payload
const payload = JSON.parse(Buffer.from(payload64, 'base64url').toString());
console.log(payload.submods.container.image_digest); // matches digest.txt line 1
console.log(payload.aud);                            // matches verificationPublicKey from /attestation
console.log(payload.eat_nonce);                      // matches your nonce
```

The JWT's `aud` claim contains the enclave's `verificationPublicKey`. Because the JWT is signed by Google, this proves the key was generated inside the TEE.

### Using the public key to verify Hinkal API responses

The enclave signs every response with the EC P-256 private key corresponding to `verificationPublicKey`. The signature is returned in the `x-hinkal-response-signature` response header.

To verify a response:

```js
import { createVerify } from 'crypto';

// 1. fetch verificationPublicKey from /attestation (verifying the JWT proves it came from the TEE)
const { verificationPublicKey } = await fetch('https://api.hinkal.io/attestation?nonce=<uuid>').then(r => r.json());

// 2. call any Hinkal API endpoint, keeping the raw body string
const myNonce = 'E692124A-DCFE-4656-A0F5-9D348A003706';
const response = await fetch('https://api.hinkal.io/deposit', { method: 'POST', body: ... });
const rawBody = await response.text();
const signature = response.headers.get('x-hinkal-response-signature');

// 3. verify signature
const verify = createVerify('SHA256');
verify.update(rawBody);
const valid = verify.verify({ key: verificationPublicKey, dsaEncoding: 'ieee-p1363' }, signature, 'base64');

// 4. verify echoed nonce — proves the response corresponds to your request, not a replay
const responseJson = JSON.parse(rawBody);
if (responseJson.nonce !== myNonce) throw new Error('nonce mismatch — possible replay');
```
