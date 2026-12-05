import type { PrismaService } from '../../common/prisma/prisma.service';

/// Where a piece of paper for the counter goes: the address and how to
/// talk to the printer there.
export type ReceiptTarget = {
  /// The printer's own id, or null for the branch's default printer.
  id: string | null;
  name: string | null;
  ip: string;
  port: number;
  model: string;
  paperWidth: number;
  language: string;
};

type Db = Pick<PrismaService, 'branch' | 'receiptPrinter'>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/// The branch's default printer — the one on `branches`, from before there
/// was a list. Null when it has no address.
async function branchDefault(db: Db, branchId: string): Promise<ReceiptTarget | null> {
  const b = await db.branch.findUnique({
    where: { id: branchId },
    select: {
      receiptPrinterIp: true,
      receiptPrinterPort: true,
      receiptPrinterModel: true,
      receiptPaperWidth: true,
      receiptPrinterLanguage: true,
    },
  });
  if (!b?.receiptPrinterIp) return null;
  return {
    id: null,
    name: null,
    ip: b.receiptPrinterIp,
    port: b.receiptPrinterPort,
    model: b.receiptPrinterModel,
    paperWidth: b.receiptPaperWidth,
    language: b.receiptPrinterLanguage,
  };
}

const fromRow = (p: {
  id: string;
  name: string;
  printerIp: string | null;
  printerPort: number;
  printerModel: string;
  paperWidth: number;
  language: string;
}): ReceiptTarget | null =>
  p.printerIp
    ? {
        id: p.id,
        name: p.name,
        ip: p.printerIp,
        port: p.printerPort,
        model: p.printerModel,
        paperWidth: p.paperWidth,
        language: p.language,
      }
    : null;

/// The printer a till asked for, or the branch's default.
///
/// A till names its own printer — each of a cafe's three tills has one beside
/// it, and a bill has to come out where it was asked for. A till that names
/// none (an older one, or one not set up yet), or names one that is gone,
/// switched off or has no address, prints where every bill printed before.
export async function receiptTarget(
  db: Db,
  branchId: string,
  printerId?: string | null,
): Promise<ReceiptTarget | null> {
  if (printerId && UUID_RE.test(printerId)) {
    const row = await db.receiptPrinter.findFirst({
      where: { id: printerId, branchId, isActive: true, deletedAt: null },
    });
    const target = row ? fromRow(row) : null;
    if (target) return target;
  }
  return branchDefault(db, branchId);
}

/// Where the courier slip goes: the printer marked for couriers, else the
/// branch's default.
export async function courierTarget(db: Db, branchId: string): Promise<ReceiptTarget | null> {
  const row = await db.receiptPrinter.findFirst({
    where: { branchId, isCourier: true, isActive: true, deletedAt: null, printerIp: { not: null } },
    orderBy: { updatedAt: 'desc' },
  });
  return (row ? fromRow(row) : null) ?? branchDefault(db, branchId);
}
