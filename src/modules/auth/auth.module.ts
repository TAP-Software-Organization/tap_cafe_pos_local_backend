import { Module } from '@nestjs/common';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { ExpiredTokenSweeper } from './expired-token-sweeper.service';

@Module({
  controllers: [AuthController],
  providers: [AuthService, ExpiredTokenSweeper],
  exports: [AuthService],
})
export class AuthModule {}
