import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Patch,
  Put,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { CurrentContext } from '../../common/decorators/current-context.decorator';
import type { RequestContext } from '../../common/types/request-context';
import { IamService } from './iam.service';
import { InviteStaffDto } from './dto/invite-staff.dto';
import { UpdateStaffDto } from './dto/update-staff.dto';
import { UpsertOverrideDto } from './dto/upsert-override.dto';

@ApiTags('iam')
@Controller()
@UseGuards(AuthGuard, PermissionGuard)
export class IamController {
  constructor(private readonly iamService: IamService) {}

  @Get('iam/permissions')
  @RequirePermission('iam.manage_users')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List the full permission catalog' })
  listPermissions() {
    return this.iamService.listPermissions();
  }

  @Get('iam/roles')
  @RequirePermission('iam.manage_users')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List roles with their default permission set — for a staff-invite role picker' })
  listRoles() {
    return this.iamService.listRoles();
  }

  @Get('staff')
  @RequirePermission('iam.manage_users')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List staff assigned to this branch' })
  listStaff(@CurrentContext() ctx: RequestContext) {
    return this.iamService.listStaff(ctx);
  }

  @Post('staff/invite')
  @RequirePermission('iam.manage_users')
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Create a staff account at this branch',
    description:
      'Admin sets the initial PIN directly — no OTP step, this box has no SMS provider. ' +
      'mustChangePin defaults true so the client can prompt a change on first login.',
  })
  @ApiResponse({ status: 201, description: 'Staff account created' })
  @ApiResponse({ status: 400, description: "Role isn't BRANCH-scoped" })
  @ApiResponse({ status: 409, description: 'Phone already belongs to an existing account' })
  inviteStaff(@CurrentContext() ctx: RequestContext, @Body() dto: InviteStaffDto) {
    return this.iamService.inviteStaff(ctx, dto);
  }

  @Patch('staff/:userId')
  @RequirePermission('iam.manage_users')
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Update a staff member: name, phone, role, PIN, or active at this branch',
  })
  @ApiResponse({ status: 409, description: 'That phone belongs to another account' })
  @ApiResponse({ status: 400, description: 'Cannot deactivate your own account' })
  @ApiResponse({ status: 404, description: 'Staff member not found at this branch' })
  updateStaff(
    @CurrentContext() ctx: RequestContext,
    @Param('userId') userId: string,
    @Body() dto: UpdateStaffDto,
  ) {
    return this.iamService.updateStaff(ctx, userId, dto);
  }

  @Delete('staff/:userId')
  @RequirePermission('iam.manage_users')
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Remove a staff member who has no history — otherwise deactivate them',
  })
  @ApiResponse({ status: 400, description: 'Cannot delete your own account' })
  @ApiResponse({ status: 404, description: 'Staff member not found at this branch' })
  @ApiResponse({ status: 409, description: 'They have orders, shifts or payments behind them' })
  removeStaff(@CurrentContext() ctx: RequestContext, @Param('userId') userId: string) {
    return this.iamService.removeStaff(ctx, userId);
  }

  @Get('iam/users/:userId/permission-overrides')
  @RequirePermission('iam.manage_users')
  @ApiBearerAuth()
  @ApiOperation({ summary: "List a user's current permission overrides at this branch" })
  listPermissionOverrides(
    @CurrentContext() ctx: RequestContext,
    @Param('userId') userId: string,
  ) {
    return this.iamService.listPermissionOverrides(ctx, userId);
  }

  @Put('iam/users/:userId/permission-overrides')
  @RequirePermission('iam.manage_users')
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Grant or explicitly deny a permission for a user at this branch',
  })
  @ApiResponse({ status: 400, description: 'Target user has no active role at this branch' })
  @ApiResponse({ status: 404, description: 'Permission not found' })
  upsertPermissionOverride(
    @CurrentContext() ctx: RequestContext,
    @Param('userId') userId: string,
    @Body() dto: UpsertOverrideDto,
  ) {
    return this.iamService.upsertPermissionOverride(ctx, userId, dto);
  }

  @Delete('iam/users/:userId/permission-overrides/:permissionId')
  @RequirePermission('iam.manage_users')
  @ApiBearerAuth()
  @ApiOperation({ summary: "Clear an override, falling back to the role's default" })
  clearPermissionOverride(
    @CurrentContext() ctx: RequestContext,
    @Param('userId') userId: string,
    @Param('permissionId') permissionId: string,
  ) {
    return this.iamService.clearPermissionOverride(ctx, userId, permissionId);
  }
}
