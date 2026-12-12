import { Body, Controller, Get, HttpCode, Param, Post, UseGuards } from '@nestjs/common';
import {
  AuthUserId,
  PermissionGuard,
  RequirePermission,
} from '../../authorization/guard/permission.guard';
import { Permission } from '../../authorization/permissions';
import { AgencyScopeGuard } from '../../authorization/scope/tenant-scope';
import { RateLimit, RateLimitGuard } from '../../security/rate-limit/rate-limit.guard';
import { PaymentsService } from '../application/payments.service';
import type {
  AdjustmentInputBody,
  AdjustmentResponse,
  DepositHoldResponse,
  PaymentRecordInputBody,
  PaymentRecordResponse,
  PaymentSummaryResponse,
  RefundRecordInputBody,
  RefundRecordResponse,
} from '../domain/payment-contract';

/**
 * PHASE-09 / 09-A staff surface: the booking payment intent
 * (09-A01/09-A04), manual payment records with evidence
 * (09-A02/09-A03/09-A05), the manual confirmation workflow (09-A08)
 * and the deposit hold lifecycle (09-A06).
 *
 * Every route is agency-scoped and permission-guarded; amounts always
 * trace to the immutable booking price snapshot and the confirmed
 * records — clients never supply totals.
 */
@Controller('agencies/:agencyId')
@UseGuards(RateLimitGuard)
@RateLimit({ windowMs: 60_000, max: 120 })
export class PaymentsController {
  constructor(private readonly service: PaymentsService) {}

  @Get('bookings/:bookingId/payments')
  @UseGuards(AgencyScopeGuard, PermissionGuard)
  @RequirePermission(Permission.PAYMENT_READ)
  async bookingPayments(
    @Param('agencyId') agencyId: string,
    @Param('bookingId') bookingId: string,
  ): Promise<PaymentSummaryResponse> {
    return this.service.getBookingPayments(agencyId, bookingId);
  }

  @Post('bookings/:bookingId/payments/records')
  @HttpCode(201)
  @UseGuards(AgencyScopeGuard, PermissionGuard)
  @RequirePermission(Permission.PAYMENT_RECORD)
  async recordPayment(
    @Param('agencyId') agencyId: string,
    @Param('bookingId') bookingId: string,
    @AuthUserId() userId: string,
    @Body() body: PaymentRecordInputBody,
  ): Promise<PaymentRecordResponse> {
    return this.service.recordPayment(agencyId, bookingId, userId, body ?? {});
  }

  @Post('bookings/:bookingId/payments/records/:recordId/confirm')
  @HttpCode(201)
  @UseGuards(AgencyScopeGuard, PermissionGuard)
  @RequirePermission(Permission.PAYMENT_RECORD)
  async confirmRecord(
    @Param('agencyId') agencyId: string,
    @Param('bookingId') bookingId: string,
    @Param('recordId') recordId: string,
    @AuthUserId() userId: string,
  ): Promise<PaymentRecordResponse> {
    return this.service.confirmRecord(agencyId, bookingId, recordId, userId);
  }

  @Post('bookings/:bookingId/payments/records/:recordId/void')
  @HttpCode(201)
  @UseGuards(AgencyScopeGuard, PermissionGuard)
  @RequirePermission(Permission.PAYMENT_RECORD)
  async voidRecord(
    @Param('agencyId') agencyId: string,
    @Param('bookingId') bookingId: string,
    @Param('recordId') recordId: string,
  ): Promise<PaymentRecordResponse> {
    return this.service.voidRecord(agencyId, bookingId, recordId);
  }

  @Post('bookings/:bookingId/deposit/release')
  @HttpCode(201)
  @UseGuards(AgencyScopeGuard, PermissionGuard)
  @RequirePermission(Permission.PAYMENT_RECORD)
  async releaseDeposit(
    @Param('agencyId') agencyId: string,
    @Param('bookingId') bookingId: string,
    @AuthUserId() userId: string,
    @Body() body: { note?: string },
  ): Promise<DepositHoldResponse> {
    const note =
      body?.note === undefined || body.note === null ? null : String(body.note).trim() || null;
    return this.service.releaseDeposit(agencyId, bookingId, userId, note);
  }

