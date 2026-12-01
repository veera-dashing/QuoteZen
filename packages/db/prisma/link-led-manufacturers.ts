/**
 * One-off repair: link every LED product to its manufacturer by vendor name.
 *
 * The seed links `led_products.manufacturer_id` from `vendor` (U0 backfill), but a schema populated
 * without running the seed (e.g. the live `mahendra` schema) has every product unlinked — so
 * manufacturer priority ranking, manufacturer search and manufacturer freight rules do nothing.
 *
 * Only fills products that are NOT linked yet and whose vendor matches a manufacturer name
 * (case-insensitive). Never changes an existing link. Idempotent.
 *
 *   pnpm --filter @quotezen/db link:manufacturers            → dry run: shows what would change
 *   pnpm --filter @quotezen/db link:manufacturers -- --apply → writes, in one transaction, + one admin-audit row
 *
 * The target schema comes from DATABASE_URL (packages/db/.env) — check it before --apply.
 */
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();
const apply = process.argv.includes('--apply');

const main = async (): Promise<void> => {
  const schema = /schema=([^&]+)/.exec(process.env.DATABASE_URL ?? '')?.[1] ?? '(default)';
  const manufacturers = await prisma.manufacturer.findMany();
  const byName = new Map(manufacturers.map((m) => [m.name.trim().toLowerCase(), m]));
  const unlinked = await prisma.ledProduct.findMany({
    where: { manufacturerId: null },
    select: { id: true, model: true, vendor: true },
    orderBy: { id: 'asc' },
  });

  const plan = new Map<string, bigint[]>(); // manufacturer name → product ids
  const noMatch: Array<{ id: bigint; model: string; vendor: string | null }> = [];
  for (const p of unlinked) {
    const m = byName.get((p.vendor ?? '').trim().toLowerCase());
    if (!m) {
      noMatch.push(p);
      continue;
    }
    plan.set(m.name, [...(plan.get(m.name) ?? []), p.id]);
  }

  console.log(`Schema: ${schema} — ${apply ? 'APPLY' : 'dry run (add --apply to write)'}`);
  console.log(`Unlinked LED products: ${unlinked.length}`);
  for (const [name, ids] of plan) console.log(`  → ${name}: ${ids.length}`);
  if (noMatch.length > 0) {
    console.log(`  No manufacturer matches the vendor (left unlinked): ${noMatch.length}`);
    for (const p of noMatch.slice(0, 20)) console.log(`    #${p.id} ${p.model} (vendor: ${p.vendor ?? '—'})`);
  }
  if (!apply || plan.size === 0) return;

  const admin = await prisma.user.findFirst({ where: { role: { name: 'admin' }, isActive: true }, orderBy: { id: 'asc' } });
  await prisma.$transaction(async (tx) => {
    for (const [name, ids] of plan) {
      const m = byName.get(name.toLowerCase())!;
      await tx.ledProduct.updateMany({ where: { id: { in: ids }, manufacturerId: null }, data: { manufacturerId: m.id } });
    }
    if (admin) {
      await tx.adminAuditLog.create({
        data: {
          userId: admin.id,
          tableName: 'led-products',
          recordId: null,
          action: 'update',
          changes: {
            _reason: 'link-led-manufacturers: manufacturerId filled from vendor name',
            linked: Object.fromEntries([...plan].map(([n, ids]) => [n, ids.length])),
          },
        },
      });
    }
  });
  const left = await prisma.ledProduct.count({ where: { manufacturerId: null } });
  console.log(`Done. LED products still unlinked: ${left}`);
};

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
