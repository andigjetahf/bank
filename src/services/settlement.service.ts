import cron from 'node-cron';
import { Prisma, TransactionType } from '@prisma/client';
import { config } from '../config';
import { prisma } from '../lib/prisma';
import { getLocalDateString, getPreviousLocalDateString } from '../lib/timezone';
import { ensureTodayMetalRates, rateRecordToMap } from './market-rate.service';
import { coreBackendClient } from './core-backend-client';
import { processDueScheduledDisbursements } from './credit-disbursement.service';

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

  settlementRunning = true;
  try {
    const rate = await ensureTodayMetalRates(false);
    const rateSnapshot = rateRecordToMap(rate);

    const coreResult = await coreBackendClient.settleDailyPoints(
      settlementDate,
      config.copperPerPoint
    );

    const settledList = Array.isArray(coreResult.settled) ? coreResult.settled : [];
    let totalCopperIssued = 0;

    for (const item of settledList) {
      if (item.pointsConverted <= 0 || item.copperAwarded <= 0) continue;

      await prisma.$transaction(async (tx) => {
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
      });

      totalCopperIssued += item.copperAwarded;
    }

    totalCopperIssued = Math.round(totalCopperIssued * 100) / 100;

    await prisma.dailySettlementLog.upsert({
      where: { settlementDate },
      create: {
        settlementDate,
        usersProcessed: settledList.length,
        totalPointsConverted: coreResult.totalPointsConverted,
        totalCopperIssued,
        status: 'COMPLETED',
        details: {
          triggeredBy: options.triggeredBy || 'SYSTEM_24H_CRON',
          users: settledList,
        } as Prisma.InputJsonValue,
      },
      update: {
        usersProcessed: { increment: settledList.length },
        totalPointsConverted: { increment: coreResult.totalPointsConverted },
        totalCopperIssued: { increment: totalCopperIssued },
        status: 'COMPLETED',
        executedAt: new Date(),
        details: {
          triggeredBy: options.triggeredBy || 'SYSTEM_24H_CRON',
          lastBatchUsers: settledList,
        } as Prisma.InputJsonValue,
      },
    });

    console.log(
      `[BankSettlement] Settled ${settlementDate}: ${settledList.length} user(s), ${coreResult.totalPointsConverted} pts -> ${totalCopperIssued} Bakër`
    );

    return {
      settlementDate,
      usersProcessed: settledList.length,
      totalPointsConverted: coreResult.totalPointsConverted,
      totalCopperIssued,
      alreadySettled: false,
    };
  } finally {
    settlementRunning = false;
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
