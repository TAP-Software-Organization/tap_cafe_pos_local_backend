import { Body, Controller, Get, HttpException, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { ImportLicenceDto } from './dto/import-licence.dto';
import { AcceptOutcome, LicenceService } from './licence.service';

const REFUSALS: Partial<Record<AcceptOutcome, [number, string, string]>> = {
  OFF: [409, 'LICENCE_OFF', 'Licence checks are not switched on for this box'],
  INVALID: [400, 'LICENCE_INVALID', 'This licence is not valid for this branch'],
  SHORTER: [409, 'LICENCE_SHORTER', 'This box already holds a longer licence'],
  NOT_SAVED: [500, 'LICENCE_NOT_SAVED', 'The licence could not be stored on this box'],
};

@ApiTags('licence')
@Controller('licence')
@UseGuards(AuthGuard)
@ApiBearerAuth()
export class LicenceController {
  constructor(private readonly licence: LicenceService) {}

  @Get('status')
  @ApiOperation({ summary: 'Where this box stands: state, days left, valid until' })
  status() {
    return this.licence.status();
  }

  @Post('import')
  @UseGuards(PermissionGuard)
  @RequirePermission('settings.manage')
  @ApiOperation({
    summary: 'Load a licence by hand, for a cafe offline for too long to fetch it',
  })
  import(@Body() dto: ImportLicenceDto) {
    const outcome = this.licence.accept(
      { payload: dto.payload, signature: dto.signature },
      'file',
    );
    const refusal = REFUSALS[outcome];
    if (refusal) {
      const [statusCode, code, message] = refusal;
      throw new HttpException({ statusCode, code, message }, statusCode);
    }
    return this.licence.status();
  }
}
