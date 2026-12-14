import { DocumentBuilder } from '@nestjs/swagger';

/** Single source for the OpenAPI document metadata, shared by main.ts and scripts/export-openapi.ts. */
export function buildOpenApiConfig() {
  return new DocumentBuilder()
    .setTitle('E-Vuze Pharmacy API')
    .setDescription('E-Vuze Pharmacy Triangulation MVP API Documentation')
    .setVersion('1.0')
    .addBearerAuth()
    .build();
}
