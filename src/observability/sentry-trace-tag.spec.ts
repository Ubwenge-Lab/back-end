import 'reflect-metadata';

const setTag = jest.fn();
jest.mock('@sentry/nestjs', () => ({
  withScope: (cb: (s: unknown) => void) => cb({ setTag, setUser: jest.fn(), setExtra: jest.fn() }),
  captureException: jest.fn(),
}));
const traceId = jest.fn();
jest.mock('./trace-context', () => ({ activeTraceId: () => traceId() }));

import { captureServerError } from './sentry-context';

describe('captureServerError traceId tag', () => {
  beforeEach(() => setTag.mockClear());

  it('tags the active trace id', () => {
    traceId.mockReturnValue('a'.repeat(32));
    captureServerError(new Error('x'), {}, 'req-12345678', '/p');
    expect(setTag).toHaveBeenCalledWith('traceId', 'a'.repeat(32));
    expect(setTag).toHaveBeenCalledWith('requestId', 'req-12345678');
  });

  it('adds no traceId tag when no span is active', () => {
    traceId.mockReturnValue(undefined);
    captureServerError(new Error('x'), {}, 'req-12345678', '/p');
    expect(setTag.mock.calls.map((c) => c[0])).not.toContain('traceId');
  });
});
