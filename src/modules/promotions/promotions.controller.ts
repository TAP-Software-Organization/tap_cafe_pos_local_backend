import { Body, Controller, Delete, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { CurrentContext } from '../../common/decorators/current-context.decorator';
import type { RequestContext } from '../../common/types/request-context';
import { PromotionsService } from './promotions.service';
import { CreatePromotionDto } from './dto/create-promotion.dto';
import { UpdatePromotionDto } from './dto/update-promotion.dto';

@ApiTags('promotions')
@Controller('promotions')
@UseGuards(AuthGuard, PermissionGuard)
@ApiBearerAuth()
export class PromotionsController {
  constructor(private readonly promotionsService: PromotionsService) {}

  @Get()
  @RequirePermission('promotions.manage')
  @ApiOperation({ summary: 'List promotions at this branch, with their targets' })
  list(@CurrentContext() ctx: RequestContext) {
    return this.promotionsService.list(ctx);
  }

  @Get(':id')
  @RequirePermission('promotions.manage')
  @ApiOperation({ summary: 'One promotion by id' })
  get(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.promotionsService.get(ctx, id);
  }

  @Post()
  @RequirePermission('promotions.manage')
  @ApiOperation({ summary: 'Create a promotion (auto-applied by the order engine)' })
  create(@CurrentContext() ctx: RequestContext, @Body() dto: CreatePromotionDto) {
    return this.promotionsService.create(ctx, dto);
  }

  @Patch(':id')
  @RequirePermission('promotions.manage')
  @ApiOperation({ summary: 'Update a promotion; passing targets replaces them wholesale' })
  update(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: UpdatePromotionDto,
  ) {
    return this.promotionsService.update(ctx, id, dto);
  }

  @Delete(':id')
  @RequirePermission('promotions.manage')
  @ApiOperation({ summary: 'Delete a promotion (past orders keep their snapshot)' })
  remove(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.promotionsService.remove(ctx, id);
  }
}
