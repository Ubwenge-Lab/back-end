import * as Sentry from '@sentry/nestjs';
import { BadRequestException } from '@nestjs/common';
import {
  DEDUPE_WINDOW_MS,
  MAX_PER_HOUR,
  reportSilentFailure,
  resetSilentFailureState,
  safeErrorCode,
} from './silent-failure';
import { scrubEvent } from './sentry-scrub';

jest.mock('@sentry/nestjs', () => {
  const scope = {
    setLevel: jest.fn(),
    setTag: jest.fn(),
    setFingerprint: jest.fn(),
    setContext: jest.fn(),
  };
  return {
    getClient: jest.fn(),
    withScope: jest.fn((cb: (s: typeof scope) => void) => cb(scope)),
    captureMessage: jest.fn(),
    __scope: scope,
  };
});

const S = Sentry as unknown as {
  getClient: jest.Mock;
  withScope: jest.Mock;
  captureMessage: jest.Mock;
  __scope: Record<string, jest.Mock>;
};

describe('reportSilentFailure', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetSilentFailureState();
    S.getClient.mockReturnValue({});
  });

  it('is a no-op without a Sentry client (no DSN)', () => {
    S.getClient.mockReturnValue(undefined);
    expect(reportSilentFailure('push', 'send', new Error('x'))).toBe(false);
    expect(S.captureMessage).not.toHaveBeenCalled();
  });

  it('sends one event with tags, stable fingerprint and a fixed message', () => {
    const err = Object.assign(new Error('boom'), { code: 'messaging/server-unavailable' });
    expect(reportSilentFailure('push', 'send', err, { count: 3 })).toBe(true);
    expect(S.captureMessage).toHaveBeenCalledTimes(1);
    expect(S.captureMessage).toHaveBeenCalledWith('Silent failure: push.send');
    expect(S.__scope.setTag).toHaveBeenCalledWith('area', 'push');
    expect(S.__scope.setTag).toHaveBeenCalledWith('operation', 'push.send');
    expect(S.__scope.setFingerprint).toHaveBeenCalledWith(['push', 'send', 'messaging/server-unavailable']);
    expect(S.__scope.setContext).toHaveBeenCalledWith('silent_failure', { count: 3 });
  });

  it('dedupes the same fingerprint inside the window, then reports again with a suppressed count', () => {
    const e = new TypeError('a');
    expect(reportSilentFailure('email', 'send', e, {}, 0)).toBe(true);
    expect(reportSilentFailure('email', 'send', e, {}, 1000)).toBe(false);
    expect(reportSilentFailure('email', 'send', e, {}, 2000)).toBe(false);
    expect(reportSilentFailure('email', 'send', new RangeError('b'), {}, 3000)).toBe(true); // other error name
    expect(reportSilentFailure('email', 'send', e, {}, DEDUPE_WINDOW_MS + 1)).toBe(true);
    expect(S.captureMessage).toHaveBeenCalledTimes(3);
    expect(S.__scope.setContext).toHaveBeenLastCalledWith('silent_failure', { suppressedSincePrevious: 2 });
  });

  it('caps the total per hour', () => {
    for (let i = 0; i < MAX_PER_HOUR + 10; i++) reportSilentFailure('job', `op${i}`, new Error('x'), {}, i);
    expect(S.captureMessage).toHaveBeenCalledTimes(MAX_PER_HOUR);
    expect(reportSilentFailure('job', 'later', new Error('x'), {}, 61 * 60_000)).toBe(true);
  });

  it('drops expected client errors (4xx)', () => {
    expect(reportSilentFailure('push', 'send', new BadRequestException('nope'))).toBe(false);
    expect(S.captureMessage).not.toHaveBeenCalled();
  });

  it('never sends the raw message, stack or PII: only a safe code and fixed text', () => {
    const pii = new Error('failed for jane@example.com +250788123456 Bearer abc.def.ghi room-secret-42');
    (pii as any).code = 'jane@example.com'; // not a safe token -> falls back to the error name
    reportSilentFailure('notification', 'create', pii);
    const sent = JSON.stringify([
      S.captureMessage.mock.calls,
      S.__scope.setTag.mock.calls,
      S.__scope.setFingerprint.mock.calls,
      S.__scope.setContext.mock.calls,
    ]);
    for (const bad of ['jane', 'example.com', '250788', 'Bearer', 'room-secret', 'stack']) {
      expect(sent).not.toContain(bad);
    }
    expect(S.__scope.setFingerprint).toHaveBeenCalledWith(['notification', 'create', 'Error']);
  });

  it('never throws, even for hostile errors or a broken Sentry', () => {
    const hostile = {
      get code(): string {
        throw new Error('getter');
      },
    };
    expect(() => reportSilentFailure('push', 'send', hostile)).not.toThrow();
    expect(() => reportSilentFailure('push', 'send2', null)).not.toThrow();
    S.withScope.mockImplementationOnce(() => {
      throw new Error('sentry down');
    });
    expect(() => reportSilentFailure('push', 'send3', new Error('x'))).not.toThrow();
    expect(reportSilentFailure('push', 'send4', undefined)).toBe(true);
  });

  it('safeErrorCode keeps only short machine tokens', () => {
    expect(safeErrorCode({ code: 'P2002' })).toBe('P2002');
    expect(safeErrorCode({ code: 503 })).toBe('503');
    expect(safeErrorCode({ code: 'has spaces and @' , name: 'FetchError'})).toBe('FetchError');
    expect(safeErrorCode('AmountMismatch')).toBe('AmountMismatch');
    expect(safeErrorCode('has spaces')).toBe('Error');
  });

  it('the event it produces survives the existing scrubber unchanged in shape', () => {
    const ev: any = { message: 'Silent failure: push.send', tags: { area: 'push' } };
    expect(scrubEvent(ev)).toEqual(ev);
  });
});
