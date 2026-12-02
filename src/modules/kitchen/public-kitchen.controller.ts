import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';

import { LocalBranchService } from '../../common/local-branch/local-branch.service';
import { DishAvailabilityDto } from './dto/dish-availability.dto';
import { KitchenDoneQueryDto } from './dto/kitchen-done-query.dto';
import { KitchenQueueQueryDto } from './dto/kitchen-queue-query.dto';
import { RejectItemDto } from './dto/reject-item.dto';
import { UpdateItemStatusDto } from './dto/update-item-status.dto';
import { KitchenService } from './kitchen.service';

/// The kitchen screen, with no sign-in — the same bargain the table tablet
/// already has.
///
/// A screen on the pass is used by whoever is cooking, all shift, with wet
/// hands. Asking for a phone number and a PIN meant somebody logged in once
/// and the screen then stayed logged in anyway, which bought nothing and
/// cost a step. One build now serves every station; the station is chosen on
/// the screen, as it always was.
///
/// What this gives up, plainly: anyone who can reach the box on the cafe
/// network can read the queue and mark dishes done. The box is not reachable
/// from outside the cafe, and the remote server exposes none of this — it
/// faces the internet and keeps its guards. Managing stations, and
/// everything else about the menu, stays behind the till's login: this
/// controller only carries what a cook does.
@ApiTags('kitchen (public)')
@Controller('public/kitchen')
export class PublicKitchenController {
  constructor(
    private readonly kitchenService: KitchenService,
    private readonly localBranch: LocalBranchService,
  ) {}

  @Get('stations')
  @ApiOperation({ summary: 'Stations this screen can stand at — no auth' })
  async listStations() {
    return this.kitchenService.listStations(await this.localBranch.context());
  }

  @Get('queue')
  @ApiOperation({ summary: "This station's share of everything on the pass — no auth" })
  async queue(@Query() query: KitchenQueueQueryDto) {
    return this.kitchenService.queue(await this.localBranch.context(), query);
  }

  @Get('done')
  @ApiOperation({ summary: 'What this station finished this shift — no auth' })
  async done(@Query() query: KitchenDoneQueryDto) {
    return this.kitchenService.done(await this.localBranch.context(), query);
  }

  @Get('items/:id/tech-card')
  @ApiOperation({ summary: 'Из чего готовить эту строку — без денег, без входа' })
  async techCard(@Param('id') id: string) {
    return this.kitchenService.techCard(await this.localBranch.context(), id);
  }

  @Patch('items/:id/status')
  @ApiOperation({ summary: "Move one line along — started, ready — no auth" })
  async updateItemStatus(@Param('id') id: string, @Body() dto: UpdateItemStatusDto) {
    return this.kitchenService.updateItemStatus(
      await this.localBranch.context(),
      id,
      dto.status,
    );
  }

  @Post('items/:id/reject')
  @ApiOperation({
    summary: 'The kitchen cannot make this line — asks the cashier to settle it. No auth',
  })
  async rejectItem(@Param('id') id: string, @Body() dto: RejectItemDto) {
    return this.kitchenService.rejectItem(await this.localBranch.context(), id, dto);
  }

  @Patch('dishes/:id/availability')
  @ApiOperation({
    summary: 'The kitchen has run out of this dish — stop selling it. No auth',
  })
  async setDishAvailability(@Param('id') id: string, @Body() dto: DishAvailabilityDto) {
    return this.kitchenService.setDishAvailability(
      await this.localBranch.context(),
      id,
      dto.available,
    );
  }
}
