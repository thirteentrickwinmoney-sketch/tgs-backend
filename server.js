'use strict';

/**
 * TGS Payment Backend — server.js
 * Production-ready: Stripe Checkout + Google Play verification + Firebase
 *
 * Endpoints:
 *   GET  /health               — liveness check (Railway / Render probe)
 *   GET  /checkout             — create Stripe Checkout Session → 302 to Stripe
 *   GET  /payment/success      — Stripe success redirect (caught by WebView first)
 *   GET  /payment/cancel       — Stripe cancel redirect  (caught by WebView first)
 *   POST /verify-purchase      — validate Google Play OR Stripe purchase token
 *   POST /webhook/stripe       — Stripe event webhook (backup grant)
 */

require('dotenv').config();

const express = require('express');
const cors    = require('cors');
const Stripe  = require('stripe');
const { google } = require('googleapis');
const admin   = require('firebase-admin');

// ─────────────────────────────────────────────────────────────────────────────
// 1.  VALIDATE REQUIRED ENV VARS
// ─────────────────────────────────────────────────────────────────────────────

const REQUIRED = ['STRIPE_SECRET_KEY'];
for (const v of REQUIRED) {
  if (!process.env[v]) {
    console.error(`[TGS] FATAL: Missing required env var: ${v}`);
    process.exit(1);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 2.  INITIALISE STRIPE
// ─────────────────────────────────────────────────────────────────────────────

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, {
  apiVersion: '2024-04-10',
});

// ─────────────────────────────────────────────────────────────────────────────
// 3.  INITIALISE FIREBASE ADMIN (optional — graceful fallback)
// ─────────────────────────────────────────────────────────────────────────────

let firestore = null;
try {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!raw || raw.includes('"project_id":"..."')) throw new Error('placeholder value');

  const creds = JSON.parse(raw);
  // Railway stores \n literally — unescape them
  if (creds.private_key) {
    creds.private_key = creds.private_key.replace(/\\n/g, '\n');
  }
  admin.initializeApp({ credential: admin.credential.cert(creds) });
  firestore = admin.firestore();
  console.log('[TGS] Firebase Admin initialised OK');
} catch (e) {
  console.warn('[TGS] Firebase Admin NOT configured:', e.message);
  console.warn('[TGS] Purchases will not update Firestore — set FIREBASE_SERVICE_ACCOUNT_JSON');
}

// ─────────────────────────────────────────────────────────────────────────────
// 4.  INITIALISE GOOGLE PLAY DEVELOPER API (optional — graceful fallback)
// ─────────────────────────────────────────────────────────────────────────────

let androidPublisher = null;
try {
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (!raw || raw.includes('"project_id":"..."')) throw new Error('placeholder value');

  const creds = JSON.parse(raw);
  if (creds.private_key) {
    creds.private_key = creds.private_key.replace(/\\n/g, '\n');
  }
  const auth = new google.auth.GoogleAuth({
    credentials: creds,
    scopes: ['https://www.googleapis.com/auth/androidpublisher'],
  });
  androidPublisher = google.androidpublisher({ version: 'v3', auth });
  console.log('[TGS] Google Play Developer API initialised OK');
} catch (e) {
  console.warn('[TGS] Google Play API NOT configured:', e.message);
}

// ─────────────────────────────────────────────────────────────────────────────
// 5.  CONSTANTS
// ─────────────────────────────────────────────────────────────────────────────

const PACKAGE_NAME = process.env.ANDROID_PACKAGE_NAME || 'com.lihov.plh';

// Your backend's own public URL — used to build success/cancel redirect URLs
// Set BACKEND_URL in Railway/Render env vars, e.g. https://tgs-backend.up.railway.app
const BACKEND_URL = (process.env.BACKEND_URL || '').replace(/\/$/, '');

