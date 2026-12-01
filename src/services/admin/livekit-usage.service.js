'use strict';

const prisma = require('../../config/prisma');
const { errors } = require('../../utils/errors');
const { emitToAdmin } = require('../../sockets/bus');

/**
 * LiveKit Cloud plan and usage, for the admin panel.
 *
 * **Why this isn't synced, unlike `sms-usage.service`.** Google exposes SMS
 * counts and bills through Cloud Monitoring and a billing export — this just
 * reads them. LiveKit has no equivalent available to this project: its
 * Analytics API (the one place a session's billable connection-minutes come
 * from LiveKit's own ledger) answers `"scale plan or higher is required"` to
 * every other plan — confirmed directly against this project's own key,
 * not assumed from the docs — and no API, at any plan, returns which plan a
 * project is on or what that plan includes. That is dashboard-only, for a
 * human to read at cloud.livekit.io.
 *
 * So the plan and its allowance are set here by the admin, once, and usage is
 * our own count of what we put through LiveKit, not LiveKit's own meter:
 *
 *  * Every connected call seats exactly two participants in its room for
 *    `durationSeconds` — the server adds both and closes the room the instant
 *    the call ends (see `livekit.service`) — so LiveKit's "connection
 *    minutes" for that call are closely `2 × ceil(durationSeconds / 60)`.
 *    Rounding is done once per call type for the period rather than per
 *    call, so this slightly undercounts against LiveKit's own per-connection
 *    rounding — by at most a few seconds' worth, never more than a minute
 *    total. Shown everywhere as an estimate, never as LiveKit's figure.
 *  * If this project is later upgraded to Scale, the Analytics API becomes
 *    usable and this estimate could be replaced with LiveKit's own count —
 *    nothing else here would need to change.
 */

const STATE_ID = 'livekit';

/**
 * LiveKit Cloud's published Cloud plans, as starting points for the admin's
 * dropdown only — LiveKit can change these at any time, and what actually
 * drives the page is whatever the admin has saved, below.
 */
const PLAN_PRESETS = {
  build: { label: 'Build (free)', included_minutes: 5000, rate_per_minute_usd: null, hard_cap: true },
  ship: { label: 'Ship ($50/mo)', included_minutes: 150_000, rate_per_minute_usd: 0.0005, hard_cap: false },
  scale: { label: 'Scale ($500/mo)', included_minutes: 1_500_000, rate_per_minute_usd: 0.0004, hard_cap: false },
  custom: { label: 'Custom', included_minutes: null, rate_per_minute_usd: null, hard_cap: false },
};

const DEFAULT_USD_TO_INR = 90;

function state() {
  return prisma.livekitMonitorState.findUnique({ where: { id: STATE_ID } });
}

/** The figures in force for a saved state row: its own overrides, else the preset's. */
function effective(s) {
  const preset = PLAN_PRESETS[s.plan] ?? PLAN_PRESETS.custom;
  const includedMinutes = s.includedMinutes ?? preset.included_minutes;
  const ratePerMinuteUsd = s.ratePerMinuteUsd != null ? Number(s.ratePerMinuteUsd) : preset.rate_per_minute_usd;
  const usdToInr = s.usdToInr != null ? Number(s.usdToInr) : DEFAULT_USD_TO_INR;
  return {
    plan: s.plan,
    planLabel: preset.label,
    // Build's allowance is a hard wall — LiveKit refuses new connections past
    // it rather than charge for them — but only when nothing overrides its
    // rate; an admin who sets a rate on a "build" row means something custom.
    hardCap: preset.hard_cap && ratePerMinuteUsd == null,
    includedMinutes,
    ratePerMinuteUsd,
    usdToInr,
  };
}

function monthBounds(now) {
  const today = now.toISOString().slice(0, 10);
  const month = today.slice(0, 7);
  return {
    today,
    month,
    from: new Date(`${month}-01T00:00:00.000Z`),
    to: now,
    daysSoFar: Number(today.slice(8, 10)),
    daysInMonth: new Date(now.getUTCFullYear(), now.getUTCMonth() + 1, 0).getUTCDate(),
  };
}

