'use strict';

const { Server } = require('socket.io');
const prisma = require('../config/prisma');
const env = require('../config/env');
const { verifyAccessToken } = require('../utils/tokens');
const { bus, RealtimeEvent } = require('./bus');
const profileService = require('../services/profile.service');
const chatService = require('../services/chat.service');
const callService = require('../services/call.service');
const relationship = require('../services/relationship.service');
const serialize = require('../utils/serialize');
const S = require('../validators/schemas');
const { errors, AppError } = require('../utils/errors');
const { requireOnboarded } = require('../middleware/auth');

/**
 * Messages per minute one account may send over the socket — the same
 * allowance `writeLimiter` gives the HTTP route.
 */
const sendAllowance = (() => {
  const WINDOW_MS = 60_000;
  const MAX = 60;
  const windows = new Map();
  return {
    take(userId) {
      const now = Date.now();
      const w = windows.get(userId);
      if (!w || now - w.start >= WINDOW_MS) {
        windows.set(userId, { start: now, count: 1 });
        if (windows.size > 10_000) {
          for (const [id, entry] of windows) {
            if (now - entry.start >= WINDOW_MS) windows.delete(id);
          }
        }
        return true;
      }
      w.count += 1;
      return w.count <= MAX;
    },
  };
})();
const adminAuth = require('../services/admin/auth.service');
const connections = require('./connections');

/**
 * How long a phone has to answer "are you there?" before a call to it is
 * refused as offline. A live phone answers in a few hundred milliseconds even
 * on a poor connection; this is several times that, and still short enough
 * that the caller is not left waiting.
 */
const PROBE_TIMEOUT_MS = 2_500;

/**
 * The real-time layer.
 *
 * Two things travel over sockets rather than HTTP: **presence**, which is a
 * property of being connected and cannot be modelled by polling, and
 * **signalling** — a message or a ringing phone has to arrive without being
 * asked for.
 *
 * Everything a socket event does goes through the same services the REST
 * routes use. That is deliberate: a rule enforced in a controller and
 * forgotten in a socket handler is a rule that does not exist, and a client
 * can always choose the weaker path.
 *
 * Each user joins a room named after their id, so "tell this person" is one
 * emit regardless of how many devices they have open.
 */

const roomFor = (userId) => `user:${userId}`;

/**
 * Presence subscriptions: watched userId → Set of watching socket ids, and
 * the reverse, so a socket's watches can be dropped when it goes.
 * See `presence:watch`.
 */
const watchersOf = new Map();
const watchedBy = new Map();

/** Most ids one socket may watch at once — a screenful of cards, generously. */
const MAX_WATCHED = 200;

function unwatchAll(socketId) {
  for (const id of watchedBy.get(socketId) ?? []) {
    const set = watchersOf.get(id);
    if (!set) continue;
    set.delete(socketId);
    if (set.size === 0) watchersOf.delete(id);
  }
  watchedBy.delete(socketId);
}

