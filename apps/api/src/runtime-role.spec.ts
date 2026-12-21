jest.mock('@nestjs/bullmq', () => ({
  BullModule: { registerQueue: jest.fn(() => class QueueModule {}) },
  InjectQueue: () => () => undefined,
  Processor: () => () => undefined,
  WorkerHost: class WorkerHost {},
}));

import { isTrafficOnlyReplica, scheduleOptions } from './runtime-role';

describe('control-plane runtime roles', () => {
  it('keeps scheduled work enabled for the normal API', () => {
    expect(isTrafficOnlyReplica({})).toBe(false);
    expect(scheduleOptions({})).toEqual({ cronJobs: true, intervals: true, timeouts: true });
  });

  it('disables scheduled work only for the explicitly configured standby', () => {
    const env = { AETHERHOST_TRAFFIC_ONLY: 'true' };
    expect(isTrafficOnlyReplica(env)).toBe(true);
    expect(scheduleOptions(env)).toEqual({ cronJobs: false, intervals: false, timeouts: false });
    expect(isTrafficOnlyReplica({ AETHERHOST_TRAFFIC_ONLY: 'false' })).toBe(false);
  });

  it.each([
    ['true', false],
    ['false', true],
  ])('registers the billing worker only when traffic-only is %s', (value, expected) => {
    const before = process.env.AETHERHOST_TRAFFIC_ONLY;
    try {
      process.env.AETHERHOST_TRAFFIC_ONLY = value;
      jest.isolateModules(() => {
        const { BillingModule } = require('./billing/billing.module');
        const providers = Reflect.getMetadata('providers', BillingModule) as Array<{ name?: string }>;
        expect(providers.some((provider) => provider.name === 'WebhookProcessor')).toBe(expected);
      });
    } finally {
      if (before === undefined) delete process.env.AETHERHOST_TRAFFIC_ONLY;
      else process.env.AETHERHOST_TRAFFIC_ONLY = before;
    }
  });
});
