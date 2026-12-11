import { Request, Response } from 'express';
import { CreditChoice, CreditStatus, Prisma, TransactionType } from '@prisma/client';
import { prisma } from '../lib/prisma';
import {
  COIN_META,
  COIN_ORDER,
  computeExchangeAmount,
  computePortfolioUsd,
  getCoinBalanceField,
  getCoinDebtField,
  normalizeCoinType,
  roundCoinAmount,
} from '../lib/metals';
import { ensureTodayMetalRates, rateRecordToMap } from '../services/market-rate.service';
import { coreBackendClient } from '../services/core-backend-client';

async function ensureBankAccount(user: {
  id: string;
  username: string;
  displayName?: string;
}) {
  return prisma.bankAccount.upsert({
    where: { userId: user.id },
    create: {
      userId: user.id,
      username: user.username,
      displayName: user.displayName || user.username,
    },
    update: {
      username: user.username,
      displayName: user.displayName || user.username,
    },
  });
}

function formatRateResponse(rate: Awaited<ReturnType<typeof ensureTodayMetalRates>>) {
  const map = rateRecordToMap(rate);
  return {
    rateDate: rate.rateDate,
    copperPerPoint: rate.copperPerPoint,
    source: rate.source,
    fetchedAt: rate.fetchedAt,
    lockedUntil: rate.lockedUntil,
    metals: COIN_ORDER.map((code) => ({
      code,
      nameSq: COIN_META[code].nameSq,
      symbol: COIN_META[code].symbol,
      usdPerGram: map[code],
    })),
    ratesUsdPerGram: map,
  };
}

export const getMyBankState = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  try {
    const [account, rate, transactions, creditRequests, coreHistory] = await Promise.all([
      ensureBankAccount(req.user),
      ensureTodayMetalRates(false),
      prisma.bankTransaction.findMany({
        where: { userId: req.user.id },
        orderBy: { createdAt: 'desc' },
        take: 100,
      }),
      prisma.creditRequest.findMany({
        where: { userId: req.user.id },
        orderBy: { createdAt: 'desc' },
        take: 50,
      }),
      coreBackendClient.getUserPointsHistory(req.user.id),
    ]);

    const ratesMap = rateRecordToMap(rate);
    const portfolioUsd = computePortfolioUsd(account, ratesMap);
    const debtUsd = computePortfolioUsd(
      {
        copper: account.debtCopper,
        silver: account.debtSilver,
        gold: account.debtGold,
        platinum: account.debtPlatinum,
      },
      ratesMap
    );

    res.status(200).json({
      account: {
        ...account,
        portfolioUsd,
        debtUsd,
      },
      rates: formatRateResponse(rate),
      transactions,
      creditRequests,
      pointsSummary: coreHistory?.user
        ? {
            activePoints: coreHistory.user.activePoints,
            historicalPoints: coreHistory.user.historicalPoints,
            convertedPoints: coreHistory.user.convertedPoints,
            submissionPoints: coreHistory.user.submissionPoints,
            teamPoints: coreHistory.user.teamPoints ?? 0,
            adjustmentPoints: coreHistory.user.adjustmentPoints,
            solvedCount: coreHistory.user.solvedCount,
            teamWinsCount: coreHistory.user.teamWinsCount ?? 0,
          }
        : null,
      pointHistory: coreHistory
        ? {
            submissions: coreHistory.submissions,
            teamAwards: coreHistory.teamAwards ?? [],
            adjustments: coreHistory.adjustments,
            conversions: coreHistory.conversions,
          }
        : null,
    });
  } catch (err: any) {
    console.error('[BankController] getMyBankState error:', err);
    res.status(500).json({ error: 'Failed to load bank account state' });
  }
};

export const getTodayRates = async (_req: Request, res: Response): Promise<void> => {
  try {
    const rate = await ensureTodayMetalRates(false);
    res.status(200).json(formatRateResponse(rate));
  } catch (err: any) {
    console.error('[BankController] getTodayRates error:', err);
    res.status(500).json({ error: 'Failed to load metal rates' });
  }
};