function attachSockets(httpServer) {
  const io = new Server(httpServer, {
    cors: {
      origin: env.corsOrigin.includes('*') ? true : env.corsOrigin,
      credentials: true,
    },
    // How quickly a phone that lost its network is noticed. Nothing on the
    // wire says "my signal just died" — the socket simply goes quiet — so
    // the heartbeat is the only detector, and it sets how long that person
    // keeps showing "Online" and how long a call to them keeps claiming to
    // ring. It was 25s + 30s, nearly a minute of "Online" for a phone in a
    // tunnel. 10s + 10s notices within ~20s at the cost of a few bytes a
    // phone sends anyway; a wifi-to-cellular switch still reconnects, it just
    // does so as a new socket.
    pingTimeout: 10_000,
    pingInterval: 10_000,
  });

  // ── Authentication ────────────────────────────────────────────────────────
  // Same token as REST, checked before the connection is accepted rather than
  // on the first event — an unauthenticated socket should never exist.
  io.use(async (socket, next) => {
    try {
      const token =
        socket.handshake.auth?.token ||
        socket.handshake.headers?.authorization?.replace(/^Bearer /, '');

      if (!token) return next(new Error('UNAUTHORIZED'));

      const payload = verifyAccessToken(token);
      const user = await prisma.user.findUnique({
        where: { id: payload.sub },
        include: {
          profile: true,
          privacySettings: true,
          // The sign-in this token belongs to — see the same check in
          // `middleware/auth`. A handshake is authenticated once and never
          // re-checked, so letting a revoked session open a socket would be
          // the one door left open after the account moved to another device.
          ...(payload.sid
            ? {
                sessions: {
                  where: { id: payload.sid },
                  select: { id: true, revokedAt: true, expiresAt: true },
                },
              }
            : {}),
        },
      });

      if (!user || user.deletedAt || user.status !== 'active') {
        return next(new Error('UNAUTHORIZED'));
      }

      if (payload.sid) {
        const session = user.sessions?.[0];
        if (!session || session.revokedAt || session.expiresAt < new Date()) {
          return next(new Error('UNAUTHORIZED'));
        }
      }

      socket.userId = user.id;
      socket.user = user;
      next();
    } catch {
      next(new Error('UNAUTHORIZED'));
    }
  });

  io.on('connection', (socket) => {
    const userId = socket.userId;
    socket.join(roomFor(userId));
    // Synchronously, before anything awaits: from this instant on, anything
    // asking "can this person be rung / are they online" must hear yes.
    connections.add(userId, socket.id);

    // Any sign of life from this phone — an event, or its answer to the
    // server's heartbeat — takes back an "unresponsive" mark and puts its
    // presence right. See `connections.markUnresponsive`: a phone caught not
    // answering a ring reads as offline until it is heard from again, and a
    // phone that was only slow must not stay offline for that.
    // An app new enough to answer "are you there?" says so at the handshake —
    // see the prober below. Older builds are simply never asked.
    socket.data.canProbe = socket.handshake.auth?.probe === true;

    const alive = () => {
      if (connections.markAlive(userId)) {
        callService
          .syncPresence(userId)
          .catch((err) => console.error('[socket] presence resync failed', err));
      }
    };
    socket.onAny(alive);
    socket.conn.on('heartbeat', alive);

    handleConnect(io, socket).catch((err) =>
      console.error('[socket] connect failed', err)
    );

    registerPresence(io, socket);
    registerChat(io, socket);
    registerCalls(io, socket);

    socket.on('disconnect', () => {
      unwatchAll(socket.id);
      handleDisconnect(io, socket).catch((err) =>
        console.error('[socket] disconnect failed', err)
      );
    });
  });

  // ── Bridge from the services ──────────────────────────────────────────────
  // "Are you there?" — asked of a phone the instant before it is rung.
  //
  // A socket can be open on paper and dead in fact: the phone lost signal,
  // was switched off, or had the app swiped away, and the heartbeat has not
  // given up yet. Ringing it meant the caller watched a call start, sit
  // there, and collapse ten seconds later. Asking first settles it in a
  // moment — a live phone answers in a fraction of a second, a dead one
  // never — so the caller is told "offline" straight away instead.
  connections.setProber((userId) => {
    const ids = io.sockets.adapter.rooms.get(roomFor(userId));
    const capable = [];
    for (const id of ids ?? []) {
      const socket = io.sockets.sockets.get(id);
      if (socket?.connected && socket.data.canProbe) capable.push(socket);
    }
    // Nobody who can answer the question — not the same as nobody there.
    if (capable.length === 0) return Promise.resolve(null);

    return new Promise((resolve) => {
      let waiting = capable.length;
      let settled = false;
      for (const socket of capable) {
        socket.timeout(PROBE_TIMEOUT_MS).emit('presence:probe', (err) => {
          if (settled) return;
          if (!err) {
            // One device answering is enough: that is where the call rings.
            settled = true;
            resolve(true);
          } else if (--waiting === 0) {
            settled = true;
            resolve(false);
          }
        });
      }
    });
  });

  bus.on(RealtimeEvent.TO_USER, ({ userId, event, data }) => {
    io.to(roomFor(userId)).emit(event, data);
  });
  bus.on(RealtimeEvent.TO_USERS, ({ userIds, event, data }) => {
    for (const id of userIds) io.to(roomFor(id)).emit(event, data);
  });
  bus.on(RealtimeEvent.TO_PRESENCE_WATCHERS, ({ userId, event, data }) => {
    const socketIds = watchersOf.get(userId);
    if (socketIds?.size) io.to([...socketIds]).emit(event, data);
  });

  // A session that is over takes its sockets with it. `disconnectSockets`
  // closes them from this side rather than asking the client to, because the
  // reason for closing is usually that this client is no longer one we accept
  // instructions from.
  //
  // A beat later, though, and that delay is the point. The explanation —
  // `session:revoked`, which is what puts the displaced phone on its login
  // screen — is emitted immediately before this over the very connection this
  // closes. Closing it in the same tick races the write: the client would lose
  // the one message telling it why, and be left to work it out from the next
  // request it happened to make. Long enough to flush, short enough that a
  // client ignoring the event is still cut off promptly.
  // See `RealtimeEvent.USER_CHANGED`. The local sockets directly rather than
  // `fetchSockets()`: the bus is in-process, so every socket this account has
  // open on this server is here, and the copy to update is the object the
  // handlers read — `socket.user` itself.
  bus.on(RealtimeEvent.USER_CHANGED, ({ userId, privacySettings, profile }) => {
    for (const socket of io.sockets.sockets.values()) {
      if (socket.userId !== userId || !socket.user) continue;
      if (privacySettings) socket.user.privacySettings = privacySettings;
      if (profile) socket.user.profile = { ...socket.user.profile, ...profile };
    }
  });

  bus.on(RealtimeEvent.DISCONNECT_USER, ({ userId, reason }) => {
    console.info(`[socket] dropping ${userId}'s connections: ${reason}`);
    setTimeout(() => {
      io.in(roomFor(userId)).disconnectSockets(true);
    }, 1_000).unref();
  });

  attachAdminNamespace(io);

  const sweep = setInterval(() => {
    sweepRevokedSockets(io).catch((err) => console.error('[socket] session sweep failed', err));
  }, SESSION_SWEEP_MS);
  sweep.unref();

  return io;
}

