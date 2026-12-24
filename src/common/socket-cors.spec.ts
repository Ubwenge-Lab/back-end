import { createServer, Server as HttpServer } from 'http';
import { Server } from 'socket.io';
import request from 'supertest';
import { ChatGateway } from '../chat/chat.gateway';
import { NotificationsGateway } from '../notifications/notifications.gateway';
import { isOriginAllowed, socketCorsOptions } from './cors.config';

describe('socket CORS uses the same allow-list as HTTP', () => {
  let http: HttpServer;
  let io: Server;
  const prev = process.env.FRONTEND_URL;

  beforeAll((done) => {
    process.env.FRONTEND_URL =
      'https://app.example.org, https://admin.example.org';
    http = createServer();
    io = new Server(http, { cors: socketCorsOptions() });
    http.listen(0, done);
  });
  afterAll(async () => {
    process.env.FRONTEND_URL = prev;
    await io.close();
  });

  const handshake = (origin?: string) => {
    const r = request(http).get('/socket.io/?EIO=4&transport=polling');
    return origin ? r.set('Origin', origin) : r;
  };

  it('echoes an allowed origin', async () => {
    const res = await handshake('https://admin.example.org');
    expect(res.headers['access-control-allow-origin']).toBe(
      'https://admin.example.org',
    );
    expect(res.headers['access-control-allow-credentials']).toBe('true');
  });

  it('does not grant a foreign origin, and never answers with *', async () => {
    const res = await handshake('https://evil.example.net');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('no Origin (mobile app) is not blocked', async () => {
    const res = await handshake();
    expect(res.status).toBe(200);
  });

  it('isOriginAllowed follows the env list', () => {
    expect(isOriginAllowed('https://app.example.org')).toBe(true);
    expect(isOriginAllowed('http://localhost:3000')).toBe(true);
    expect(isOriginAllowed('https://evil.example.net')).toBe(false);
    expect(isOriginAllowed(undefined)).toBe(true);
  });
});

describe('gateways reject a foreign browser origin and a missing token on connect', () => {
  const prev = process.env.FRONTEND_URL;
  beforeAll(() => {
    process.env.FRONTEND_URL = 'https://app.example.org';
  });
  afterAll(() => {
    process.env.FRONTEND_URL = prev;
  });

  const client = (origin: string | undefined, token?: string) =>
    ({
      id: 's1',
      handshake: {
        auth: token ? { token } : {},
        headers: origin ? { origin } : {},
        query: {},
      },
      data: {} as any,
      disconnect: jest.fn(),
      join: jest.fn(),
    }) as any;

  const chat = () => {
    const jwt = { verify: jest.fn().mockReturnValue({ sub: 'u1', tv: 1 }) };
    const validator = { validate: jest.fn().mockResolvedValue({}) };
    return {
      jwt,
      validator,
      gw: new ChatGateway({} as any, jwt as any, {} as any, validator as any),
    };
  };
  const notif = () => {
    const jwt = { verify: jest.fn().mockReturnValue({ sub: 'u1', tv: 1 }) };
    const validator = { validate: jest.fn().mockResolvedValue({}) };
    const cfg = { get: () => 'secret' };
    return {
      jwt,
      validator,
      gw: new NotificationsGateway(jwt as any, cfg as any, validator as any),
    };
  };

  it.each([
    ['chat', chat],
    ['notifications', notif],
  ])(
    '%s: foreign origin is disconnected before the token is even read',
    async (_n, mk) => {
      const { gw, jwt } = (mk as any)();
      const c = client('https://evil.example.net', 'tok');
      await gw.handleConnection(c);
      expect(c.disconnect).toHaveBeenCalled();
      expect(jwt.verify).not.toHaveBeenCalled();
      expect(c.data.userId).toBeUndefined();
    },
  );

  it.each([
    ['chat', chat],
    ['notifications', notif],
  ])('%s: no token is disconnected', async (_n, mk) => {
    const { gw } = (mk as any)();
    const c = client('https://app.example.org');
    await gw.handleConnection(c);
    expect(c.disconnect).toHaveBeenCalled();
  });

  it.each([
    ['chat', chat],
    ['notifications', notif],
  ])(
    '%s: allowed origin or no origin with a valid token connects',
    async (_n, mk) => {
      for (const origin of ['https://app.example.org', undefined]) {
        const { gw } = (mk as any)();
        const c = client(origin, 'tok');
        await gw.handleConnection(c);
        expect(c.disconnect).not.toHaveBeenCalled();
        expect(c.data.userId).toBe('u1');
      }
    },
  );

  it('an invalid token (verify throws) is disconnected', async () => {
    const { gw, jwt } = chat();
    jwt.verify.mockImplementation(() => {
      throw new Error('bad');
    });
    const c = client('https://app.example.org', 'tok');
    await gw.handleConnection(c);
    expect(c.disconnect).toHaveBeenCalled();
  });
});
