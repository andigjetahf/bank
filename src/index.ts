import dns from 'node:dns';
dns.setDefaultResultOrder('ipv4first');

import express from 'express';
import cors from 'cors';
import { config } from './config';
import { prisma } from './lib/prisma';
import { disconnectRedis, getRedisClient } from './lib/redis';
import bankRoutes from './routes/bank.routes';
import internalRoutes from './routes/internal.routes';
import { startBankScheduler } from './services/settlement.service';

const app = express();
app.set('trust proxy', 1);

app.use(
  cors({
    origin: config.corsOrigins,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Internal-Secret'],
  })
);

app.use(express.json({ limit: '16mb' }));

app.get('/health', (_req, res) => {
  res.status(200).json({
    status: 'ok',
    service: 'ctf-bank-service',
    timezone: config.timezone,
    timestamp: new Date().toISOString(),
  });
});

app.use('/api/bank', bankRoutes);
app.use('/api/internal/bank', internalRoutes);

app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error('[BankServer] Unhandled error:', err);
  const rawStatus = Number(err?.status ?? err?.statusCode);
  const status = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus < 600 ? rawStatus : 500;
  res.status(status).json({ error: err instanceof Error ? err.message : 'Internal server error' });
});

async function main(): Promise<void> {
  getRedisClient();
  startBankScheduler();

  const server = app.listen(config.port, () => {
    console.log(
      `[BankServer] CyberRange Bank Service running on port ${config.port} (${config.nodeEnv}, TZ=${config.timezone})`
    );
  });

  const shutdown = async (signal: string) => {
    console.log(`[BankServer] Received ${signal}. Shutting down...`);
    server.close(async () => {
      await disconnectRedis().catch(() => null);
      await prisma.$disconnect().catch(() => null);
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  console.error('[BankServer] Fatal startup error:', err);
  process.exit(1);
});
