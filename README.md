# TGS Payment Backend

Stripe Checkout + Google Play purchase verification for Trader God Signals Android app.

---

## Deploy to Railway in 5 minutes (free)

### Step 1 — Push to GitHub
```bash
git init
git add .
git commit -m "TGS backend"
git remote add origin https://github.com/YOUR_USERNAME/tgs-backend.git
git push -u origin main
```

### Step 2 — Deploy on Railway
1. Go to https://railway.app → sign in with GitHub
2. New Project → Deploy from GitHub repo → select `tgs-backend`
3. Railway auto-detects Node.js and deploys

### Step 3 — Set environment variables
In Railway dashboard → your project → **Variables** tab, add:

| Variable | Value |
|---|---|
| `STRIPE_SECRET_KEY` | `sk_live_...` (from Stripe Dashboard) |
| `STRIPE_WEBHOOK_SECRET` | `whsec_...` (add after Step 4) |
| `STRIPE_PRICE_MONTHLY` | `price_1TAS57...` |
| `STRIPE_PRICE_QUARTERLY` | `price_1TASBP...` |
| `STRIPE_PRICE_ANNUAL` | `price_1TASFd...` |
| `STRIPE_PRICE_LIFETIME` | `price_1TASJ7...` |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | paste your Firebase service account JSON (single line) |
| `ANDROID_PACKAGE_NAME` | `com.lihov.plh` |
| `NODE_ENV` | `production` |
| `BACKEND_URL` | your Railway URL (e.g. `https://tgs-backend-production.up.railway.app`) |

### Step 4 — Get your Railway URL
Railway Settings → Domains → copy your URL:
```
https://tgs-backend-production.up.railway.app
```

Test it:
```
https://tgs-backend-production.up.railway.app/health
```
Should return: `{"status":"ok","firebase":"connected",...}`

### Step 5 — Update your Android app
```kotlin
// WebPaymentManager.kt
const val BACKEND_URL = "https://tgs-backend-production.up.railway.app"
```

### Step 6 — Set up Stripe Webhook
1. Stripe Dashboard → Developers → Webhooks → Add endpoint
2. URL: `https://YOUR_RAILWAY_URL/webhook/stripe`
3. Events to listen to:
   - `checkout.session.completed`
   - `customer.subscription.deleted`
4. Copy the **Signing secret** → paste into Railway as `STRIPE_WEBHOOK_SECRET`

---

## Custom domain (optional)

If you own `tradergodapp.com`, point `api` subdomain to Railway:

1. In your DNS provider (Cloudflare / Namecheap):
   ```
   CNAME  api  →  tgs-backend-production.up.railway.app
   ```
2. Railway → Settings → Custom Domain → add `api.tradergodapp.com`
3. Update `BACKEND_URL=https://api.tradergodapp.com`
4. Update `WebPaymentManager.kt`: `BACKEND_BASE_URL = "https://api.tradergodapp.com"`

---

## API Reference

### GET /health
Returns server status.
```json
{"status":"ok","firebase":"connected","playApi":"not configured"}
```

### GET /checkout
Creates Stripe Checkout session and redirects to Stripe.
```
/checkout?uid=USER_UID&plan=tgs_pro_monthly&platform=android
         &success_url=https://YOUR_BACKEND/payment/success
         &cancel_url=https://YOUR_BACKEND/payment/cancel
```

### POST /verify-purchase
Verifies Google Play OR Stripe purchase.
```json
// Request
{ "uid": "abc", "productId": "tgs_pro_monthly", "purchaseToken": "cs_live_..." }

// Response
{ "valid": true, "expiresAt": 1750000000000 }
```

### POST /webhook/stripe
Stripe sends events here. Grants PRO even if WebView misses the redirect.
