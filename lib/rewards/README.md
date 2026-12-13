# Ensō Rewards: loyalty program with Apple Wallet and Google Wallet

A points-based loyalty program built into the existing Express/MongoDB/Vercel site.
Guests join on their phone, keep the card in Apple Wallet or Google Wallet (or on a web card),
and staff add points or redeem rewards from an iPad or phone at the restaurant. Every balance
change updates the card on the guest's phone within seconds, with a lock-screen notification.

## What's where

| Path | What it is |
|---|---|
| `/join` (= `/rewards/`) | Public sign-up page. Point table-tent QR codes here. |
| `/rewards/card.html` | The guest's web card: balance, QR code, wallet buttons, history. |
| `/admin/rewards` | Staff and manager console: scan, earn, redeem, adjust, settings, staff PINs. |
| `lib/rewards/routes.js` | All rewards API routes (mounted in `server.js`). |
| `lib/rewards/models.js` | MongoDB collections: members, transactions, device registrations, settings, staff. |
| `lib/rewards/apple-pass.js` | Builds and signs the Apple Wallet `.pkpass`. |
| `lib/rewards/apple-push.js` | Apple push (APNs) that tells iPhones a pass changed. |
| `lib/rewards/google-wallet.js` | Google Wallet "save" link and live updates. |
| `lib/rewards/pass-model/` | Pass artwork (icon, logo, strip image). |
| `assets/rewards/wallet-hero.jpg` | Google Wallet card hero image (must be publicly reachable). |

## How it works

**Earning:** the guest shows their card (Wallet or web). Staff tap **Scan card** in the
console, or search by name, phone or card number. They enter the check's **pre-tax, pre-tip
subtotal** and, optionally, the check number.

```
points = floor(subtotal × pointsPerDollar)
```
- `subtotal`: the check's food and beverage subtotal in dollars, before tax and tip
- `pointsPerDollar`: the program setting (default 1)
- `floor`: rounds down to a whole number of points

**Redeeming:** staff tap a reward the guest can afford. The deduction is atomic: it only
succeeds if the balance still covers it, so a double-tap can't overdraw.

**Live wallet updates:** after every earn, redeem, adjustment or void:
- *Apple*: the server sends an empty push to each registered iPhone. The phone then calls
  `/api/wallet/v1/...` and downloads the fresh pass. iOS shows "You now have N points."
- *Google*: the server updates the loyalty object through the Wallet API and attaches a
  notification message.

### Guardrails
- **Roles:** staff (name + PIN) can scan, earn and redeem. Only managers (the existing
  `/admin` login) can adjust balances, void transactions, edit or delete members, change the
  program, or manage staff. Every transaction records who did it.
- **PIN lockout:** 5 wrong PINs locks that staff account for 15 minutes.
- **Duplicate checks:** a check number can only earn once. Voiding the transaction frees it.
- **Caps:** a maximum subtotal per check (default $1,500) and earns per card per 24 hours
  (default 3). Both are editable under *Program*.
- **Sign-up privacy:** a phone number can't be used to pull up someone else's card. If a
  guest has lost their card link, staff use **Send card to guest's phone**, which shows a QR
  code the guest scans to reopen it.
- **Data requests:** managers can delete a member (points, history and device registrations).
  The CSV export flags marketing opt-in.

## Before launch: accounts the restaurant needs

Open each account **in the restaurant's name** (its LLC or corporation), then invite the
developer as a team member. That way the restaurant owns its certificates, customer data
and billing, and nothing breaks if a developer leaves.

| Service | Needed for | Cost | Who should own it |
|---|---|---|---|
| **Apple Developer Program** (Organization) | Signing Apple Wallet passes and sending pass updates | **$99/year** | Restaurant. Enrollment needs a free D-U-N-S number and can take 1–2 weeks. |
| **Google Pay & Wallet Console** + a Google Cloud project | Google Wallet cards | **Free** | Restaurant |
| **MongoDB Atlas** (already used) | Member data | **Free** tier (512 MB) covers tens of thousands of members. Paid tiers start around **$8–$30/month**, for backups and more headroom. | Restaurant |
| **Vercel** (already used) | Hosting | Hobby is free but **non-commercial only** under Vercel's terms; a restaurant should be on **Pro, about $20/month per seat** | Restaurant |

**Minimum new spend: $99/year** (Apple). Everything else is either free or already part of
running the site. Optional: printing table tents or cards with the sign-up QR code.

