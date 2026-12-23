import { Request, Response } from 'express';
import { CreditApprovalMode, CreditStatus, TransactionType } from '@prisma/client';
import { prisma } from '../lib/prisma';
import {
  COIN_META,
  computePortfolioUsd,
  getCoinBalanceField,
  normalizeCoinType,
  roundCoinAmount,
} from '../lib/metals';
import { getLocalDateString } from '../lib/timezone';
import { ensureTodayMetalRates, rateRecordToMap } from '../services/market-rate.service';
import { runDailySettlement } from '../services/settlement.service';
import { coreBackendClient } from '../services/core-backend-client';
import { disburseCreditRequest } from '../services/credit-disbursement.service';
import { acquireDistributedLock } from '../lib/redis';

export const getAdminBankOverview = async (_req: Request, res: Response): Promise<void> => {
  try {
    const [
      rate,
      accounts,
      pendingCount,
      conditionSetCount,
      conditionAcceptedCount,
      awaitingProofCount,
      scheduledDisbursementCount,
      approvedCreditsCount,
      transactionsCount,
      settlementLogs,
    ] = await Promise.all([
      ensureTodayMetalRates(false),
      prisma.bankAccount.findMany(),
      prisma.creditRequest.count({ where: { status: CreditStatus.PENDING } }),
      prisma.creditRequest.count({ where: { status: CreditStatus.CONDITION_SET } }),
      prisma.creditRequest.count({ where: { status: CreditStatus.CONDITION_ACCEPTED } }),
      prisma.creditRequest.count({ where: { status: CreditStatus.AWAITING_PROOF } }),
      prisma.creditRequest.count({ where: { status: CreditStatus.DISBURSEMENT_SCHEDULED } }),
      prisma.creditRequest.count({ where: { status: CreditStatus.APPROVED } }),
      prisma.bankTransaction.count(),
      prisma.dailySettlementLog.findMany({ orderBy: { executedAt: 'desc' }, take: 30 }),
    ]);

    const ratesMap = rateRecordToMap(rate);
    let totalCopper = 0;
    let totalSilver = 0;
    let totalGold = 0;
    let totalPlatinum = 0;
    let totalWealthUsd = 0;

    for (const acc of accounts) {
      totalCopper += acc.copper;
      totalSilver += acc.silver;
      totalGold += acc.gold;
      totalPlatinum += acc.platinum;
      totalWealthUsd += computePortfolioUsd(acc, ratesMap);
    }

    res.status(200).json({
      totalAccounts: accounts.length,
      pendingCreditsCount: pendingCount,
      conditionSetCount,
      conditionAcceptedCount,
      awaitingProofCount,
      scheduledDisbursementCount,
      actionableCreditsCount: pendingCount + conditionAcceptedCount + awaitingProofCount,
      approvedCreditsCount,
      transactionsCount,
      totals: {
        copper: Math.round(totalCopper * 100) / 100,
        silver: Math.round(totalSilver * 1_000_000) / 1_000_000,
        gold: Math.round(totalGold * 1_000_000) / 1_000_000,
        platinum: Math.round(totalPlatinum * 1_000_000) / 1_000_000,
        wealthUsd: Math.round(totalWealthUsd * 10000) / 10000,
      },
      todayRate: rate,
      settlementLogs,
    });
  } catch (err: any) {
    console.error('[BankAdminController] getAdminBankOverview error:', err);
    res.status(500).json({ error: 'Failed to retrieve bank admin overview' });
  }
};

