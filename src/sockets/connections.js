'use strict';

/**
 * Which accounts have a live socket on this instance, right now.
 *
 * `UserProfile.presence` is a *cache* of this, and caches drift: a call ending
 * used to write `online` for both sides unconditionally, so a callee who had
 * never been connected at all came out of a missed call advertised as online
 * until something else happened to touch the column. Anything that has to
 * decide "is this person actually reachable" — ringing a phone, restoring
 * presence after a call — asks here instead of reading the column back.
 *
 * Maintained synchronously by the socket layer on `connection`/`disconnect`,
 * so there is no await between a socket dropping and this knowing about it.
 *
 * Same scaling note as the call timers: in-process, so a multi-instance
 * deployment needs this moved to the adapter (`fetchSockets` across nodes) or
 * a shared store.
 */

/** userId → Set of socket ids. */
const socketsByUser = new Map();

/**
 * Accounts whose socket is still open on paper but has stopped answering.
 *
 * A phone that is switched off, loses signal, or has the app swiped away
 * does not say goodbye: its socket simply goes quiet, and the server only
 * finds out when a heartbeat goes unanswered — up to twenty seconds later.
 * For all of that time the account read as connected, so it showed as online
 * to everyone and a call to it was allowed to start ringing at a phone that
 * was not there.
 *
 * When something proves the phone is not answering — a ring it never
 * confirmed — the account goes in here, and [isConnected] says no at once,
 * without waiting for the heartbeat to give up. It comes out the moment the
 * socket shows any sign of life again, or a new one connects, so a phone that
 * was only slow is back online by itself.
 */
const unresponsive = new Set();

function add(userId, socketId) {
  let set = socketsByUser.get(userId);
  if (!set) {
    set = new Set();
    socketsByUser.set(userId, set);
  }
  set.add(socketId);
  // A fresh connection is proof of life.
  unresponsive.delete(userId);
}

/** Returns how many sockets this account still has open after removing this one. */
function remove(userId, socketId) {
  const set = socketsByUser.get(userId);
  if (!set) return 0;
  set.delete(socketId);
  if (set.size === 0) {
    socketsByUser.delete(userId);
    unresponsive.delete(userId);
  }
  return set.size;
}

/**
 * Whether this account can be reached right now: it has a socket, and that
 * socket has not been caught failing to answer — see [unresponsive].
 */
function isConnected(userId) {
  return (socketsByUser.get(userId)?.size ?? 0) > 0 && !unresponsive.has(userId);
}

/**
 * The account's phone did not answer something it had to. Returns whether
 * that is news — false when it was already marked, or has no socket at all.
 */
function markUnresponsive(userId) {
  if (!socketsByUser.has(userId) || unresponsive.has(userId)) return false;
  unresponsive.add(userId);
  return true;
}

let prober = null;

/** Installed by the socket layer, which is the one that can reach a phone. */
function setProber(fn) {
  prober = fn;
}

/**
 * Asks the account's phone, right now, whether it is there.
 *
 * `true` — it answered. `false` — it has a socket that can answer and did
 * not, in time: the phone is gone and the server has not noticed yet.
 * `null` — cannot tell: no socket layer, or an older app that does not answer
 * the question (it is then left to the ring's own confirmation, as before).
 */
function probe(userId) {
  return prober ? prober(userId) : Promise.resolve(null);
}

/**
 * Something arrived from the account's phone. Returns whether it had been
 * marked unresponsive — the caller then has presence to put right.
 */
function markAlive(userId) {
  return unresponsive.delete(userId);
}

/** How many sockets `userId` has open — one per device with the app open. */
function socketCount(userId) {
  return socketsByUser.get(userId)?.size ?? 0;
}

/** How many accounts have the app open and connected right now. */
function connectedUserCount() {
  return socketsByUser.size;
}

module.exports = {
  add,
  remove,
  isConnected,
  markUnresponsive,
  markAlive,
  setProber,
  probe,
  socketCount,
  connectedUserCount,
};
