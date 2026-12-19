import { buildScanKey, detectScanMime } from './scan.util';

const pad = (b: number[]) => Buffer.concat([Buffer.from(b), Buffer.alloc(16, 1)]);

describe('detectScanMime (magic bytes)', () => {
  it('accepts pdf, jpeg, png, webp by content', () => {
    expect(detectScanMime(Buffer.from('%PDF-1.7\n....'))).toBe('application/pdf');
    expect(detectScanMime(pad([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(
      detectScanMime(pad([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    ).toBe('image/png');
    expect(detectScanMime(Buffer.from('RIFF\x10\0\0\0WEBPVP8 ', 'latin1'))).toBe(
      'image/webp',
    );
  });

  it('rejects html, svg, exe, gif, empty and short buffers regardless of name', () => {
    expect(detectScanMime(Buffer.from('<html><script>alert(1)</script></html>'))).toBeNull();
    expect(detectScanMime(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
    expect(detectScanMime(Buffer.from('MZ\x90\x00\x03\x00\x00\x00\x04\x00\x00\x00', 'latin1'))).toBeNull();
    expect(detectScanMime(Buffer.from('GIF89a......', 'latin1'))).toBeNull();
    expect(detectScanMime(Buffer.alloc(0))).toBeNull();
    expect(detectScanMime(Buffer.from('%PDF'))).toBeNull();
  });

  it('RIFF that is not WEBP (e.g. WAV) is rejected', () => {
    expect(detectScanMime(Buffer.from('RIFF\x10\0\0\0WAVEfmt ', 'latin1'))).toBeNull();
  });
});

describe('buildScanKey', () => {
  it('is scans/<patientId>/<uuid> and unique, with no user-controlled part', () => {
    const a = buildScanKey('pat-1');
    const b = buildScanKey('pat-1');
    expect(a).toMatch(/^scans\/pat-1\/[0-9a-f-]{36}$/);
    expect(a).not.toBe(b);
  });
});