/** How often live sockets are re-checked against their sign-in. */
const SESSION_SWEEP_MS = 30_000;

/**
 * Closes the sockets of every account that is no longer signed in anywhere.
 *
 * A handshake is checked once, and a socket can then stay open for days. So
 * without this, "log out everywhere", an administrator's suspension or
 * sign-out, and account deletion all left an already-open socket sending
 * messages and placing calls — `session:revoked` only *asks* the app to
 * leave, and a client that ignores it (or a stolen token that was never in
 * the app) kept going.
 *
 * Judged per account, not per socket's own session, on purpose: every token
 * refresh revokes the session it replaces, so "this socket's session is
 * revoked" is true of every healthy socket fifteen minutes after it
 * connected, and closing on it would drop everyone's presence and calls four
 * times an hour. An account with no live session left at all has nobody
 * signed in who could be holding a legitimate socket.
 *
 * One query per sweep for every connected account together.
 */
async function sweepRevokedSockets(io) {
  const sockets = [...io.of('/').sockets.values()];
  if (sockets.length === 0) return;
  const userIds = [...new Set(sockets.map((s) => s.userId).filter(Boolean))];
  const now = new Date();
  const stillSignedIn = await prisma.user.findMany({
    where: {
      id: { in: userIds },
      status: 'active',
      deletedAt: null,
      sessions: { some: { revokedAt: null, expiresAt: { gt: now } } },
    },
    select: { id: true },
  });
  const live = new Set(stillSignedIn.map((u) => u.id));
  for (const socket of sockets) {
    if (!live.has(socket.userId)) {
      socket.emit('session:revoked', { reason: 'Your session has ended.', at: now.toISOString() });
      socket.disconnect(true);
    }
  }
}

