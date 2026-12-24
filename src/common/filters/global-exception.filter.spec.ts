jest.mock('uuid', () => ({ v4: () => 'cid-test' }));
import { HttpStatus } from '@nestjs/common';
import { GlobalExceptionFilter } from './global-exception.filter';

describe('GlobalExceptionFilter admin alert and audit row', () => {
  const run = async (error: Error) => {
    const send = jest.fn().mockResolvedValue(undefined);
    const log = jest.fn().mockResolvedValue(undefined);
    const cfg = {
      get: (k: string) =>
        ({
          RESEND_FROM_NAME: 'App <b>X</b>',
          FRONTEND_URL: 'https://a.example.org,https://b.example.org',
        })[k],
    } as any;
    const filter = new GlobalExceptionFilter(
      cfg,
      { sendSuperAdminAlert: send } as any,
      { log } as any,
    );
    const json = jest.fn();
    const res: any = {
      status: jest.fn().mockReturnValue({ json }),
      headersSent: false,
    };
    const req: any = {
      method: 'POST',
      url: '/api/x?email=a@b.co',
      originalUrl: '/api/x?email=a@b.co',
      headers: {},
      user: undefined,
    };
    const host: any = {
      switchToHttp: () => ({ getResponse: () => res, getRequest: () => req }),
      getType: () => 'http',
      getArgs: () => [req, res],
    };
    filter.catch(error, host);
    await new Promise((r) => setImmediate(r));
    return { send, log, json, res };
  };

  it('escapes the e-mail and keeps arguments out of the audit row', async () => {
    const err = new Error(
      '<script>alert(1)</script> Invalid `prisma.user.create()` invocation:\n\n{ data: { email: "victim@example.org" } }\n\nUnique constraint failed on the fields: (`email`)',
    );
    err.stack = `Error: ${err.message}\n    at f (/home/robert/app/a.ts:1:1)`;
    const { send, log, res } = await run(err);

    expect(res.status).toHaveBeenCalledWith(HttpStatus.INTERNAL_SERVER_ERROR);
    const [title, html, , url] = send.mock.calls[0];
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('victim@example.org');
    expect(html).not.toContain('/home/robert');
    expect(title).not.toContain('<b>');
    expect(url).toBe('https://a.example.org');

    const meta = log.mock.calls[0][0].metadata;
    expect(JSON.stringify(meta)).not.toContain('victim@example.org');
    expect(meta.message).toContain('Database call failed');
  });
});
