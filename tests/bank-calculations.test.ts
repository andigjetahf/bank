import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeExchangeAmount,
  computePortfolioUsd,
  normalizeCoinType,
  roundCoinAmount,
} from '../src/lib/metals';

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = 'postgresql://test:test@localhost:5432/test';
process.env.JWT_SHARED_SECRET = 'test-jwt-secret';

const mockAccountState = {
  userId: 'u-1',
  username: 'andi',
  displayName: 'Andi',
  copper: 100,
  silver: 0,
  gold: 0,
  platinum: 0,
  debtCopper: 0,
  debtSilver: 0,
  debtGold: 0,
  debtPlatinum: 0,
};

let currentCreditReq: any = null;
const createdTxs: any[] = [];

const mockBankPrisma: any = {
  $transaction: async (fn: (tx: any) => Promise<any>) =>
    fn({
      creditRequest: {
        findUnique: async () => currentCreditReq,
        findUniqueOrThrow: async () => currentCreditReq,
        update: async ({ data }: any) => {
          currentCreditReq = { ...currentCreditReq, ...data };
          return currentCreditReq;
        },
        updateMany: async ({ where, data }: any) => {
          if (
            !currentCreditReq ||
            (where?.id && currentCreditReq.id !== where.id) ||
            (where?.disbursedAt === null && currentCreditReq.disbursedAt !== null) ||
            (where?.status?.notIn && where.status.notIn.includes(currentCreditReq.status))
          ) {
            return { count: 0 };
          }
          currentCreditReq = { ...currentCreditReq, ...data };
          return { count: 1 };
        },
      },
      bankAccount: {
        upsert: async ({ update }: any) => {
          if (update && typeof update === 'object') {
            for (const [key, val] of Object.entries(update) as Array<[string, any]>) {
              if (val && typeof val === 'object' && typeof val.increment === 'number') {
                (mockAccountState as any)[key] = ((mockAccountState as any)[key] || 0) + val.increment;
              } else if (typeof val === 'number') {
                (mockAccountState as any)[key] = val;
              }
            }
          }
          return mockAccountState;
        },
        update: async ({ data }: any) => {
          Object.assign(mockAccountState, data);
          return mockAccountState;
        },
      },
      bankTransaction: {
        create: async ({ data }: any) => {
          createdTxs.push(data);
          return data;
        },
      },
    }),
};

(globalThis as any).__bankPrisma = mockBankPrisma;

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { disburseCreditRequest } = require('../src/services/credit-disbursement.service') as typeof import('../src/services/credit-disbursement.service');

test('normalizeCoinType and roundCoinAmount handle Albanian aliases and precision', () => {
  assert.equal(normalizeCoinType('Bakër'), 'COPPER');
  assert.equal(normalizeCoinType('cu'), 'COPPER');
  assert.equal(normalizeCoinType('argjend'), 'SILVER');
  assert.equal(normalizeCoinType('ar'), 'GOLD');
  assert.equal(normalizeCoinType('platin'), 'PLATINUM');
  assert.equal(normalizeCoinType('bitcoin'), null);

  assert.equal(roundCoinAmount('COPPER', 12.3456), 12.35);
  assert.equal(roundCoinAmount('GOLD', 0.12345678), 0.123457);
});

test('computeExchangeAmount and computePortfolioUsd calculate accurate rates and USD totals', () => {
  const rates = {
    COPPER: 0.01,
    SILVER: 1.0,
    GOLD: 80.0,
    PLATINUM: 32.0,
  };

  const ex = computeExchangeAmount('COPPER', 'SILVER', 250, rates);
  assert.equal(ex.unitRate, 0.01);
  assert.equal(ex.toAmount, 2.5);

  const usd = computePortfolioUsd(
    { copper: 100, silver: 2.5, gold: 0.1, platinum: 0 },
    rates
  );
  assert.equal(usd, 11.5);

  assert.throws(() =>
    computeExchangeAmount('COPPER', 'GOLD', 10, { ...rates, GOLD: 0 })
  );

  // Micro round-trip exchange must never inflate value via rounding arbitrage
  const toCopper = computeExchangeAmount('SILVER', 'COPPER', 0.000047, rates);
  assert.equal(toCopper.toAmount, 0);
  const loopBack = computeExchangeAmount('COPPER', 'SILVER', toCopper.toAmount, rates);
  assert.equal(loopBack.toAmount, 0);
});

