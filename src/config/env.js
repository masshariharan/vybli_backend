'use strict';

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });

/**
 * Configuration is read once, here, and validated at boot.
 *
 * A missing secret should stop the process on startup with a clear message,
 * not surface as an inscrutable JWT error on the first login attempt an hour
 * later. Nothing else in the codebase reads `process.env` directly.
 */

function required(name) {
  const value = process.env[name];
  if (!value || !value.trim()) {
    throw new Error(`Missing required environment variable ${name}. Set it in .env.`);
  }
  return value.trim();
}

/**
 * A variable's value without the quotes it may have been pasted with.
 *
 * `dotenv` strips the quotes around `KEY="value"` when it reads a file, so a
 * local `.env` works with them. A hosting dashboard does no such thing: paste
 * `"firebase-adminsdk@…"` or `"-----BEGIN PRIVATE KEY-----…"` into its
 * variables page, quotes and all, and the quotes are part of the value. For a
 * service account that is an email address and a key that are both subtly
 * wrong — the server boots, signs people in, and every notification it tries
 * to send is refused by Google.
 */
function unquote(value) {
  const text = (value || '').trim();
  const quote = text[0];
  return text.length >= 2 && (quote === '"' || quote === "'") && text.endsWith(quote)
    ? text.slice(1, -1).trim()
    : text;
}

function num(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  if (Number.isNaN(parsed)) {
    throw new Error(`Environment variable ${name} must be a number, got "${raw}".`);
  }
  return parsed;
}

function bool(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return raw === 'true' || raw === '1';
}

/**
 * Is this value obviously a placeholder rather than a real secret?
 *
 * The `configured` checks below all ask whether a value is *present*, which a
 * placeholder satisfies perfectly. `LIVEKIT_API_SECRET=PASTE_YOUR_LIVEKIT_
 * SECRET_HERE` passed every guard below on that basis alone: the server
 * booted, minted call tokens signed with the literal string "PASTE_YOUR...",
 * and LiveKit rejected every one of them. Calls would ring, bill, and carry
 * no audio — the exact failure those guards exist to prevent, walked
 * straight through.
 */
function looksLikePlaceholder(value) {
  if (!value) return false;
  return /paste[_-]?your|your[_-]?(key|secret|token)[_-]?here|change[_-]?me|xxxx|<[^>]+>|replace[_-]?(this|me)/i.test(
    value
  );
}

/**
 * `NODE_ENV=test` is the one environment distinction this file still makes —
 * for automated test runs specifically (skipping request logging and rate
 * limiting so a fast test suite doesn't trip its own limiter), not for
 * "development versus production". There is no such thing here any more:
 * one `.env`, always held to the same requirements, wherever it runs.
 */
const isTest = process.env.NODE_ENV === 'test';

