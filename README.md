# ShareVault

Send sensitive files more safely than email. A sender uploads a file and gets a share link.
The file is **encrypted in the browser before upload**, so ShareVault only ever stores and serves
ciphertext. Each link **expires** after a set time and/or number of downloads, and the sender sees
a **log of every download** with its time and IP address.

Built for small clinics, law offices and HR teams who now email patient records, contracts and
tax forms as attachments that sit in inboxes forever.

## Architecture

```mermaid
flowchart LR
  subgraph Browser
    S[Sender app<br/>index.html]
    R[Recipient page<br/>download.html]
  end
  CF[CloudFront] --> SB[(S3: web app)]
  S -- sign in --> COG[Cognito user pool]
  S -- JWT --> API[API Gateway HTTP API]
  R -- no sign-in --> API
  API --> LS[Lambda: sender API]
  API --> LP[Lambda: share-link API]
  LS --> DDB[(DynamoDB: Shares, AccessLog)]
  LP --> DDB
  LS -- presigned POST --> FB[(S3: encrypted files<br/>SSE-KMS)]
  LP -- 60-second presigned GET --> FB
  S -- upload ciphertext --> FB
  R -- download ciphertext --> FB
  KMS[KMS key] -.-> FB
```

**Upload:** the browser generates a random AES-256-GCM key, encrypts the file and its name, and
calls `POST /files`. Lambda records a *pending* share in DynamoDB and returns a presigned S3 POST
that only accepts exactly that many bytes, at exactly that key, for 15 minutes. The browser
uploads the ciphertext straight to S3 (KMS-encrypted at rest), then calls `/complete`. Lambda
checks the object really landed at that size and switches the link on.

**Share link:** `https://<site>/download.html#<shareId>.<key>`. Browsers never send the part
after `#` to any server, so the key reaches only the recipient's browser.

**Download:** the recipient page calls `POST /share/{id}/download`. In one atomic DynamoDB
conditional update, Lambda checks the link is active, not expired and under its download limit,
and counts the download. It writes the audit entry (time, IP, device), and only then
returns a presigned S3 URL that is good for 60 seconds. The browser fetches the ciphertext,
decrypts it locally and saves the file. Refused attempts on expired, used-up or revoked links are
logged too.

## Security model

| Threat | Protection |
|---|---|
| AWS, ShareVault operators or a database leak | Files and file names are encrypted client-side; the key is never sent to AWS. S3 holds ciphertext, also encrypted at rest with KMS. |
| Guessing or enumerating links | Share IDs are 128 random bits. |
| Link forwarded or found later | Time expiry (max 30 days), download limits, sender-side revoke (deletes the file), and every attempt is logged. |
| Race for the last download | Count, expiry and status are checked and updated in one conditional write. |
| Download without an audit entry | The log is written before the download URL is released. |
| Tampered or swapped ciphertext | AES-GCM authentication; file and name blobs are bound to their purpose. |
| Script injection stealing keys | Strict Content-Security-Policy (no inline or third-party script), all user text rendered with `textContent`, `no-referrer`. |
| Someone else's account | Cognito JWT authorizer on every sender route; a share owned by someone else looks like a missing one (404). |

**Limits to be upfront about in the demo:** anyone holding the *full* link can open the file
(that is what makes it a link). The audit log records who asked for the download URL; the URL
itself lives 60 seconds. Files are encrypted in memory, so the cap is 100 MB.

## Project layout

```
template.yaml          All AWS resources (CloudFormation + SAM transform)
backend/src/sender.js  Lambda: create share, confirm upload, list, activity log, revoke
backend/src/share.js   Lambda: public link info + download (validate, count, log, presign)
backend/src/lib.js     Shared validation and responses
backend/test/          Handler tests with in-memory DynamoDB/S3 fakes
frontend/              Static site: no framework, no build step
  js/crypto.js         AES-256-GCM encryption (Web Crypto API)
  js/auth.js           Cognito sign-up / sign-in over HTTPS
  js/app.js            Sender dashboard
  js/download.js       Recipient page
tests/crypto.test.js   Encryption round-trip and tamper tests
experiment/            Latency experiment (Lambda memory size) and its results
deploy.ps1 / deploy.sh One-command deploy; teardown.ps1 removes everything
```

