'use strict';

/**
 * LiveKit plan and usage: unset until the admin saves a plan, our own
 * connection-minutes estimate from Call rows (never from LiveKit itself —
 * see the service's own comment on why), the current-month/previous-month
 * split, and the projection math. No server or database: Prisma is replaced
 * by an in-memory stand-in for the one table and the one other model this
 * reads.
 *
 *   npm run test:livekit-usage
 */

const assert = require('assert');
const Module = require('module');

// ── An in-memory Prisma, just enough for this service ───────────────────────

const db = { calls: [], livekitState: null };

function matchesCall(row, where = {}) {
  if (where.status && row.status !== where.status) return false;
  if (where.durationSeconds?.gt != null && !(row.durationSeconds > where.durationSeconds.gt)) {
    return false;
  }
  if (where.endedAt?.gte && !(row.endedAt >= where.endedAt.gte)) return false;
  if (where.endedAt?.lt && !(row.endedAt < where.endedAt.lt)) return false;
  return true;
}

const fakePrisma = {
  call: {
    groupBy: async ({ by, where }) => {
      const groups = new Map();
      for (const r of db.calls.filter((x) => matchesCall(x, where))) {
        const k = by.map((f) => r[f]).join('|');
        const g = groups.get(k) ?? [];
        g.push(r);
        groups.set(k, g);
      }
      return [...groups.values()].map((rows) => ({
        ...Object.fromEntries(by.map((f) => [f, rows[0][f]])),
        _sum: { durationSeconds: rows.reduce((n, r) => n + r.durationSeconds, 0) },
        _count: { _all: rows.length },
      }));
    },
    findMany: async ({ where, select }) =>
      db.calls
        .filter((r) => matchesCall(r, where))
        .map((r) => Object.fromEntries(Object.keys(select).map((k) => [k, r[k]]))),
    aggregate: async ({ where, _min }) => {
      const rows = db.calls.filter((r) => matchesCall(r, where));
      const result = {};
      for (const field of Object.keys(_min ?? {})) {
        result[field] = rows.length
          ? rows.reduce((min, r) => (r[field] < min ? r[field] : min), rows[0][field])
          : null;
      }
      return { _min: result };
    },
  },
  livekitMonitorState: {
    findUnique: async ({ where }) => (where.id === 'livekit' ? db.livekitState : null),
    upsert: async ({ create, update }) => {
      db.livekitState = db.livekitState
        ? { ...db.livekitState, ...update, updatedAt: new Date() }
        : { ...create, updatedAt: new Date() };
      return db.livekitState;
    },
  },
};

const toAdmin = [];
const realLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request.endsWith('config/prisma')) return fakePrisma;
  if (request.endsWith('sockets/bus')) {
    return { emitToAdmin: (event, payload) => toAdmin.push({ event, payload }) };
  }
  return realLoad.call(this, request, ...rest);
};

const usage = require('../src/services/admin/livekit-usage.service');

// ── Fixtures ─────────────────────────────────────────────────────────────────

let seq = 0;
/** A connected call ending [daysAgo] days ago (0 = earlier today). */
function call({ type = 'voice', seconds = 60, daysAgo = 0, status = 'ended' }) {
  seq += 1;
  // A few minutes in the past, whatever the wall clock reads right now —
  // never on the boundary the service's own `[from, now]` window tests.
  const endedAt = new Date(Date.now() - 5 * 60 * 1000 - daysAgo * 86_400_000);
  db.calls.push({ id: `c${seq}`, type, status, durationSeconds: seconds, endedAt });
}

/** The first day of last month — always outside the current month's window. */
function lastMonthCall({ type = 'voice', seconds = 60 }) {
  seq += 1;
  const now = new Date();
  const endedAt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1, 12));
  db.calls.push({ id: `c${seq}`, type, status: 'ended', durationSeconds: seconds, endedAt });
}

