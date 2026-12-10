import { Body, Controller, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { PreorderChangeDto } from './dto/preorder.dto';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { CurrentContext } from '../../common/decorators/current-context.decorator';
import type { RequestContext } from '../../common/types/request-context';
import { ReservationsService } from './reservations.service';
import {
  CancelReservationDto,
  CreateReservationDto,
  ReservationQueryDto,
  UpdateReservationDto,
} from './dto/reservation.dto';

/// Bookings are a floor concern, so they are gated on the floor's permissions
/// rather than on new ones: everyone who can see the room can read the book,
/// and everyone who can set a table's status can work it.
@ApiTags('reservations')
@Controller('reservations')
@UseGuards(AuthGuard, PermissionGuard)
@ApiBearerAuth()
export class ReservationsController {
  constructor(private readonly reservations: ReservationsService) {}

  @Get()
  @RequirePermission('tables.view')
  @ApiOperation({ summary: 'The book, from the start of today unless asked otherwise' })
  list(@CurrentContext() ctx: RequestContext, @Query() query: ReservationQueryDto) {
    return this.reservations.list(ctx, query);
  }

  @Get('counts')
  @RequirePermission('tables.view')
  @ApiOperation({ summary: 'How many are expected today, and how many nobody has answered' })
  counts(@CurrentContext() ctx: RequestContext) {
    return this.reservations.counts(ctx.branchId);
  }

  @Post()
  @RequirePermission('tables.set_status')
  @ApiOperation({ summary: 'Take a booking at the till' })
  create(@CurrentContext() ctx: RequestContext, @Body() dto: CreateReservationDto) {
    return this.reservations.create(ctx, dto);
  }

  @Patch(':id')
  @RequirePermission('tables.set_status')
  @ApiOperation({ summary: 'Change a booking — its table, its time, how many are coming' })
  update(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: UpdateReservationDto,
  ) {
    return this.reservations.update(ctx, id, dto);
  }

  @Post(':id/confirm')
  @RequirePermission('tables.set_status')
  @ApiOperation({ summary: 'There is room — the guests are expected' })
  confirm(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.reservations.confirm(ctx, id);
  }

  @Post(':id/cancel')
  @RequirePermission('tables.set_status')
  @ApiOperation({ summary: 'Turned down, or cancelled by the guest' })
  cancel(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: CancelReservationDto,
  ) {
    return this.reservations.cancel(ctx, id, dto);
  }

  @Post(':id/seat')
  @RequirePermission('tables.set_status')
  @ApiOperation({ summary: 'The guests have arrived and are at the table' })
  seat(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.reservations.seat(ctx, id);
  }

  @Post(':id/preorder')
  @RequirePermission('tables.set_status')
  @ApiOperation({ summary: 'Add dishes to the booking preorder, or take lines off it; the kitchen hears at seating' })
  changePreorder(@CurrentContext() ctx: RequestContext, @Param('id') id: string, @Body() dto: PreorderChangeDto) {
    return this.reservations.changePreorder(ctx, id, dto.add ?? [], dto.remove ?? []);
  }

  @Post(':id/no-show')
  @RequirePermission('tables.set_status')
  @ApiOperation({ summary: 'Nobody came' })
  noShow(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.reservations.noShow(ctx, id);
  }
}
