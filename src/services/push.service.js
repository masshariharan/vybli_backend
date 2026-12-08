'use strict';

const crypto = require('crypto');

const admin = require('firebase-admin');

const prisma = require('../config/prisma');
const env = require('../config/env');
const firebase = require('./firebase.service');

/**
 * Notifications that arrive when the app is not on screen — **messages
 * only.**
 *
 * The socket delivers everything while Vybli is open and connected. This is
 * the other half for chat: the phone in a pocket, the app swiped away, the
 * screen off. A chat message is sent with an FCM `notification` block, which
 * Android itself draws when the app is backgrounded — the most reliable
 * delivery there is: no Dart has to run, nothing has to survive a doze, and
 * an OEM that kills background isolates cannot swallow it. The matching
 * `data` block rides along for when the app *is* running, and for the tap.
 *
 * **Calls are never pushed.** A call rings only an app that is open and
 * connected, over the socket, and is refused up front when the other person
 * is not (see `relationship.assertCanCall`). There used to be a data-only
 * "ring" push that drew a full-screen incoming-call notification; it opened
 * the app onto a call seconds late, often one already over, and it is gone.
 *
 * Every failure here is swallowed. A push is the last step of an action that
 * has already succeeded — the message is stored and delivered, the call is
 * ringing over the socket — and a notification that could not be sent should
 * not turn any of that into an error somebody sees.
 */


/** Android channel id. The client creates it at startup, under this name. */
const CHANNEL = {
  messages: 'vybli_messages',
};

let warned = false;

/**
 * The messaging client, or null when this deployment cannot send.
 *
 * Sending requires a **service account**. Verifying a sign-in does not — that
 * checks a signature against Google's public certificates — which is why this
 * server has always run happily on `FIREBASE_PROJECT_ID` alone, and why push
 * is the one feature that needs more than the project id. The warning fires
 * once rather than per notification: a line per undelivered message would
 * bury the one line that explains why.
 */
function messaging() {
  if (!env.firebase.hasServiceAccount) {
    if (!warned) {
      warned = true;
      console.warn(
        '[push] disabled: set FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY to ' +
          'notify phones that are not currently connected'
      );
    }
    return null;
  }
  const app = firebase.app();
  return app ? admin.messaging(app) : null;
}

/** Whether this deployment can push at all — read by the startup banner. */
function enabled() {
  return env.firebase.hasServiceAccount;
}

let keyChecked = false;
let keyError = null;

/**
 * What is wrong with the service account's private key, or null when it reads
 * as a key.
 *
 * Present is not the same as usable. A key pasted with a line missing, with
 * its newlines flattened into spaces, or as the whole JSON file rather than
 * the one field, is "set" — so everything reports push as enabled — and then
 * every send fails inside Google's library with an error about PEM routines
 * that names no variable. Checked once, by actually parsing it.
 */
function keyProblem() {
  if (!keyChecked) {
    keyChecked = true;
    if (enabled()) {
      try {
        crypto.createPrivateKey(env.firebase.privateKey.replace(/\\n/g, '\n'));
      } catch (err) {
        keyError = err.message;
        console.error(
          '[push] FIREBASE_PRIVATE_KEY is set but is not a usable private key ' +
            `(${err.message}). Paste the "private_key" value from the service ` +
            'account JSON exactly — from -----BEGIN PRIVATE KEY----- to ' +
            '-----END PRIVATE KEY----- — with its \\n sequences or real line breaks.'
        );
      }
    }
  }
  return keyError;
}

/** `enabled`, `disabled` or `misconfigured` — for the health check. */
function state() {
  if (!enabled()) return 'disabled';
  return keyProblem() ? 'misconfigured' : 'enabled';
}

/**
 * Remembers where to reach a phone.
 *
 * Upsert on the **token**, not on the pair: FCM hands the same install the
 * same token across a sign-out and a sign-in, so registering one that already
 * belongs to another account moves it rather than creating a second row. The
 * phone belongs to whoever is signed in on it now, and leaving the old row in
 * place would send that account's messages to somebody else's screen.
 */
async function register(userId, { token, platform = 'android', deviceName = null }) {
  if (!token) return null;
  return prisma.deviceToken.upsert({
    where: { token },
    update: { userId, platform, deviceName, lastSeenAt: new Date() },
    create: { userId, token, platform, deviceName },
  });
}

