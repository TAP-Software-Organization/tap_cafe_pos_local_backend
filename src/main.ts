import 'reflect-metadata';
import { join } from 'path';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Logger, ValidationPipe } from '@nestjs/common';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import { IoAdapter } from '@nestjs/platform-socket.io';
import helmet from 'helmet';
import compression from 'compression';
import { AppModule } from './app.module';

/// Keep serving when something nobody was waiting for goes wrong.
///
/// Node exits the process on an unhandled rejection, which is a sound default
/// for a job that can be restarted and the wrong one for the only till in a
/// cafe: on 8 October a sync socket timed out into an empty room and took the
/// whole box down with it — orders, bills, kitchen screens, guest tablets.
///
/// This is the net, not the fix. The fix is `detached()`, which handles the
/// rejection where the work is started; this exists so the next one written
/// without it costs a loud log line instead of the service.
function keepServing() {
  const log = new Logger('Process');
  process.on('unhandledRejection', (reason) => {
    log.error(
      `unhandled rejection — kept serving: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`,
    );
  });
  // An exception nobody caught leaves the process in an unknown state, so this
  // is the weaker claim: say so as loudly as possible and stay up, because a
  // till that answers badly still beats a till that answers not at all.
  process.on('uncaughtException', (err) => {
    log.error(`uncaught exception — kept serving: ${err?.stack ?? err?.message ?? err}`);
  });
}

async function bootstrap() {
  keepServing();
  const app = await NestFactory.create<NestExpressApplication>(AppModule);

  // The receipt logo is posted as a base64 PNG in a JSON body; express's 100KB
  // default rejects any real logo with 413 (base64 adds ~33% on top). Lift the
  // JSON/urlencoded limit to 5MB — comfortably above the logo service's own 2MB
  // cap, which then does the actual size check with a clear message.
  app.useBodyParser('json', { limit: '5mb' });
  app.useBodyParser('urlencoded', { limit: '5mb', extended: true });

  // Ensure Socket.IO shares the same HTTP server (required for Nest gateways).
  app.useWebSocketAdapter(new IoAdapter(app));

  // Serves public/images/{folderName}/{id}.{ext} at /images/... — the
  // convention every Image row (Category/Dish/Combo/Extra.imageId) resolves
  // through. Upload via POST /menu/images writes into the same folder tree.
  app.useStaticAssets(join(__dirname, '..', 'public'));

  // Default CSP blocks Swagger UI's inline scripts/styles, rendering
  // /docs as a blank page — disabled since this box only ever sits on a
  // trusted in-cafe LAN, not the open internet. HSTS is also wrong here:
  // this server is plain HTTP only, and a Strict-Transport-Security header
  // tells the browser to force HTTPS on this exact host for the next year
  // — the next request (e.g. from a LAN IP instead of localhost) can then
  // silently fail to upgrade and look like a dead/blank page. Other helmet
  // protections (X-Frame-Options, X-Content-Type-Options, ...) stay on.
  app.use(helmet({ contentSecurityPolicy: false, hsts: false }));
  // compression() can break Engine.IO long-polling bodies for some clients;
  // never compress the Socket.IO path.
  app.use(
    compression({
      filter: (req, res) => {
        if (req.url?.startsWith('/socket.io')) return false;
        return compression.filter(req, res);
      },
    }),
  );
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    }),
  );
  app.enableCors();

  const config = new DocumentBuilder()
    .setTitle('Cafe POS — local backend')
    .setDescription(
      'Runs on in-cafe hardware. Waiter/tablet/cashier/kitchen apps on the LAN talk to this directly — no internet dependency.',
    )
    .setVersion('0.1.0')
    .addBearerAuth()
    .build();
  const document = SwaggerModule.createDocument(app, config);
  SwaggerModule.setup('docs', app, document);

  const port = process.env.PORT ?? 3000;
  await app.listen(port, '0.0.0.0');
  // eslint-disable-next-line no-console
  console.log(`Local backend listening on 0.0.0.0:${port}`);
}
bootstrap();
