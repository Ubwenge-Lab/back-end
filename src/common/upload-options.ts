import { BadRequestException } from '@nestjs/common';
import type { MulterOptions } from '@nestjs/platform-express/multer/interfaces/multer-options.interface';
import { memoryStorage } from 'multer';

/**
 * One place for per-route multipart limits: a single file, a hard size cap that
 * multer enforces while streaming (413 before the handler runs) and a type
 * allow-list (400). Both use the same error shapes as the rest of the API.
 */
export function uploadOptions(opts: {
  maxBytes: number;
  allowedTypes: readonly string[];
}): MulterOptions {
  return {
    storage: memoryStorage(),
    limits: {
      fileSize: opts.maxBytes,
      files: 1,
      fields: 20,
      parts: 25,
    },
    fileFilter: (_req, file, cb) => {
      if (!opts.allowedTypes.includes(file.mimetype)) {
        return cb(
          new BadRequestException('This file type is not allowed here'),
          false,
        );
      }
      cb(null, true);
    },
  };
}