export const convertMyCoins = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  const fromCoin = normalizeCoinType(req.body?.fromCoin);
  const toCoin = normalizeCoinType(req.body?.toCoin);
  const rawAmount = Number(req.body?.amount);

  if (!fromCoin || !toCoin) {
    res.status(400).json({ error: 'Zgjidhni monedha të vlefshme (Bakër, Argjend, Ar, Platin).' });
    return;
  }

  if (fromCoin === toCoin) {
    res.status(400).json({ error: 'Monedha burim dhe monedha destinacion nuk mund të jenë të njëjta.' });
    return;
  }

  if (!Number.isFinite(rawAmount) || rawAmount <= 0) {
    res.status(400).json({ error: 'Shuma për konvertim duhet të jetë më e madhe se 0.' });
    return;
  }

  try {
    const account = await ensureBankAccount(req.user);
    const rate = await ensureTodayMetalRates(false);
    const ratesMap = rateRecordToMap(rate);

    const fromAmount = roundCoinAmount(fromCoin, rawAmount);
    if (fromAmount <= 0) {
      res.status(400).json({ error: 'Shuma është shumë e vogël.' });
      return;
    }

    const { toAmount, unitRate } = computeExchangeAmount(fromCoin, toCoin, fromAmount, ratesMap);
    if (toAmount <= 0) {
      res.status(400).json({
        error: `Shuma ${fromAmount} ${COIN_META[fromCoin].nameSq} është shumë e vogël për t'u kthyer në ${COIN_META[toCoin].nameSq} me kursin e sotëm.`,
      });
      return;
    }

    const fromField = getCoinBalanceField(fromCoin);
    const toField = getCoinBalanceField(toCoin);

    const updated = await prisma.$transaction(async (tx) => {
      const current = await tx.bankAccount.findUnique({ where: { userId: account.userId } });
      if (!current || current[fromField] + 1e-9 < fromAmount) {
        throw new Error(
          `Balancë e pamjaftueshme në ${COIN_META[fromCoin].nameSq}. Keni ${current ? current[fromField] : 0}.`
        );
      }

      const nextFrom = Math.max(0, roundCoinAmount(fromCoin, current[fromField] - fromAmount));
      const nextTo = roundCoinAmount(toCoin, current[toField] + toAmount);

      const saved = await tx.bankAccount.update({
        where: { userId: account.userId },
        data: {
          [fromField]: nextFrom,
          [toField]: nextTo,
        },
      });

      const txRecord = await tx.bankTransaction.create({
        data: {
          userId: account.userId,
          type: TransactionType.COIN_EXCHANGE,
          fromCoin,
          toCoin,
          fromAmount,
          toAmount,
          rateSnapshot: {
            rateDate: rate.rateDate,
            unitRate,
            metalsUsdPerGram: ratesMap,
          } as Prisma.InputJsonValue,
          note: `Këmbim: ${fromAmount} ${COIN_META[fromCoin].nameSq} -> ${toAmount} ${COIN_META[toCoin].nameSq}`,
        },
      });

      return { account: saved, transaction: txRecord };
    });

    res.status(200).json({
      success: true,
      message: `U konvertuan ${fromAmount} ${COIN_META[fromCoin].nameSq} në ${toAmount} ${COIN_META[toCoin].nameSq}.`,
      ...updated,
    });
  } catch (err: any) {
    const msg = err?.message || 'Dështoi konvertimi i monedhave.';
    const status = msg.includes('pamjaftueshme') ? 400 : 500;
    res.status(status).json({ error: msg });
  }
};

export const createCreditRequest = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  const coin = normalizeCoinType(req.body?.coin);
  const rawAmount = Number(req.body?.amount);
  const reason = String(req.body?.reason || '').trim();

  if (!coin) {
    res.status(400).json({ error: 'Zgjidhni monedhën e kredisë (Bakër, Argjend, Ar, Platin).' });
    return;
  }
  if (!Number.isFinite(rawAmount) || rawAmount <= 0 || rawAmount > 1_000_000) {
    res.status(400).json({ error: 'Shuma e kredisë duhet të jetë pozitive.' });
    return;
  }
  if (reason.length < 3) {
    res.status(400).json({ error: 'Ju lutem shkruani arsyen e kërkesës për kredi (min. 3 karaktere).' });
    return;
  }

  try {
    const account = await ensureBankAccount(req.user);
    const amount = roundCoinAmount(coin, rawAmount);

    const request = await prisma.creditRequest.create({
      data: {
        userId: account.userId,
        username: account.username,
        displayName: account.displayName,
        coin,
        amount,
        reason: reason.slice(0, 1000),
        status: CreditStatus.PENDING,
      },
    });

    res.status(201).json({
      success: true,
      message: `Kërkesa për kredi (${amount} ${COIN_META[coin].nameSq}) u dërgua te administratori.`,
      request,
    });
  } catch (err: any) {
    console.error('[BankController] createCreditRequest error:', err);
    res.status(500).json({ error: 'Failed to create credit request' });
  }
};