/**
 * Forgets one phone — on sign-out, from the device doing the signing out.
 *
 * Scoped to the account, so a stale client cannot silence somebody else's
 * phone by guessing a token.
 */
async function unregister(userId, token) {
  if (!token) return 0;
  const { count } = await prisma.deviceToken.deleteMany({ where: { userId, token } });
  return count;
}

/** Every token for an account, most recently seen first. */
function tokensFor(userId) {
  return prisma.deviceToken.findMany({
    where: { userId },
    select: { token: true },
    orderBy: { lastSeenAt: 'desc' },
    // A sane ceiling. Anyone with more live installs than this has a problem
    // no notification is going to solve.
    take: 20,
  });
}

/** FCM's verdict on one token, as the short code it reports. */
function codeOf(response) {
  return response.error?.code ?? 'unknown';
}

/**
 * Whether a failed send means the *token* is dead, rather than the message.
 *
 * `registration-token-not-registered` means the app was uninstalled, its data
 * cleared, or the token rotated long enough ago that the old one is gone;
 * `invalid-registration-token` that it was never a token at all.
 *
 * `invalid-argument` is not on its own evidence of either. FCM uses the same
 * code for a message it will not accept — a bad field, a reserved data key —
 * and that fails for *every* token alike. Treating it as a dead token deleted
 * every device the account had, on the strength of a mistake in the message:
 * one bad payload and nobody was reachable again until each phone next
 * launched the app and registered afresh. It counts only when FCM's own words
 * say the token is the argument it objects to.
 */
function isDeadToken(response) {
  const code = codeOf(response);
  if (
    code === 'messaging/registration-token-not-registered' ||
    code === 'messaging/invalid-registration-token'
  ) {
    return true;
  }
  return (
    code === 'messaging/invalid-argument' &&
    /registration token|not a valid FCM/i.test(response.error?.message ?? '')
  );
}

/**
 * Drops the tokens FCM says are dead.
 *
 * There is no recovery and no retry worth making for one, so the row goes —
 * otherwise every future notification pays for a send that cannot arrive.
 */
async function prune(tokens, responses) {
  const dead = [];
  responses.forEach((response, i) => {
    if (!response.success && isDeadToken(response)) dead.push(tokens[i]);
  });
  if (!dead.length) return;
  await prisma.deviceToken
    .deleteMany({ where: { token: { in: dead } } })
    .catch((err) => console.error('[push] could not prune dead tokens', err));
}

/**
 * The one send, with a full account of what became of it.
 *
 * `{ enabled, devices, delivered, errors }` — whether this deployment can push
 * at all, how many phones the account has registered, how many of them FCM
 * accepted the message for, and FCM's error code for each that it did not.
 *
 * Every way this comes to nothing is logged, once per send. It used to be
 * silent in all of them: no service account, no registered phone and a token
 * FCM refused all returned 0 and said nothing, so "notifications stopped" left
 * no line anywhere to say which of the three it was.
 */
async function attempt(userId, message) {
  // A key that cannot be parsed fails every send the same way; say so once,
  // plainly, instead of handing it to the SDK each time.
  const problem = keyProblem();
  if (problem) {
    return {
      enabled: true,
      devices: 0,
      delivered: 0,
      errors: [`FIREBASE_PRIVATE_KEY is not a usable key: ${problem}`],
    };
  }
  const fcm = messaging();
  if (!fcm) return { enabled: false, devices: 0, delivered: 0, errors: [] };

  const rows = await tokensFor(userId);
  if (!rows.length) {
    console.warn(
      `[push] nothing sent to ${userId}: no phone is registered for this account ` +
        '(the app registers one at launch, once notifications are allowed)'
    );
    return { enabled: true, devices: 0, delivered: 0, errors: [] };
  }
  const tokens = rows.map((r) => r.token);

  try {
    const result = await fcm.sendEachForMulticast({ ...message, tokens });
    const errors = result.responses.filter((r) => !r.success).map(codeOf);
    if (errors.includes('messaging/mismatched-credential')) warnNotPermitted();
    if (errors.length) {
      console.warn(
        `[push] ${result.successCount}/${tokens.length} delivered to ${userId}; ` +
          `refused: ${errors.join(', ')}`
      );
      await prune(tokens, result.responses);
    }
    return {
      enabled: true,
      devices: tokens.length,
      delivered: result.successCount,
      errors,
    };
  } catch (err) {
    // The whole call failed — credentials, the network, FCM itself — rather
    // than any one token.
    console.error(`[push] send failed for ${userId}`, err);
    return {
      enabled: true,
      devices: tokens.length,
      delivered: 0,
      errors: [err?.code ?? err?.message ?? 'send failed'],
    };
  }
}