No SMS or email service is required. Wallet notifications replace texts, which avoids SMS
costs and 10DLC registration.

## Setup

### 1. Apple Wallet

1. In the Apple Developer account, under **Certificates, Identifiers & Profiles → Identifiers**,
   create a **Pass Type ID**, e.g. `pass.com.ensonosato.rewards`.
2. Create a certificate for that Pass Type ID. Generate a CSR on a Mac (Keychain Access),
   upload it and download `pass.cer`.
3. Convert it and the private key to PEM:
   ```bash
   # export the certificate + key from Keychain as pass.p12, then:
   openssl pkcs12 -in pass.p12 -clcerts -nokeys -out signer.pem -legacy
   openssl pkcs12 -in pass.p12 -nocerts -out signer.key -legacy   # set a passphrase
   ```
4. Download Apple's **WWDR intermediate certificate (G4)** from
   https://www.apple.com/certificateauthority/ and convert it:
   `openssl x509 -inform der -in AppleWWDRCAG4.cer -out wwdr.pem`
5. Base64-encode each file into one line (`base64 -i signer.pem | tr -d '\n'`) and set
   them in Vercel (see the variables below).

The same certificate signs passes *and* authenticates pushes. It expires after a year: put
a calendar reminder to renew it, or pass updates stop.

### 2. Google Wallet

1. Sign up at https://pay.google.com/business/console and open **Google Wallet API**. Note
   the **Issuer ID**.
2. In Google Cloud, enable the **Google Wallet API**. Create a **service account** and a JSON key.
3. In the Wallet console, **Users → Invite** the service account's email as *Developer*.
4. Base64-encode the JSON key and set it as `GOOGLE_WALLET_SERVICE_ACCOUNT_BASE64`.
5. Cards work immediately for accounts on the console's test list. Click **Request publishing
   access** before launch (Google reviews it, usually within a few days).

### 3. Environment variables (Vercel → Settings → Environment Variables)

| Variable | Example | Notes |
|---|---|---|
| `PUBLIC_BASE_URL` | `https://www.ensonosato.com` | Must be HTTPS in production; Apple requires it |
| `APPLE_PASS_TYPE_ID` | `pass.com.ensonosato.rewards` | |
| `APPLE_TEAM_ID` | `AB12CD34EF` | Membership page of the developer account |
| `APPLE_PASS_CERT_PEM_BASE64` | *(base64)* | `signer.pem` |
| `APPLE_PASS_KEY_PEM_BASE64` | *(base64)* | `signer.key` |
| `APPLE_PASS_KEY_PASSPHRASE` | | If the key has one |
| `APPLE_WWDR_PEM_BASE64` | *(base64)* | `wwdr.pem` |
| `GOOGLE_WALLET_ISSUER_ID` | `3388000000012345678` | |
| `GOOGLE_WALLET_SERVICE_ACCOUNT_BASE64` | *(base64)* | Service account JSON key |
| `REWARDS_LATITUDE` / `REWARDS_LONGITUDE` | `40.8716` / `-73.4265` | Optional. Shows the card on the lock screen near the restaurant. **Verify the coordinates** for 273 Main St before launch. |

Each wallet switches itself on only when all of its variables are set. Until then guests
still get the web card, and the console's *Overview* tab shows each wallet's status.

### 4. First run

1. Sign in at `/admin/rewards` with the manager login, and change the default admin password.
2. **Program** tab: review the points rate, rewards and terms. The defaults are placeholders
   for the owner to approve.
3. **Staff** tab: add each server with a PIN.
4. **Overview** tab: download the sign-up QR code for table tents.
5. Enroll yourself, add the card to Apple Wallet and Google Wallet, earn and redeem a
   test reward, and confirm the card updates on the phone.

### Brand assets to swap before launch
Apple and Google require their **official badge artwork** for the add-to-wallet buttons:
the "Add to Apple Wallet" badge and the "Add to Google Wallet" button. The pages ship with
neutral placeholder buttons (`rewards/wallet-buttons.js`). Download the official badges
from Apple's and Google's brand guidelines and swap them in.

## Known limits and next steps
- Points come from staff entry, not from Toast automatically. Toast auto-crediting
  needs Toast API partner access and is a phase 2 item.
- The "points expire after 12 months" line is in the terms but not yet enforced in code. A
  daily Vercel Cron job can do it, and can also send birthday rewards (birthdays are
  already collected as MM-DD).
- Rate limiting on sign-up and PIN login is per serverless instance. The PIN lockout
  stored in the database is the real protection.
