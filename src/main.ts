import 'reflect-metadata';
import { join } from 'path';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { ValidationPipe } from '@nestjs/common';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import helmet from 'helmet';
import compression from 'compression';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);

  // Serves public/images/{folderName}/{id}.{ext} at /images/... — the
  // convention every Image row (Category/Dish/Combo.imageId) resolves
  // through. No upload endpoint yet, so this is populated by the seed
  // script for now; a real upload flow would write into the same folder.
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
  app.use(compression());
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
