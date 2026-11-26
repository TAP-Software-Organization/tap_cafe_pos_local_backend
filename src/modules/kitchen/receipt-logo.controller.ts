import { Body, Controller, Delete, Get, Post, Query, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { IsString } from 'class-validator';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { httpFail } from '../../common/utils/http-fail';
import { ReceiptLogoService } from './receipt-logo.service';

class SaveLogoDto {
  /// The PNG, base64. The console reads the file the manager picked and sends
  /// it as text — no multipart, no upload directory, one small request.
  @IsString()
  png!: string;
}

@ApiTags('printers')
@ApiBearerAuth()
@UseGuards(AuthGuard, PermissionGuard)
@Controller('printers/receipt-logo')
export class ReceiptLogoController {
  constructor(private readonly logo: ReceiptLogoService) {}

  @Get()
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'The logo as the printer will print it' })
  async current(@Res() res: Response, @Query('paperWidth') paperWidth?: string) {
    // The logo as a printer of that paper prints it; 80 mm when not said.
    const logo = await this.logo.preview(Number(paperWidth) === 58 ? 58 : 80);
    if (!logo) {
      res.status(204).end();
      return;
    }
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('X-Logo-Width', String(logo.width));
    res.setHeader('X-Logo-Height', String(logo.height));
    res.send(logo.preview);
  }

  @Post()
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Put a logo at the top of the guest bill' })
  async save(@Body() dto: SaveLogoDto) {
    const png = Buffer.from(dto.png.replace(/^data:image\/\w+;base64,/, ''), 'base64');
    if (png.length === 0) httpFail(400, 'No image was sent');

    const logo = await this.logo.save(png);
    return { width: logo.width, height: logo.height };
  }

  @Delete()
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Print the bill without a logo again' })
  async clear() {
    await this.logo.clear();
    return { ok: true };
  }
}