export const listAdminUsersWithBank = async (_req: Request, res: Response): Promise<void> => {
  try {
    const [coreUsers, accounts, rate, creditGroups] = await Promise.all([
      coreBackendClient.getUsersSnapshot().catch(() => []),
      prisma.bankAccount.findMany(),
      ensureTodayMetalRates(false),
      prisma.creditRequest.groupBy({
        by: ['userId', 'status'],
        _count: { _all: true },
      }),
    ]);

    const ratesMap = rateRecordToMap(rate);
    const accountMap = new Map(accounts.map((a) => [a.userId, a]));
    const creditCountMap = new Map<string, { pending: number; activeDebtCredits: number }>();

    for (const cg of creditGroups) {
      const prev = creditCountMap.get(cg.userId) ?? { pending: 0, activeDebtCredits: 0 };
      if (
        cg.status === CreditStatus.PENDING ||
        cg.status === CreditStatus.CONDITION_ACCEPTED ||
        cg.status === CreditStatus.AWAITING_PROOF
      ) {
        prev.pending += cg._count._all;
      }
      if (cg.status === CreditStatus.APPROVED) {
        prev.activeDebtCredits += cg._count._all;
      }
      creditCountMap.set(cg.userId, prev);
    }

    const mergedIds = new Set<string>();
    const combined: any[] = [];

    for (const cu of coreUsers) {
      mergedIds.add(cu.id);
      const acc = accountMap.get(cu.id);
      const balances = {
        copper: acc?.copper ?? 0,
        silver: acc?.silver ?? 0,
        gold: acc?.gold ?? 0,
        platinum: acc?.platinum ?? 0,
      };
      const debt = {
        copper: acc?.debtCopper ?? 0,
        silver: acc?.debtSilver ?? 0,
        gold: acc?.debtGold ?? 0,
        platinum: acc?.debtPlatinum ?? 0,
      };
      const counts = creditCountMap.get(cu.id) ?? { pending: 0, activeDebtCredits: 0 };
      combined.push({
        userId: cu.id,
        username: cu.username,
        displayName: cu.displayName,
        email: cu.email,
        role: cu.role,
        level: cu.level,
        team: cu.team ?? null,
        activePoints: cu.activePoints,
        historicalPoints: cu.historicalPoints,
        convertedPoints: Math.max(cu.convertedPoints, acc?.totalConvertedPoints ?? 0),
        teamPoints: cu.teamPoints ?? 0,
        solvedCount: cu.solvedCount,
        teamWinsCount: cu.teamWinsCount ?? 0,
        balances,
        debt,
        portfolioUsd: computePortfolioUsd(balances, ratesMap),
        debtUsd: computePortfolioUsd(debt, ratesMap),
        lastConvertedAt: acc?.lastConvertedAt ?? null,
        pendingCredits: counts.pending,
        activeDebtCredits: counts.activeDebtCredits,
      });
    }

    for (const acc of accounts) {
      if (mergedIds.has(acc.userId)) continue;
      const balances = {
        copper: acc.copper,
        silver: acc.silver,
        gold: acc.gold,
        platinum: acc.platinum,
      };
      const debt = {
        copper: acc.debtCopper,
        silver: acc.debtSilver,
        gold: acc.debtGold,
        platinum: acc.debtPlatinum,
      };
      const counts = creditCountMap.get(acc.userId) ?? { pending: 0, activeDebtCredits: 0 };
      combined.push({
        userId: acc.userId,
        username: acc.username,
        displayName: acc.displayName,
        email: '',
        role: 'USER',
        level: 'Easy',
        activePoints: 0,
        historicalPoints: acc.totalConvertedPoints,
        convertedPoints: acc.totalConvertedPoints,
        solvedCount: 0,
        balances,
        debt,
        portfolioUsd: computePortfolioUsd(balances, ratesMap),
        debtUsd: computePortfolioUsd(debt, ratesMap),
        lastConvertedAt: acc.lastConvertedAt,
        pendingCredits: counts.pending,
        activeDebtCredits: counts.activeDebtCredits,
      });
    }

    combined.sort((a, b) => b.portfolioUsd - a.portfolioUsd || b.historicalPoints - a.historicalPoints);
    res.status(200).json(combined);
  } catch (err: any) {
    console.error('[BankAdminController] listAdminUsersWithBank error:', err);
    res.status(500).json({ error: 'Failed to load bank users' });
  }
};