// Maps Play product IDs → Stripe Price IDs
const PRICE_MAP = {
  tgs_pro_monthly:   process.env.STRIPE_PRICE_MONTHLY,
  tgs_pro_quarterly: process.env.STRIPE_PRICE_QUARTERLY,
  tgs_pro_annual:    process.env.STRIPE_PRICE_ANNUAL,
  tgs_pro_lifetime:  process.env.STRIPE_PRICE_LIFETIME,
};

// ─────────────────────────────────────────────────────────────────────────────
// 6.  EXPRESS SETUP
// ─────────────────────────────────────────────────────────────────────────────

const app = express();

// CORS — allow landing page + Android WebView (no Origin header)
const allowedOrigins = (process.env.ALLOWED_ORIGINS || '')
  .split(',').map(s => s.trim()).filter(Boolean);

app.use(cors({
  origin: (origin, cb) => {
    // Android WebView sends no Origin — always allow
    if (!origin) return cb(null, true);
    if (allowedOrigins.length === 0 || allowedOrigins.includes(origin)) return cb(null, true);
    cb(new Error(`CORS: origin ${origin} not allowed`));
  },
  methods: ['GET', 'POST', 'OPTIONS'],
}));

// Raw body for Stripe webhook signature verification — MUST be before express.json()
app.use('/webhook/stripe', express.raw({ type: 'application/json' }));

// JSON body parser for all other routes
app.use(express.json());

// Basic security headers (no extra package needed)
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  next();
});

// Simple request logger
app.use((req, res, next) => {
  console.log(`[TGS] ${new Date().toISOString()} ${req.method} ${req.path}`);
  next();
});

// ─────────────────────────────────────────────────────────────────────────────
// ROUTE: GET /health
// ─────────────────────────────────────────────────────────────────────────────