export const acceptCreditCondition = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  const { id } = req.params;
  const userResponseNote = String(req.body?.responseNote || '').trim();
  const rawDecision = String(req.body?.decision || '').trim().toUpperCase();

  try {
    const existing = await prisma.creditRequest.findUnique({ where: { id } });
    if (!existing || existing.userId !== req.user.id) {
      res.status(404).json({ error: 'Kërkesa për kredi nuk u gjet.' });
      return;
    }

    if (existing.status !== CreditStatus.CONDITION_SET) {
      res.status(400).json({ error: 'Kjo kërkesë nuk ka një ofertë në pritje të përgjigjes suaj.' });
      return;
    }

    let chosen: CreditChoice;
    if (rawDecision === 'DECLINE' || rawDecision === 'REJECT') {
      chosen = CreditChoice.DECLINED;
    } else if (rawDecision === 'INTEREST') {
      if (!existing.offerInterestEnabled) {
        res.status(400).json({ error: 'Banka nuk ka ofruar opsion me normë interesi për këtë kërkesë.' });
        return;
      }
      chosen = CreditChoice.INTEREST;
    } else if (rawDecision === 'ACTIVITY') {
      if (!existing.offerActivityEnabled && !existing.conditionText) {
        res.status(400).json({ error: 'Banka nuk ka ofruar opsion me veprimtari për këtë kërkesë.' });
        return;
      }
      chosen = CreditChoice.ACTIVITY;
    } else {
      // Backward compatibility if caller did not specify decision
      if (existing.offerInterestEnabled && !existing.offerActivityEnabled) {
        chosen = CreditChoice.INTEREST;
      } else {
        chosen = CreditChoice.ACTIVITY;
      }
    }

    if (chosen === CreditChoice.DECLINED) {
      const declinedReq = await prisma.creditRequest.update({
        where: { id },
        data: {
          status: CreditStatus.REJECTED,
          userChoice: CreditChoice.DECLINED,
          userResponseNote: userResponseNote
            ? userResponseNote.slice(0, 1000)
            : 'Studenti e refuzoi ofertën e Bankës.',
          conditionAcceptedAt: new Date(),
        },
      });
      res.status(200).json({
        success: true,
        message: 'Oferta e Bankës u refuzua dhe njoftimi iu dërgua administratorit.',
        request: declinedReq,
      });
      return;
    }

    const updated = await prisma.creditRequest.update({
      where: { id },
      data: {
        status: CreditStatus.CONDITION_ACCEPTED,
        userChoice: chosen,
        userResponseNote: userResponseNote
          ? userResponseNote.slice(0, 1000)
          : chosen === CreditChoice.INTEREST
          ? `Studenti zgjodhi normën e interesit (${existing.interestRatePercent ?? 0}%).`
          : 'Studenti zgjodhi kryerjen e veprimtarisë.',
        conditionAcceptedAt: new Date(),
      },
    });

    res.status(200).json({
      success: true,
      message:
        chosen === CreditChoice.INTEREST
          ? 'Zgjedhja për normën e interesit iu dërgua Bankës.'
          : 'Zgjedhja për veprimtarinë iu dërgua Bankës.',
      request: updated,
    });
  } catch (err: any) {
    console.error('[BankController] acceptCreditCondition error:', err);
    res.status(500).json({ error: 'Failed to respond to credit offer' });
  }
};

