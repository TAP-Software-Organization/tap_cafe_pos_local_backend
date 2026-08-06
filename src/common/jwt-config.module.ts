import { Global, Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';

/// The value shipped in .env.example / .env as a placeholder. Refusing to
/// boot with it (or with an empty/too-short secret) is what stops a cafe
/// from unknowingly running with a forgeable signing key — anyone who has
/// read this repo would otherwise be able to mint a BRANCH_ADMIN token.
const PLACEHOLDER_SECRET = 'change-me-local';
const MIN_SECRET_LENGTH = 16;

function requireJwtSecret(config: ConfigService): string {
  const secret = config.get<string>('JWT_SECRET');
  if (!secret || secret === PLACEHOLDER_SECRET || secret.length < MIN_SECRET_LENGTH) {
    throw new Error(
      `JWT_SECRET must be set to a unique random value of at least ${MIN_SECRET_LENGTH} ` +
        'characters (not the placeholder from .env.example). Generate one with ' +
        '`openssl rand -hex 32` and put it in this box\'s .env before starting.',
    );
  }
  return secret;
}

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
        secret: requireJwtSecret(config),
        signOptions: {
          expiresIn: `${config.get('JWT_ACCESS_EXPIRE_MINUTES', '15')}m`,
        },
      }),
    }),
  ],
  exports: [JwtModule],
})
export class JwtConfigModule {}
