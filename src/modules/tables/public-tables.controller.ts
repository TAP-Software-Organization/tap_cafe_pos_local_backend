import { Controller, Delete, Param, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { TablesService } from './tables.service';

/// The one route with zero guards and no caller identity at all — fired
/// from the unauthenticated menu tablet sitting on the table. See
/// call-waiter.md in the remote repo for the full flow this mirrors.
@ApiTags('tables (public)')
@Controller('tables')
export class PublicTablesController {
  constructor(private readonly tablesService: TablesService) {}

  @Post(':tableId/call-waiter')
  @ApiOperation({ summary: 'Customer taps "Call Waiter" on the table tablet — no auth' })
  callWaiter(@Param('tableId') tableId: string) {
    return this.tablesService.createTableCall(tableId);
  }

  @Delete(':tableId/call-waiter')
  @ApiOperation({
    summary: 'Customer takes the call back — no auth',
    description:
      'Only while nobody has picked it up. Once a waiter has acknowledged the call they are ' +
      'already walking over, and the answer is ON_THE_WAY rather than an error.',
  })
  cancelCall(@Param('tableId') tableId: string) {
    return this.tablesService.cancelTableCall(tableId);
  }
}
