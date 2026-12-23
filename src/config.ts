import dotenv from 'dotenv';
dotenv.config();

const getEnv = (key: string, defaultValue?: string): string => {
  const value = process.env[key]?.trim();
  if (!value) {
    if (defaultValue !== undefined) return defaultValue;
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value;
};

export const config = {
  port: parseInt(getEnv('PORT', '5060'), 10),
  nodeEnv: getEnv('NODE_ENV', 'production'),
  databaseUrl: getEnv('DATABASE_URL'),
  redisUrl: process.env.REDIS_URL?.trim() || '',
  jwtSharedSecret: getEnv('JWT_SHARED_SECRET'),
  coreBackendUrl: getEnv('CORE_BACKEND_URL', 'http://192.168.200.13:5000').replace(/\/+$/, ''),
  bankInternalSecret: getEnv('BANK_INTERNAL_SECRET', ''),
  copperPerPoint: Math.max(0.01, Number(getEnv('BANK_COPPER_PER_POINT', '1')) || 1),
  timezone: getEnv('BANK_TIMEZONE', 'Europe/Tirane'),
  corsOrigins: getEnv('CORS_ORIGINS', 'http://192.168.200.12:3000,https://ctf.andigjeta.com')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean),
} as const;