/** Marks the user online and sends them what they missed. */
async function handleConnect(io, socket) {
  const userId = socket.userId;

  // Unconditionally, and from the truth rather than a guess — `busy` if a call
  // is still live, `online` otherwise. See `callService.syncPresence`: it is
  // what keeps this write and a racing disconnect's from landing out of
  // order and leaving a connected phone marked offline. Idempotent, so a
  // second device connecting announces nothing.
  await callService.syncPresence(userId);

  // Everything below is a convenience; the `connected` event itself is not.
  //
  // The client treats that event as the moment it may believe presence again
  // — until it arrives, it renders every account as offline, because a device
  // that cannot hear the server cannot honestly claim to know who is online.
  // So a transient failure reading an unread count or a stale call row must
  // not withhold it: the connection is real either way, and swallowing the
  // event over an unread badge left a perfectly connected phone insisting
  // that nobody was online.
  let unread = { total: 0 };
  let activeCall = null;
  try {
    [unread, activeCall] = await Promise.all([
      chatService.unreadSummary(socket.user),
      callService.getActive(userId),
      // Everything still sitting at `sent` for this user, across every
      // conversation, becomes `delivered` the moment they have a socket
      // again — this is the only place a message sent while they were
      // fully offline ever gets revisited.
      chatService.markDelivered(socket.user).catch((err) => {
        console.error('[socket] delivery sweep failed for', userId, err.message);
      }),
    ]);
  } catch (err) {
    console.error('[socket] could not read the backlog for', userId, err.message);
  }

  // A call still ringing *at* this user. Calls only ever ring someone already
  // connected, and a ring whose callee drops is ended on the spot (see
  // `handleDisconnect`) — so this is another of their devices opening while
  // the first one rings. It rings here too; whichever device answers first
  // takes the call, and the others stand down (see the app's
  // `CallController.onConnectedRemotely`).
  const ringHere =
    activeCall && activeCall.calleeId === userId && activeCall.status === 'ringing';

  // A client that restarted mid-call rejoins it instead of losing it — with
  // fresh media credentials, so it rejoins the conversation and not just the
  // screen. Minting those talks to LiveKit, so it gets the same treatment.
  let media = null;
  // Whatever this call's in-call chat holds so far — a socket drop and
  // reconnect must not read as the other person going quiet, the same way
  // the call itself did not end just because this device's connection did.
  let callMessages = [];
  if (activeCall) {
    try {
      media = await callService.withMedia(activeCall, userId);
      callMessages = callService.recentMessages(activeCall.id);
      // Same event a live ring sends, so this socket needs no code path of
      // its own to show the incoming-call screen — it is just late.
      if (ringHere) socket.emit('call:incoming', media);
    } catch (err) {
      console.error('[socket] could not restore call media for', userId, err.message);
    }
  }

  socket.emit('connected', {
    user_id: userId,
    unread,
    active_call: media,
    call_messages: callMessages,
  });
}

/**
 * Marks the user offline once their last device goes — and releases any call
 * they were in, so nobody is left "on another call" with a person who is gone.
 *
 * A live call is ended. Leaving a call `connected` after the caller vanished
 * would bill them for silence — the billing ticker does not care that nobody
 * is listening.
 *
 * A call still *ringing* is treated by side. A caller who drops has hung up —
 * cancelled. A callee who drops can no longer be rung: calls are real-time
 * only, so the ring ends now as `unavailable` rather than waiting out its
 * timeout for a phone that is not coming back in time.
 */
async function handleDisconnect(io, socket) {
  const userId = socket.userId;

  // Synchronous, so a reconnect that lands during the awaits below is seen by
  // everything after it — `syncPresence` reads this again when it runs.
  if (connections.remove(userId, socket.id) > 0) return; // Another device is still on.

  const activeCall = await callService.getActive(userId);
  if (activeCall && !connections.isConnected(userId)) {
    const ringingAtMe = activeCall.status === 'ringing' && activeCall.calleeId === userId;
    if (ringingAtMe) {
      await callService.abandonRing(activeCall.id).catch(() => {});
    } else {
      await callService
        .end({ id: userId }, activeCall.id, { reason: 'networkError', force: true })
        .catch(() => {});
    }
  }

  await callService.syncPresence(userId);
}

// ── Presence ────────────────────────────────────────────────────────────────

