/** Validasi environment saat start. Aplikasi menolak jalan bila variabel wajib kosong. */
const REQUIRED = ['DATABASE_URL', 'REDIS_URL', 'JWT_SECRET', 'TOTP_ENC_KEY'] as const;

export function validateEnv(env: Record<string, unknown>) {
  const missing = REQUIRED.filter((k) => !env[k]);
  if (missing.length)
    throw new Error(`Environment belum lengkap: ${missing.join(', ')}. Lihat .env.example.`);
  return {
    ...env,
    NODE_ENV: env.NODE_ENV ?? 'development',
    PORT: Number(env.PORT ?? 3000),
    CORS_ORIGINS: String(env.CORS_ORIGINS ?? ''),
    LOG_LEVEL: String(env.LOG_LEVEL ?? 'info'),
  };
}
