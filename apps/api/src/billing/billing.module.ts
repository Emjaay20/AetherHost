import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { BillingController } from './billing.controller';
import { BillingService } from './billing.service';
import { EntitlementsModule } from '../entitlements/entitlements.module';
import { WebhookProcessor } from './webhook.processor';
import { isTrafficOnlyReplica } from '../runtime-role';

@Module({
  imports: [
    EntitlementsModule,
    BullModule.registerQueue({
      name: 'webhooks',
    }),
  ],
  controllers: [BillingController],
  // The standby can still enqueue incoming webhooks; the primary consumes
  // them. Never start an additional processor just to bridge HTTP traffic.
  providers: [BillingService, ...(isTrafficOnlyReplica() ? [] : [WebhookProcessor])],
  exports: [BillingService, BullModule],
})
export class BillingModule {}