export const getAdminUserBankHistory = async (req: Request, res: Response): Promise<void> => {
  const { userId } = req.params;
  try {
    const [account, transactions, creditRequests, coreHistory] = await Promise.all([
      prisma.bankAccount.findUnique({ where: { userId } }),
      prisma.bankTransaction.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        take: 150,
      }),
      prisma.creditRequest.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        take: 50,
      }),
      coreBackendClient.getUserPointsHistory(userId),
    ]);

    res.status(200).json({
      account,
      transactions,
      creditRequests,
      pointsSummary: coreHistory?.user ?? null,
      submissions: coreHistory?.submissions ?? [],
      teamAwards: coreHistory?.teamAwards ?? [],
      adjustments: coreHistory?.adjustments ?? [],
      conversions: coreHistory?.conversions ?? [],
    });
  } catch (err: any) {
    console.error('[BankAdminController] getAdminUserBankHistory error:', err);
    res.status(500).json({ error: 'Failed to retrieve user bank history' });
  }
};

export const adjustUserCoinBalance = async (req: Request, res: Response): Promise<void> => {
  const { userId } = req.params;
  const coin = normalizeCoinType(req.body?.coin);
  const mode = req.body?.mode === 'DEDUCT' || req.body?.mode === 'SET' ? req.body.mode : 'ADD';
  const rawAmount = Number(req.body?.amount);
  const reason = String(req.body?.reason || '').trim().slice(0, 500);
  const username = String(req.body?.username || userId).trim();
  const displayName = String(req.body?.displayName || username).trim();

  if (!coin) {
    res.status(400).json({ error: 'Monedha duhet të jetë Bakër, Argjend, Ar ose Platin.' });
    return;
  }
  if (!Number.isFinite(rawAmount) || rawAmount < 0) {
    res.status(400).json({ error: 'Shuma duhet të jetë numër >= 0.' });
    return;
  }

  const accountLock = await acquireDistributedLock(`account:${userId}`, 15_000);
  if (!accountLock.acquired) {
    res.status(409).json({
      error: 'Bilanci i këtij përdoruesi është duke u përditësuar paralelisht. Provoni përsëri.',
    });
    return;
  }

  try {
    const amount = roundCoinAmount(coin, rawAmount);
    const field = getCoinBalanceField(coin);

    const updated = await prisma.$transaction(async (tx) => {
      await tx.bankAccount.upsert({
        where: { userId },
        create: { userId, username, displayName },
        update: {},
      });

      // Row-level lock prevents concurrent lost updates on balance adjustments
      await tx.$queryRaw`SELECT "userId" FROM bank_accounts WHERE "userId" = ${userId} FOR UPDATE`;
      const existing = await tx.bankAccount.findUniqueOrThrow({ where: { userId } });

      const currentVal = existing[field];
      const nextVal =
        mode === 'ADD'
          ? roundCoinAmount(coin, currentVal + amount)
          : mode === 'DEDUCT'
          ? Math.max(0, roundCoinAmount(coin, currentVal - amount))
          : amount;

      const delta = roundCoinAmount(coin, nextVal - currentVal);

      const saved = await tx.bankAccount.update({
        where: { userId },
        data: { [field]: nextVal },
      });

      await tx.bankTransaction.create({
        data: {
          userId,
          type: TransactionType.ADMIN_ADJUSTMENT,
          fromCoin: delta < 0 ? coin : 'ADMIN',
          toCoin: delta >= 0 ? coin : 'ADMIN',
          fromAmount: Math.abs(delta),
          toAmount: Math.abs(delta),
          note:
            reason ||
            `Rregullim nga Admini (${mode}): ${currentVal} -> ${nextVal} ${COIN_META[coin].nameSq}`,
          createdById: req.user?.id ?? null,
        },
      });

      return saved;
    });

    res.status(200).json({
      success: true,
      message: `Bilanci në ${COIN_META[coin].nameSq} u përditësua me sukses.`,
      account: updated,
    });
  } catch (err: any) {
    console.error('[BankAdminController] adjustUserCoinBalance error:', err);
    res.status(500).json({ error: 'Failed to adjust coin balance' });
  } finally {
    await accountLock.release();
  }
};