function registerPresence(io, socket) {
  /**
   * "I am leaving the screen" — sent by the app the instant it stops being
   * in front, before it is put in the background.
   *
   * The app closes its socket when it goes to the background, and that is
   * what normally takes it offline. But a phone can freeze an app the moment
   * it leaves the screen, before that close is ever sent — and then the
   * socket just goes quiet, and this account showed as online, and was rung,
   * for the twenty seconds it takes a heartbeat to give up. This arrives
   * first, while the app can still speak, so the account goes offline now
   * whether or not the close ever follows.
   *
   * Taken back by anything the phone sends next — the app says
   * `presence:here` when it returns to the front, and that, like every other
   * event, clears the mark (see `alive` in the connection handler). So
   * pulling down the notification shade and letting it go again costs a
   * moment of "offline", not a lost connection.
   *
   * Not during a call (leaving the screen mid-call is not leaving the call),
   * and not when another of this account's devices is connected — that one
   * is still here.
   */
  socket.on('presence:away', async () => {
    socket.data.away = true;
    try {
      if (connections.socketCount(socket.userId) > 1) return;
      if (await callService.getActive(socket.userId)) return;
      // Back already — the app returned to the front while that was being
      // looked up. Marking it now would leave it offline with nothing left
      // to say otherwise.
      if (!socket.data.away) return;
      if (connections.markUnresponsive(socket.userId)) {
        await callService.syncPresence(socket.userId);
      }
    } catch (err) {
      console.error('[socket] presence:away failed', err);
    }
  });

  /** "I am back." Nothing to do: arriving at all is what clears the mark. */
  socket.on('presence:here', () => {
    socket.data.away = false;
  });

  /** Explicit override — going invisible without dropping the connection. */
  socket.on('presence:set', async ({ status } = {}, ack) => {
    try {
      if (!['online', 'offline', 'busy'].includes(status)) {
        return ack?.({ success: false, error: 'INVALID_STATUS' });
      }
      await profileService.setPresence(socket.userId, status);
      ack?.({ success: true });
    } catch (err) {
      ack?.({ success: false, error: err.code ?? 'INTERNAL_ERROR' });
    }
  });

  /**
   * "Tell me live when any of these people's presence changes" — the ids on
   * screen right now: Home's cards, an open profile. Replaces this socket's
   * previous watch list outright, so the app just sends whatever it is
   * showing and never has to unwatch.
   *
   * The same people a discovery card or profile already shows presence for,
   * and `setPresence` still says nothing about anyone hiding their status, so
   * this reveals nothing a REST fetch would not — it only stops the answer
   * going stale while the screen is open. Answers with the current status of
   * each so there is no gap between the fetch and the first change.
   */
  socket.on('presence:watch', async ({ user_ids: ids = [] } = {}, ack) => {
    try {
      // Nobody on either side of a block. A block is a full severance, and
      // this used to be the one channel it did not reach: someone blocked
      // could go on watching every online/offline change of the person who
      // blocked them, live, by id.
      const blocked = await relationship.blockedIdsFor(socket.userId);
      const wanted = [...new Set(Array.isArray(ids) ? ids : [])]
        .filter((id) => typeof id === 'string' && id !== socket.userId && !blocked.has(id))
        .slice(0, MAX_WATCHED);

      unwatchAll(socket.id);
      if (socket.disconnected) return ack?.({ success: false, error: 'DISCONNECTED' });
      watchedBy.set(socket.id, new Set(wanted));
      for (const id of wanted) {
        let set = watchersOf.get(id);
        if (!set) watchersOf.set(id, (set = new Set()));
        set.add(socket.id);
      }

      const profiles = wanted.length
        ? await prisma.userProfile.findMany({
            where: { userId: { in: wanted } },
            select: {
              userId: true,
              presence: true,
              lastSeen: true,
              user: { select: { privacySettings: { select: { showOnlineStatus: true } } } },
            },
          })
        : [];

      ack?.({
        success: true,
        data: profiles.map((p) => {
          const visible = p.user?.privacySettings?.showOnlineStatus !== false;
          return {
            user_id: p.userId,
            status: visible ? p.presence : 'offline',
            last_seen: visible ? (p.lastSeen?.toISOString() ?? null) : null,
          };
        }),
      });
    } catch (err) {
      ack?.({ success: false, error: err.code ?? 'INTERNAL_ERROR' });
    }
  });

  /**
   * Presence for a set of people — the chat list needs it for every row.
   *
   * Only people with an open conversation are answered. Letting anyone poll
   * presence for an arbitrary id would make "show online status" meaningless
   * to anyone determined.
   */
  socket.on('presence:query', async ({ user_ids: ids = [] } = {}, ack) => {
    try {
      const peerIds = await relationship.conversationPeerIdsFor(socket.userId);
      const allowed = ids.filter((id) => peerIds.has(id) || id === socket.userId);

      const profiles = await prisma.userProfile.findMany({
        where: { userId: { in: allowed } },
        select: {
          userId: true,
          presence: true,
          lastSeen: true,
          user: { select: { privacySettings: { select: { showOnlineStatus: true } } } },
        },
      });

      ack?.({
        success: true,
        data: profiles.map((p) => {
          const visible = p.user?.privacySettings?.showOnlineStatus !== false;
          return {
            user_id: p.userId,
            status: visible ? p.presence : 'offline',
            last_seen: visible ? (p.lastSeen?.toISOString() ?? null) : null,
          };
        }),
      });
    } catch (err) {
      ack?.({ success: false, error: err.code ?? 'INTERNAL_ERROR' });
    }
  });
}

