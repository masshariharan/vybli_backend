'use strict';

const notificationService = require('../services/notification.service');
const pushService = require('../services/push.service');
const moderationService = require('../services/moderation.service');
const verificationService = require('../services/verification.service');
const supportService = require('../services/support.service');
const serialize = require('../utils/serialize');
const { ok, created, paginated } = require('../utils/respond');
const { q } = require('../middleware/validate');
const { toSkipTake } = require('../validators/common');

/**
 * Notifications, devices, moderation, verification status and support.
 *
 * Small surfaces sharing one file rather than five files of forty lines each
 * — none of them has enough behaviour to earn its own.
 */

// ── Notifications ───────────────────────────────────────────────────────────

const notifications = {
  async list(req, res) {
    const params = q(req);
    const { skip, take } = toSkipTake(params);
    const { rows, total } = await notificationService.list(req.userId, {
      skip,
      take,
      unreadOnly: params.unread_only,
    });
    return paginated(res, rows.map(serialize.notification), {
      page: params.page,
      limit: params.limit,
      total,
    });
  },

  async unreadCount(req, res) {
    const count = await notificationService.unreadCount(req.userId);
    return ok(res, { unread_count: count }, 'Unread notifications');
  },

  async markRead(req, res) {
    const row = await notificationService.markRead(req.userId, req.params.id);
    return ok(res, { notification: serialize.notification(row) }, 'Marked as read');
  },

  async markAllRead(req, res) {
    const count = await notificationService.markAllRead(req.userId);
    return ok(res, { marked: count, unread_count: 0 }, 'All caught up');
  },
};

// ── Devices ─────────────────────────────────────────────────────────────────

/**
 * Where to reach this account's phones when no socket is open.
 *
 * Registration is idempotent and called on **every launch**, not once at
 * sign-up. FCM rotates tokens on its own schedule — a reinstall, a restore
 * to a new phone, a clear of app data — and a token registered once at
 * sign-up quietly stops working some weeks later, which presents as "I stopped
 * getting notifications" with nothing in any log to say why.
 */
const devices = {
  async register(req, res) {
    await pushService.register(req.userId, {
      token: req.body.token,
      platform: req.body.platform,
      deviceName: req.body.device_name ?? null,
    });
    // `enabled` travels back so a client can tell "the server took my token"
    // apart from "the server has no way to send anything" — the second is a
    // deployment that is missing its service account, and it is otherwise
    // indistinguishable from silence.
    return ok(res, { registered: true, push_enabled: pushService.enabled() }, 'Device registered');
  },

  async unregister(req, res) {
    const removed = await pushService.unregister(req.userId, req.body.token);
    return ok(res, { removed }, 'Device removed');
  },

  /**
   * Sends this account's own phones a test notification and reports the
   * outcome — the one way to find out *why* notifications are not arriving
   * without reading the server's log.
   */
  async test(req, res) {
    const result = await pushService.sendTest(req.userId);
    const message = !result.enabled
      ? 'Push is disabled on this server: FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY are not set'
      : result.devices === 0 && result.errors.length
        ? 'Push is misconfigured on this server'
        : result.devices === 0
          ? 'No phone is registered for this account'
        : result.errors.includes('messaging/mismatched-credential')
          ? 'The Firebase service account this server uses is not allowed to send notifications (missing IAM role)'
          : result.delivered === 0
            ? 'Firebase refused every phone registered for this account'
          : 'Test notification sent';
    return ok(
      res,
      {
        push_enabled: result.enabled,
        devices: result.devices,
        delivered: result.delivered,
        errors: result.errors,
      },
      message
    );
  },
};

// ── Moderation ──────────────────────────────────────────────────────────────

const moderation = {
  async block(req, res) {
    const result = await moderationService.block(req.user, req.body.user_id);
    return ok(
      res,
      { blocked: true, user_id: req.body.user_id, connection_status: 'none' },
      result.alreadyBlocked ? 'Already blocked' : 'Blocked'
    );
  },

  async unblock(req, res) {
    await moderationService.unblock(req.user, req.params.id);
    return ok(res, { unblocked: true, user_id: req.params.id }, 'Unblocked');
  },

  async listBlocked(req, res) {
    const params = q(req);
    const { skip, take } = toSkipTake(params);
    const { rows, total } = await moderationService.listBlocked(req.user, {
      skip,
      take,
    });
    return paginated(
      res,
      rows.map((u) => serialize.userSummary(u)),
      { page: params.page, limit: params.limit, total }
    );
  },

  async report(req, res) {
    const result = await moderationService.report(req.user, {
      userId: req.body.user_id,
      reason: req.body.reason,
      details: req.body.details,
      alsoBlock: req.body.also_block,
      evidence: req.body.evidence,
    });
    return created(
      res,
      { report_id: result.report.id, blocked: result.blocked },
      result.blocked
        ? 'Report submitted and user blocked'
        : 'Report submitted — our safety team reviews every report within 24 hours'
    );
  },
};

// ── Verification ────────────────────────────────────────────────────────────
// Read-only: there is nothing left for a client to submit. Review is manual,
// see `verification.service`.

const verification = {
  async status(req, res) {
    const status = await verificationService.status(req.user);
    return ok(res, status, 'Verification status');
  },
};

// ── Support ─────────────────────────────────────────────────────────────────

const support = {
  async send(req, res) {
    const row = await supportService.send(req.user, {
      message: req.body.message,
      category: req.body.category,
    });
    return created(
      res,
      { message: serialize.supportMessage(row) },
      'Thanks — our support team will look into it'
    );
  },
};

module.exports = { notifications, devices, moderation, verification, support };
