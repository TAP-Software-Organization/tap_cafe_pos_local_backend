import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { httpFail } from '../../common/utils/http-fail';
import { RequestContext } from '../../common/types/request-context';
import { OpenShiftDto } from './dto/open-shift.dto';
import { CloseShiftDto } from './dto/close-shift.dto';

@Injectable()
export class ShiftsService {
  constructor(private readonly prisma: PrismaService) {}

  async getCurrentShift(ctx: RequestContext) {
    return this.prisma.shift.findFirst({
      where: { branchId: ctx.branchId, status: 'OPEN' },
    });
  }

  async openShift(ctx: RequestContext, dto: OpenShiftDto) {
    const existing = await this.getCurrentShift(ctx);
    if (existing) {
      httpFail(409, 'A shift is already open for this branch');
    }
    return this.prisma.shift.create({
      data: {
        branchId: ctx.branchId,
        openedBy: ctx.userId,
        openingCash: dto.openingCash,
      },
    });
  }

  async closeShift(ctx: RequestContext, dto: CloseShiftDto) {
    const shift = await this.getCurrentShift(ctx);
    if (!shift) {
      httpFail(404, 'No open shift for this branch');
    }

    const unfinishedOrders = await this.prisma.order.count({
      where: {
        shiftId: shift!.id,
        orderStatus: { notIn: ['PAID', 'CLOSED', 'CANCELLED'] },
      },
    });
    if (unfinishedOrders > 0) {
      httpFail(400, `${unfinishedOrders} order(s) in this shift are still open — pay/close or cancel them first`);
    }

    return this.prisma.shift.update({
      where: { id: shift!.id },
      data: {
        closedBy: ctx.userId,
        closedAt: new Date(),
        closingCash: dto.closingCash,
        notes: dto.notes,
        status: 'CLOSED',
      },
    });
  }
}