// ── Chat ────────────────────────────────────────────────────────────────────

function registerChat(io, socket) {
  /**
   * Sending over the socket rather than HTTP saves a round trip on the hot
   * path. It runs the identical service call, so every guard applies — a
   * client cannot reach a laxer path by choosing the socket.
   */
  socket.on('message:send', async (payload = {}, ack) => {
    try {
      // The HTTP route's other two gates. Neither existed here: an account
      // mid sign-up could message, and a script could send as fast as the
      // socket carried it.
      await new Promise((resolve, reject) =>
        requireOnboarded({ user: socket.user }, null, (err) => (err ? reject(err) : resolve()))
      );
      if (!sendAllowance.take(socket.userId)) {
        throw new AppError('You are doing that too quickly.', { status: 429, code: 'RATE_LIMITED' });
      }
      // The same schema the HTTP route runs. Without it this path took any
      // shape at all — a 40 kB "text", an attachment made of objects — and
      // handed it straight to the database.
      const parsed = S.chat.send.safeParse(payload ?? {});
      if (!parsed.success) {
        throw errors.validation(parsed.error.flatten().fieldErrors);
      }
      const body = parsed.data;
      const { message } = await chatService.sendMessage(
        socket.user,
        payload.conversation_id,
        {
          text: body.text,
          attachment: body.attachment,
          clientId: body.client_id,
          envelope: body.envelope,
        }
      );
      ack?.({
        success: true,
        data: {
          message: serialize.message(message, socket.userId),
          client_id: payload.client_id ?? null,
        },
      });
    } catch (err) {
      ack?.({
        success: false,
        error: err.code ?? 'INTERNAL_ERROR',
        // Only a deliberate error's own sentence — a driver's message can
        // carry table names, SQL and values, and this goes to the client.
        message: err.expose ? err.message : 'Something went wrong on our end',
        // `E2EE_DEVICES_CHANGED` carries the current device list here.
        details: err.expose ? err.details : undefined,
      });
    }
  });

  socket.on('message:read', async ({ conversation_id: conversationId } = {}, ack) => {
    try {
      await chatService.markRead(socket.user, conversationId);
      ack?.({ success: true });
    } catch (err) {
      ack?.({ success: false, error: err.code ?? 'INTERNAL_ERROR' });
    }
  });

  /**
   * The client's live ack that it actually rendered a `message:new` — this is
   * the second tick. No ack, no `try/catch` reply expected: a missed delivery
   * ack just means the reconnect sweep in `handleConnect` catches it later.
   */
  socket.on('message:delivered', async ({ message_id: messageId } = {}) => {
    if (!messageId) return;
    try {
      await chatService.markDelivered(socket.user, { messageIds: [messageId] });
    } catch (err) {
      console.error('[socket] message:delivered failed', err);
    }
  });

  /**
   * Typing.
   *
   * Deliberately not persisted — it is worthless a second later. Membership is
   * still checked, or anyone could make a stranger's phone show them typing.
   */
  socket.on('typing', async ({ conversation_id: conversationId, is_typing } = {}) => {
    try {
      const conversation = await chatService.getConversationOr404(
        conversationId,
        socket.userId
      );
      const side = chatService.sideOf(conversation, socket.userId);
      io.to(roomFor(side.peerId)).emit('typing', {
        conversation_id: conversationId,
        user_id: socket.userId,
        is_typing: Boolean(is_typing),
      });
    } catch {
      // A typing indicator is not worth an error round trip.
    }
  });
}

// ── Calls ───────────────────────────────────────────────────────────────────

/**
 * Call control.
 *
 * The service emits `call:incoming`, `call:accepted` and `call:ended` itself,
 * so these handlers only translate the socket event into the same service call
 * the REST route makes. Both paths therefore charge identically — which
 * matters, because the call screen uses sockets and the summary reads what
 * REST wrote.
 */