## Deploy

Needs the **AWS CLI v2** (signed in to your account) and **Node.js 20+**. No SAM CLI required.

Normal AWS account (Windows PowerShell):

```powershell
.\deploy.ps1
```

AWS Academy Learner Lab (cannot create IAM roles, so the functions use `LabRole`). Paste the
lab's credentials into `~/.aws/credentials` first, then:

```powershell
.\deploy.ps1 -UseLabRole
```

On macOS, Linux, CloudShell or Cloud9 use `./deploy.sh` or `./deploy.sh --lab-role`.

The first deploy takes about 5 minutes (CloudFront). The script prints the site URL. Re-run it after any change.
To delete everything, including all stored files and logs, run `.\teardown.ps1`.

New accounts get a verification code by email from Cognito's built-in sender, which is limited
to about 50 emails a day: fine for a demo, switch to Amazon SES for real customers.

## Run the front end locally

After one deploy, `frontend/js/config.js` exists and points at your stack. The stack allows
`http://localhost:8080` through CORS:

```powershell
npm run dev
```

## Tests

```powershell
npm --prefix backend install
npm test
```

22 tests cover input validation, ownership checks, upload confirmation, expiry, download limits,
revocation, audit logging (including "no log, no download"), and the browser encryption module.

## Experiment

Hypothesis: raising the Share Lambda's memory from 256 MB to 1,024 MB cuts the p95 latency of
`POST /share/{id}/download` by at least 20% at 10 requests per second.

With the stack deployed and the AWS CLI signed in:

```powershell
node experiment/run-experiment.mjs   # about 7 minutes; changes the Share Lambda's memory, then restores 256 MB
node experiment/analyze.mjs          # per-run and pooled p50/p95/p99, paired runs, Lambda duration, cost, verdict
```

`node experiment/run-experiment.mjs --reports-only` re-reads the Lambda REPORT lines for the saved
runs. Lines are matched to runs by their bursts, not by the laptop's clock, which can differ from AWS's.

The run script creates a test share, runs A1 B1 A2 B2 A3 B3 (A = 256 MB, B = 1,024 MB; 30 warm-up
plus 300 measured requests each, open loop at 10 requests/s), reads the Lambda REPORT lines from
CloudWatch Logs, and writes `experiment/results/requests.csv`, `lambda-reports.csv` and `runs.json`.
The analysis writes `per-run.csv`, `quantiles.csv` and `summary.json`.

## Demo script

1. Sign up with a real email, enter the code, and you land on the dashboard.
2. Send a PDF with **1 download** and **1 day**. Copy the link and point out the warning that ShareVault cannot show the key again.
3. In the S3 console, download the object under `files/` and open it: unreadable ciphertext.
4. Open the link on a phone (different network = different IP) and download it. It opens normally.
5. Open the link again: "This link has been used up."
6. Back on the dashboard, **Activity** shows the successful download and the refused attempt, with IPs and devices. **Export CSV** gives an audit record.
7. Send another file and **Revoke** it. The link dies immediately and the S3 object is gone.

## Rough cost

At demo scale this is about $1/month, mostly the KMS key. Lambda, API Gateway, DynamoDB
on-demand, S3, CloudFront and Cognito stay inside free tiers or cost cents.

## Next steps toward a product

- Optional passphrase, sent separately (phone or text), so a leaked link alone is not enough
- MFA for senders (Cognito TOTP), and SRP sign-in instead of password auth
- Chunked streaming encryption for files larger than 100 MB
- Organization accounts: shared dashboard for a whole office, admin audit export
- Email the link from ShareVault via SES, with recipient verification codes
- Custom domain (Route 53 + ACM) and a scheduled job that purges expired records
- Stripe billing for the monthly plan