let permissionWarned = false;

/**
 * Google refused the send because of *who is asking*, not what was sent.
 *
 * `mismatched-credential` on every token means the service account is not
 * allowed to send for this Firebase project: it has lost its role (it needs
 * `cloudmessaging.messages.create` — "Firebase Admin SDK Administrator
 * Service Agent", or "Firebase Cloud Messaging Admin"), or the key belongs to
 * a different project than FIREBASE_PROJECT_ID. No phone is at fault and no
 * token is dead, so nothing is pruned — and it is said once, in words that
 * name the fix, because the code alone reads like a client problem.
 */
function warnNotPermitted() {
  if (permissionWarned) return;
  permissionWarned = true;
  console.error(
    `[push] Google refused to send: the service account ${env.firebase.clientEmail} ` +
      `is not allowed to send notifications for project ${env.firebase.projectId}. ` +
      'In Google Cloud Console > IAM, give it the role "Firebase Admin SDK ' +
      'Administrator Service Agent" (or "Firebase Cloud Messaging Admin"). ' +
      'Until then no notification reaches any phone.'
  );
}

/** The one send. Returns how many devices took it. */
async function deliver(userId, message) {
  return (await attempt(userId, message)).delivered;
}

/**
 * A chat message, or anything else that belongs in the tray.
 *
 * `collapseKey` and the Android `tag` are the same string — the conversation
 * id — so twenty messages from one person replace each other rather than
 * stacking twenty rows deep. What is on screen is always the latest one.
 */
function sendNotification(userId, notification) {
  return deliver(userId, notificationMessage(notification));
}

/** The FCM message a tray notification is — see [sendNotification]. */
function notificationMessage({ title, body, data = {}, collapseKey = null }) {
  return {
    notification: { title, body },
    data: stringify({ ...data, click_action: 'FLUTTER_NOTIFICATION_CLICK' }),
    android: {
      priority: 'high',
      collapseKey: collapseKey ?? undefined,
      notification: {
        channelId: CHANNEL.messages,
        tag: collapseKey ?? undefined,
        // The app's own monochrome mark, not the launcher icon: Android tints
        // the small icon, and a full-colour launcher icon comes out a white
        // blob.
        icon: 'ic_notification',
        color: '#7B2FF0',
        defaultSound: true,
      },
    },
    apns: {
      headers: { 'apns-priority': '10' },
      // `content-available` is what lets iOS run the app's background handler
      // for a visible notification — without it only the banner happens, and
      // the delivery ack (the sender's second tick) waits for the app to open.
      payload: { aps: { sound: 'default', 'content-available': 1 } },
    },
  };
}

/**
 * Sends the account's own phones a test notification, and says what happened.
 *
 * The same message a chat notification is, through the same send — so an
 * answer of "delivered" means real ones will be too, and anything else names
 * the step that failed: this deployment has no service account, the account
 * has no registered phone, or FCM refused the token (with its reason).
 */
function sendTest(userId) {
  return attempt(
    userId,
    notificationMessage({
      title: 'Vybli',
      body: 'Notifications are working on this phone.',
      data: { kind: 'push_test' },
      collapseKey: 'push_test',
    })
  );
}

/** FCM data values must be strings, or the whole message is rejected. */
function stringify(data) {
  return Object.fromEntries(
    Object.entries(data)
      .filter(([, value]) => value !== null && value !== undefined)
      .map(([key, value]) => [key, String(value)])
  );
}

/**
 * A data-only push that shows nothing — a message in a thread the recipient
 * muted. It exists so the phone can acknowledge delivery (the second tick)
 * without the app open; a muted chat still delivers, it just does not shout.
 */
function sendSilent(userId, data) {
  return deliver(userId, {
    data: stringify(data),
    android: { priority: 'high' },
    apns: {
      headers: { 'apns-priority': '5', 'apns-push-type': 'background' },
      payload: { aps: { 'content-available': 1 } },
    },
  });
}

module.exports = {
  CHANNEL,
  sendSilent,
  enabled,
  register,
  unregister,
  sendNotification,
  sendTest,
  state,
};
