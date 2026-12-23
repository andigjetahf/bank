import cron from 'node-cron';
import { Prisma, TransactionType } from '@prisma/client';
import { config } from '../config';
import { prisma } from '../lib/prisma';
import { getLocalDateString, getPreviousLocalDateString } from '../lib/timezone';
import { ensureTodayMetalRates, rateRecordToMap } from './market-rate.service';
import { coreBackendClient } from './core-backend-client';
import { processDueScheduledDisbursements } from './credit-disbursement.service';
import { acquireDistributedLock } from '../lib/redis';

let settlementRunning = false;

export async function runDailySettlement(options: {
  settlementDate?: string;
  triggeredBy?: string;
} = {}): Promise<{
  settlementDate: string;
  usersProcessed: number;
  totalPointsConverted: number;
  totalCopperIssued: number;
  alreadySettled: boolean;
}> {
  const settlementDate = options.settlementDate || getPreviousLocalDateString();

  if (settlementRunning) {
    throw new Error('Konvertimi ditor është duke u ekzekutuar tashmë.');
  }

  const settlementLock = await acquireDistributedLock('settlement:daily', 120_000);
  if (!settlementLock.acquired) {
    throw new Error('Konvertimi ditor është duke u ekzekutuar në një tjetër proces.');
  }

  settlementRunning = true;
  try {
    const existingLog = await prisma.dailySettlementLog.findUnique({
      where: { settlementDate },
    });
    if (existingLog && existingLog.status === 'COMPLETED' && !options.triggeredBy) {
      return {
        settlementDate,
        usersProcessed: existingLog.usersProcessed,
        totalPointsConverted: existingLog.totalPointsConverted,
        totalCopperIssued: existingLog.totalCopperIssued,
        alreadySettled: true,
      };
    }

    const rate = await ensureTodayMetalRates(false);
    const rateSnapshot = rateRecordToMap(rate);

    const coreResult = await coreBackendClient.settleDailyPoints(
      settlementDate,
      config.copperPerPoint
    );

    const settledList = Array.isArray(coreResult.allForDate)
      ? coreResult.allForDate
      : Array.isArray(coreResult.settled)
      ? coreResult.settled
      : [];

    await prisma.dailySettlementLog.upsert({
      where: { settlementDate },
      create: {
        settlementDate,
        usersProcessed: existingLog?.usersProcessed ?? 0,
        totalPointsConverted: existingLog?.totalPointsConverted ?? 0,
        totalCopperIssued: existingLog?.totalCopperIssued ?? 0,
        status: 'IN_PROGRESS',
        details: {
          triggeredBy: options.triggeredBy || 'SYSTEM_24H_CRON',
          expectedUsers: settledList.length,
        } as Prisma.InputJsonValue,
      },
      update: {
        status: 'IN_PROGRESS',
        details: {
          triggeredBy: options.triggeredBy || 'SYSTEM_24H_CRON',
          expectedUsers: settledList.length,
        } as Prisma.InputJsonValue,
      },
    });

    let newlyCreditedUsers = 0;
    let newlyConvertedPoints = 0;
    let newlyCopperIssued = 0;

    for (const item of settledList) {
      if (item.pointsConverted <= 0 || item.copperAwarded <= 0) continue;

      // Idempotency guard per user & settlementDate complements the distributed lock against partial retries
      const creditedNow = await prisma.$transaction(async (tx) => {
        const alreadyCredited = await tx.bankTransaction.findFirst({
          where: {
            userId: item.userId,
            type: TransactionType.DAILY_POINTS_CONVERSION,
            note: { contains: `(${settlementDate})` },
          },
          select: { id: true },
        });
        if (alreadyCredited) {
          return false;
        }

        await tx.bankAccount.upsert({
          where: { userId: item.userId },
          create: {
            userId: item.userId,
            username: item.username,
            displayName: item.displayName,
            copper: item.copperAwarded,
            totalConvertedPoints: item.pointsConverted,
            lastConvertedAt: new Date(),
          },
          update: {
            username: item.username,
            displayName: item.displayName,
            copper: { increment: item.copperAwarded },
            totalConvertedPoints: { increment: item.pointsConverted },
            lastConvertedAt: new Date(),
          },
        });

        await tx.bankTransaction.create({
          data: {
            userId: item.userId,
            type: TransactionType.DAILY_POINTS_CONVERSION,
            fromCoin: 'POINTS',
            toCoin: 'COPPER',
            fromAmount: item.pointsConverted,
            toAmount: item.copperAwarded,
            pointsConverted: item.pointsConverted,
            rateSnapshot: {
              settlementDate,
              copperPerPoint: config.copperPerPoint,
              metalsUsdPerGram: rateSnapshot,
            } as Prisma.InputJsonValue,
            note: `Konvertim automatik (${settlementDate}): ${item.pointsConverted} pikë -> ${item.copperAwarded} Bakër`,
            createdById: options.triggeredBy || 'SYSTEM_24H_CRON',
          },
        });

        return true;
      });

      if (creditedNow) {
        newlyCreditedUsers += 1;
        newlyConvertedPoints += item.pointsConverted;
        newlyCopperIssued += item.copperAwarded;
      }
    }

    newlyCopperIssued = Math.round(newlyCopperIssued * 100) / 100;

    const dateTransactions = await prisma.bankTransaction.findMany({
      where: {
        type: TransactionType.DAILY_POINTS_CONVERSION,
        note: { contains: `(${settlementDate})` },
      },
      select: {
        userId: true,
        pointsConverted: true,
        toAmount: true,
      },
    });
    const totalUsersForDate = new Set(dateTransactions.map((t) => t.userId)).size;
    const totalPointsForDate = dateTransactions.reduce((s, t) => s + (t.pointsConverted || 0), 0);
    const totalCopperForDate =
      Math.round(dateTransactions.reduce((s, t) => s + (t.toAmount || 0), 0) * 100) / 100;

    await prisma.dailySettlementLog.upsert({
      where: { settlementDate },
      create: {
        settlementDate,
        usersProcessed: totalUsersForDate,
        totalPointsConverted: totalPointsForDate,
        totalCopperIssued: totalCopperForDate,
        status: 'COMPLETED',
        details: {
          triggeredBy: options.triggeredBy || 'SYSTEM_24H_CRON',
          users: settledList,
        } as Prisma.InputJsonValue,
      },
      update: {
        usersProcessed: totalUsersForDate,
        totalPointsConverted: totalPointsForDate,
        totalCopperIssued: totalCopperForDate,
        status: 'COMPLETED',
        executedAt: new Date(),
        details: {
          triggeredBy: options.triggeredBy || 'SYSTEM_24H_CRON',
          lastBatchUsers: settledList,
        } as Prisma.InputJsonValue,
      },
    });

    console.log(
      `[BankSettlement] Settled ${settlementDate}: +${newlyCreditedUsers} new user(s) (${newlyConvertedPoints} pts -> ${newlyCopperIssued} Bakër), total for date=${totalUsersForDate}`
    );

    return {
      settlementDate,
      usersProcessed: newlyCreditedUsers,
      totalPointsConverted: newlyConvertedPoints,
      totalCopperIssued: newlyCopperIssued,
      alreadySettled: false,
    };
  } finally {
    settlementRunning = false;
    await settlementLock.release();
  }
}