let passed = 0;
async function test(name, fn) {
  db.calls.length = 0;
  db.livekitState = null;
  toAdmin.length = 0;
  seq = 0;
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

// ── Tests ────────────────────────────────────────────────────────────────────

(async () => {
  console.log('Before a plan is set');

  await test('usage is unconfigured until the admin saves a plan', async () => {
    const s = await usage.summary();
    assert.strictEqual(s.configured, false);
    assert.ok(s.plans.build);
  });

  console.log('\nSetting the plan');

  const isValidationError = (field) => (err) =>
    err.code === 'VALIDATION_ERROR' && Object.prototype.hasOwnProperty.call(err.details, field);

  await test('an unknown plan is rejected', async () => {
    await assert.rejects(() => usage.setPlan({ plan: 'enterprise' }), isValidationError('plan'));
  });

  await test('out-of-range overrides are rejected', async () => {
    await assert.rejects(
      () => usage.setPlan({ plan: 'build', included_minutes: -1 }),
      isValidationError('included_minutes')
    );
    await assert.rejects(
      () => usage.setPlan({ plan: 'build', rate_per_minute_usd: 50 }),
      isValidationError('rate_per_minute_usd')
    );
    await assert.rejects(
      () => usage.setPlan({ plan: 'build', usd_to_inr: 0 }),
      isValidationError('usd_to_inr')
    );
  });

  await test('build defaults to its preset, and is a hard cap', async () => {
    const r = await usage.setPlan({ plan: 'build' });
    assert.strictEqual(r.includedMinutes, 5000);
    assert.strictEqual(r.ratePerMinuteUsd, null);
    assert.strictEqual(r.hardCap, true);
    assert.strictEqual(toAdmin.length, 1);
    assert.strictEqual(toAdmin[0].event, 'admin:livekit_plan_updated');
  });

  await test('ship and scale default to their own presets, overage priced', async () => {
    const ship = await usage.setPlan({ plan: 'ship' });
    assert.strictEqual(ship.includedMinutes, 150_000);
    assert.strictEqual(ship.ratePerMinuteUsd, 0.0005);
    assert.strictEqual(ship.hardCap, false);

    const scale = await usage.setPlan({ plan: 'scale' });
    assert.strictEqual(scale.includedMinutes, 1_500_000);
    assert.strictEqual(scale.ratePerMinuteUsd, 0.0004);
  });

  await test('an override sticks; switching plan without repeating it keeps it', async () => {
    await usage.setPlan({ plan: 'build', included_minutes: 9000 });
    const again = await usage.setPlan({ plan: 'build' });
    assert.strictEqual(again.includedMinutes, 9000, 'omitting the field must not wipe it');

    const r = await usage.setPlan({ plan: 'custom', included_minutes: null });
    assert.strictEqual(r.includedMinutes, null, 'an explicit null clears it back to the preset');
  });

  console.log('\nUsage, from our own call records');

  await test('minutes are 2x the connected seconds, rounded up to the minute', async () => {
    await usage.setPlan({ plan: 'build' });
    call({ type: 'voice', seconds: 125 }); // ceil(125/60)=3 -> 6 participant-minutes
    call({ type: 'video', seconds: 30 }); // ceil(30/60)=1 -> 2 participant-minutes
    const s = await usage.summary();
    assert.strictEqual(s.usage.voice_minutes, 6);
    assert.strictEqual(s.usage.video_minutes, 2);
    assert.strictEqual(s.usage.total_minutes, 8);
    assert.strictEqual(s.usage.voice_calls, 1);
    assert.strictEqual(s.usage.video_calls, 1);
  });

  await test('a call that never connected (0 seconds) counts for nothing', async () => {
    await usage.setPlan({ plan: 'build' });
    call({ seconds: 0 });
    const s = await usage.summary();
    assert.strictEqual(s.usage.total_minutes, 0);
    assert.strictEqual(s.usage.voice_calls, 0);
  });

  await test('last month is kept separate, not blended into this month', async () => {
    await usage.setPlan({ plan: 'build' });
    call({ seconds: 60 }); // this month: 2 minutes
    lastMonthCall({ seconds: 600 }); // last month: 20 minutes
    const s = await usage.summary();
    assert.strictEqual(s.usage.total_minutes, 2);
    assert.strictEqual(s.previous_month_minutes, 20);
  });

  await test('all time adds this month and every month before it together', async () => {
    await usage.setPlan({ plan: 'build' });
    call({ seconds: 60 }); // this month: 2 minutes
    lastMonthCall({ seconds: 600 }); // last month: 20 minutes
    const s = await usage.summary();
    assert.strictEqual(s.all_time.total_minutes, 22);
    assert.strictEqual(s.all_time.voice_calls, 2);
    assert.ok(s.all_time.since instanceof Date || typeof s.all_time.since === 'string');
  });

  console.log('\nAgainst the allowance');

  await test('remaining and percent used track the included allowance', async () => {
    await usage.setPlan({ plan: 'custom', included_minutes: 100 });
    call({ seconds: 60 * 20 }); // 40 participant-minutes
    const s = await usage.summary();
    assert.strictEqual(s.usage.total_minutes, 40);
    assert.strictEqual(s.remaining_minutes, 60);
    assert.strictEqual(s.percent_used, 40);
  });

  await test('going over the allowance floors remaining at zero', async () => {
    await usage.setPlan({ plan: 'custom', included_minutes: 10 });
    call({ seconds: 60 * 20 }); // 40 participant-minutes
    const s = await usage.summary();
    assert.strictEqual(s.remaining_minutes, 0);
    assert.strictEqual(s.percent_used, 400);
  });

  await test('projection is self-consistent with the same-pace formula', async () => {
    await usage.setPlan({ plan: 'custom', included_minutes: 1000, rate_per_minute_usd: 0.001, usd_to_inr: 90 });
    call({ seconds: 600 });
    const s = await usage.summary();
    const expectedAvg = Math.round((s.usage.total_minutes / s.days_so_far) * 10) / 10;
    const expectedMonthEnd = Math.round(expectedAvg * s.days_in_month);
    assert.strictEqual(s.projection.avg_minutes_per_day, expectedAvg);
    assert.strictEqual(s.projection.month_end_minutes, expectedMonthEnd);
    assert.strictEqual(
      s.projection.will_exceed,
      expectedMonthEnd > s.included_minutes
    );
  });

  await test('a hard-cap plan never prices an overage, even if it will be exceeded', async () => {
    await usage.setPlan({ plan: 'build', included_minutes: 1 });
    call({ seconds: 600 });
    const s = await usage.summary();
    assert.strictEqual(s.hard_cap, true);
    assert.strictEqual(s.rate_per_minute_usd, null);
    assert.strictEqual(s.projection.overage_cost_inr, null);
  });

  await test('a priced plan converts the projected overage to rupees', async () => {
    await usage.setPlan({ plan: 'custom', included_minutes: 1, rate_per_minute_usd: 1, usd_to_inr: 10 });
    call({ seconds: 600 }); // 20 minutes today
    const s = await usage.summary();
    const expectedOverage = Math.max(0, s.projection.month_end_minutes - 1);
    assert.strictEqual(s.projection.overage_minutes, expectedOverage);
    assert.strictEqual(s.projection.overage_cost_inr, Math.round(expectedOverage * 1 * 10 * 100) / 100);
  });

  console.log(`\n${passed} passed`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