test('disburseCreditRequest applies interest debt on conditional interest loans and zero debt on unconditional loans', async () => {
  mockAccountState.copper = 100;
  mockAccountState.debtCopper = 0;
  createdTxs.length = 0;

  currentCreditReq = {
    id: 'cred-1',
    userId: 'u-1',
    username: 'andi',
    displayName: 'Andi',
    coin: 'COPPER',
    amount: 200,
    status: 'CONDITION_ACCEPTED',
    offerInterestEnabled: true,
    interestRatePercent: 15,
    userChoice: 'INTEREST',
    disbursedAt: null,
    adminNote: null,
    reviewedById: 'admin-1',
    reviewedAt: null,
  };

  const interestLoan = await disburseCreditRequest({
    requestId: 'cred-1',
    mode: 'CONDITIONAL',
    actorId: 'admin-1',
  });

  assert.equal(interestLoan.status, 'APPROVED');
  assert.equal(interestLoan.totalDueAmount, 230); // 200 + 15%
  assert.equal(mockAccountState.copper, 300);
  assert.equal(mockAccountState.debtCopper, 230);

  currentCreditReq = {
    id: 'cred-2',
    userId: 'u-1',
    username: 'andi',
    displayName: 'Andi',
    coin: 'COPPER',
    amount: 50,
    status: 'PENDING',
    offerInterestEnabled: false,
    interestRatePercent: null,
    userChoice: null,
    disbursedAt: null,
    adminNote: null,
    reviewedById: 'admin-1',
    reviewedAt: null,
  };

  const grant = await disburseCreditRequest({
    requestId: 'cred-2',
    mode: 'UNCONDITIONAL',
    actorId: 'admin-1',
  });

  assert.equal(grant.status, 'APPROVED');
  assert.equal(grant.totalDueAmount, 0);
  assert.equal(mockAccountState.copper, 350);
  assert.equal(mockAccountState.debtCopper, 230);

  // Attempting to disburse the same request a second time must fail atomically
  await assert.rejects(
    () =>
      disburseCreditRequest({
        requestId: 'cred-2',
        mode: 'UNCONDITIONAL',
        actorId: 'admin-1',
      }),
    /kaluar tashmë/
  );
  assert.equal(mockAccountState.copper, 350);

  // Conditional request still in CONDITION_SET (before student confirmation) must be blocked
  currentCreditReq = {
    id: 'cred-3',
    userId: 'u-1',
    username: 'andi',
    displayName: 'Andi',
    coin: 'COPPER',
    amount: 100,
    status: 'CONDITION_SET',
    offerInterestEnabled: true,
    interestRatePercent: 20,
    userChoice: null,
    disbursedAt: null,
    adminNote: null,
    reviewedById: 'admin-1',
    reviewedAt: null,
  };

  await assert.rejects(
    () =>
      disburseCreditRequest({
        requestId: 'cred-3',
        mode: 'CONDITIONAL',
        actorId: 'admin-1',
      }),
    /CONDITION_SET/
  );
  assert.equal(mockAccountState.copper, 350);
  assert.equal(mockAccountState.debtCopper, 230);

  // Activity choice must disburse zero interest debt even if offerInterestEnabled was true
  currentCreditReq = {
    id: 'cred-4',
    userId: 'u-1',
    username: 'andi',
    displayName: 'Andi',
    coin: 'COPPER',
    amount: 100,
    status: 'CONDITION_ACCEPTED',
    offerInterestEnabled: true,
    interestRatePercent: 20,
    userChoice: 'ACTIVITY',
    disbursedAt: null,
    adminNote: null,
    reviewedById: 'admin-1',
    reviewedAt: null,
  };

  const activityLoan = await disburseCreditRequest({
    requestId: 'cred-4',
    mode: 'CONDITIONAL',
    actorId: 'admin-1',
  });
  assert.equal(activityLoan.status, 'APPROVED');
  assert.equal(activityLoan.totalDueAmount, 0);
  assert.equal(mockAccountState.copper, 450);
  assert.equal(mockAccountState.debtCopper, 230);
});
