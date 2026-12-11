import https from 'node:https';
import { DailyMetalRate } from '@prisma/client';
import { config } from '../config';
import { MetalRatesMap } from '../lib/metals';
import { getLocalDateString, getNextLocalMidnight } from '../lib/timezone';
import { prisma } from '../lib/prisma';

const TROY_OUNCE_IN_GRAMS = 31.1034768;
const POUND_IN_GRAMS = 453.59237;

const BASELINE_USD_PER_GRAM: MetalRatesMap = {
  COPPER: 0.0095,
  SILVER: 1.02,
  GOLD: 86.5,
  PLATINUM: 31.2,
};

const METAL_BOUNDS: Record<keyof MetalRatesMap, { min: number; max: number }> = {
  COPPER: { min: 0.002, max: 0.08 },
  SILVER: { min: 0.2, max: 5.0 },
  GOLD: { min: 30.0, max: 250.0 },
  PLATINUM: { min: 10.0, max: 120.0 },
};

function inBounds(coin: keyof MetalRatesMap, value: number | null): value is number {
  if (value === null || !Number.isFinite(value)) return false;
  const b = METAL_BOUNDS[coin];
  return value >= b.min && value <= b.max;
}

async function fetchJsonWithTimeout(url: string, timeoutMs = 8000): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        family: 4,
        timeout: timeoutMs,
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          Accept: 'application/json,text/plain,*/*',
          'Accept-Language': 'en-US,en;q=0.9',
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          if (status < 200 || status >= 300) {
            reject(new Error(`HTTP ${status} from ${url}`));
            return;
          }
          try {
            resolve(JSON.parse(body));
          } catch (e: any) {
            reject(new Error(`Invalid JSON from ${url}: ${e?.message || e}`));
          }
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`ETIMEDOUT after ${timeoutMs}ms (${url})`));
    });
    req.on('error', (err: any) => {
      const code = err?.code ? `${err.code}: ` : '';
      reject(new Error(`${code}${err?.message || err}`));
    });
  });
}

async function fetchGoldApiMetal(symbol: 'XAU' | 'XAG' | 'XPT' | 'HG'): Promise<number | null> {
  try {
    const data = await fetchJsonWithTimeout(`https://api.gold-api.com/price/${symbol}`);
    const raw = Number(data?.price);
    if (!Number.isFinite(raw) || raw <= 0) return null;
    if (symbol === 'HG') {
      // HG futures are USD/lb (~4-6), metric ton >1000, otherwise troy oz
      if (raw > 1000) return raw / 1_000_000;
      if (raw < 20) return raw / POUND_IN_GRAMS;
      return raw / TROY_OUNCE_IN_GRAMS;
    }
    return raw / TROY_OUNCE_IN_GRAMS;
  } catch (err: any) {
    console.warn(`[BankMarket] gold-api ${symbol} failed:`, err?.message || err);
    return null;
  }
}

async function fetchYahooFutureMetal(
  ticker: 'GC=F' | 'SI=F' | 'PL=F' | 'HG=F',
  unit: 'oz' | 'lb'
): Promise<number | null> {
  const hosts = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'];
  for (const host of hosts) {
    try {
      const data = await fetchJsonWithTimeout(
        `https://${host}/v8/finance/chart/${encodeURIComponent(ticker)}?interval=1d&range=1d`
      );
      const metaPrice = Number(data?.chart?.result?.[0]?.meta?.regularMarketPrice);
      if (!Number.isFinite(metaPrice) || metaPrice <= 0) continue;
      return unit === 'lb' ? metaPrice / POUND_IN_GRAMS : metaPrice / TROY_OUNCE_IN_GRAMS;
    } catch (err: any) {
      console.warn(`[BankMarket] Yahoo ${host} ${ticker} failed:`, err?.message || err);
    }
  }
  return null;
}

function roundRate(val: number): number {
  return Math.round(val * 1_000_000) / 1_000_000;
}

