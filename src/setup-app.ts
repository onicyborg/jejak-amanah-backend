import { type INestApplication, RequestMethod, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DocumentBuilder, type OpenAPIObject, SwaggerModule } from '@nestjs/swagger';
import { json } from 'express';
import compression from 'compression';
import helmet from 'helmet';
import { AllExceptionsFilter } from './common/errors/all-exceptions.filter';

/** Konfigurasi yang sama untuk server, tes e2e, dan ekspor OpenAPI. */
export function setupApp(app: INestApplication): INestApplication {
  const config = app.get(ConfigService);
  app.setGlobalPrefix('api/v1', {
    exclude: [
      { path: 'health', method: RequestMethod.GET },
      { path: 'health/ready', method: RequestMethod.GET },
    ],
  });
  // Di belakang reverse proxy / BFF web: hanya alamat di TRUST_PROXY yang boleh menentukan IP klien
  // (dipakai batas login NFR-SEC-04 dan audit). Default "loopback" untuk lokal.
  (app.getHttpAdapter().getInstance() as { set(k: string, v: unknown): void }).set(
    'trust proxy',
    config.get<string>('TRUST_PROXY', 'loopback'),
  );
  app.use(helmet());
  // NFR-PERF-02: peta 5.000 kotak ±800 KB → ±130 KB gzip; penting untuk HP di jaringan seluler.
  app.use(compression({ threshold: 1024 }));
  app.use(json({ limit: '1mb' })); // NFR-SEC-05: foto lewat R2, bukan body API
  const origins = config
    .get<string>('CORS_ORIGINS', '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  app.enableCors({ origin: origins, credentials: true });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.useGlobalFilters(new AllExceptionsFilter());
  return app;
}

export function buildOpenApi(app: INestApplication): OpenAPIObject {
  const doc = new DocumentBuilder()
    .setTitle('Jejak Amanah API')
    .setDescription('Kontrak API Jejak Amanah. Sumber: docs/03-srs.md §8.')
    .setVersion('1.0.0')
    .setOpenAPIVersion('3.1.0')
    .addBearerAuth()
    .build();
  return SwaggerModule.createDocument(app, doc, {
    // Nama stabil <controller>_<method> (skill jejak-amanah-kontrak-api); bisa ditimpa @ApiOperation({ operationId }).
    operationIdFactory: (controllerKey, methodKey) => {
      const name = controllerKey.replace(/Controller$/, '');
      return `${name.charAt(0).toLowerCase()}${name.slice(1)}_${methodKey}`;
    },
  });
}