function registerCalls(io, socket) {
  const wrap = (fn) => async (payload = {}, ack) => {
    try {
      const data = await fn(payload);
      ack?.({ success: true, data });
    } catch (err) {
      ack?.({
        success: false,
        error: err.code ?? 'INTERNAL_ERROR',
        message: err.expose ? err.message : 'Something went wrong on our end',
      });
    }
  };

  socket.on(
    'call:start',
    wrap(async (payload) => {
      const call = await callService.start(socket.user, {
        userId: payload.user_id,
        type: payload.type,
        isRandom: Boolean(payload.is_random),
        clientId: typeof payload.client_id === 'string' ? payload.client_id : undefined,
      });
      return { call: await callService.withMedia(call, socket.userId) };
    })
  );

  /**
   * The app's word that `call:incoming` actually reached it and the phone is
   * ringing — the only thing that turns the caller's "Calling" into
   * "Ringing". See `callService.markRingDelivered`.
   */
  socket.on(
    'call:ring_received',
    wrap(async (payload) => {
      await callService.markRingDelivered(socket.user, payload.call_id);
      return null;
    })
  );

  socket.on(
    'call:accept',
    wrap(async (payload) => {
      const call = await callService.accept(socket.user, payload.call_id);
      return { call: await callService.withMedia(call, socket.userId) };
    })
  );

  socket.on(
    'call:reject',
    wrap(async (payload) => {
      const call = await callService.reject(socket.user, payload.call_id);
      return { call: await callService.withMedia(call, socket.userId) };
    })
  );

  socket.on(
    'call:cancel',
    wrap(async (payload) => {
      const call = await callService.cancel(socket.user, payload.call_id);
      return { call: await callService.withMedia(call, socket.userId) };
    })
  );

  socket.on(
    'call:end',
    wrap(async (payload) => {
      const call = await callService.end(socket.user, payload.call_id, {
        reason: payload.reason ?? 'hungUp',
      });
      return {
        call: await callService.withMedia(call, socket.userId),
        summary: {
          duration_seconds: call.durationSeconds,
          amount_spent: call.callerId === socket.userId ? Number(call.amountSpent) : 0,
          end_reason: call.endReason,
        },
      };
    })
  );

  socket.on(
    'call:message',
    wrap(async (payload) => {
      const message = await callService.sendMessage(
        socket.user,
        payload.call_id,
        payload.text
      );
      return { message };
    })
  );

  // Typing in the call's chat. No acknowledgement and no error: an indicator
  // is not worth a round trip, and one that fails is simply not shown.
  socket.on('call:typing', async ({ call_id: callId, is_typing: isTyping } = {}) => {
    try {
      if (callId) await callService.sendTyping(socket.user, callId, isTyping);
    } catch {
      // Nothing to report.
    }
  });

  // There is deliberately no `call:signal` or `call:media` here any more.
  //
  // Both used to exist: SDP and ICE were relayed through this socket, and mute
  // and camera state were mirrored by hand. LiveKit carries all four now — it
  // is the SFU, so signalling is between each client and LiveKit rather than
  // through us, and a muted track is a property of the track that the other
  // side is already subscribed to.
  //
  // They are gone rather than left in place because two paths for the same
  // state is how the two come to disagree: a client that kept emitting
  // `call:media` would toggle an icon on the far side without touching the
  // audio, and the icon would be a lie.
}

/**
 * The admin panel's live feed.
 *
 * Its own namespace, with its own authentication, for two reasons: an admin
 * token is signed with a different secret and must never be accepted by the
 * user handshake, and the events are platform-wide — a new sign-up, a call
 * between two other people — which no user room would ever carry.
 *
 * Read-only. The namespace emits and accepts nothing; every admin action goes
 * through the REST API, where it is validated and audited. A socket that could
 * suspend an account would be a second, unaudited path to the same power.
 */
function attachAdminNamespace(io) {
  const nsp = io.of('/admin');

  nsp.use((socket, next) => {
    try {
      const token =
        socket.handshake.auth?.token ||
        socket.handshake.headers?.authorization?.replace(/^Bearer /, '');
      if (!token) return next(new Error('UNAUTHORIZED'));
      socket.admin = adminAuth.verify(token);
      next();
    } catch {
      next(new Error('UNAUTHORIZED'));
    }
  });

  nsp.on('connection', (socket) => {
    socket.emit('admin:connected', { at: new Date().toISOString() });
  });

  bus.on(RealtimeEvent.TO_ADMIN, ({ event, data }) => {
    nsp.emit(event, data);
  });

  return nsp;
}

module.exports = { attachSockets, roomFor };
