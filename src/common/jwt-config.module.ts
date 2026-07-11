import { Global, Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';

/// Global so any feature module can @UseGuards(AuthGuard) without having to
/// import JwtModule itself — mirrors how remote's gateway wires JwtModule.
/// Deliberately a separate signing key from remote's JWT_SECRET (see
/// .env.example) — a compromised local box shouldn't be able to forge a
/// token remote would honor for another branch or a higher scope.
@Global()
@Module({
  imports: [
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.get<string>('JWT_SECRET'),
        signOptions: {
          expiresIn: `${config.get('JWT_ACCESS_EXPIRE_MINUTES', '15')}m`,
        },
      }),
    }),
  ],
  exports: [JwtModule],
})
export class JwtConfigModule {}