const env = {
  isTest,
  port: num('PORT', 4000),

  databaseUrl: required('DATABASE_URL'),

  jwt: {
    secret: required('JWT_SECRET'),
    refreshSecret: required('JWT_REFRESH_SECRET'),
    expiresIn: process.env.JWT_EXPIRES_IN || '15m',
    refreshExpiresIn: process.env.JWT_REFRESH_EXPIRES_IN || '30d',
  },

  otp: {
    expirySeconds: num('OTP_EXPIRY', 300),
    length: num('OTP_LENGTH', 6),
    maxAttempts: num('OTP_MAX_ATTEMPTS', 5),
    // Wrong guesses allowed per number per day, across every code sent to it.
    maxDailyFailures: num('OTP_MAX_DAILY_FAILURES', 15),
    resendCooldownSeconds: num('OTP_RESEND_COOLDOWN', 30),
    // Returns the code in the API response instead of sending it, so the app
    // (and the e2e test suite) is testable without an SMS gateway. A plain
    // flag, not a "dev mode" — whatever this says is exactly what happens,
    // wherever this file runs. The shipped app signs in through Firebase by
    // default anyway (see `ApiConfig.useFirebaseAuth`), which never touches
    // this path at all; turn this off if you also serve the OTP/MSG91 build
    // to real strangers.
    devMode: bool('OTP_DEV_MODE', false),
  },

  corsOrigin: (process.env.CORS_ORIGIN || '*')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean),

  rateLimit: {
    windowMs: num('RATE_LIMIT_WINDOW_MS', 60_000),
    max: num('RATE_LIMIT_MAX', 120),
  },

  /**
   * End-to-end encrypted chat.
   *
   * `required` refuses a message that arrives without an encrypted envelope.
   * Only an app from before encryption sends one, so this is the switch that
   * retires those builds: off while they are still in people's hands (their
   * messages are stored readable, exactly as before), on once the update has
   * shipped — after which the server never receives a readable message again.
   * Current apps encrypt either way; this only decides what happens to old
   * ones.
   */
  e2ee: {
    required: bool('E2EE_REQUIRED', false),
  },

  chat: {
    /**
     * How long a chat message exists before it is deleted for everyone —
     * see `services/retention.service`. The app tells people "messages
     * disappear after 7 days", so changing this means changing that copy
     * (`kMessageRetentionDays` in the app) in the same release.
     */
    retentionDays: Math.max(1, num('MESSAGE_RETENTION_DAYS', 7)),
  },

  /**
   * The key for columns encrypted at rest (`utils/fieldCrypto`) — base64 of
   * 32 random bytes, `openssl rand -base64 32`. Optional: without it those
   * columns are stored readable, as they always were, and the boot log says
   * so. Losing it makes what it encrypted unreadable, so it is kept like the
   * JWT secrets, never beside a database backup.
   */
  dataEncryptionKey: (() => {
    const raw = process.env.DATA_ENCRYPTION_KEY;
    if (!raw) return null;
    const bytes = Buffer.from(raw, 'base64');
    if (bytes.length !== 32) {
      throw new Error('DATA_ENCRYPTION_KEY must be base64 of exactly 32 bytes.');
    }
    return bytes;
  })(),

  economy: {
    // The earner's share is no longer configured here: it is a database
    // setting, edited in the admin panel's Pricing & Levels and snapshotted on
    // each call — see `services/pricing.service.js`. `EARNER_SHARE` in an
    // existing .env is ignored.
    earningClearHours: num('EARNING_CLEAR_HOURS', 0),
    minWithdrawalInr: num('MIN_WITHDRAWAL_INR', 100),
    /// What one chat message costs a paying account, in rupees. It goes to
    /// Vybli in full — chat has no earner share. Women, earners and active
    /// VIPs send free.
    messagePriceInr: num('MESSAGE_PRICE_INR', 1),
  },

  /**
   * Locating a user by IP, when their phone cannot locate itself.
   *
   * The fallback for a handset with no GPS fix available — indoors, in a
   * village, with a broken receiver, or from someone who declined the
   * permission. An IP is accurate to roughly the level this product needs and
   * costs no permission at all.
   *
   * `none` by default, and deliberately: with `ipapi` every lookup sends a
   * user's IP address to a third party, and that should be a decision somebody
   * made rather than something that happened because a default was convenient.
   */
  geoip: {
    provider: (process.env.GEOIP_PROVIDER || 'none').trim().toLowerCase(),
    get configured() {
      return this.provider === 'ipapi';
    },
  },

  /**
   * Who takes the money for a wallet recharge.
   *
   * `none` means no payment service provider is wired in, and the wallet is
   * credited directly with no payment taken — the ledger row says so
   * (`"no payment taken"`). That is real money-shaped behaviour, not a
   * sandboxed dev affordance: whatever `PAYMENT_PROVIDER` says in the one
   * `.env` this runs with is exactly what happens, wherever it runs. Set a
   * real provider before this is reachable by anyone you don't trust to not
   * call `POST /wallet/purchase` for free money.
   *
   * The only provider wired in is `google_play` — a purchase token the client
   * got from the Play Billing SDK, verified server-to-server against the Play
   * Developer API before anything is credited; see the `verify against Play`
   * branch in `wallet.service.purchase`. Nothing else in the flow changes:
   * the price already comes from the database rather than the request.
   */
  payments: {
    provider: (process.env.PAYMENT_PROVIDER || 'none').trim().toLowerCase(),
    get configured() {
      return this.provider !== 'none' && this.provider !== '';
    },
    /// True when no provider is configured — and never in production. A
    /// production server without a provider refuses recharges outright
    /// (`paymentsUnavailable`) rather than crediting money nobody paid; the
    /// rest of the app keeps running.
    get creditsWithoutPayment() {
      return !this.configured && process.env.NODE_ENV !== 'production';
    },
    /**
     * Google Play Billing: collection for recharge/VIP purchases on Android.
     *
     * A purchase is verified server-to-server against the Play Developer API
     * using a service account — `packageName` says which app's purchases to
     * trust, the service account credentials authenticate the call. Nothing
     * here is handed to the client; unlike a payment gateway's public key,
     * Play Billing needs no client-side secret at all — the Play Store app
     * itself is what the client talks to.
     */
    googlePlay: {
      packageName: (process.env.PLAY_BILLING_PACKAGE_NAME || '').trim(),
      serviceAccountEmail: (process.env.PLAY_BILLING_SERVICE_ACCOUNT_EMAIL || '').trim(),
      // Kept untrimmed: the PEM's own newlines matter, same as Firebase's key below.
      // Either form works: real newlines (a .env file with the value in
      // double quotes) or the literal backslash-n pairs a hosting dashboard
      // such as Railway keeps when the one-line JSON value is pasted in.
      serviceAccountPrivateKey: (
        process.env.PLAY_BILLING_SERVICE_ACCOUNT_PRIVATE_KEY || ''
      ).replace(/\\n/g, '\n'),
      get configured() {
        return Boolean(
          this.packageName && this.serviceAccountEmail && this.serviceAccountPrivateKey
        );
      },
    },
  },

  /**
   * Who pays earners out.
   *
   * `razorpayx` sends each withdrawal to the earner's UPI ID through the
   * RazorpayX Payouts API and learns the result from its webhook. `manual`
   * (the default) holds every withdrawal as `requested` for an admin to pay
   * by hand and mark paid in the admin panel.
   */
  payouts: {
    provider: (process.env.PAYOUT_PROVIDER || 'manual').trim().toLowerCase(),
    razorpayx: {
      keyId: (process.env.RAZORPAYX_KEY_ID || '').trim(),
      keySecret: (process.env.RAZORPAYX_KEY_SECRET || '').trim(),
      /// The RazorpayX account number payouts are drawn from.
      accountNumber: (process.env.RAZORPAYX_ACCOUNT_NUMBER || '').trim(),
      /// Signs every webhook — what proves one really came from Razorpay.
      webhookSecret: (process.env.RAZORPAYX_WEBHOOK_SECRET || '').trim(),
      get configured() {
        return Boolean(
          this.keyId && this.keySecret && this.accountNumber && this.webhookSecret
        );
      },
    },
  },

  /**
   * Firebase, used only to verify phone numbers.
   *
   * **The project id alone is enough.** Verifying an ID token means checking a
   * signature against Google's *public* certificates and then checking the
   * claims — none of which needs a credential. A service account is only
   * required for privileged calls (minting custom tokens, disabling users,
   * reading a user record), and this server makes none of them.
   *
   * That is worth taking: it means no private key to store, leak or rotate.
   *
   * A service account may still be supplied. When it is, [verifyPhoneToken]
   * additionally checks whether the Firebase user has been revoked — the one
   * thing the public path cannot do.
   *
   * Not required to boot on its own: with an SMS provider configured the OTP
   * path works without it, and the test suite uses that path. What the guard
   * below refuses is having *neither*.
   */
  firebase: {
    // Unquoted — see [unquote]. A value copied out of a `.env` file and
    // pasted into a host's variables page brings its quotes with it.
    projectId: unquote(process.env.FIREBASE_PROJECT_ID),
    clientEmail: unquote(process.env.FIREBASE_CLIENT_EMAIL),
    // The PEM's own newlines matter, so only the wrapping is removed.
    privateKey: unquote(process.env.FIREBASE_PRIVATE_KEY),

    /// How old a Firebase sign-in may be before this server stops accepting
    /// it. Firebase ID tokens live an hour; a token replayed forty minutes
    /// after it was minted is not somebody signing in, and without a service
    /// account there is no revocation check to catch it. Ten minutes is
    /// generous for a slow network and someone typing a code.
    maxAuthAgeSeconds: num('FIREBASE_MAX_AUTH_AGE', 600),

    get configured() {
      return Boolean(this.projectId);
    },
    /// Whether the extra, credentialed checks are available.
    get hasServiceAccount() {
      return Boolean(this.projectId && this.clientEmail && this.privateKey);
    },
  },

  /**
   * Firebase SMS usage and cost, for the admin panel's SMS dashboard.
   *
   * The app asks Firebase to send the SMS straight from the phone, so this
   * server never sees a send happen — the only trustworthy counts are
   * Google's own. Usage comes from Cloud Monitoring (`identitytoolkit`
   * metrics) and actual charges from the Cloud Billing export in BigQuery.
   * The Cloud Billing API itself does not report costs; the export is the
   * only machine-readable source of them.
   *
   * Credentials default to the Firebase service account above. It needs
   * `roles/monitoring.viewer` on the Firebase project for usage, and —
   * for actual charges — `roles/bigquery.jobUser` on the export's project
   * plus `roles/bigquery.dataViewer` on its dataset.
   *
   * Pricing defaults are Identity Platform's published India rate
   * (https://cloud.google.com/identity-platform/pricing, checked 2026-10-08):
   * $0.07 per SMS, the first 10 SMS per project per day not billed. The
   * admin panel can override all three without a redeploy.
   */
  smsMonitoring: {
    enabled: bool('SMS_MONITORING_ENABLED', true),
    projectId: (process.env.SMS_MONITORING_PROJECT_ID || process.env.FIREBASE_PROJECT_ID || '').trim(),
    clientEmail: (process.env.GCP_MONITORING_CLIENT_EMAIL || process.env.FIREBASE_CLIENT_EMAIL || '').trim(),
    // Kept untrimmed: the PEM's own newlines matter, same as Firebase's key.
    privateKey: process.env.GCP_MONITORING_PRIVATE_KEY || process.env.FIREBASE_PRIVATE_KEY || '',

    /// `project.dataset.gcp_billing_export_v1_XXXXXX_XXXXXX_XXXXXX`. Empty
    /// means actual charges are reported as unavailable, not as zero.
    billingExportTable: (process.env.GCP_BILLING_EXPORT_TABLE || '').trim(),
    /// Where the BigQuery job runs (and is billed). Defaults to the table's project.
    billingQueryProject: (process.env.GCP_BILLING_QUERY_PROJECT || '').trim(),
    /// BigQuery dataset location, e.g. `US`, `EU`, `asia-south1`.
    billingLocation: (process.env.GCP_BILLING_LOCATION || '').trim(),

    /// Google's billing day — the day the ten free SMS reset on.
    timezone: (process.env.SMS_BILLING_TIMEZONE || 'America/Los_Angeles').trim(),
    rateUsd: num('SMS_RATE_USD', 0.07),
    freePerDay: num('SMS_FREE_PER_DAY', 10),
    usdToInr: num('SMS_USD_TO_INR', 90),
    /// Region the rate above applies to. SMS to other regions are counted but
    /// flagged as unpriced rather than guessed at.
    pricedRegion: (process.env.SMS_PRICED_REGION || 'IN').trim().toUpperCase(),

    syncIntervalMinutes: num('SMS_SYNC_INTERVAL_MINUTES', 15),
    /// Days re-read on each sync. Monitoring data settles within minutes;
    /// three days covers a missed sync or a server that was down overnight.
    usageLookbackDays: num('SMS_USAGE_LOOKBACK_DAYS', 3),
    /// Monitoring keeps these metrics six weeks; the first sync backfills that.
    usageBackfillDays: num('SMS_USAGE_BACKFILL_DAYS', 42),
    /// Billing rows are revised for days after the fact.
    billingLookbackDays: num('SMS_BILLING_LOOKBACK_DAYS', 35),

    get hasCredentials() {
      return Boolean(this.projectId && this.clientEmail && this.privateKey);
    },
    get usageConfigured() {
      return this.enabled && this.hasCredentials;
    },
    get billingConfigured() {
      return this.usageConfigured && Boolean(this.billingExportTable);
    },
  },

  /**
   * Who carries the OTP.
   *
   * [configured] rather than a feature flag: with no provider set, `deliver`
   * below prints the code to the terminal instead of sending it, if
   * `OTP_DEV_MODE` is on — otherwise the OTP path simply cannot send
   * anything. Either way, the boot guard below refuses to start with no way
   * for anyone to sign in at all (see [firebase] above for the other one),
   * because an API where nobody can sign in is not a running API.
   */
  sms: {
    provider: (process.env.SMS_PROVIDER || 'msg91').trim(),
    msg91: {
      authKey: (process.env.MSG91_AUTH_KEY || '').trim(),
      templateId: (process.env.MSG91_TEMPLATE_ID || '').trim(),
      senderId: (process.env.MSG91_SENDER_ID || '').trim(),
      /// The variable name in the DLT template — `var1`, `otp`, whatever the
      /// MSG91 dashboard shows. Getting this wrong sends an empty message.
      otpVariable: (process.env.MSG91_OTP_VAR || 'var1').trim(),
    },
    get configured() {
      if (this.provider === 'msg91') {
        return Boolean(this.msg91.authKey && this.msg91.templateId);
      }
      return false;
    },
  },

  /**
   * The single administrator.
   *
   * One static credential, held here and compared server-side. There is no
   * admin table, no registration and no second account — which is a deliberate
   * simplification, not an omission: a one-person admin panel with a users
   * table, a roles table and a permissions matrix is three tables of ceremony
   * around a single `if`.
   *
   * The password never reaches the frontend and is never written to Postgres.
   * It may be supplied already bcrypt-hashed via ADMIN_PASSWORD_HASH, which is
   * what a real deployment should do — a plaintext password in an environment
   * variable is readable by anything that can read the process environment.
   */
  admin: {
    username: (process.env.ADMIN_USERNAME || '').trim(),
    password: process.env.ADMIN_PASSWORD || '',
    passwordHash: (process.env.ADMIN_PASSWORD_HASH || '').trim(),
    jwtSecret: (process.env.ADMIN_JWT_SECRET || '').trim(),
    /// Accepts `8h`, `30m`, `7d` — anything jsonwebtoken understands.
    sessionExpiry: (process.env.ADMIN_SESSION_EXPIRY || '8h').trim(),
    /// Wrong passwords allowed before the source address is locked out.
    maxFailedLogins: num('ADMIN_MAX_FAILED_LOGINS', 5),
    lockoutMinutes: num('ADMIN_LOCKOUT_MINUTES', 15),
    get configured() {
      return Boolean(this.username && (this.password || this.passwordHash) && this.jwtSecret);
    },
  },

  /**
   * LiveKit carries the actual audio and video.
   *
   * Everything else about a call — who may ring whom, the billing clock, the
   * history row — is this server's. LiveKit's only job is the media path, and
   * it is given exactly one room per call with a token scoped to it.
   *
   * [configured] used by the admin panel to decide what it can show, but the
   * boot guard below refuses to start without real credentials at all — a
   * call that rings and bills in silence is worse than no call, and there is
   * no lesser mode this server runs in where that would be acceptable.
   */
  livekit: {
    url: (process.env.LIVEKIT_URL || '').trim(),
    apiKey: (process.env.LIVEKIT_API_KEY || '').trim(),
    apiSecret: (process.env.LIVEKIT_API_SECRET || '').trim(),
    /// How long a join token stays valid. Only needs to cover the walk from
    /// "the phone rang" to "the room is joined"; the session outlives it.
    tokenTtlSeconds: num('LIVEKIT_TOKEN_TTL', 900),
    /// Rooms are torn down explicitly when a call ends. This is the backstop
    /// for a room the server somehow never closed.
    emptyTimeoutSeconds: num('LIVEKIT_EMPTY_TIMEOUT', 120),
    get configured() {
      return Boolean(this.url && this.apiKey && this.apiSecret);
    },
  },

  /**
   * Which installed builds of the app may keep running.
   *
   * Google Play decides whether a newer build *exists* for a handset; this
   * only decides whether that update is optional or required. A build below
   * `androidMinSupportedBuild` (the Android `versionCode` — the number after
   * the `+` in pubspec's `version`) is blocked behind an "Update required"
   * screen until it updates. 0 means nothing is ever forced.
   */
  appUpdate: {
    androidMinSupportedBuild: num('ANDROID_MIN_SUPPORTED_BUILD', 0),
    /// Shown on the update prompt instead of the app's own wording, when set.
    message: (process.env.APP_UPDATE_MESSAGE || '').trim(),
  },
};

