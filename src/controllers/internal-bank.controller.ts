import { Request, Response } from 'express';
import {
  CoinType,
  CreditApprovalMode,
  CreditChoice,
  CreditStatus,
  Prisma,
  TransactionType,
} from '@prisma/client';
import { prisma } from '../lib/prisma';
import { computePortfolioUsd } from '../lib/metals';
import { ensureTodayMetalRates, rateRecordToMap } from '../services/market-rate.service';

export const getInternalBankBalances = async (_req: Request, res: Response): Promise<void> => {
  try {
    const [accounts, rate] = await Promise.all([
      prisma.bankAccount.findMany(),
      ensureTodayMetalRates(false),
    ]);

    const ratesMap = rateRecordToMap(rate);
    const items = accounts.map((acc) => ({
      userId: acc.userId,
      username: acc.username,
      copper: acc.copper,
      silver: acc.silver,
      gold: acc.gold,
      platinum: acc.platinum,
      totalConvertedPoints: acc.totalConvertedPoints,
      portfolioUsd: computePortfolioUsd(acc, ratesMap),
    }));

    res.status(200).json({
      rateDate: rate.rateDate,
      ratesUsdPerGram: ratesMap,
      balances: items,
    });
  } catch (err: any) {
    console.error('[BankInternalController] getInternalBankBalances error:', err);
    res.status(500).json({ error: 'Failed to fetch bank balances' });
  }
};

