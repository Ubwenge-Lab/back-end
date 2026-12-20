import 'reflect-metadata';
import { Test, TestingModule } from '@nestjs/testing';
import {
  THROTTLER_LIMIT,
  THROTTLER_TTL,
} from '@nestjs/throttler/dist/throttler.constants';
import { AvailabilityController } from './availability.controller';
import { AvailabilityService } from './availability.service';
import { publicSlotsLimit } from '../../common/throttling/throttle.config';

describe('AvailabilityController', () => {
  let controller: AvailabilityController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [AvailabilityController],
      providers: [
        {
          provide: AvailabilityService,
          useValue: {},
        },
      ],
    }).compile();

    controller = module.get<AvailabilityController>(AvailabilityController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('throttles the public slots route per IP with the configurable limit', () => {
    const proto = AvailabilityController.prototype as any;
    const handler = proto.getAvailableSlots;
    const keys: any[] = Reflect.getMetadataKeys(handler);
    const limitKey = keys.find((k) => String(k).includes('THROTTLER:LIMIT'));
    const ttlKey = keys.find((k) => String(k).includes('THROTTLER:TTL'));
    expect(limitKey).toBeDefined();
    expect(ttlKey).toBeDefined();
    const limit = Reflect.getMetadata(limitKey!, handler);
    expect(typeof limit).toBe('function');
    expect(limit()).toBe(publicSlotsLimit());
    expect(Reflect.getMetadata(ttlKey!, handler)).toBe(60000);
  });
});
