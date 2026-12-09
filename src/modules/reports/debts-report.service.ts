import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';

/**
 * «Отчёты → Долги»: who owes the branch for bills closed «В долг» at the till,
 * and what came back. A port of the cloud's debts-report.service.ts (same
 * JSON). On the box the rows are the source itself (R9), so it is never behind.
 */
@Injectable()
export class DebtsReportService {
  constructor(private readonly prisma: PrismaService) {}

  async debts(branchId: string, status: 'open' | 'closed' | 'all' = 'open', q?: string) {
    const term = q?.trim();
    const debts = await this.prisma.debt.findMany({
      where: {
        branchId,
        ...(status === 'open' ? { closedAt: null } : status === 'closed' ? { closedAt: { not: null } } : {}),
        ...(term
          ? {
              OR: [
                { debtorName: { contains: term, mode: 'insensitive' } },
                { debtorPhone: { contains: term } },
              ],
            }
          : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: 500,
    });
    const payments = debts.length
      ? await this.prisma.debtPayment.findMany({
          where: { debtId: { in: debts.map((d) => d.id) } },
          orderBy: { createdAt: 'asc' },
        })
      : [];
    const open = await this.prisma.debt.aggregate({
      where: { branchId, closedAt: null },
      _sum: { amount: true, repaidAmount: true },
      _count: { _all: true },
    });
    const owed = Number(open._sum.amount ?? 0) - Number(open._sum.repaidAmount ?? 0);
    return {
      openCount: open._count._all,
      totalOwed: owed.toFixed(2),
      debts: debts.map((d) => ({
        id: d.id,
        orderId: d.orderId,
        orderNumber: d.orderNumber,
        // false — unlinked from its person: the order's debt, owed by nobody yet.
        linked: d.debtorId != null,
        debtorKind: d.debtorKind,
        debtorId: d.debtorId,
        debtorName: d.debtorName,
        debtorPhone: d.debtorPhone,
        amount: d.amount.toFixed(2),
        repaidAmount: d.repaidAmount.toFixed(2),
        remaining: d.amount.sub(d.repaidAmount).toFixed(2),
        note: d.note,
        createdAt: d.createdAt,
        closedAt: d.closedAt,
        payments: payments
          .filter((p) => p.debtId === d.id)
          .map((p) => ({ id: p.id, type: p.type, amount: p.amount.toFixed(2), createdAt: p.createdAt })),
      })),
    };
  }
}
