import { Logger } from '@nestjs/common';
import { EmailService } from './email.service';

describe('EmailService logging', () => {
  afterEach(() => jest.restoreAllMocks());

  it('never writes temp passwords to stdout/logs, even when Resend is unconfigured', async () => {
    const sinks = [
      ...(['log', 'warn', 'error', 'debug'] as const).map((m) =>
        jest.spyOn(Logger.prototype, m).mockImplementation(),
      ),
      ...(['log', 'warn', 'error'] as const).map((m) =>
        jest.spyOn(console, m).mockImplementation(),
      ),
    ];
    const svc = new EmailService({ get: () => undefined } as any);
    await svc.sendHospitalStaffCredentials(
      'a@example.test',
      'S3cretTemp!',
      'Hospital',
      'DOCTOR',
    );
    await svc.sendBranchCredentials('a@example.test', 'S3cretTemp!', 'Ph');
    await svc.sendStaffCredentials(
      'a@example.test',
      'S3cretTemp!',
      'Ph',
      'B',
      'PHARMACIST',
    );
    const text = JSON.stringify(sinks.map((s) => s.mock.calls));
    expect(text).not.toContain('S3cretTemp!');
  });
});
