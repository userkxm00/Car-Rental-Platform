import {
  Controller,
  Headers,
  HttpCode,
  Inject,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { Public } from '../../auth/auth.guard';
import { WebhookInboxService, WebhookInboxResult } from '../application/webhook-inbox.service';

/**
 * PHASE-09 / 09-D03 — the provider webhook boundary.
 *
 * Public by necessity (providers hold no user JWT), authenticated by the
 * provider signature over the RAW body instead: the JWT guard is skipped,
 * but the inbox service refuses unsigned/invalid events with 401 before
 * anything is persisted. Unknown providers 404. Tenant scoping happens
 * during reconciliation, never from URL trust.
 */
@Controller('payments/webhooks')
export class PaymentWebhooksController {
  constructor(
    @Inject(WebhookInboxService) private readonly inbox: WebhookInboxService,
  ) {}

  @Post(':provider')
  @Public()
  @HttpCode(200)
  async receive(
    @Param('provider') provider: string,
    @Req() request: RawBodyRequest<Request>,
    @Headers('x-signature') signature: string | undefined,
  ): Promise<WebhookInboxResult> {
    return this.inbox.receive(provider, request.rawBody, signature);
  }
}