export async function fetchLiveGlobalMetalRates(): Promise<{
  rates: MetalRatesMap;
  source: string;
  marketPayload: Record<string, unknown>;
}> {
  const prev = await prisma.dailyMetalRate.findFirst({
    orderBy: { fetchedAt: 'desc' },
  });

  const [goldApiAu, goldApiAg, goldApiPt, goldApiCu, yfAu, yfAg, yfPt, yfCu] = await Promise.all([
    fetchGoldApiMetal('XAU'),
    fetchGoldApiMetal('XAG'),
    fetchGoldApiMetal('XPT'),
    fetchGoldApiMetal('HG'),
    fetchYahooFutureMetal('GC=F', 'oz'),
    fetchYahooFutureMetal('SI=F', 'oz'),
    fetchYahooFutureMetal('PL=F', 'oz'),
    fetchYahooFutureMetal('HG=F', 'lb'),
  ]);

  const liveSources: string[] = [];

  const pickRate = (
    coin: keyof MetalRatesMap,
    primary: number | null,
    secondary: number | null,
    prevVal?: number
  ): number => {
    if (inBounds(coin, primary)) {
      liveSources.push(`${coin}:gold-api`);
      return roundRate(primary);
    }
    if (inBounds(coin, secondary)) {
      liveSources.push(`${coin}:yahoo`);
      return roundRate(secondary);
    }
    if (prevVal && inBounds(coin, prevVal)) {
      return roundRate(prevVal);
    }
    return BASELINE_USD_PER_GRAM[coin];
  };

  const rates: MetalRatesMap = {
    COPPER: pickRate('COPPER', yfCu, goldApiCu, prev?.copperUsdPerGram),
    SILVER: pickRate('SILVER', goldApiAg, yfAg, prev?.silverUsdPerGram),
    GOLD: pickRate('GOLD', goldApiAu, yfAu, prev?.goldUsdPerGram),
    PLATINUM: pickRate('PLATINUM', goldApiPt, yfPt, prev?.platinumUsdPerGram),
  };

  const source =
    liveSources.length === 4
      ? 'Bursa Globale Live (Gold-API & COMEX/Yahoo)'
      : liveSources.length > 0
      ? `Bursa Globale Pjesërisht Live (${liveSources.length}/4 live)`
      : prev
      ? 'Kursi i fundit i ruajtur nga Bursa (Offline Fallback)'
      : 'Kursi Referencë i Bursës (Offline Baseline)';

  return {
    rates,
    source,
    marketPayload: {
      liveSources,
      rawUsdPerGram: {
        goldApi: { XAU: goldApiAu, XAG: goldApiAg, XPT: goldApiPt, HG: goldApiCu },
        yahoo: { 'GC=F': yfAu, 'SI=F': yfAg, 'PL=F': yfPt, 'HG=F': yfCu },
      },
    },
  };
}

export function rateRecordToMap(rate: DailyMetalRate): MetalRatesMap {
  return {
    COPPER: rate.copperUsdPerGram,
    SILVER: rate.silverUsdPerGram,
    GOLD: rate.goldUsdPerGram,
    PLATINUM: rate.platinumUsdPerGram,
  };
}

export async function ensureTodayMetalRates(forceRefresh = false): Promise<DailyMetalRate> {
  const now = new Date();
  const today = getLocalDateString(now);

  if (!forceRefresh) {
    const existing = await prisma.dailyMetalRate.findUnique({
      where: { rateDate: today },
    });
    if (existing) {
      return existing;
    }
  }

  const { rates, source, marketPayload } = await fetchLiveGlobalMetalRates();
  const lockedUntil = getNextLocalMidnight(now);

  return prisma.dailyMetalRate.upsert({
    where: { rateDate: today },
    create: {
      rateDate: today,
      copperUsdPerGram: rates.COPPER,
      silverUsdPerGram: rates.SILVER,
      goldUsdPerGram: rates.GOLD,
      platinumUsdPerGram: rates.PLATINUM,
      copperPerPoint: config.copperPerPoint,
      source,
      marketPayload: marketPayload as any,
      lockedUntil,
      fetchedAt: now,
    },
    update: {
      copperUsdPerGram: rates.COPPER,
      silverUsdPerGram: rates.SILVER,
      goldUsdPerGram: rates.GOLD,
      platinumUsdPerGram: rates.PLATINUM,
      copperPerPoint: config.copperPerPoint,
      source,
      marketPayload: marketPayload as any,
      lockedUntil,
      fetchedAt: now,
    },
  });
}
