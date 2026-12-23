import { config } from '../config';

export interface CoreUserPointsSnapshot {
  id: string;
  username: string;
  email: string;
  displayName: string;
  role: 'ADMIN' | 'USER';
  level: string;
  team?: 'RED' | 'PURPLE' | 'BLUE' | null;
  isTester?: boolean;
  submissionPoints: number;
  teamPoints?: number;
  adjustmentPoints: number;
  historicalPoints: number;
  convertedPoints: number;
  activePoints: number;
  solvedCount: number;
  teamWinsCount?: number;
}

export type CoreSettlementEntry = {
  userId: string;
  username: string;
  displayName: string;
  pointsConverted: number;
  copperAwarded: number;
};

export interface CoreUserHistorySnapshot {
  user: CoreUserPointsSnapshot;
  submissions: Array<{
    id: string;
    challengeId: string;
    challengeName: string;
    challengeSlug: string;
    verificationMethod: string;
    points: number;
    notes: string | null;
    solvedAt: string;
  }>;
  teamAwards?: Array<{
    id: string;
    projectId: string;
    projectTitle: string;
    team: 'RED' | 'PURPLE' | 'BLUE';
    points: number;
    note: string | null;
    createdAt: string;
  }>;
  adjustments: Array<{
    id: string;
    deltaPoints: number;
    reason: string;
    createdAt: string;
  }>;
  conversions: Array<{
    id: string;
    settlementDate: string;
    pointsConverted: number;
    copperAwarded: number;
    createdAt: string;
  }>;
}

async function fetchCoreInternal<T>(
  path: string,
  init: RequestInit = {},
  timeoutMs = 15000
): Promise<T> {
  const headers = new Headers(init.headers || {});
  if (config.bankInternalSecret) {
    headers.set('x-internal-secret', config.bankInternalSecret);
  }
  if (!headers.has('Content-Type') && init.body) {
    headers.set('Content-Type', 'application/json');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${config.coreBackendUrl}${path}`, {
      ...init,
      headers,
      signal: controller.signal,
    });
    const text = await res.text().catch(() => '');
    let parsed: any = {};
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { error: text.slice(0, 200) };
      }
    }
    if (!res.ok) {
      throw new Error(parsed?.error || `Core-Backend HTTP ${res.status}`);
    }
    return parsed as T;
  } finally {
    clearTimeout(timer);
  }
}

const BANK_USERS_CACHE_TTL_MS = 10_000;
const BANK_STATUS_CACHE_TTL_MS = 3_000;
let cachedBankUsersSnapshot: { data: CoreUserPointsSnapshot[]; expiresAt: number } | null = null;
let inFlightBankUsersSnapshot: Promise<CoreUserPointsSnapshot[]> | null = null;
let cachedBankSystemStatus: {
  data: { maintenanceEnabled: boolean; maintenanceMessage: string | null };
  expiresAt: number;
} | null = null;
let lastKnownBankSystemStatus: {
  maintenanceEnabled: boolean;
  maintenanceMessage: string | null;
} | null = null;

export const coreBackendClient = {
  async getUsersSnapshot(timeoutMs = 5000, useCache = false): Promise<CoreUserPointsSnapshot[]> {
    const now = Date.now();
    if (useCache && cachedBankUsersSnapshot && now < cachedBankUsersSnapshot.expiresAt) {
      return cachedBankUsersSnapshot.data;
    }
    if (useCache && inFlightBankUsersSnapshot) {
      return inFlightBankUsersSnapshot;
    }
    const req = fetchCoreInternal<{ users: CoreUserPointsSnapshot[] }>(
      '/api/internal/bank/users',
      {},
      timeoutMs
    ).then((res) => {
      const list = Array.isArray(res.users) ? res.users : [];
      cachedBankUsersSnapshot = { data: list, expiresAt: Date.now() + BANK_USERS_CACHE_TTL_MS };
      return list;
    });
    if (useCache) {
      inFlightBankUsersSnapshot = req.finally(() => {
        inFlightBankUsersSnapshot = null;
      });
      return inFlightBankUsersSnapshot;
    }
    return req;
  },

  async settleDailyPoints(
    settlementDate: string,
    copperPerPoint: number
  ): Promise<{
    settlementDate: string;
    settled: CoreSettlementEntry[];
    allForDate?: CoreSettlementEntry[];
    totalPointsConverted: number;
  }> {
    return fetchCoreInternal<{
      settlementDate: string;
      settled: CoreSettlementEntry[];
      allForDate?: CoreSettlementEntry[];
      totalPointsConverted: number;
    }>(
      '/api/internal/bank/settle',
      {
        method: 'POST',
        body: JSON.stringify({ settlementDate, copperPerPoint }),
      }
    );
  },

  async getUserPointsHistory(userId: string): Promise<CoreUserHistorySnapshot | null> {
    try {
      return await fetchCoreInternal<CoreUserHistorySnapshot>(
        `/api/internal/bank/users/${encodeURIComponent(userId)}/history`
      );
    } catch {
      return null;
    }
  },

  async getSystemStatus(timeoutMs = 1500): Promise<{
    maintenanceEnabled: boolean;
    maintenanceMessage: string | null;
  }> {
    const now = Date.now();
    if (cachedBankSystemStatus && now < cachedBankSystemStatus.expiresAt) {
      return cachedBankSystemStatus.data;
    }

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(`${config.coreBackendUrl}/api/system/status`, {
          method: 'GET',
          signal: controller.signal,
        });
        if (!res.ok) {
          return lastKnownBankSystemStatus ?? {
            maintenanceEnabled: true,
            maintenanceMessage: 'Platforma po verifikon gjendjen e mirëmbajtjes. Provoni përsëri pas pak.',
          };
        }
        const data = (await res.json()) as {
          maintenanceEnabled?: boolean;
          maintenanceMessage?: string | null;
        };
        const result = {
          maintenanceEnabled: Boolean(data?.maintenanceEnabled),
          maintenanceMessage: data?.maintenanceMessage ?? null,
        };
        cachedBankSystemStatus = { data: result, expiresAt: Date.now() + BANK_STATUS_CACHE_TTL_MS };
        lastKnownBankSystemStatus = result;
        return result;
      } finally {
        clearTimeout(timer);
      }
    } catch {
      return lastKnownBankSystemStatus ?? {
        maintenanceEnabled: true,
        maintenanceMessage: 'Platforma po verifikon gjendjen e mirëmbajtjes. Provoni përsëri pas pak.',
      };
    }
  },
};