export async function runMidnightBankCycle(): Promise<void> {
  const now = new Date();
  const today = getLocalDateString(now);
  const yesterday = getPreviousLocalDateString(now);

  console.log(`[BankCron] Running 24:00 midnight cycle (settling ${yesterday}, refreshing rates for ${today})...`);
  try {
    await ensureTodayMetalRates(true);
  } catch (err: any) {
    console.error('[BankCron] Failed to refresh daily metal rates:', err?.message || err);
  }

  try {
    await runDailySettlement({ settlementDate: yesterday });
  } catch (err: any) {
    console.error('[BankCron] Failed daily 24:00 point conversion:', err?.message || err);
  }
}

export function startBankScheduler(): void {
  // Ensure today's 24h market rates are locked on startup
  ensureTodayMetalRates(false)
    .then((rate) => {
      console.log(
        `[Bank] Today's metal rates (${rate.rateDate}) loaded from "${rate.source}": Cu=${rate.copperUsdPerGram}, Ag=${rate.silverUsdPerGram}, Au=${rate.goldUsdPerGram}, Pt=${rate.platinumUsdPerGram}`
      );
    })
    .catch((err) => {
      console.warn('[Bank] Initial metal rate fetch warning:', err?.message || err);
    });

  // Run every day at 00:00 (24:00) Europe/Tirane
  cron.schedule(
    '0 0 * * *',
    () => {
      void runMidnightBankCycle();
    },
    { timezone: config.timezone }
  );

  // Check scheduled credit auto-disbursements every 15 seconds
  void processDueScheduledDisbursements().catch(() => null);
  setInterval(() => {
    void processDueScheduledDisbursements().catch(() => null);
  }, 15_000);

  console.log(`[BankCron] Scheduled daily 24:00 (${config.timezone}) market refresh & point conversion.`);
}