export const listAdminCreditRequests = async (req: Request, res: Response): Promise<void> => {
  try {
    const rawStatus = String(req.query.status || 'ALL').trim().toUpperCase();
    const validStatuses = new Set<string>([
      'PENDING',
      'CONDITION_SET',
      'CONDITION_ACCEPTED',
      'AWAITING_PROOF',
      'DISBURSEMENT_SCHEDULED',
      'APPROVED',
      'REJECTED',
      'REPAID',
    ]);
    const whereClause = validStatuses.has(rawStatus)
      ? { status: rawStatus as CreditStatus }
      : {};

    const requests = await prisma.creditRequest.findMany({
      where: whereClause,
      orderBy: [{ createdAt: 'desc' }],
      take: 250,
    });

    res.status(200).json(requests);
  } catch (err: any) {
    console.error('[BankAdminController] listAdminCreditRequests error:', err);
    res.status(500).json({ error: 'Failed to retrieve credit requests' });
  }
};

export const approveCreditRequest = async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  const adminNote = String(req.body?.adminNote || '').trim();

  try {
    const existing = await prisma.creditRequest.findUnique({ where: { id } });
    if (!existing) {
      res.status(404).json({ error: 'Kërkesa për kredi nuk u gjet.' });
      return;
    }

    if (existing.status === CreditStatus.CONDITION_SET) {
      res.status(400).json({
        error:
          'Studenti nuk e ka konfirmuar ende ofertën me kusht (CONDITION_SET). Prisni zgjedhjen e studentit përpara miratimit.',
      });
      return;
    }

    if (
      existing.status !== CreditStatus.PENDING &&
      existing.status !== CreditStatus.CONDITION_ACCEPTED &&
      existing.status !== CreditStatus.AWAITING_PROOF &&
      existing.status !== CreditStatus.DISBURSEMENT_SCHEDULED
    ) {
      res.status(400).json({ error: `Kjo kërkesë është tashmë në gjendjen ${existing.status}.` });
      return;
    }

    const mode: 'UNCONDITIONAL' | 'CONDITIONAL' =
      existing.status === CreditStatus.PENDING ? 'UNCONDITIONAL' : 'CONDITIONAL';

    const result = await disburseCreditRequest({
      requestId: id,
      mode,
      actorId: req.user?.id ?? null,
      adminNote: adminNote || undefined,
    });

    res.status(200).json({
      success: true,
      message:
        mode === 'UNCONDITIONAL'
          ? `Kërkesa u pranua pa kusht! ${existing.amount} ${COIN_META[existing.coin].nameSq} u shtuan në llogarinë e ${existing.displayName} (pa interes/detyrim).`
          : `Shuma prej ${existing.amount} ${COIN_META[existing.coin].nameSq} u kalua te ${existing.displayName}.`,
      request: result,
    });
  } catch (err: any) {
    console.error('[BankAdminController] approveCreditRequest error:', err);
    res.status(500).json({ error: err?.message || 'Failed to approve credit request' });
  }
};

export const rejectCreditRequest = async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  const adminNote = String(req.body?.adminNote || '').trim();

  try {
    const existing = await prisma.creditRequest.findUnique({ where: { id } });
    if (!existing) {
      res.status(404).json({ error: 'Kërkesa për kredi nuk u gjet.' });
      return;
    }

    if (existing.status === CreditStatus.APPROVED || existing.status === CreditStatus.REPAID || existing.disbursedAt) {
      res.status(400).json({ error: 'Kredia e kaluar tashmë nuk mund të refuzohet.' });
      return;
    }

    const updated = await prisma.creditRequest.update({
      where: { id },
      data: {
        status: CreditStatus.REJECTED,
        adminNote:
          (adminNote ? adminNote.slice(0, 1000) : '') || 'Kërkesa për kredi u refuzua nga administratori.',
        reviewedById: req.user?.id ?? null,
        reviewedAt: new Date(),
      },
    });

    res.status(200).json({
      success: true,
      message: 'Kërkesa për kredi u refuzua.',
      request: updated,
    });
  } catch (err: any) {
    console.error('[BankAdminController] rejectCreditRequest error:', err);
    res.status(500).json({ error: 'Failed to reject credit request' });
  }
};