// Guard rails, checked at boot rather than left as a comment nobody reads.
//
// Unconditional — there is no "development" reading of this file that gets
// to skip them. `OTP_DEV_MODE` and an unconfigured `PAYMENT_PROVIDER` are the
// two deliberate exceptions (see their own doc comments above): real,
// permanent flags this file controls directly, not a relaxation tied to
// which environment this looks like it's running in.
if (env.jwt.secret === env.jwt.refreshSecret) {
  throw new Error(
    'JWT_SECRET and JWT_REFRESH_SECRET must differ, or a refresh token would pass as an access token.'
  );
}
if (env.jwt.secret.startsWith('change-me')) {
  throw new Error('JWT_SECRET is still the example value.');
}
if (env.corsOrigin.includes('*')) {
  // Not a boot-time throw, by request: this API's real clients (the Flutter
  // app, curl, Postman) never send a browser CORS preflight at all — CORS
  // is a browser-only restriction on which *origins* may read a response,
  // and every request here still needs a valid Bearer token regardless of
  // origin. Wildcarding it only widens which *websites* could read a
  // response on behalf of a signed-in browser tab (the admin panel, once
  // deployed) — worth knowing, not worth refusing to boot over.
  console.warn(
    '[boot] CORS_ORIGIN is "*". Fine for the mobile app, which never sends a ' +
      "CORS preflight — but any website can then read this API's responses " +
      "from a signed-in browser tab. Set it to the admin panel's real origin " +
      'once that has a domain.'
  );
}
if (env.firebase.configured && !env.firebase.hasServiceAccount) {
  // Worth saying out loud, because everything *else* Firebase does here works
  // without it. Sign-in verifies a token against Google's public certificates
  // and needs no credential at all, so a deployment with only
  // FIREBASE_PROJECT_ID set looks entirely healthy — people sign in, calls
  // connect, messages arrive — right up until a phone is asleep, at which
  // point notifications simply do not happen and nothing in the logs connects
  // the two.
  console.warn(
    '[boot] FIREBASE_CLIENT_EMAIL / FIREBASE_PRIVATE_KEY are not set. Push ' +
      'notifications are disabled: calls and messages will only reach phones ' +
      'that currently have the app open and connected.'
  );
}
if (!env.payments.configured) {
  // Not a boot-time throw — calls and chat must keep working — but a loud
  // warning: in production recharges are refused until a provider is set,
  // and anywhere else they credit with no payment taken.
  console.warn(
    process.env.NODE_ENV === 'production'
      ? '[boot] PAYMENT_PROVIDER is not set. Recharges are REFUSED until it is ' +
          '(set PAYMENT_PROVIDER=google_play and the PLAY_BILLING_* variables).'
      : '[boot] PAYMENT_PROVIDER is not set. Recharge credits the wallet with ' +
          'no payment taken (non-production only).'
  );
}
if (!['manual', 'razorpayx'].includes(env.payouts.provider)) {
  throw new Error(`PAYOUT_PROVIDER must be "manual" or "razorpayx", not "${env.payouts.provider}".`);
}
if (env.payouts.provider === 'razorpayx' && !env.payouts.razorpayx.configured) {
  throw new Error(
    'PAYOUT_PROVIDER=razorpayx but RAZORPAYX_KEY_ID, RAZORPAYX_KEY_SECRET, ' +
      'RAZORPAYX_ACCOUNT_NUMBER and RAZORPAYX_WEBHOOK_SECRET are not all set.'
  );
}
if (env.payments.provider === 'google_play' && !env.payments.googlePlay.configured) {
  throw new Error(
    'PAYMENT_PROVIDER=google_play but PLAY_BILLING_PACKAGE_NAME, ' +
      'PLAY_BILLING_SERVICE_ACCOUNT_EMAIL and PLAY_BILLING_SERVICE_ACCOUNT_PRIVATE_KEY ' +
      'are not all set — without them a purchase token cannot be verified against the ' +
      'Play Developer API.'
  );
}
for (const [name, value] of [
  ['JWT_SECRET', env.jwt.secret],
  ['JWT_REFRESH_SECRET', env.jwt.refreshSecret],
  ['LIVEKIT_API_KEY', env.livekit.apiKey],
  ['LIVEKIT_API_SECRET', env.livekit.apiSecret],
  ['ADMIN_PASSWORD', env.admin.password],
  ['ADMIN_JWT_SECRET', env.admin.jwtSecret],
  ...(env.payments.provider === 'google_play'
    ? [
        ['PLAY_BILLING_PACKAGE_NAME', env.payments.googlePlay.packageName],
        ['PLAY_BILLING_SERVICE_ACCOUNT_EMAIL', env.payments.googlePlay.serviceAccountEmail],
      ]
    : []),
]) {
  if (looksLikePlaceholder(value)) {
    throw new Error(
      `${name} is still a placeholder ("${value}"). It is present, which is why every ` +
        'other check passed, but it is not a credential — whatever it authenticates ' +
        'would reject it at the first real request.'
    );
  }
}

