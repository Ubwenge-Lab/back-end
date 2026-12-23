import { BadRequestException } from '@nestjs/common';
import { parseOrigin } from './prescription-origin';

describe('parseOrigin', () => {
  it('absent -> null', () => expect(parseOrigin()).toBeNull());
  it('parses Kigali', () =>
    expect(parseOrigin('-1.9441', '30.0619')).toEqual({
      lat: -1.9441,
      lng: 30.0619,
    }));
  it('accepts the bounds', () => {
    expect(parseOrigin('90', '180')).toEqual({ lat: 90, lng: 180 });
    expect(parseOrigin('-90', '-180')).toEqual({ lat: -90, lng: -180 });
  });
  it.each([
    ['91', '10'],
    ['-90.5', '10'],
    ['10', '181'],
    ['abc', '10'],
    ['', '10'],
    ['1e2', '10'],
    ['NaN', '10'],
    ['Infinity', '10'],
    ['1,5', '10'],
  ])('rejects lat=%s lng=%s', (a, b) => {
    expect(() => parseOrigin(a, b)).toThrow(BadRequestException);
  });
  it('needs both or neither', () => {
    expect(() => parseOrigin('1', undefined)).toThrow(BadRequestException);
    expect(() => parseOrigin(undefined, '1')).toThrow(BadRequestException);
  });
  it('rejects repeated params (arrays)', () => {
    expect(() => parseOrigin(['1', '2'], '3')).toThrow(BadRequestException);
  });
  it('never echoes the value in the error', () => {
    try {
      parseOrigin('-1.99999', '999.5');
    } catch (e) {
      expect(JSON.stringify((e as any).getResponse())).not.toMatch(/999|1\.99/);
    }
  });
});
