import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { json, urlencoded } from 'express';
import { AppModule } from './app.module';
import { loadAppConfig } from './config/env';
import { GlobalSecurityExceptionFilter } from './security/security-exception.filter';

async function bootstrap() {
  const cfg = loadAppConfig();
  const logger = new Logger('Bootstrap');

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: ['log', 'warn', 'error'],
  });

  // Hide Express fingerprint header (OWASP A05:2021) and allow 9 MiB history snapshots
  // (per-route caps of 2 MiB / 9 MiB / 33 MiB are enforced by SecurityMiddleware)
  app.disable('x-powered-by');
  app.use(json({ limit: '9mb' }));
  app.use(urlencoded({ extended: true, limit: '9mb' }));
  app.useGlobalFilters(new GlobalSecurityExceptionFilter());

  app.enableCors({
    origin: cfg.frontendOrigin,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-CSRF-Token',
      'X-JST-Account-ID',
      'X-Request-Id',
    ],
  });

  await app.listen(cfg.port, '127.0.0.1');
  logger.log(
    `JST v2.0 Backend running on http://127.0.0.1:${cfg.port} (profile=${cfg.aiProfile}, auth=${cfg.authEnabled})`,
  );
}

bootstrap();
