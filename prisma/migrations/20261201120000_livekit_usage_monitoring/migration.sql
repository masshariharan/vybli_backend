-- The admin's own record of which LiveKit Cloud plan the project is on, and
-- any overrides to its included-minutes allowance and overage rate. See the
-- model comment in schema.prisma for why this is hand-set rather than synced.

-- CreateTable
CREATE TABLE "livekit_monitor_state" (
    "id" TEXT NOT NULL DEFAULT 'livekit',
    "plan" TEXT NOT NULL DEFAULT 'build',
    "includedMinutes" INTEGER,
    "ratePerMinuteUsd" DECIMAL(10,6),
    "usdToInr" DECIMAL(10,4),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "livekit_monitor_state_pkey" PRIMARY KEY ("id")
);
