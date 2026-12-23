import {
  CreditApprovalMode,
  CreditChoice,
  CreditRequest,
  CreditStatus,
  TransactionType,
} from '@prisma/client';
import { prisma } from '../lib/prisma';
import { acquireDistributedLock } from '../lib/redis';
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

  const creditLock = await acquireDistributedLock(`credit:${requestId}`, 30_000);
  if (!creditLock.acquired) {
    throw new Error('Disbursimi i kësaj kredie është duke u procesuar paralelisht. Provoni përsëri.');
  }

  try {
    return await prisma.$transaction(async (tx) => {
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
    if (
      mode === 'CONDITIONAL' &&
      (existing.status === CreditStatus.PENDING ||
        existing.status === CreditStatus.CONDITION_SET ||
        !existing.userChoice ||
        existing.userChoice === CreditChoice.DECLINED)
    ) {
      throw new Error(
        'Studenti nuk e ka konfirmuar ende kushtin e ofertës (CONDITION_SET). Prisni zgjedhjen e studentit përpara disbursimit.'
      );
    }

    const balField = getCoinBalanceField(existing.coin);
    const debtField = getCoinDebtField(existing.coin);

    const isInterestMode =
      mode === 'CONDITIONAL' &&
      existing.offerInterestEnabled &&
      existing.userChoice === CreditChoice.INTEREST &&
      (existing.interestRatePercent ?? 0) > 0;

    const ratePct = isInterestMode ? Math.max(0, Number(existing.interestRatePercent || 0)) : 0;
    const totalDueAmount =
      mode === 'UNCONDITIONAL'
        ? 0
        : isInterestMode
        ? roundCoinAmount(existing.coin, existing.amount * (1 + ratePct / 100))
        : 0;

    const defaultNote =
      mode === 'UNCONDITIONAL'
        ? 'Kredi e pranuar pa kusht (pa normë interesi dhe pa detyrim shlyerjeje).'
        : isInterestMode
        ? `Kredi e miratuar me ${ratePct}% interes (detyrim total: ${totalDueAmount} ${COIN_META[existing.coin].nameSq}).`
        : 'Shuma u kalua pas kushtit/veprimtarisë së zgjedhur (pa detyrim interesi).';

    const now = new Date();
    // Atomic CAS guard (`disbursedAt: null`) inside the SQL transaction prevents double-disbursement even if Redis lock degrades
    const claimed = await tx.creditRequest.updateMany({
      where: {
        id: existing.id,
        disbursedAt: null,
        status: {
          notIn: [CreditStatus.APPROVED, CreditStatus.REPAID, CreditStatus.REJECTED],
        },
      },
      data: {
        status: CreditStatus.APPROVED,
        approvalMode:
          mode === 'UNCONDITIONAL'
            ? CreditApprovalMode.UNCONDITIONAL
            : CreditApprovalMode.CONDITIONAL,
        totalDueAmount,
        disbursedAt: now,
        adminNote: adminNote ? adminNote.slice(0, 1000) : existing.adminNote || defaultNote,
        reviewedById: actorId ?? existing.reviewedById,
        reviewedAt: existing.reviewedAt ?? now,
      },
    });
    if (claimed.count !== 1) {
      throw new Error('Kjo kredi është kaluar tashmë në llogari.');
    }

    await tx.bankAccount.upsert({
      where: { userId: existing.userId },
      create: {
        userId: existing.userId,
        username: existing.username,
        displayName: existing.displayName,
        [balField]: existing.amount,
        ...(totalDueAmount > 0 ? { [debtField]: totalDueAmount } : {}),
      },
      update: {
        [balField]: { increment: existing.amount },
        ...(totalDueAmount > 0 ? { [debtField]: { increment: totalDueAmount } } : {}),
      },
    });

    const updatedReq = await tx.creditRequest.findUniqueOrThrow({ where: { id: existing.id } });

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
  } finally {
    await creditLock.release();
  }
}

export async function processDueScheduledDisbursements(): Promise<number> {
  if (scheduledDisburseRunning) return 0;
  const schedulerLock = await acquireDistributedLock('credit:scheduled-disbursements', 14_000);
  if (!schedulerLock.acquired) return 0;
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
    await schedulerLock.release();
  }
}
