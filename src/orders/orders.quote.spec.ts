import { OrdersService } from './orders.service';
import { FLAT_DELIVERY_FEE_RWF } from './orders.constants';

describe('order quote', () => {
  const svc = new (OrdersService as any)({}, {}, {}, {}, {}, {}) as OrdersService;

  it('quotes the flat fee for delivery and none for pickup', () => {
    expect(svc.getQuote('DELIVERY')).toMatchObject({ type: 'DELIVERY', deliveryFee: FLAT_DELIVERY_FEE_RWF });
    expect(svc.getQuote('PICKUP')).toMatchObject({ type: 'PICKUP', deliveryFee: 0 });
    expect(svc.getQuote()).toMatchObject({ type: 'PICKUP', deliveryFee: 0 });
  });
});
