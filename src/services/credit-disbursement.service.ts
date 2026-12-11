import {
  CreditApprovalMode,
  CreditChoice,
  CreditRequest,
  CreditStatus,
  TransactionType,
} from '@prisma/client';
import { prisma } from '../lib/prisma';
import {
  COIN_META,
  getCoinBalanceField,
  getCoinDebtField,
  roundCoinAmount,
} from '../lib/metals';

let scheduledDisburseRunning = false;

export async function disburseCreditRequest(params: {
  requestId: string;
  mode: 'UNCONDITIONAL' | 'CONDITIONAL';
  actorId?: string | null;
  adminNote?: string;
}): Promise<CreditRequest> {
  const { requestId, mode, actorId, adminNote } = params;

  return prisma.$transaction(async (tx) => {
    const existing = await tx.creditRequest.findUnique({ where: { id: requestId } });
    if (!existing) {
      throw new Error('Kërkesa për kredi nuk u gjet.');
    }
    if (existing.disbursedAt || existing.status === CreditStatus.APPROVED || existing.status === CreditStatus.REPAID) {
      throw new Error('Kjo kredi është kaluar tashmë në llogari.');
    }
    if (existing.status === CreditStatus.REJECTED) {
      throw new Error('Kërkesa e refuzuar nuk mund të disbursohet.');
    }

    const balField = getCoinBalanceField(existing.coin);
    const debtField = getCoinDebtField(existing.coin);

    const isInterestMode =
      mode === 'CONDITIONAL' &&
      (existing.userChoice === CreditChoice.INTEREST ||
        (existing.offerInterestEnabled && existing.userChoice !== CreditChoice.ACTIVITY)) &&
      (existing.interestRatePercent ?? 0) > 0;

    const ratePct = isInterestMode ? Math.max(0, Number(existing.interestRatePercent || 0)) : 0;
    const totalDueAmount =
      mode === 'UNCONDITIONAL'
        ? 0
        : isInterestMode
        ? roundCoinAmount(existing.coin, existing.amount * (1 + ratePct / 100))
        : 0;

    const acc = await tx.bankAccount.upsert({
      where: { userId: existing.userId },
      create: {
        userId: existing.userId,
        username: existing.username,
        displayName: existing.displayName,
      },
      update: {},
    });

    const updateAccountData: Record<string, number> = {
      [balField]: roundCoinAmount(existing.coin, acc[balField] + existing.amount),
    };
    if (totalDueAmount > 0) {
      updateAccountData[debtField] = roundCoinAmount(existing.coin, acc[debtField] + totalDueAmount);
    }

    await tx.bankAccount.update({
      where: { userId: existing.userId },
      data: updateAccountData,
    });

    const defaultNote =
      mode === 'UNCONDITIONAL'
        ? 'Kredi e pranuar pa kusht (pa normë interesi dhe pa detyrim shlyerjeje).'
        : isInterestMode
        ? `Kredi e miratuar me ${ratePct}% interes (detyrim total: ${totalDueAmount} ${COIN_META[existing.coin].nameSq}).`
        : 'Shuma u kalua pas kushtit/veprimtarisë së zgjedhur (pa detyrim interesi).';

    const updatedReq = await tx.creditRequest.update({
      where: { id: existing.id },
      data: {
        status: CreditStatus.APPROVED,
        approvalMode:
          mode === 'UNCONDITIONAL'
            ? CreditApprovalMode.UNCONDITIONAL
            : CreditApprovalMode.CONDITIONAL,
        totalDueAmount,
        disbursedAt: new Date(),
        adminNote: adminNote ? adminNote.slice(0, 1000) : existing.adminNote || defaultNote,
        reviewedById: actorId ?? existing.reviewedById,
        reviewedAt: existing.reviewedAt ?? new Date(),
      },
    });

    const txNote =
      mode === 'UNCONDITIONAL'
        ? `Kredi pa kusht (pa interes/detyrim): +${existing.amount} ${COIN_META[existing.coin].nameSq}`
        : isInterestMode
        ? `Disbursim kredie (+${existing.amount} ${COIN_META[existing.coin].nameSq}, me ${ratePct}% interes -> shlyerje ${totalDueAmount})`
        : `Kalim shume (veprimtari e miratuar): +${existing.amount} ${COIN_META[existing.coin].nameSq}`;

    await tx.bankTransaction.create({
      data: {
        userId: existing.userId,
        type: TransactionType.CREDIT_DISBURSED,
        fromCoin: 'BANK_CREDIT',
        toCoin: existing.coin,
        fromAmount: existing.amount,
        toAmount: existing.amount,
        note: adminNote ? `${txNote} — ${adminNote}` : txNote,
        createdById: actorId ?? existing.reviewedById ?? null,
      },
    });

    return updatedReq;
  });
}

export async function processDueScheduledDisbursements(): Promise<number> {
  if (scheduledDisburseRunning) return 0;
  scheduledDisburseRunning = true;
  try {
    const dueRequests = await prisma.creditRequest.findMany({
      where: {
        status: CreditStatus.DISBURSEMENT_SCHEDULED,
        disbursedAt: null,
        autoDisburseAt: { lte: new Date() },
      },
      take: 25,
    });

    let count = 0;
    for (const item of dueRequests) {
      try {
        await disburseCreditRequest({
          requestId: item.id,
          mode: 'CONDITIONAL',
          actorId: item.reviewedById || 'SYSTEM_AUTO_DISBURSE',
          adminNote: item.adminNote || 'Kalim automatik sipas kohës së caktuar nga Banka.',
        });
        count += 1;
      } catch (err: any) {
        console.warn(`[BankDisburseCron] Failed scheduled credit ${item.id}:`, err?.message || err);
      }
    }
    if (count > 0) {
      console.log(`[BankDisburseCron] Automatically disbursed ${count} scheduled credit(s).`);
    }
    return count;
  } finally {
    scheduledDisburseRunning = false;
  }
}