export const setCreditCondition = async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  const offerInterestEnabled = Boolean(req.body?.offerInterestEnabled);
  const offerActivityEnabled = Boolean(
    req.body?.offerActivityEnabled !== undefined
      ? req.body.offerActivityEnabled
      : Boolean(String(req.body?.conditionText || '').trim())
  );

  const rawRate = Number(req.body?.interestRatePercent);
  const interestRatePercent =
    offerInterestEnabled && Number.isFinite(rawRate) && rawRate >= 0 ? Math.min(500, rawRate) : null;

  const rawDelay = Number(req.body?.autoDisburseDelayMinutes);
  const autoDisburseDelayMinutes =
    offerInterestEnabled && Number.isFinite(rawDelay) && rawDelay >= 0
      ? Math.round(rawDelay)
      : offerInterestEnabled
      ? 0
      : null;

  const rawAutoAt = req.body?.autoDisburseAt ? new Date(String(req.body.autoDisburseAt)) : null;
  const rawRepayDue = req.body?.repaymentDueDate ? new Date(String(req.body.repaymentDueDate)) : null;

  const conditionText = String(req.body?.conditionText || '').trim();
  const adminNote = String(req.body?.adminNote || '').trim();
  const conditionChallengeSlug = String(req.body?.conditionChallengeSlug || '').trim() || null;
  const rawDueDate = req.body?.conditionDueDate ? new Date(String(req.body.conditionDueDate)) : null;

  if (!offerInterestEnabled && !offerActivityEnabled) {
    res.status(400).json({
      error: 'Aktivizoni të paktën njërën nga opsionet: Normë Interesi ose Veprimtari/Kusht.',
    });
    return;
  }

  if (offerInterestEnabled && (interestRatePercent === null || !Number.isFinite(interestRatePercent))) {
    res.status(400).json({ error: 'Vendosni normën e interesit në përqindje (p.sh. 10).' });
    return;
  }

  if (offerActivityEnabled && conditionText.length < 3) {
    res.status(400).json({ error: 'Shkruani veprimtarinë/kushtin që duhet të kryejë studenti (min. 3 karaktere).' });
    return;
  }

  try {
    const existing = await prisma.creditRequest.findUnique({ where: { id } });
    if (!existing) {
      res.status(404).json({ error: 'Kërkesa për kredi nuk u gjet.' });
      return;
    }

    if (existing.status === CreditStatus.APPROVED || existing.status === CreditStatus.REPAID || existing.disbursedAt) {
      res.status(400).json({ error: 'Kredia është aprovuar tashmë.' });
      return;
    }

    const totalDuePreview =
      offerInterestEnabled && interestRatePercent !== null
        ? roundCoinAmount(existing.coin, existing.amount * (1 + interestRatePercent / 100))
        : 0;

    const updated = await prisma.creditRequest.update({
      where: { id },
      data: {
        status: CreditStatus.CONDITION_SET,
        approvalMode: CreditApprovalMode.CONDITIONAL,
        offerInterestEnabled,
        interestRatePercent: offerInterestEnabled ? interestRatePercent : null,
        autoDisburseDelayMinutes: offerInterestEnabled ? autoDisburseDelayMinutes : null,
        autoDisburseAt:
          offerInterestEnabled && rawAutoAt && !isNaN(rawAutoAt.getTime()) ? rawAutoAt : null,
        repaymentDueDate:
          offerInterestEnabled && rawRepayDue && !isNaN(rawRepayDue.getTime()) ? rawRepayDue : null,
        offerActivityEnabled,
        conditionText: offerActivityEnabled ? conditionText.slice(0, 1000) : null,
        conditionChallengeSlug: offerActivityEnabled ? conditionChallengeSlug : null,
        conditionDueDate:
          offerActivityEnabled && rawDueDate && !isNaN(rawDueDate.getTime()) ? rawDueDate : null,
        totalDueAmount: totalDuePreview,
        userChoice: null,
        userResponseNote: null,
        conditionAcceptedAt: null,
        proofText: null,
        proofSubmittedAt: null,
        adminNote: adminNote ? adminNote.slice(0, 1000) : existing.adminNote,
        reviewedById: req.user?.id ?? null,
        reviewedAt: new Date(),
      },
    });

    res.status(200).json({
      success: true,
      message: `Kushti/oferta u dërgua te studenti ${existing.displayName}.`,
      request: updated,
    });
  } catch (err: any) {
    console.error('[BankAdminController] setCreditCondition error:', err);
    res.status(500).json({ error: 'Failed to set credit condition' });
  }
};