app.get('/health', (req, res) => {
  res.json({
    status:    'ok',
    ts:        Date.now(),
    firebase:  firestore       ? 'connected' : 'not configured',
    playApi:   androidPublisher ? 'connected' : 'not configured',
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// ROUTE: GET /checkout
//
// Creates a Stripe Checkout Session and redirects the WebView to Stripe.
// Called by WebPaymentManager.buildCheckoutUrl() inside WebCheckoutActivity.
//
// Query params: uid, plan, platform, success_url, cancel_url
// ─────────────────────────────────────────────────────────────────────────────

app.get('/checkout', async (req, res) => {
  const { uid, plan, platform, success_url, cancel_url } = req.query;

  // ── Validate ──────────────────────────────────────────────────────────────
  if (!uid || !plan) {
    return res.status(400).send('Missing required params: uid, plan');
  }

  const priceId = PRICE_MAP[plan];
  if (!priceId) {
    return res.status(400).send(
      `Unknown plan: "${plan}". Valid plans: ${Object.keys(PRICE_MAP).join(', ')}`
    );
  }

  // Build redirect URLs — prefer what the app sent, fallback to own domain
  const successUrl = success_url || (BACKEND_URL ? `${BACKEND_URL}/payment/success` : null);
  const cancelUrl  = cancel_url  || (BACKEND_URL ? `${BACKEND_URL}/payment/cancel`  : null);

  if (!successUrl || !cancelUrl) {
    return res.status(400).send(
      'Missing success_url / cancel_url. Either pass them as query params or set BACKEND_URL env var.'
    );
  }

  // Stripe requires HTTPS for success/cancel URLs
  if (!successUrl.startsWith('https://') || !cancelUrl.startsWith('https://')) {
    return res.status(400).send(
      'success_url and cancel_url must use HTTPS. Stripe rejects http:// and custom schemes.'
    );
  }

  try {
    const isLifetime = plan === 'tgs_pro_lifetime';

    // Append Stripe's session ID placeholder to success URL
    const successUrlWithSession =
      `${successUrl}?plan=${encodeURIComponent(plan)}&session_id={CHECKOUT_SESSION_ID}`;

    const sessionParams = {
      mode:       isLifetime ? 'payment' : 'subscription',
      line_items: [{ price: priceId, quantity: 1 }],
      success_url: successUrlWithSession,
      cancel_url:  cancelUrl,
      metadata: {
        uid,
        plan,
        platform: platform || 'android',
      },
    };

    // customer_creation only valid in 'payment' mode — subscriptions auto-create
    if (isLifetime) {
      sessionParams.customer_creation = 'always';
    }

    // Pre-fill email from Firestore if available
    if (firestore) {
      try {
        const userDoc = await firestore.collection('users').doc(uid).get();
        if (userDoc.exists) {
          const email = userDoc.data().email;
          if (email) sessionParams.customer_email = email;
        }
      } catch (_) {
        // Non-critical — Stripe form will ask for email
      }
    }

    const session = await stripe.checkout.sessions.create(sessionParams);
    console.log(`[TGS] Checkout session created: ${session.id} uid=${uid} plan=${plan}`);

    // 303 See Other — redirects to Stripe-hosted checkout page
    return res.redirect(303, session.url);

  } catch (err) {
    console.error('[TGS] /checkout error:', err.message);
    return res.status(500).send(`Checkout failed: ${err.message}`);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// ROUTE: GET /payment/success
// ROUTE: GET /payment/cancel
//
// These are the Stripe redirect targets. In the Android app, the WebView's
// shouldOverrideUrlLoading() intercepts them BEFORE they load, so these routes
// are never actually reached from the app. They exist as a safety fallback for
// edge cases (browser flow, test from desktop, etc).
// ─────────────────────────────────────────────────────────────────────────────

app.get('/payment/success', (req, res) => {
  const { plan, session_id } = req.query;
  console.log(`[TGS] /payment/success hit — plan=${plan} session_id=${session_id} (fallback page)`);
  res.send(`
    <!DOCTYPE html><html><head>
      <meta name="viewport" content="width=device-width,initial-scale=1">
      <title>Payment Successful</title>
      <style>
        body{font-family:sans-serif;background:#0D1B2E;color:#fff;display:flex;
             align-items:center;justify-content:center;height:100vh;margin:0;text-align:center}
        h1{color:#7C3AED}p{color:#8899AA}
      </style>
    </head><body>
      <div>
        <h1>&#x2705; Payment Successful!</h1>
        <p>Return to the app — your PRO access is being activated.</p>
      </div>
    </body></html>
  `);
});

app.get('/payment/cancel', (req, res) => {
  console.log('[TGS] /payment/cancel hit (fallback page)');
  res.send(`
    <!DOCTYPE html><html><head>
      <meta name="viewport" content="width=device-width,initial-scale=1">
      <title>Payment Cancelled</title>
      <style>
        body{font-family:sans-serif;background:#0D1B2E;color:#fff;display:flex;
             align-items:center;justify-content:center;height:100vh;margin:0;text-align:center}
        h1{color:#8899AA}p{color:#8899AA}
      </style>
    </head><body>
      <div>
        <h1>Payment Cancelled</h1>
        <p>No charge was made. Return to the app to try again.</p>
      </div>
    </body></html>
  `);
});

// ─────────────────────────────────────────────────────────────────────────────
// ROUTE: POST /verify-purchase
//
// Called by Android's PurchaseVerifier.kt after:
//   A) A Stripe Checkout session completes  (purchaseToken starts with "cs_")
//   B) A Google Play purchase completes     (regular purchaseToken)
//
// Body:  { uid, packageName, productId, purchaseToken }
// Reply: { valid: boolean, expiresAt?: number, reason?: string }
// ─────────────────────────────────────────────────────────────────────────────

app.post('/verify-purchase', async (req, res) => {
  const { uid, packageName, productId, purchaseToken } = req.body;

  if (!uid || !productId || !purchaseToken) {
    return res.status(400).json({ valid: false, reason: 'missing_fields' });
  }
  if (packageName && packageName !== PACKAGE_NAME) {
    return res.status(400).json({ valid: false, reason: 'wrong_package' });
  }

  try {
    const isLifetime = productId === 'tgs_pro_lifetime';

    // ── Path A: Stripe Checkout Session ──────────────────────────────────────
    if (purchaseToken.startsWith('cs_')) {
      console.log(`[TGS] Verifying Stripe session: ${purchaseToken}`);

      const session = await stripe.checkout.sessions.retrieve(purchaseToken);

      if (session.status !== 'complete' || session.payment_status !== 'paid') {
        return res.json({
          valid:  false,
          reason: `stripe_not_paid: status=${session.status} payment_status=${session.payment_status}`,
        });
      }

      // For subscriptions get expiry from the Stripe subscription object
      let expiresAt = 0;
      if (!isLifetime && session.subscription) {
        try {
          const sub = await stripe.subscriptions.retrieve(session.subscription);
          expiresAt = sub.current_period_end * 1000; // ms
        } catch (_) {
          expiresAt = Date.now() + 30 * 24 * 60 * 60 * 1000; // fallback 30 days
        }
      }

      await grantPro(uid, productId, `stripe_${session.id}`, expiresAt);
      return res.json({ valid: true, expiresAt });
    }

    // ── Path B: Google Play ───────────────────────────────────────────────────
    if (!androidPublisher) {
      // Play API not configured — grant optimistically (dev/test mode)
      console.warn('[TGS] Google Play API not configured — granting PRO in test mode');
      const expiresAt = isLifetime ? 0 : Date.now() + 30 * 24 * 60 * 60 * 1000;
      await grantPro(uid, productId, purchaseToken, expiresAt);
      return res.json({ valid: true, expiresAt });
    }

    if (isLifetime) {
      // One-time product
      const { data } = await androidPublisher.purchases.products.get({
        packageName: packageName || PACKAGE_NAME,
        productId,
        token: purchaseToken,
      });
      // purchaseState: 0=purchased, 1=cancelled, 2=pending
      if (data.purchaseState !== 0) {
        return res.json({ valid: false, reason: `purchase_state_${data.purchaseState}` });
      }
      await grantPro(uid, productId, purchaseToken, 0);
      return res.json({ valid: true, expiresAt: 0 });

    } else {
      // Subscription
      const { data } = await androidPublisher.purchases.subscriptions.get({
        packageName:    packageName || PACKAGE_NAME,
        subscriptionId: productId,
        token:          purchaseToken,
      });
      // paymentState: 0=pending, 1=received, 2=free trial, 3=pending-deferred
      if (data.paymentState !== 1 && data.paymentState !== 2) {
        return res.json({ valid: false, reason: `payment_state_${data.paymentState}` });
      }
      const expiresAt = parseInt(data.expiryTimeMillis, 10);
      if (Date.now() > expiresAt) {
        await revokePro(uid);
        return res.json({ valid: false, reason: 'subscription_expired', expiresAt });
      }
      await grantPro(uid, productId, purchaseToken, expiresAt);
      return res.json({ valid: true, expiresAt });
    }

  } catch (err) {
    console.error('[TGS] /verify-purchase error:', err.message);
    if (err.code === 404 || err.status === 404) {
      return res.json({ valid: false, reason: 'token_not_found' });
    }
    return res.status(500).json({ valid: false, reason: 'server_error' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// ROUTE: POST /webhook/stripe
//
// Stripe sends events here. The most important is checkout.session.completed —
// it fires even when the WebView fails to intercept the redirect, guaranteeing
// the user gets PRO status.
//
// Configure in Stripe Dashboard → Developers → Webhooks:
//   URL:    https://YOUR_BACKEND/webhook/stripe
//   Events: checkout.session.completed, customer.subscription.deleted
// ─────────────────────────────────────────────────────────────────────────────

app.post('/webhook/stripe', async (req, res) => {
  const sig           = req.headers['stripe-signature'];
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  let event;
  try {
    if (webhookSecret && !webhookSecret.includes('YOUR_WEBHOOK')) {
      // Verified — production path
      event = stripe.webhooks.constructEvent(req.body, sig, webhookSecret);
    } else {
      // Secret not configured — parse raw body (safe only for local testing)
      console.warn('[TGS] Webhook signature not verified — set STRIPE_WEBHOOK_SECRET in prod');
      event = JSON.parse(req.body.toString());
    }
  } catch (err) {
    console.error('[TGS] Webhook signature failed:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  console.log(`[TGS] Webhook received: ${event.type}`);

  try {
    // ── checkout.session.completed ───────────────────────────────────────────
    if (event.type === 'checkout.session.completed') {
      const session = event.data.object;
      const uid  = session.metadata?.uid;
      const plan = session.metadata?.plan;

      if (uid && plan) {
        const isLifetime = plan === 'tgs_pro_lifetime';
        let expiresAt = 0;

        if (!isLifetime && session.subscription) {
          try {
            const sub = await stripe.subscriptions.retrieve(session.subscription);
            expiresAt = sub.current_period_end * 1000;
          } catch (_) {
            expiresAt = Date.now() + 30 * 24 * 60 * 60 * 1000;
          }
        }

        await grantPro(uid, plan, `stripe_${session.id}`, expiresAt);
        console.log(`[TGS] Webhook: PRO granted uid=${uid} plan=${plan}`);
      }
    }

    // ── customer.subscription.deleted (cancelled / expired) ──────────────────
    if (event.type === 'customer.subscription.deleted') {
      const sub = event.data.object;
      const uid = sub.metadata?.uid;
      if (uid) {
        await revokePro(uid);
        console.log(`[TGS] Webhook: PRO revoked uid=${uid}`);
      }
    }

  } catch (err) {
    console.error('[TGS] Webhook handler error:', err.message);
    // Still return 200 so Stripe doesn't retry indefinitely
  }

  res.json({ received: true });
});

// ─────────────────────────────────────────────────────────────────────────────
// 404 catch-all
// ─────────────────────────────────────────────────────────────────────────────

app.use((req, res) => {
  res.status(404).json({ error: 'not_found', path: req.path });
});

// ─────────────────────────────────────────────────────────────────────────────
// FIRESTORE HELPERS
// ─────────────────────────────────────────────────────────────────────────────

async function grantPro(uid, planId, purchaseToken, expiresAt) {
  if (!firestore) {
    console.warn(`[TGS] Firestore not available — skipping grantPro for uid=${uid}`);
    return;
  }
  try {
    await firestore.collection('users').doc(uid).set({
      isPro:         true,
      planId,
      purchaseToken,
      proExpiresAt:  expiresAt,
      updatedAt:     Date.now(),
    }, { merge: true });
    console.log(`[TGS] Firestore: PRO granted uid=${uid} plan=${planId}`);
  } catch (e) {
    console.error('[TGS] Firestore grantPro failed:', e.message);
  }
}

async function revokePro(uid) {
  if (!firestore) return;
  try {
    await firestore.collection('users').doc(uid).set({
      isPro:        false,
      proExpiresAt: 0,
      updatedAt:    Date.now(),
    }, { merge: true });
    console.log(`[TGS] Firestore: PRO revoked uid=${uid}`);
  } catch (e) {
    console.error('[TGS] Firestore revokePro failed:', e.message);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// START
// ─────────────────────────────────────────────────────────────────────────────

const PORT = parseInt(process.env.PORT || '3000', 10);
app.listen(PORT, '0.0.0.0', () => {
  console.log(`[TGS] Server running on port ${PORT}`);
  console.log(`[TGS] Endpoints:`);
  console.log(`[TGS]   GET  /health`);
  console.log(`[TGS]   GET  /checkout`);
  console.log(`[TGS]   GET  /payment/success`);
  console.log(`[TGS]   GET  /payment/cancel`);
  console.log(`[TGS]   POST /verify-purchase`);
  console.log(`[TGS]   POST /webhook/stripe`);
});

module.exports = app;
