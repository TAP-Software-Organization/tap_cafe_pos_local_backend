import { BadRequestException, Injectable } from '@nestjs/common';
import {
  PrinterStatus,
  blockingFault,
  probeStatus,
} from '../kitchen/escpos-printer';
import { PrismaService } from '../../common/prisma/prisma.service';
import { RequestContext } from '../../common/types/request-context';
import { UpdateBranchSettingsDto } from './dto/update-settings.dto';

/// Branch-level knobs the manager owns: the service charge, the discount
/// guardrail, and where receipts print. Small enough not to need a screen of
/// its own on the backend, but it has to be reachable — the service charge was
/// already wired into every total and there was no way to set it.
@Injectable()
export class SettingsService {
  constructor(private readonly prisma: PrismaService) {}

  async get(ctx: RequestContext) {
    const branch = await this.prisma.branch.findUniqueOrThrow({
      where: { id: ctx.branchId },
      select: {
        id: true,
        name: true,
        serviceTaxPercent: true,
        maxOrderDiscountPercent: true,
        receiptPrinterIp: true,
        receiptPrinterLanguage: true,
        receiptPrinterPort: true,
      },
    });
    return { ...branch, serviceTaxPercent: branch.serviceTaxPercent ?? 0 };
  }

  /// Live condition of the receipt printer, for the console's test button.
  /// A branch with no receipt printer has nothing to ask.
  async testReceiptPrinter(
    ctx: RequestContext,
  ): Promise<PrinterStatus & { fault: string | null }> {
    const branch = await this.prisma.branch.findUniqueOrThrow({
      where: { id: ctx.branchId },
      select: { receiptPrinterIp: true, receiptPrinterPort: true },
    });
    if (!branch.receiptPrinterIp) {
      throw new BadRequestException('No receipt printer is configured');
    }
    const status = await probeStatus(branch.receiptPrinterIp, branch.receiptPrinterPort);
    return { ...status, fault: blockingFault(status) };
  }

  async update(ctx: RequestContext, dto: UpdateBranchSettingsDto) {
    await this.prisma.branch.update({
      where: { id: ctx.branchId },
      data: {
        // Every field is optional; only what was sent is touched, so a client
        // editing one knob cannot blank the others.
        ...(dto.serviceTaxPercent !== undefined
          ? { serviceTaxPercent: dto.serviceTaxPercent }
          : {}),
        ...(dto.maxOrderDiscountPercent !== undefined
          ? { maxOrderDiscountPercent: dto.maxOrderDiscountPercent }
          : {}),
        ...(dto.receiptPrinterIp !== undefined
          ? { receiptPrinterIp: dto.receiptPrinterIp || null }
          : {}),
        ...(dto.receiptPrinterPort !== undefined
          ? { receiptPrinterPort: dto.receiptPrinterPort }
          : {}),
        ...(dto.receiptPrinterLanguage !== undefined
          ? { receiptPrinterLanguage: dto.receiptPrinterLanguage }
          : {}),
      },
    });

    // Changing the service charge does not rewrite bills already running:
    // totals are recomputed whenever an order changes, so a live order picks
    // the new rate up on its next edit and a settled one keeps what it was
    // charged.
    return this.get(ctx);
  }
}