export const decideCreditDisbursement = async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  const action = String(req.body?.action || '').trim().toUpperCase();
  const adminNote = String(req.body?.adminNote || '').trim();
  const rawDelay =
    req.body?.autoDisburseDelayMinutes !== undefined
      ? Number(req.body.autoDisburseDelayMinutes)
      : undefined;
  const rawAutoAt = req.body?.autoDisburseAt ? new Date(String(req.body.autoDisburseAt)) : null;

  if (action !== 'DISBURSE_NOW' && action !== 'SCHEDULE_AUTO' && action !== 'AWAIT_PROOF') {
    res.status(400).json({ error: 'Veprim i pavlefshëm (DISBURSE_NOW, SCHEDULE_AUTO ose AWAIT_PROOF).' });
    return;
  }

  try {
    const existing = await prisma.creditRequest.findUnique({ where: { id } });
    if (!existing) {
      res.status(404).json({ error: 'Kërkesa për kredi nuk u gjet.' });
      return;
    }

    if (
      existing.disbursedAt ||
      existing.status === CreditStatus.APPROVED ||
      existing.status === CreditStatus.REPAID ||
      existing.status === CreditStatus.REJECTED
    ) {
      res.status(400).json({ error: `Kjo kërkesë është mbyllur (${existing.status}).` });
      return;
    }

    if (
      existing.status === CreditStatus.PENDING ||
      existing.status === CreditStatus.CONDITION_SET
    ) {
      res.status(400).json({
        error:
          'Studenti nuk e ka konfirmuar ende ofertën me kusht (CONDITION_SET). Prisni përgjigjen e studentit përpara kalimit të shumës.',
      });
      return;
    }

    if (action === 'DISBURSE_NOW') {
      const result = await disburseCreditRequest({
        requestId: id,
        mode: existing.approvalMode === CreditApprovalMode.UNCONDITIONAL ? 'UNCONDITIONAL' : 'CONDITIONAL',
        actorId: req.user?.id ?? null,
        adminNote: adminNote || undefined,
      });
      res.status(200).json({
        success: true,
        message: `Shuma prej ${existing.amount} ${COIN_META[existing.coin].nameSq} u dërgua menjëherë te ${existing.displayName}.`,
        request: result,
      });
      return;
    }

    if (action === 'AWAIT_PROOF') {
      const updated = await prisma.creditRequest.update({
        where: { id },
        data: {
          status: CreditStatus.AWAITING_PROOF,
          adminNote: adminNote
            ? adminNote.slice(0, 1000)
            : 'Banka po pret dorëzimin e provës nga studenti para kalimit të shumës.',
          reviewedById: req.user?.id ?? null,
          reviewedAt: new Date(),
        },
      });
      res.status(200).json({
        success: true,
        message: `Kërkesa u kalua në pritje të provës nga ${existing.displayName}.`,
        request: updated,
      });
      return;
    }

    // SCHEDULE_AUTO
    let targetDate: Date | null = null;
    if (rawAutoAt && !isNaN(rawAutoAt.getTime())) {
      targetDate = rawAutoAt;
    } else if (rawDelay !== undefined && Number.isFinite(rawDelay) && rawDelay > 0) {
      targetDate = new Date(Date.now() + Math.round(rawDelay) * 60_000);
    } else if (existing.autoDisburseAt && existing.autoDisburseAt.getTime() > Date.now()) {
      targetDate = existing.autoDisburseAt;
    } else if ((existing.autoDisburseDelayMinutes ?? 0) > 0) {
      targetDate = new Date(Date.now() + (existing.autoDisburseDelayMinutes ?? 0) * 60_000);
    }

    if (!targetDate || targetDate.getTime() <= Date.now()) {
      const result = await disburseCreditRequest({
        requestId: id,
        mode: 'CONDITIONAL',
        actorId: req.user?.id ?? null,
        adminNote: adminNote || 'Kalim automatik i menjëhershëm.',
      });
      res.status(200).json({
        success: true,
        message: `Shuma u kalua automatikisht te ${existing.displayName}.`,
        request: result,
      });
      return;
    }

    const scheduled = await prisma.creditRequest.update({
      where: { id },
      data: {
        status: CreditStatus.DISBURSEMENT_SCHEDULED,
        autoDisburseAt: targetDate,
        adminNote: adminNote
          ? adminNote.slice(0, 1000)
          : `Kalimi automatik i shumës u planifikua për ${targetDate.toISOString()}.`,
        reviewedById: req.user?.id ?? null,
        reviewedAt: new Date(),
      },
    });

    res.status(200).json({
      success: true,
      message: `Kalimi automatik i shumës u programua për ${targetDate.toLocaleString('sq-AL')}.`,
      request: scheduled,
    });
  } catch (err: any) {
    console.error('[BankAdminController] decideCreditDisbursement error:', err);
    res.status(500).json({ error: err?.message || 'Failed to decide credit disbursement' });
  }
};

