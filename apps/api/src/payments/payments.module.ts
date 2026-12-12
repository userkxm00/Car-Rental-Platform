import { Module } from '@nestjs/common';
import type { AppEnv } from '@kavriqo/config';
import { AuthorizationModule } from '../authorization/authorization.module';
import { BillingModule } from '../billing/billing.module';
import { APP_ENV } from '../config/app-env.token';
import { IdentityModule } from '../identity/identity.module';
import { SecurityModule } from '../security/security.module';
import { PaymentsService } from './application/payments.service';
import { WebhookInboxService } from './application/webhook-inbox.service';
import { PaymentsRepository } from './infrastructure/payments.repository';
import { PaymentsController } from './presentation/payments.controller';
import { PaymentWebhooksController } from './presentation/payment-webhooks.controller';
import { PAYMENT_PROVIDERS, PaymentProviderPort } from './providers/payment-provider.port';
import { ManualPaymentProvider } from './providers/manual-provider';
import { ChargilyPaymentProvider } from './providers/chargily-provider';

/**
 * PHASE-09 / 09-A: rental payments — the booking payment intent, manual
 * payment records with the confirmation workflow, and the deposit hold
 * lifecycle. All money is integer minor units derived from the immutable
 * booking price snapshot; nothing in this module deletes money.
 *
 * 09-C adds refunds / financial adjustments / deposit settlement behind
 * the payment.refund approval boundary. 09-D adds the provider boundary:
 * the manual R1 adapter plus the disabled Chargily skeleton, and the
 * public webhook inbox (signature-verified, idempotent) for future
 * online providers — provider events never settle money by themselves.
 */
@Module({
  imports: [IdentityModule, AuthorizationModule, SecurityModule, BillingModule],
  controllers: [PaymentsController, PaymentWebhooksController],
  providers: [
    PaymentsService,
    PaymentsRepository,
    WebhookInboxService,
    {
      provide: PAYMENT_PROVIDERS,
      inject: [APP_ENV],
      useFactory: (env: AppEnv): PaymentProviderPort[] => [
        new ManualPaymentProvider(),
        new ChargilyPaymentProvider({
          enabled: env.CHARGILY_ENABLED,
          webhookSecret: env.CHARGILY_WEBHOOK_SECRET ?? null,
        }),
      ],
    },
  ],
  exports: [PaymentsService],
})
export class PaymentsModule {}