export const submitCreditProof = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  const { id } = req.params;
  const proofText = String(req.body?.proofText || '').trim();

  if (proofText.length < 3) {
    res.status(400).json({ error: 'Shkruani provën ose shënimin e përfundimit (min. 3 karaktere).' });
    return;
  }

  try {
    const existing = await prisma.creditRequest.findUnique({ where: { id } });
    if (!existing || existing.userId !== req.user.id) {
      res.status(404).json({ error: 'Kërkesa për kredi nuk u gjet.' });
      return;
    }

    if (
      existing.status !== CreditStatus.AWAITING_PROOF &&
      existing.status !== CreditStatus.CONDITION_ACCEPTED
    ) {
      res.status(400).json({ error: 'Kjo kërkesë nuk është në fazën e dorëzimit të provës.' });
      return;
    }

    const updated = await prisma.creditRequest.update({
      where: { id },
      data: {
        status: CreditStatus.AWAITING_PROOF,
        proofText: proofText.slice(0, 2000),
        proofSubmittedAt: new Date(),
      },
    });

    res.status(200).json({
      success: true,
      message: 'Prova u dërgua te Banka për verifikim para kalimit të shumës.',
      request: updated,
    });
  } catch (err: any) {
    console.error('[BankController] submitCreditProof error:', err);
    res.status(500).json({ error: 'Failed to submit credit proof' });
  }
};

export const repayCredit = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  const { id } = req.params;
  const rawPayAmount = req.body?.amount !== undefined ? Number(req.body.amount) : undefined;

  try {
    const existing = await prisma.creditRequest.findUnique({ where: { id } });
    if (!existing || existing.userId !== req.user.id) {
      res.status(404).json({ error: 'Kredia nuk u gjet.' });
      return;
    }

    if (existing.status !== CreditStatus.APPROVED) {
      res.status(400).json({ error: 'Vetëm kreditë e pranuara mund të shlyhen.' });
      return;
    }

    const totalDue = existing.totalDueAmount ?? 0;
    if (totalDue <= 0) {
      res.status(400).json({ error: 'Kjo kredi nuk ka detyrim shlyerjeje (pa interes/pa kusht).' });
      return;
    }

    const remaining = roundCoinAmount(existing.coin, Math.max(0, totalDue - existing.repaidAmount));
    if (remaining <= 0) {
      res.status(400).json({ error: 'Kjo kredi është shlyer plotësisht.' });
      return;
    }

    const payAmount =
      rawPayAmount !== undefined && Number.isFinite(rawPayAmount) && rawPayAmount > 0
        ? Math.min(remaining, roundCoinAmount(existing.coin, rawPayAmount))
        : remaining;

    const balField = getCoinBalanceField(existing.coin);
    const debtField = getCoinDebtField(existing.coin);

    const result = await prisma.$transaction(async (tx) => {
      const account = await tx.bankAccount.findUnique({ where: { userId: req.user!.id } });
      if (!account || account[balField] + 1e-9 < payAmount) {
        throw new Error(
          `Nuk keni mjaftueshëm ${COIN_META[existing.coin].nameSq} për shlyerje (duhen ${payAmount}).`
        );
      }

      const nextBal = Math.max(0, roundCoinAmount(existing.coin, account[balField] - payAmount));
      const nextDebt = Math.max(0, roundCoinAmount(existing.coin, account[debtField] - payAmount));
      const nextRepaid = roundCoinAmount(existing.coin, existing.repaidAmount + payAmount);
      const isFullyRepaid = nextRepaid + 1e-9 >= totalDue;

      await tx.bankAccount.update({
        where: { userId: account.userId },
        data: {
          [balField]: nextBal,
          [debtField]: nextDebt,
        },
      });

      const updatedReq = await tx.creditRequest.update({
        where: { id: existing.id },
        data: {
          repaidAmount: isFullyRepaid ? totalDue : nextRepaid,
          status: isFullyRepaid ? CreditStatus.REPAID : CreditStatus.APPROVED,
          repaidAt: isFullyRepaid ? new Date() : existing.repaidAt,
        },
      });

      await tx.bankTransaction.create({
        data: {
          userId: account.userId,
          type: TransactionType.CREDIT_REPAYMENT,
          fromCoin: existing.coin,
          toCoin: 'DEBT',
          fromAmount: payAmount,
          toAmount: payAmount,
          note: `Shlyerje kredie (${payAmount} ${COIN_META[existing.coin].nameSq})`,
        },
      });

      return updatedReq;
    });

    res.status(200).json({
      success: true,
      message:
        result.status === CreditStatus.REPAID
          ? 'Kredia u shlye plotësisht!'
          : `U shlyen ${payAmount} ${COIN_META[existing.coin].nameSq} nga kredia.`,
      request: result,
    });
  } catch (err: any) {
    const msg = err?.message || 'Dështoi shlyerja e kredisë.';
    res.status(msg.includes('mjaftueshëm') ? 400 : 500).json({ error: msg });
  }
};