if (!env.livekit.configured) {
  throw new Error(
    'LIVEKIT_URL, LIVEKIT_API_KEY and LIVEKIT_API_SECRET are required — without them ' +
      'calls ring and bill but carry no audio.'
  );
}
if (env.livekit.url.startsWith('ws://')) {
  throw new Error('LIVEKIT_URL must be wss://, not ws://.');
}
if (!env.admin.configured) {
  throw new Error(
    'ADMIN_USERNAME, ADMIN_PASSWORD (or ADMIN_PASSWORD_HASH) and ADMIN_JWT_SECRET are ' +
      'required — the admin panel is unreachable without them.'
  );
}
if (env.admin.jwtSecret === env.jwt.secret) {
  throw new Error(
    'ADMIN_JWT_SECRET must differ from JWT_SECRET, or a user token would pass as an admin one.'
  );
}
if (!env.sms.configured && !env.firebase.configured) {
  throw new Error(
    'No way for anyone to sign in. Configure either Firebase ' +
      '(FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY) ' +
      'or an SMS provider (MSG91_AUTH_KEY, MSG91_TEMPLATE_ID).'
  );
}
if (!env.dataEncryptionKey && !isTest) {
  console.warn(
    '[boot] DATA_ENCRYPTION_KEY is not set — payout UPI IDs are stored unencrypted. ' +
      'Set it to `openssl rand -base64 32`.'
  );
}
if (env.admin.password && !env.admin.passwordHash) {
  console.warn(
    '[boot] ADMIN_PASSWORD is set in plaintext. Prefer ADMIN_PASSWORD_HASH ' +
      '(bcrypt) so the password is not readable from the process environment.'
  );
}

module.exports = env;
