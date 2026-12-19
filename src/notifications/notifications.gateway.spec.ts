import { NotificationsGateway } from './notifications.gateway';

function sock(handshake: any = {}) {
  return {
    id: 's1',
    handshake: { auth: {}, headers: {}, query: {}, ...handshake },
    data: {} as any,
    join: jest.fn(),
    disconnect: jest.fn(),
  } as any;
}

function build(opts: { verify?: any; validate?: any } = {}) {
  const jwt = {
    verify: jest.fn(opts.verify ?? (() => ({ sub: 'alice', tv: 0 }))),
  };
  const validator = { validate: jest.fn(opts.validate ?? (async () => ({}))) };
  const config = { get: jest.fn().mockReturnValue('secret') };
  const gw = new NotificationsGateway(jwt as any, config as any, validator as any);
  return { gw, jwt, validator };
}

describe('NotificationsGateway authentication (F-S2)', () => {
  it('disconnects a client with no token', async () => {
    const { gw } = build();
    const c = sock();
    await gw.handleConnection(c);
    expect(c.disconnect).toHaveBeenCalled();
    expect(c.join).not.toHaveBeenCalled();
  });

  it('disconnects a client with an invalid token', async () => {
    const { gw } = build({ verify: () => { throw new Error('bad'); } });
    const c = sock({ auth: { token: 'junk' } });
    await gw.handleConnection(c);
    expect(c.disconnect).toHaveBeenCalled();
    expect(c.join).not.toHaveBeenCalled();
  });

  it('disconnects when the principal check fails (revoked tokenVersion / deactivated)', async () => {
    const { gw } = build({ validate: async () => { throw new Error('revoked'); } });
    const c = sock({ auth: { token: 't' } });
    await gw.handleConnection(c);
    expect(c.disconnect).toHaveBeenCalled();
    expect(c.join).not.toHaveBeenCalled();
  });

  it('accepts auth.token, Authorization header and ?token=, joining ONLY the own room', async () => {
    for (const hs of [
      { auth: { token: 't' } },
      { headers: { authorization: 'Bearer t' } },
      { query: { token: 't' } },
    ]) {
      const { gw, validator } = build();
      const c = sock(hs);
      await gw.handleConnection(c);
      expect(c.disconnect).not.toHaveBeenCalled();
      expect(validator.validate).toHaveBeenCalledWith('alice', 0, expect.objectContaining({ checkVersion: true }));
      expect(c.join).toHaveBeenCalledTimes(1);
      expect(c.join).toHaveBeenCalledWith('user_alice');
    }
  });

  it('subscribeToUser for another userId is refused and joins nothing', async () => {
    const { gw } = build();
    const c = sock({ auth: { token: 't' } });
    await gw.handleConnection(c);
    c.join.mockClear();
    const res = await gw.handleSubscribe(c, 'victim');
    expect(res).toEqual({ event: 'error', data: 'Forbidden' });
    expect(c.join).not.toHaveBeenCalled();
  });

  it('subscribeToUser for own id (legacy clients) still works', async () => {
    const { gw } = build();
    const c = sock({ auth: { token: 't' } });
    await gw.handleConnection(c);
    await expect(gw.handleSubscribe(c, 'alice')).resolves.toEqual({ event: 'subscribed', data: 'alice' });
  });

  it('subscribeToUser on an unauthenticated socket disconnects it', async () => {
    const { gw } = build();
    const c = sock();
    const res = await gw.handleSubscribe(c, 'victim');
    expect(res).toEqual({ event: 'error', data: 'Unauthorized' });
    expect(c.disconnect).toHaveBeenCalled();
    expect(c.join).not.toHaveBeenCalled();
  });
});
