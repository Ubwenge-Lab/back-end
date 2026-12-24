import {
  json,
  urlencoded,
  type ErrorRequestHandler,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';

/**
 * Request body size limits.
 *
 * Almost every route takes a small JSON body, so the default is small. A few
 * routes still carry a document as a base64 string inside the JSON (licence and
 * registration documents, medication images, leave attachments); only those get
 * the larger limit. Both are overridable by env.
 */
export const DEFAULT_BODY_LIMIT = process.env.BODY_LIMIT_DEFAULT || '1mb';
export const LARGE_BODY_LIMIT = process.env.BODY_LIMIT_LARGE || '15mb';

/** Routes (after the /api prefix) whose JSON body may hold a base64 document. */
export const LARGE_BODY_PATHS: RegExp[] = [
  /^\/api\/auth\/register\/(pharmacy|hospital)\/?$/,
  /^\/api\/auth\/branch\/upload-license\/?$/,
  /^\/api\/pharmacies(\/|$)/,
  /^\/api\/medications(\/|$)/,
  /^\/api\/leave\/request\/?$/,
];

export function isLargeBodyPath(url: string | undefined): boolean {
  const path = (url ?? '').split('?')[0];
  return LARGE_BODY_PATHS.some((re) => re.test(path));
}

type RawBodyReq = Request & { rawBody?: Buffer };

/** Keep the raw bytes of routes that verify a signature over the body. */
const keepRawBody = (
  request: RawBodyReq,
  _response: Response,
  buffer: Buffer,
) => {
  if (
    request.originalUrl?.includes('/prescriptions/webhook/external-fulfillment')
  ) {
    request.rawBody = Buffer.from(buffer);
  }
};

export function createBodyParsers(): RequestHandler[] {
  const small = json({ limit: DEFAULT_BODY_LIMIT, verify: keepRawBody });
  const large = json({ limit: LARGE_BODY_LIMIT, verify: keepRawBody });
  const form = urlencoded({ extended: true, limit: DEFAULT_BODY_LIMIT });
  return [
    (req: Request, res: Response, next: NextFunction) =>
      (isLargeBodyPath(req.originalUrl) ? large : small)(req, res, next),
    form,
  ];
}

/**
 * Body-parser errors happen before Nest's exception filters, so without this
 * the client would get an HTML page. Same JSON shape as every other error.
 */
export const bodyParserErrorHandler: ErrorRequestHandler = (
  err: { type?: string; status?: number },
  req,
  res,
  next,
) => {
  let status = 0;
  let message = '';
  if (err?.type === 'entity.too.large') {
    status = 413;
    message = 'The request body is too large';
  } else if (
    err?.type === 'entity.parse.failed' ||
    err?.type === 'encoding.unsupported' ||
    err?.type === 'charset.unsupported'
  ) {
    status = 400;
    message = 'The request body could not be read';
  }
  if (!status) return next(err);
  res.status(status).json({
    statusCode: status,
    message,
    timestamp: new Date().toISOString(),
    path: req.url,
  });
};