  // ── 09-C refunds / adjustments — approval boundary is payment.refund (09-C05) ──

  @Post('bookings/:bookingId/payments/refunds')
  @HttpCode(201)
  @UseGuards(AgencyScopeGuard, PermissionGuard)
  @RequirePermission(Permission.PAYMENT_REFUND)
  async recordRefund(
    @Param('agencyId') agencyId: string,
    @Param('bookingId') bookingId: string,
    @AuthUserId() userId: string,
    @Body() body: RefundRecordInputBody,
  ): Promise<RefundRecordResponse> {
    return this.service.recordRefund(agencyId, bookingId, userId, body ?? {});
  }

  @Post('bookings/:bookingId/payments/refunds/:refundId/confirm')
  @HttpCode(201)
  @UseGuards(AgencyScopeGuard, PermissionGuard)
  @RequirePermission(Permission.PAYMENT_REFUND)
  async confirmRefund(
    @Param('agencyId') agencyId: string,
    @Param('bookingId') bookingId: string,
    @Param('refundId') refundId: string,
    @AuthUserId() userId: string,
  ): Promise<RefundRecordResponse> {
    return this.service.confirmRefund(agencyId, bookingId, refundId, userId);
  }

  @Post('bookings/:bookingId/payments/refunds/:refundId/void')
  @HttpCode(201)
  @UseGuards(AgencyScopeGuard, PermissionGuard)
  @RequirePermission(Permission.PAYMENT_REFUND)
  async voidRefund(
    @Param('agencyId') agencyId: string,
    @Param('bookingId') bookingId: string,
    @Param('refundId') refundId: string,
  ): Promise<RefundRecordResponse> {
    return this.service.voidRefund(agencyId, bookingId, refundId);
  }

  @Post('bookings/:bookingId/payments/adjustments')
  @HttpCode(201)
  @UseGuards(AgencyScopeGuard, PermissionGuard)
  @RequirePermission(Permission.PAYMENT_REFUND)
  async applyAdjustment(
    @Param('agencyId') agencyId: string,
    @Param('bookingId') bookingId: string,
    @AuthUserId() userId: string,
    @Body() body: AdjustmentInputBody,
  ): Promise<AdjustmentResponse> {
    return this.service.applyAdjustment(agencyId, bookingId, userId, body ?? {});
  }

  @Post('bookings/:bookingId/payments/adjustments/:adjustmentId/void')
  @HttpCode(201)
  @UseGuards(AgencyScopeGuard, PermissionGuard)
  @RequirePermission(Permission.PAYMENT_REFUND)
  async voidAdjustment(
    @Param('agencyId') agencyId: string,
    @Param('bookingId') bookingId: string,
    @Param('adjustmentId') adjustmentId: string,
    @AuthUserId() userId: string,
  ): Promise<AdjustmentResponse> {
    return this.service.voidAdjustment(agencyId, bookingId, adjustmentId, userId);
  }

  @Post('bookings/:bookingId/deposit/refund')
  @HttpCode(201)
  @UseGuards(AgencyScopeGuard, PermissionGuard)
  @RequirePermission(Permission.PAYMENT_REFUND)
  async refundDeposit(
    @Param('agencyId') agencyId: string,
    @Param('bookingId') bookingId: string,
    @AuthUserId() userId: string,
    @Body() body: { note?: string },
  ): Promise<DepositHoldResponse> {
    const note =
      body?.note === undefined || body.note === null ? null : String(body.note).trim() || null;
    return this.service.refundDeposit(agencyId, bookingId, userId, note);
  }

  @Post('bookings/:bookingId/deposit/forfeit')
  @HttpCode(201)
  @UseGuards(AgencyScopeGuard, PermissionGuard)
  @RequirePermission(Permission.PAYMENT_REFUND)
  async forfeitDeposit(
    @Param('agencyId') agencyId: string,
    @Param('bookingId') bookingId: string,
    @AuthUserId() userId: string,
    @Body() body: { note?: string },
  ): Promise<DepositHoldResponse> {
    const note =
      body?.note === undefined || body.note === null ? null : String(body.note).trim() || null;
    return this.service.forfeitDeposit(agencyId, bookingId, userId, note);
  }
}
