import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { writeFileSync } from 'node:fs';
import { AppModule } from './app.module';
import { buildOpenApi, setupApp } from './setup-app';

// Menulis openapi.json di root repo: kontrak untuk client web (orval) dan Android (OpenAPI Generator).
// Tidak butuh database atau Redis menyala. Dijalankan dari dist (tsx tidak menulis metadata dekorator).
async function main() {
  const app = await NestFactory.create(AppModule, { logger: ['error'] });
  setupApp(app);
  const doc = buildOpenApi(app);
  writeFileSync('openapi.json', `${JSON.stringify(doc, null, 2)}\n`);
  await app.close();
  console.log(`openapi.json ditulis (${Object.keys(doc.paths).length} path).`);
}

void main();
