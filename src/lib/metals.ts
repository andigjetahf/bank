import { CoinType } from '@prisma/client';

export const COIN_ORDER: CoinType[] = ['COPPER', 'SILVER', 'GOLD', 'PLATINUM'];

export const COIN_META: Record<
  CoinType,
  {
    code: CoinType;
    nameSq: string;
    symbol: string;
    decimals: number;
  }
> = {
  COPPER: { code: 'COPPER', nameSq: 'Bakër', symbol: 'Cu', decimals: 2 },
  SILVER: { code: 'SILVER', nameSq: 'Argjend', symbol: 'Ag', decimals: 6 },
  GOLD: { code: 'GOLD', nameSq: 'Ar', symbol: 'Au', decimals: 6 },
  PLATINUM: { code: 'PLATINUM', nameSq: 'Platin', symbol: 'Pt', decimals: 6 },
};

export type MetalRatesMap = {
  COPPER: number;
  SILVER: number;
  GOLD: number;
  PLATINUM: number;
};

export function normalizeCoinType(raw: unknown): CoinType | null {
  if (typeof raw !== 'string') return null;
  const upper = raw.trim().toUpperCase();
  if (upper === 'COPPER' || upper === 'BAKER' || upper === 'BAKËR' || upper === 'CU') {
    return 'COPPER';
  }
  if (upper === 'SILVER' || upper === 'ARGJEND' || upper === 'AG') {
    return 'SILVER';
  }
  if (upper === 'GOLD' || upper === 'AR' || upper === 'AU') {
    return 'GOLD';
  }
  if (upper === 'PLATINUM' || upper === 'PLATIN' || upper === 'PT') {
    return 'PLATINUM';
  }
  return null;
}

export function roundCoinAmount(coin: CoinType, amount: number): number {
  const decimals = COIN_META[coin].decimals;
  const factor = Math.pow(10, decimals);
  return Math.round(amount * factor) / factor;
}

export function floorCoinAmount(coin: CoinType, amount: number): number {
  const decimals = COIN_META[coin].decimals;
  const factor = Math.pow(10, decimals);
  // Small epsilon avoids float representation loss (e.g. 2.4999999999999996 -> 2.50) while preventing upward rounding
  return Math.floor(amount * factor + 1e-12) / factor;
}

export function getCoinBalanceField(
  coin: CoinType
): 'copper' | 'silver' | 'gold' | 'platinum' {
  switch (coin) {
    case 'COPPER':
      return 'copper';
    case 'SILVER':
      return 'silver';
    case 'GOLD':
      return 'gold';
    case 'PLATINUM':
      return 'platinum';
  }
}

export function getCoinDebtField(
  coin: CoinType
): 'debtCopper' | 'debtSilver' | 'debtGold' | 'debtPlatinum' {
  switch (coin) {
    case 'COPPER':
      return 'debtCopper';
    case 'SILVER':
      return 'debtSilver';
    case 'GOLD':
      return 'debtGold';
    case 'PLATINUM':
      return 'debtPlatinum';
  }
}

export function computePortfolioUsd(
  balances: { copper: number; silver: number; gold: number; platinum: number },
  rates: MetalRatesMap
): number {
  const total =
    balances.copper * rates.COPPER +
    balances.silver * rates.SILVER +
    balances.gold * rates.GOLD +
    balances.platinum * rates.PLATINUM;
  return Math.round(total * 10000) / 10000;
}

export function computeExchangeAmount(
  fromCoin: CoinType,
  toCoin: CoinType,
  fromAmount: number,
  rates: MetalRatesMap
): { toAmount: number; unitRate: number } {
  const fromUsd = rates[fromCoin];
  const toUsd = rates[toCoin];
  if (!fromUsd || !toUsd || fromUsd <= 0 || toUsd <= 0) {
    throw new Error('Kursi i metaleve nuk është i vlefshëm');
  }
  const unitRate = fromUsd / toUsd;
  const rawToAmount = fromAmount * unitRate;
  return {
    toAmount: floorCoinAmount(toCoin, rawToAmount),
    unitRate,
  };
}
