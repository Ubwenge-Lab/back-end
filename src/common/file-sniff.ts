export type SniffedType =
  | 'application/pdf'
  | 'image/jpeg'
  | 'image/png'
  | 'image/webp'
  | 'application/dicom';

/**
 * Decides the file type from its own bytes (magic numbers). Client-declared types and file names
 * are never trusted. DICOM (a `DICM` marker at offset 128) is only reported when asked for.
 */
export function sniffFileType(buf: Buffer, opts: { allowDicom?: boolean } = {}): SniffedType | null {
  if (buf.length >= 5 && buf.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (
    buf.length >= 8 &&
    buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return 'image/png';
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('latin1') === 'RIFF' &&
    buf.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (opts.allowDicom && buf.length >= 132 && buf.subarray(128, 132).toString('latin1') === 'DICM') {
    return 'application/dicom';
  }
  return null;
}

/** Declared types that mean the same thing as the sniffed one. */
export function declaredMatches(declared: string, sniffed: SniffedType): boolean {
  const d = declared.toLowerCase();
  if (sniffed === 'image/jpeg') return d === 'image/jpeg' || d === 'image/jpg';
  if (sniffed === 'application/dicom') {
    return d === 'application/dicom' || d === 'image/x-dicom' || d === 'application/octet-stream';
  }
  return d === sniffed;
}
