import { rawDb as db } from '@/lib/db';
import { TEST_PRACTICE_SQL } from './test-practice';

/**
 * Empties all tables of the test database, like global-setup.ts. Files that create their own data call it before
 * and after their tests, so tests in other files that count rows see an empty database whatever the file order.
 */
export async function resetDatabase() {
  const name = new URL(process.env.DATABASE_URL!).pathname.slice(1);
  if (!name.endsWith('_test')) throw new Error(`Refusing to empty ${name}`);
  const tables = await db.$queryRaw<
    { tablename: string }[]
  >`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename NOT IN ('_prisma_migrations', 'Plan')`;
  await db.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(', ')} CASCADE`);
  await db.$executeRawUnsafe(TEST_PRACTICE_SQL);
}

/**
 * Empties the database and puts the test practice on «Unlimited», for files that create more signed patients than the
 * Freemium limit allows (10 since 2026-12-23). Limits themselves are tested in plans.test.ts.
 */
export async function resetDatabaseUnlimited() {
  await resetDatabase();
  await db.$executeRawUnsafe(`UPDATE "Practice" SET "planId" = 'unlimited' WHERE "id" = 'prc_test'`);
}
