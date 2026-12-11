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

export const coreBackendClient = {
  async getUsersSnapshot(timeoutMs = 5000): Promise<CoreUserPointsSnapshot[]> {
    const res = await fetchCoreInternal<{ users: CoreUserPointsSnapshot[] }>(
      '/api/internal/bank/users',
      {},
      timeoutMs
    );
    return Array.isArray(res.users) ? res.users : [];
  },

  async settleDailyPoints(
    settlementDate: string,
    copperPerPoint: number
  ): Promise<{ settled: CoreSettlementEntry[]; totalPointsConverted: number }> {
    return fetchCoreInternal<{ settled: CoreSettlementEntry[]; totalPointsConverted: number }>(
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
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(`${config.coreBackendUrl}/api/system/status`, {
          method: 'GET',
          signal: controller.signal,
        });
        if (!res.ok) {
          return { maintenanceEnabled: false, maintenanceMessage: null };
        }
        const data = (await res.json()) as {
          maintenanceEnabled?: boolean;
          maintenanceMessage?: string | null;
        };
        return {
          maintenanceEnabled: Boolean(data?.maintenanceEnabled),
          maintenanceMessage: data?.maintenanceMessage ?? null,
        };
      } finally {
        clearTimeout(timer);
      }
    } catch {
      return { maintenanceEnabled: false, maintenanceMessage: null };
    }
  },
};
