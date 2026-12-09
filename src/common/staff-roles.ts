import { Prisma, PrismaClient } from '@prisma/client';

/**
 * Роли сотрудника рядом с именем (Rasul, 9 Dec 2026): «Айна · Официант» в
 * выборе, кому записать долг, кому аванс, и в журнале. Отдаём коды ролей
 * (WAITER, CASHIER, свои роли компании) — касса и кабинет переводят их так же,
 * как экран «Сотрудники». Поле всегда необязательное: старая касса его не
 * читает, новая со старым боксом показывает одно имя.
 */

/** Активные роли этого филиала и роли на всю компанию (без филиала). */
export function staffRoleWhere(branchId: string): Prisma.UserRoleWhereInput {
  return {
    isActive: true,
    OR: [{ branchId }, { branchId: null, tenantId: { not: null } }],
  };
}

/** Prisma `select` для userRoles: имена ролей в порядке назначения. */
export function staffRoleSelect(branchId: string) {
  return {
    where: staffRoleWhere(branchId),
    orderBy: { createdAt: 'asc' as const },
    select: { role: { select: { name: true } } },
  };
}

/** Имена ролей без повторов (одна роль бывает и в филиале, и на компанию). */
export function roleNamesOf(rows: { role: { name: string } | null }[] | undefined): string[] {
  const out: string[] = [];
  for (const r of rows ?? []) {
    const name = r.role?.name;
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

type RolesReader = Pick<PrismaClient, 'userRole'>;

/** Роли многих людей одним запросом — без N+1. */
export async function staffRolesByUser(
  prisma: RolesReader,
  branchId: string,
  userIds: (string | null | undefined)[],
): Promise<Map<string, string[]>> {
  const ids = [...new Set(userIds.filter((id): id is string => !!id))];
  const by = new Map<string, string[]>();
  if (ids.length === 0) return by;
  const rows = await prisma.userRole.findMany({
    where: { userId: { in: ids }, ...staffRoleWhere(branchId) },
    orderBy: { createdAt: 'asc' },
    select: { userId: true, role: { select: { name: true } } },
  });
  for (const r of rows) {
    const list = by.get(r.userId) ?? [];
    if (r.role?.name && !list.includes(r.role.name)) list.push(r.role.name);
    by.set(r.userId, list);
  }
  return by;
}
