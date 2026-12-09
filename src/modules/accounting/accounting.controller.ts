import { BadRequestException, Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { CurrentContext } from '../../common/decorators/current-context.decorator';
import type { RequestContext } from '../../common/types/request-context';

import { AccountingService } from './accounting.service';
import { CategoryDto, ExpenseDto, TemplateDto, UpdateCategoryDto, UpdateExpenseDto, UpdateTemplateDto } from './accounting.dto';
import { ProfitService, type GroupBy } from './profit.service';

const VIEW = ['accounting.view', 'accounting.manage'] as const;
const yes = (v?: string) => v === '1' || v === 'true';

/**
 * «Бухгалтерия» in the cabinet (phase 1, 8 Dec 2026): expenses, their
 * categories, recurring expenses and the profit.
 *
 * Branch staff work on their own branch; a company owner on the branch picked
 * in the sidebar (`x-branch-id`) or, with none, on the whole company — see
 * accounting-scope.ts. Reading needs `accounting.view` (or `.manage`);
 * changing needs `accounting.manage`. The «Касса» tab and
 * `accounting.till_cash` belong to another task.
 */
@ApiTags('accounting')
@ApiBearerAuth()
@Controller('accounting')
@UseGuards(AuthGuard, PermissionGuard)
export class AccountingController {
  constructor(
    private readonly accounting: AccountingService,
    private readonly profits: ProfitService,
  ) {}

  // ---------------------------------------------------------------- profit

  /** `groupBy` day (default) or month; `from`/`to` dates (or YYYY-MM for months). */
  @Get('profit')
  @RequirePermission(...VIEW)
  async profit(
    @CurrentContext() ctx: RequestContext,
    @Query('groupBy') groupBy?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('shiftIds') shiftIds?: string,
  ) {
    if (groupBy && groupBy !== 'day' && groupBy !== 'month' && groupBy !== 'shift') throw new BadRequestException('groupBy is day, month or shift');
    const scope = await this.accounting.scope(ctx);
    // «По сменам»: the shifts named (one branch); the till's figures only.
    if (groupBy === 'shift' || shiftIds) {
      await this.accounting.ensureDefaults(scope.tenantId);
      return this.profits.profitByShifts(scope, shiftIds ?? '');
    }
    // «Прочее» and «Зарплата» exist before till money is put under them.
    await Promise.all([this.accounting.generate(scope), this.accounting.ensureDefaults(scope.tenantId)]);
    return this.profits.profit(scope, (groupBy as GroupBy) ?? 'day', from, to);
  }

  // ---------------------------------------------------------------- categories

  @Get('categories')
  @RequirePermission(...VIEW)
  async categories(@CurrentContext() ctx: RequestContext, @Query('archived') archived?: string) {
    return this.accounting.categories(await this.accounting.scope(ctx), yes(archived));
  }

  @Post('categories')
  @RequirePermission('accounting.manage')
  async createCategory(@CurrentContext() ctx: RequestContext, @Body() dto: CategoryDto) {
    return this.accounting.createCategory(await this.accounting.scope(ctx), ctx.userId, dto);
  }

  @Patch('categories/:id')
  @RequirePermission('accounting.manage')
  async updateCategory(@CurrentContext() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateCategoryDto) {
    return this.accounting.updateCategory(await this.accounting.scope(ctx), ctx.userId, id, dto);
  }

  // ---------------------------------------------------------------- expenses

  @Get('expenses')
  @RequirePermission(...VIEW)
  async expenses(
    @CurrentContext() ctx: RequestContext,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('categoryId') categoryId?: string,
    @Query('branch') branch?: string,
    @Query('deleted') deleted?: string,
    @Query('templateId') templateId?: string,
  ) {
    const uuid = /^[0-9a-f-]{36}$/i;
    if ((categoryId && !uuid.test(categoryId)) || (templateId && !uuid.test(templateId)) || (branch && branch !== 'company' && !uuid.test(branch))) {
      throw new BadRequestException('Bad id');
    }
    return this.accounting.expenses(await this.accounting.scope(ctx), { from, to, categoryId, branch, deleted: yes(deleted), templateId });
  }

  @Post('expenses')
  @RequirePermission('accounting.manage')
  async createExpense(@CurrentContext() ctx: RequestContext, @Body() dto: ExpenseDto) {
    return this.accounting.createExpense(await this.accounting.scope(ctx), ctx.userId, dto);
  }

  @Patch('expenses/:id')
  @RequirePermission('accounting.manage')
  async updateExpense(@CurrentContext() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateExpenseDto) {
    return this.accounting.updateExpense(await this.accounting.scope(ctx), ctx.userId, id, dto);
  }

  @Delete('expenses/:id')
  @RequirePermission('accounting.manage')
  async deleteExpense(@CurrentContext() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.accounting.deleteExpense(await this.accounting.scope(ctx), ctx.userId, id);
  }

  @Post('expenses/:id/restore')
  @RequirePermission('accounting.manage')
  async restoreExpense(@CurrentContext() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.accounting.restoreExpense(await this.accounting.scope(ctx), ctx.userId, id);
  }

  /** Who created, changed, deleted or restored it. */
  @Get('history/:id')
  @RequirePermission(...VIEW)
  async history(@CurrentContext() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.accounting.history(await this.accounting.scope(ctx), id);
  }

  // ---------------------------------------------------------------- recurring

  @Get('recurring')
  @RequirePermission(...VIEW)
  async templates(@CurrentContext() ctx: RequestContext, @Query('stopped') stopped?: string) {
    return this.accounting.templates(await this.accounting.scope(ctx), yes(stopped));
  }

  @Post('recurring')
  @RequirePermission('accounting.manage')
  async createTemplate(@CurrentContext() ctx: RequestContext, @Body() dto: TemplateDto) {
    return this.accounting.createTemplate(await this.accounting.scope(ctx), ctx.userId, dto);
  }

  @Patch('recurring/:id')
  @RequirePermission('accounting.manage')
  async updateTemplate(@CurrentContext() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateTemplateDto) {
    return this.accounting.updateTemplate(await this.accounting.scope(ctx), ctx.userId, id, dto);
  }

  /** Stops it: no new months; the ones made stay. */
  @Delete('recurring/:id')
  @RequirePermission('accounting.manage')
  async stopTemplate(@CurrentContext() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.accounting.stopTemplate(await this.accounting.scope(ctx), ctx.userId, id);
  }
}
