import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { PaymentsRepository } from '../infrastructure/payments.repository';
import { BookingFinanceContext } from '../infrastructure/payments.repository';
import { PaymentsErrorCode } from '../domain/payment-rules';
import {
  PAYMENT_PROVIDERS,
  PaymentProviderPort,
  ProviderEventEnvelope,
} from '../providers/payment-provider.port';

export interface WebhookInboxResult {
  status: 'received' | 'duplicate';
  eventId: string;
  externalEventId: string;
}

/**
 * PHASE-09 / 09-D02..09-D04 — the provider webhook inbox.
 *
 * The pipeline is exactly the docs/43 rule: receipt → signature
 * verification → idempotent persistence → reconciliation. A provider
 * event never marks money successful by itself; internal financial truth
 * stays with the 09-A record/confirm pipeline (staff confirmation for the
 * manual R1 provider).
 *
 * Release 1 registers the manual adapter only — it accepts no webhooks —
 * plus the disabled Chargily skeleton (09-D05). The machinery (signature
 * boundary, raw-body discipline, idempotent inbox) is exercised through
 * the port contract and test doubles so a future live adapter plugs in
 * without touching this service.
 */
@Injectable()
export class WebhookInboxService {
  private readonly providers: Map<string, PaymentProviderPort>;

  constructor(
    private readonly repository: PaymentsRepository,
    @Inject(PAYMENT_PROVIDERS) providers: PaymentProviderPort[],
  ) {
    this.providers = new Map(providers.map((provider) => [provider.providerId, provider]));
  }

  /** Registered provider ids (diagnostics/tests). */
  registeredProviders(): string[] {
    return [...this.providers.keys()];
  }

  /**
   * Receive one raw webhook: verify the signature, persist idempotently,
   * then dispatch to reconciliation. Replays short-circuit as `duplicate`.
   */
  async receive(
    providerId: string,
    rawBody: Buffer | undefined,
    signatureHeader: string | undefined,
  ): Promise<WebhookInboxResult> {
    const provider = this.providers.get(providerId);
    if (!provider) {
      throw new NotFoundException({
        code: PaymentsErrorCode.PAYMENT_PROVIDER_UNKNOWN,
        message: 'Unknown payment provider.',
      });
    }
    if (!rawBody || rawBody.length === 0) {
      throw new BadRequestException({
        code: PaymentsErrorCode.PAYMENT_WEBHOOK_PAYLOAD_MISSING,
        message: 'The raw webhook payload is required for signature verification.',
      });
    }
    // 09-D03: the signature boundary is evaluated over the raw bytes —
    // a parsed/re-serialized body would defeat HMAC verification.
    if (!provider.verifyWebhookSignature(rawBody, signatureHeader)) {
      throw new UnauthorizedException({
        code: PaymentsErrorCode.PAYMENT_WEBHOOK_SIGNATURE_INVALID,
        message: 'The webhook signature could not be verified.',
      });
    }
    let envelope: ProviderEventEnvelope;
    try {
      envelope = provider.parseWebhookEvent(rawBody);
    } catch {
      throw new BadRequestException({
        code: PaymentsErrorCode.PAYMENT_WEBHOOK_PAYLOAD_INVALID,
        message: 'The verified webhook payload is malformed.',
      });
    }
    if (!envelope.externalEventId || !envelope.eventType) {
      throw new BadRequestException({
        code: PaymentsErrorCode.PAYMENT_WEBHOOK_PAYLOAD_INVALID,
        message: 'The webhook envelope requires externalEventId and eventType.',
      });
    }

    // 09-D04: persist-before-process with the (provider, externalEventId)
    // uniqueness — a replay never applies twice. The provider-supplied
    // tenant hint is NOT trusted at receipt: the inbox row starts
    // tenant-less and dispatch resolves ownership against real data.
    const inserted = await this.repository.insertProviderEventIfAbsent({
      provider: providerId,
      externalEventId: envelope.externalEventId,
      eventType: envelope.eventType,
      payload: envelope.payload as never,
    });
    if (!inserted) {
      return { status: 'duplicate', eventId: '', externalEventId: envelope.externalEventId };
    }

    await this.dispatch(provider, envelope, inserted.id);
    return { status: 'received', eventId: inserted.id, externalEventId: envelope.externalEventId };
  }

  /**
   * Reconciliation hook. R1 policy: provider events are evidence, not
   * settlement — an event that carries no resolvable internal reference is
   * IGNORED; resolvable ones are recorded PROCESSED for audit, and the
   * internal money state still changes only through the 09-A/09-C flows.
   * A future live adapter narrows this hook into typed confirm/refund
   * mappings behind the same verification + idempotency gates.
   */
  private async dispatch(
    provider: PaymentProviderPort,
    envelope: ProviderEventEnvelope,
    eventId: string,
  ): Promise<void> {
    void provider;
    const booking = await this.resolveBooking(envelope);
    // The tenant stamp comes from the successful tenant-scoped lookup —
    // the provider's claim is proven, never trusted.
    await this.repository.markProviderEventProcessed(
      eventId,
      booking ? 'PROCESSED' : 'IGNORED',
      new Date(),
      booking ? envelope.tenantId : undefined,
    );
  }

  /**
   * Resolve the provider-supplied references against real rows. The event
   * only earns a tenant stamp when the booking exists inside that tenant —
   * otherwise the event is recorded IGNORED with no ownership.
   */
  private async resolveBooking(envelope: ProviderEventEnvelope): Promise<BookingFinanceContext | null> {
    if (!envelope.tenantId || !envelope.bookingId) {
      return null;
    }
    if (!UUID_PATTERN.test(envelope.tenantId) || !UUID_PATTERN.test(envelope.bookingId)) {
      return null;
    }
    return this.repository.findBookingFinanceContext(envelope.tenantId, envelope.bookingId);
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