function prevMonthBounds(now) {
  const prev = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  const from = prev;
  const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  return { from, to };
}

/** Our estimate of connection-minutes by call type, over `[from, to)`. */
async function minutesForRange(from, to) {
  const rows = await prisma.call.groupBy({
    by: ['type'],
    where: { status: 'ended', durationSeconds: { gt: 0 }, endedAt: { gte: from, lt: to } },
    _sum: { durationSeconds: true },
    _count: { _all: true },
  });
  const out = { voice: { minutes: 0, calls: 0 }, video: { minutes: 0, calls: 0 } };
  for (const r of rows) {
    if (!out[r.type]) continue;
    out[r.type].minutes = Math.ceil((r._sum.durationSeconds ?? 0) / 60) * 2;
    out[r.type].calls = r._count._all;
  }
  return out;
}

/** The earliest connected call on record — "all time" starts here. */
async function earliestCallAt() {
  const first = await prisma.call.aggregate({
    where: { status: 'ended', durationSeconds: { gt: 0 } },
    _min: { endedAt: true },
  });
  return first._min.endedAt ?? null;
}

/** Day-by-day connection-minutes this month, for the chart. */
async function dailyChart(from, to) {
  const rows = await prisma.call.findMany({
    where: { status: 'ended', durationSeconds: { gt: 0 }, endedAt: { gte: from, lt: to } },
    select: { type: true, durationSeconds: true, endedAt: true },
  });
  const byDay = new Map();
  for (const r of rows) {
    const day = r.endedAt.toISOString().slice(0, 10);
    const row = byDay.get(day) ?? { day, voice_minutes: 0, video_minutes: 0 };
    // Per-call ceiling here, unlike the period total above — a day's handful
    // of calls makes the extra precision cheap and the chart look right.
    const mins = Math.ceil(r.durationSeconds / 60) * 2;
    if (r.type === 'voice') row.voice_minutes += mins;
    else if (r.type === 'video') row.video_minutes += mins;
    byDay.set(day, row);
  }
  return [...byDay.values()].sort((a, b) => (a.day < b.day ? -1 : 1));
}

/**
 * Everything the usage card needs: the plan in force, this month's estimated
 * minutes against its allowance, and a same-pace projection to month end.
 * `configured: false` until the admin has set a plan at least once.
 */