export const listAdminTransactions = async (_req: Request, res: Response): Promise<void> => {
  try {
    const transactions = await prisma.bankTransaction.findMany({
      orderBy: { createdAt: 'desc' },
      take: 250,
      include: {
        account: {
          select: { username: true, displayName: true },
        },
      },
    });
    res.status(200).json(transactions);
  } catch (err: any) {
    console.error('[BankAdminController] listAdminTransactions error:', err);
    res.status(500).json({ error: 'Failed to retrieve bank transactions' });
  }
};

export const refreshRatesNow = async (_req: Request, res: Response): Promise<void> => {
  try {
    const rate = await ensureTodayMetalRates(true);
    res.status(200).json({
      success: true,
      message: `Kursi ditor u përditësua (${rate.source}). Cu: $${rate.copperUsdPerGram.toFixed(
        5
      )}/g, Ag: $${rate.silverUsdPerGram.toFixed(2)}/g, Au: $${rate.goldUsdPerGram.toFixed(
        2
      )}/g, Pt: $${rate.platinumUsdPerGram.toFixed(2)}/g.`,
      rate,
    });
  } catch (err: any) {
    console.error('[BankAdminController] refreshRatesNow error:', err);
    res.status(500).json({ error: err?.message || 'Failed to refresh metal market rates' });
  }
};

export const runSettlementNow = async (req: Request, res: Response): Promise<void> => {
  try {
    const stamp = new Date().toISOString().slice(11, 19).replace(/:/g, '');
    const manualDate = `${getLocalDateString()}-manual-${stamp}`;
    const result = await runDailySettlement({
      settlementDate: manualDate,
      triggeredBy: req.user?.username || 'ADMIN_MANUAL',
    });

    res.status(200).json({
      success: true,
      message: `Konvertimi u krye: ${result.usersProcessed} përdorues, ${result.totalPointsConverted} pikë -> ${result.totalCopperIssued} Bakër.`,
      ...result,
    });
  } catch (err: any) {
    console.error('[BankAdminController] runSettlementNow error:', err);
    res.status(500).json({ error: err?.message || 'Failed to run daily settlement' });
  }
};