function asDate(val: unknown, fallback = new Date()): Date {
  if (val instanceof Date) return val;
  if (typeof val === 'string' || typeof val === 'number') {
    const d = new Date(val);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return fallback;
}

function asNullableDate(val: unknown): Date | null {
  if (!val) return null;
  const d = new Date(val as string);
  return Number.isNaN(d.getTime()) ? null : d;
}

export const exportBankBackup = async (_req: Request, res: Response): Promise<void> => {
  try {
    const [accounts, dailyRates, transactions, creditRequests, settlementLogs] = await Promise.all([
      prisma.bankAccount.findMany({ orderBy: { createdAt: 'asc' } }),
      prisma.dailyMetalRate.findMany({ orderBy: { rateDate: 'asc' } }),
      prisma.bankTransaction.findMany({ orderBy: { createdAt: 'asc' } }),
      prisma.creditRequest.findMany({ orderBy: { createdAt: 'asc' } }),
      prisma.dailySettlementLog.findMany({ orderBy: { settlementDate: 'asc' } }),
    ]);

    res.status(200).json({
      success: true,
      bank: {
        accounts,
        dailyRates,
        transactions,
        creditRequests,
        settlementLogs,
      },
    });
  } catch (err: any) {
    console.error('[BankInternalController] exportBankBackup error:', err);
    res.status(500).json({ error: 'Failed to export bank backup' });
  }
};

export const restoreBankBackup = async (req: Request, res: Response): Promise<void> => {
  try {
    const { mode: rawMode, bank } = (req.body || {}) as {
      mode?: string;
      bank?: {
        accounts?: any[];
        dailyRates?: any[];
        transactions?: any[];
        creditRequests?: any[];
        settlementLogs?: any[];
      };
    };

    if (!bank || typeof bank !== 'object') {
      res.status(400).json({ error: 'Missing bank backup payload' });
      return;
    }

    const mode = rawMode === 'replace_all' ? 'replace_all' : 'merge';

    await prisma.$transaction(
      async (tx) => {
        if (mode === 'replace_all') {
          await tx.creditRequest.deleteMany({});
          await tx.bankTransaction.deleteMany({});
          await tx.bankAccount.deleteMany({});
          await tx.dailyMetalRate.deleteMany({});
          await tx.dailySettlementLog.deleteMany({});
        }

        const validUserIds = new Set<string>();
        if (mode === 'merge') {
          const existing = await tx.bankAccount.findMany({ select: { userId: true } });
          existing.forEach((a) => validUserIds.add(a.userId));
        }

        for (const a of bank.accounts || []) {
          const userId = String(a.userId);
          const data = {
            username: String(a.username),
            displayName: String(a.displayName || a.username),
            copper: Number(a.copper) || 0,
            silver: Number(a.silver) || 0,
            gold: Number(a.gold) || 0,
            platinum: Number(a.platinum) || 0,
            debtCopper: Number(a.debtCopper) || 0,
            debtSilver: Number(a.debtSilver) || 0,
            debtGold: Number(a.debtGold) || 0,
            debtPlatinum: Number(a.debtPlatinum) || 0,
            totalConvertedPoints: Number(a.totalConvertedPoints) || 0,
            lastConvertedAt: asNullableDate(a.lastConvertedAt),
          };
          await tx.bankAccount.upsert({
            where: { userId },
            create: {
              userId,
              ...data,
              createdAt: asDate(a.createdAt),
            },
            update: data,
          });
          validUserIds.add(userId);
        }

        for (const r of bank.dailyRates || []) {
          const rateDate = String(r.rateDate);
          await tx.dailyMetalRate.upsert({
            where: { rateDate },
            create: {
              id: String(r.id),
              rateDate,
              copperUsdPerGram: Number(r.copperUsdPerGram) || 0,
              silverUsdPerGram: Number(r.silverUsdPerGram) || 0,
              goldUsdPerGram: Number(r.goldUsdPerGram) || 0,
              platinumUsdPerGram: Number(r.platinumUsdPerGram) || 0,
              copperPerPoint: Number(r.copperPerPoint) || 1,
              source: String(r.source || 'backup'),
              marketPayload: (r.marketPayload ?? {}) as Prisma.InputJsonValue,
              lockedUntil: asDate(r.lockedUntil),
              fetchedAt: asDate(r.fetchedAt),
            },
            update: {
              copperUsdPerGram: Number(r.copperUsdPerGram) || 0,
              silverUsdPerGram: Number(r.silverUsdPerGram) || 0,
              goldUsdPerGram: Number(r.goldUsdPerGram) || 0,
              platinumUsdPerGram: Number(r.platinumUsdPerGram) || 0,
              copperPerPoint: Number(r.copperPerPoint) || 1,
              source: String(r.source || 'backup'),
              marketPayload: (r.marketPayload ?? {}) as Prisma.InputJsonValue,
              lockedUntil: asDate(r.lockedUntil),
            },
          });
        }

        for (const t of bank.transactions || []) {
          const userId = String(t.userId);
          if (!validUserIds.has(userId)) continue;
          const type = Object.values(TransactionType).includes(t.type)
            ? (t.type as TransactionType)
            : TransactionType.DAILY_POINTS_CONVERSION;
          await tx.bankTransaction.upsert({
            where: { id: String(t.id) },
            create: {
              id: String(t.id),
              userId,
              type,
              fromCoin: t.fromCoin ?? null,
              toCoin: t.toCoin ?? null,
              fromAmount: Number(t.fromAmount) || 0,
              toAmount: Number(t.toAmount) || 0,
              rateSnapshot: (t.rateSnapshot ?? {}) as Prisma.InputJsonValue,
              pointsConverted: Number(t.pointsConverted) || 0,
              note: t.note ?? null,
              createdById: t.createdById ?? null,
              createdAt: asDate(t.createdAt),
            },
            update: {
              note: t.note ?? null,
            },
          });
        }

        for (const cr of bank.creditRequests || []) {
          const userId = String(cr.userId);
          if (!validUserIds.has(userId)) continue;
          const coin = Object.values(CoinType).includes(cr.coin)
            ? (cr.coin as CoinType)
            : CoinType.COPPER;
          const status = Object.values(CreditStatus).includes(cr.status)
            ? (cr.status as CreditStatus)
            : CreditStatus.PENDING;
          const approvalMode =
            cr.approvalMode && Object.values(CreditApprovalMode).includes(cr.approvalMode)
              ? (cr.approvalMode as CreditApprovalMode)
              : null;
          const userChoice =
            cr.userChoice && Object.values(CreditChoice).includes(cr.userChoice)
              ? (cr.userChoice as CreditChoice)
              : null;

          const data = {
            username: String(cr.username),
            displayName: String(cr.displayName || cr.username),
            coin,
            amount: Number(cr.amount) || 0,
            reason: String(cr.reason || ''),
            status,
            approvalMode,
            offerInterestEnabled: Boolean(cr.offerInterestEnabled),
            interestRatePercent:
              cr.interestRatePercent !== null && cr.interestRatePercent !== undefined
                ? Number(cr.interestRatePercent)
                : null,
            autoDisburseDelayMinutes:
              cr.autoDisburseDelayMinutes !== null && cr.autoDisburseDelayMinutes !== undefined
                ? Number(cr.autoDisburseDelayMinutes)
                : null,
            autoDisburseAt: asNullableDate(cr.autoDisburseAt),
            repaymentDueDate: asNullableDate(cr.repaymentDueDate),
            offerActivityEnabled: Boolean(cr.offerActivityEnabled),
            conditionText: cr.conditionText ?? null,
            conditionDueDate: asNullableDate(cr.conditionDueDate),
            conditionChallengeSlug: cr.conditionChallengeSlug ?? null,
            userChoice,
            userResponseNote: cr.userResponseNote ?? null,
            conditionAcceptedAt: asNullableDate(cr.conditionAcceptedAt),
            proofText: cr.proofText ?? null,
            proofSubmittedAt: asNullableDate(cr.proofSubmittedAt),
            totalDueAmount: Number(cr.totalDueAmount) || 0,
            disbursedAt: asNullableDate(cr.disbursedAt),
            adminNote: cr.adminNote ?? null,
            reviewedById: cr.reviewedById ?? null,
            reviewedAt: asNullableDate(cr.reviewedAt),
            repaidAmount: Number(cr.repaidAmount) || 0,
            repaidAt: asNullableDate(cr.repaidAt),
          };

          await tx.creditRequest.upsert({
            where: { id: String(cr.id) },
            create: {
              id: String(cr.id),
              userId,
              ...data,
              createdAt: asDate(cr.createdAt),
            },
            update: data,
          });
        }

        for (const sl of bank.settlementLogs || []) {
          const settlementDate = String(sl.settlementDate);
          await tx.dailySettlementLog.upsert({
            where: { settlementDate },
            create: {
              id: String(sl.id),
              settlementDate,
              usersProcessed: Number(sl.usersProcessed) || 0,
              totalPointsConverted: Number(sl.totalPointsConverted) || 0,
              totalCopperIssued: Number(sl.totalCopperIssued) || 0,
              status: String(sl.status || 'SUCCESS'),
              details: (sl.details ?? {}) as Prisma.InputJsonValue,
              executedAt: asDate(sl.executedAt),
            },
            update: {
              usersProcessed: Number(sl.usersProcessed) || 0,
              totalPointsConverted: Number(sl.totalPointsConverted) || 0,
              totalCopperIssued: Number(sl.totalCopperIssued) || 0,
              status: String(sl.status || 'SUCCESS'),
              details: (sl.details ?? {}) as Prisma.InputJsonValue,
            },
          });
        }
      },
      { timeout: 45_000 }
    );

    res.status(200).json({
      success: true,
      mode,
      counts: {
        accounts: bank.accounts?.length ?? 0,
        dailyRates: bank.dailyRates?.length ?? 0,
        transactions: bank.transactions?.length ?? 0,
        creditRequests: bank.creditRequests?.length ?? 0,
        settlementLogs: bank.settlementLogs?.length ?? 0,
      },
    });
  } catch (err: any) {
    console.error('[BankInternalController] restoreBankBackup error:', err);
    res.status(500).json({
      error: 'Failed to restore bank backup',
      details: err?.message,
    });
  }
};