async function summary() {
  const s = await state();
  if (!s) {
    return { configured: false, plans: PLAN_PRESETS };
  }

  const f = effective(s);
  const now = new Date();
  const m = monthBounds(now);
  const prev = prevMonthBounds(now);

  const EPOCH = new Date(0);
  const [usage, prevUsage, allTime, since, chart] = await Promise.all([
    minutesForRange(m.from, new Date(m.to.getTime() + 1)),
    minutesForRange(prev.from, prev.to),
    minutesForRange(EPOCH, new Date(m.to.getTime() + 1)),
    earliestCallAt(),
    dailyChart(m.from, new Date(m.to.getTime() + 1)),
  ]);

  const usedMinutes = usage.voice.minutes + usage.video.minutes;
  const prevMinutes = prevUsage.voice.minutes + prevUsage.video.minutes;
  const allTimeMinutes = allTime.voice.minutes + allTime.video.minutes;
  const remaining = f.includedMinutes != null ? Math.max(0, f.includedMinutes - usedMinutes) : null;
  const percentUsed =
    f.includedMinutes > 0 ? Math.round((usedMinutes / f.includedMinutes) * 1000) / 10 : null;

  const avgPerDay = m.daysSoFar > 0 ? usedMinutes / m.daysSoFar : 0;
  const projectedMonth = Math.round(avgPerDay * m.daysInMonth);
  const willExceed = f.includedMinutes != null && projectedMonth > f.includedMinutes;
  const overageMinutes = f.includedMinutes != null ? Math.max(0, projectedMonth - f.includedMinutes) : 0;
  const overageCostInr =
    f.ratePerMinuteUsd != null ? Math.round(overageMinutes * f.ratePerMinuteUsd * f.usdToInr * 100) / 100 : null;

  return {
    configured: true,
    plan: f.plan,
    plan_label: f.planLabel,
    hard_cap: f.hardCap,
    included_minutes: f.includedMinutes,
    rate_per_minute_usd: f.ratePerMinuteUsd,
    usd_to_inr: f.usdToInr,
    updated_at: s.updatedAt,
    month: m.month,
    days_so_far: m.daysSoFar,
    days_in_month: m.daysInMonth,
    usage: {
      total_minutes: usedMinutes,
      voice_minutes: usage.voice.minutes,
      video_minutes: usage.video.minutes,
      voice_calls: usage.voice.calls,
      video_calls: usage.video.calls,
    },
    previous_month_minutes: prevMinutes,
    all_time: {
      since,
      total_minutes: allTimeMinutes,
      voice_minutes: allTime.voice.minutes,
      video_minutes: allTime.video.minutes,
      voice_calls: allTime.voice.calls,
      video_calls: allTime.video.calls,
    },
    remaining_minutes: remaining,
    percent_used: percentUsed,
    projection: {
      avg_minutes_per_day: Math.round(avgPerDay * 10) / 10,
      month_end_minutes: projectedMonth,
      will_exceed: willExceed,
      overage_minutes: overageMinutes,
      overage_cost_inr: overageCostInr,
    },
    chart,
    plans: PLAN_PRESETS,
  };
}

/** Sets or changes the plan and any overrides to its figures. */
async function setPlan({ plan, included_minutes, rate_per_minute_usd, usd_to_inr }) {
  const bad = {};
  if (!Object.prototype.hasOwnProperty.call(PLAN_PRESETS, plan)) {
    bad.plan = `Must be one of ${Object.keys(PLAN_PRESETS).join(', ')}.`;
  }
  const check = (name, v, { min, max, int }) => {
    if (v === undefined || v === null) return;
    const n = Number(v);
    if (!Number.isFinite(n) || n < min || n > max || (int && !Number.isInteger(n))) {
      bad[name] = `Must be ${int ? 'a whole number ' : ''}between ${min} and ${max}.`;
    }
  };
  check('included_minutes', included_minutes, { min: 0, max: 100_000_000, int: true });
  check('rate_per_minute_usd', rate_per_minute_usd, { min: 0, max: 10 });
  check('usd_to_inr', usd_to_inr, { min: 1, max: 1000 });
  if (Object.keys(bad).length) throw errors.validation(bad);

  // `undefined` means "leave as it is" (so switching plan alone does not wipe
  // a previously saved override); `null` clears an override back to the
  // preset. Both are carried through to the upsert's `create` side too, so a
  // first-ever save with no overrides stores clean nulls rather than crashing
  // on a missing key.
  const data = { plan };
  if (included_minutes !== undefined) data.includedMinutes = included_minutes;
  if (rate_per_minute_usd !== undefined) data.ratePerMinuteUsd = rate_per_minute_usd;
  if (usd_to_inr !== undefined) data.usdToInr = usd_to_inr;

  const saved = await prisma.livekitMonitorState.upsert({
    where: { id: STATE_ID },
    create: {
      id: STATE_ID,
      plan,
      includedMinutes: included_minutes ?? null,
      ratePerMinuteUsd: rate_per_minute_usd ?? null,
      usdToInr: usd_to_inr ?? null,
    },
    update: data,
  });

  emitToAdmin('admin:livekit_plan_updated', { at: new Date().toISOString() });
  return { ...effective(saved), updated_at: saved.updatedAt };
}

module.exports = { summary, setPlan, PLAN_PRESETS };
