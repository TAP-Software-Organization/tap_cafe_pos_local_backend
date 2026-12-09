import { Body, Controller, Get, Post, UseGuards } from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../../common/guards/auth.guard';
import { CurrentContext } from '../../common/decorators/current-context.decorator';
import type { RequestContext } from '../../common/types/request-context';
import { AuthService } from './auth.service';
import { LoginDto } from './dto/login.dto';
import { PinLoginDto } from './dto/pin-login.dto';
import { RefreshDto } from './dto/refresh.dto';
import { ChangePinDto } from './dto/change-pin.dto';

/// Подбор PIN: 30 попыток в минуту с одного устройства. Только здесь — больше
/// бокс никого не ограничивает. Было 5: официант, который пару раз ошибся
/// PIN-ом, упирался в «слишком много запросов».
const LOGIN_ATTEMPT_THROTTLE = { default: { limit: 30, ttl: 60_000 } };

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Post('login')
  @UseGuards(ThrottlerGuard)
  @Throttle(LOGIN_ATTEMPT_THROTTLE)
  @ApiOperation({ summary: 'Log in with phone + password (branch admin)' })
  @ApiResponse({ status: 201, description: 'Token pair issued' })
  @ApiResponse({ status: 401, description: 'Invalid credentials or no active role at this branch' })
  login(@Body() dto: LoginDto) {
    return this.authService.login(dto.phone, dto.password);
  }

  @Post('pin-login')
  @UseGuards(ThrottlerGuard)
  @Throttle(LOGIN_ATTEMPT_THROTTLE)
  @ApiOperation({ summary: 'Log in with phone + PIN (cashier/waiter/kitchen)' })
  @ApiResponse({ status: 201, description: 'Token pair issued, plus mustChangePin flag' })
  @ApiResponse({ status: 401, description: 'Invalid credentials or no active role at this branch' })
  pinLogin(@Body() dto: PinLoginDto) {
    return this.authService.pinLogin(dto.phone, dto.pin);
  }

  @Post('refresh')
  @ApiOperation({ summary: 'Rotate a refresh token for a new access+refresh pair' })
  @ApiResponse({ status: 201, description: 'New token pair issued' })
  @ApiResponse({ status: 401, description: 'Refresh token invalid, expired, or already used' })
  refresh(@Body() dto: RefreshDto) {
    return this.authService.refresh(dto.refreshToken);
  }

  @Post('change-pin')
  @UseGuards(ThrottlerGuard, AuthGuard)
  @Throttle(LOGIN_ATTEMPT_THROTTLE)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Change your own PIN — also clears the mustChangePin flag' })
  @ApiResponse({ status: 201, description: 'PIN changed' })
  @ApiResponse({ status: 401, description: 'Current PIN incorrect, or PIN login not enabled' })
  async changePin(@CurrentContext() ctx: RequestContext, @Body() dto: ChangePinDto) {
    await this.authService.changePin(ctx, dto.currentPin, dto.newPin);
    return { changed: true };
  }

  @Get('me')
  @UseGuards(AuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Current user + effective permissions' })
  me(@CurrentContext() ctx: RequestContext) {
    return this.authService.me(ctx);
  }
}
