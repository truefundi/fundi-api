import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { UserRole } from '@prisma/client';
import { Throttle } from '@nestjs/throttler';
import {
  ApiConsumes,
  ApiExtraModels,
  ApiOperation,
  ApiResponse,
  getSchemaPath,
} from '@nestjs/swagger';
import {
  Auth,
  StaffAuth,
  AuthUser,
  CurrentUser,
} from '../common/decorators/auth.decorator';
import { CreateMockPaymentDto } from './dto/create-mock-payment.dto';
import { CreateCompletedPaymentDto } from './dto/create-completed-payment.dto';
import { ExtendPaymentDto } from './dto/extend-payment.dto';
import { RecordProcessedPaymentDto } from './dto/record-processed-payment.dto';
import { UpdateCompletedPaymentDto } from './dto/update-completed-payment.dto';
import { PaymentQuoteDto } from './dto/payment-quote.dto';
import { PaymentAvailabilityDto } from './dto/payment-availability.dto';
import { CreatePaymentClaimDto } from './dto/create-payment-claim.dto';
import { CreateAdminPaymentClaimDto } from './dto/create-admin-payment-claim.dto';
import {
  CreatePaymentMethodDto,
  UpdatePaymentMethodDto,
} from './dto/payment-method.dto';
import { ListPaymentClaimsDto } from './dto/list-payment-claims.dto';
import { ReviewPaymentClaimDto } from './dto/review-payment-claim.dto';
import { PaymentsService } from './payments.service';
import {
  MAX_UPLOAD_BYTES,
  toStreamableFile,
  UploadedFileData,
} from '../technicians/documents/file.util';
import { RequirePermissions } from '../staff/permissions.guard';
import { ListAdminPaymentsQueryDto } from './dto/list-admin-payments-query.dto';
import {
  AdminPaymentPageDto,
  AdminPaymentSummaryDto,
} from './dto/admin-payment-page.dto';

@Controller('api/v1')
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  @Get('payments/quote')
  quote(@Query() dto: PaymentQuoteDto) {
    return this.payments.quote(dto);
  }

  @Get('payments/methods')
  listEnabledPaymentMethods() {
    return this.payments.listEnabledPaymentMethods();
  }

  @Get('admin/payment-methods')
  @StaffAuth('payments.view')
  listPaymentMethodsForAdmin() {
    return this.payments.listPaymentMethodsForAdmin();
  }

  @Post('admin/payment-methods')
  @StaffAuth('payments.manage')
  createPaymentMethod(
    @Body() dto: CreatePaymentMethodDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.payments.createPaymentMethod(dto, user.id);
  }

  @Patch('admin/payment-methods/:methodId')
  @StaffAuth('payments.manage')
  updatePaymentMethod(
    @Param('methodId', ParseUUIDPipe) methodId: string,
    @Body() dto: UpdatePaymentMethodDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.payments.updatePaymentMethod(methodId, dto, user.id);
  }

  @Delete('admin/payment-methods/:methodId')
  @StaffAuth('payments.manage')
  deletePaymentMethod(
    @Param('methodId', ParseUUIDPipe) methodId: string,
    @CurrentUser() user: AuthUser,
  ) {
    return this.payments.deletePaymentMethod(methodId, user.id);
  }

  @Get('payments/availability')
  @Auth(UserRole.CUSTOMER)
  @ApiOperation({
    summary: 'Check for an unused valid booking payment or latest payment claim',
  })
  paymentAvailability(
    @CurrentUser() user: AuthUser,
    @Query() dto: PaymentAvailabilityDto,
  ) {
    return this.payments.paymentAvailability(user.id, dto);
  }

  @Post('payments/mock')
  @Auth(UserRole.CUSTOMER, UserRole.TECHNICIAN)
  createMock(@CurrentUser() user: AuthUser, @Body() dto: CreateMockPaymentDto) {
    return this.payments.createMockPayment(user.id, dto);
  }

  @Post('payments/processed')
  @Auth(UserRole.CUSTOMER, UserRole.TECHNICIAN)
  recordProcessed(
    @CurrentUser() user: AuthUser,
    @Body() dto: RecordProcessedPaymentDto,
  ) {
    return this.payments.recordFrontendProcessedPayment(user.id, dto);
  }

  @Get('payments/mine')
  @Auth(UserRole.CUSTOMER, UserRole.TECHNICIAN)
  listMine(@CurrentUser() user: AuthUser) {
    return this.payments.listMine(user.id);
  }

  @Post('payments/claims')
  @Auth(UserRole.CUSTOMER, UserRole.TECHNICIAN)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @UseInterceptors(
    FileInterceptor('screenshot', {
      limits: { files: 1, fileSize: MAX_UPLOAD_BYTES, fields: 10 },
    }),
  )
  @ApiConsumes('application/json', 'multipart/form-data')
  @ApiOperation({
    summary: 'Report an offline payment, optionally with a screenshot',
    description:
      'Send JSON, or multipart/form-data with an optional `screenshot` file (JPEG, PNG or WebP, up to 5 MiB).',
  })
  submitPaymentClaim(
    @CurrentUser() user: AuthUser,
    @Body() dto: CreatePaymentClaimDto,
    @UploadedFile() screenshot?: UploadedFileData,
  ) {
    return this.payments.submitPaymentClaim(
      user.id,
      dto,
      user.id,
      screenshot,
    );
  }

  @Get('payments/claims/mine')
  @Auth(UserRole.CUSTOMER, UserRole.TECHNICIAN)
  listMyPaymentClaims(@CurrentUser() user: AuthUser) {
    return this.payments.listMyPaymentClaims(user.id);
  }

  /** The claimant and staff who can view payments may open it. */
  @Get('payments/claims/:claimId/screenshot')
  @Auth(UserRole.CUSTOMER, UserRole.TECHNICIAN, UserRole.ADMIN)
  @RequirePermissions('payments.view')
  @Header('X-Content-Type-Options', 'nosniff')
  @Header('Cache-Control', 'private, no-store')
  async downloadClaimScreenshot(
    @CurrentUser() user: AuthUser,
    @Param('claimId', ParseUUIDPipe) claimId: string,
  ) {
    return toStreamableFile(
      await this.payments.downloadClaimScreenshot(user, claimId),
    );
  }

  @Post('admin/payment-claims')
  @StaffAuth('payments.manage')
  createAdminPaymentClaim(
    @CurrentUser() user: AuthUser,
    @Body() dto: CreateAdminPaymentClaimDto,
  ) {
    const { customerId, ...claimDto } = dto;
    return this.payments.submitPaymentClaim(customerId, claimDto, user.id);
  }

  @Get('admin/payment-claims')
  @StaffAuth('payments.view')
  listPaymentClaimsForAdmin(@Query() query: ListPaymentClaimsDto) {
    return this.payments.listPaymentClaimsForAdmin(query);
  }

  @Get('admin/payment-claims/:claimId')
  @StaffAuth('payments.view')
  getPaymentClaimForAdmin(
    @Param('claimId', ParseUUIDPipe) claimId: string,
  ) {
    return this.payments.getPaymentClaimForAdmin(claimId);
  }

  @Patch('admin/payment-claims/:claimId/review')
  @StaffAuth('payments.approve')
  reviewPaymentClaim(
    @Param('claimId', ParseUUIDPipe) claimId: string,
    @Body() dto: ReviewPaymentClaimDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.payments.reviewPaymentClaim(claimId, dto, user.id);
  }

  @Delete('admin/payment-claims/:claimId')
  @StaffAuth('payments.manage')
  deletePaymentClaim(
    @Param('claimId', ParseUUIDPipe) claimId: string,
    @CurrentUser() user: AuthUser,
  ) {
    return this.payments.deletePaymentClaim(claimId, user.id);
  }

  @Get('admin/payments')
  @StaffAuth('payments.view')
  @ApiExtraModels(AdminPaymentPageDto)
  @ApiOperation({
    summary: 'List booking payments',
    description:
      'Send page=1 (or any supported query parameter) for a bounded, read-only paginated list. Filters combine with AND and paidAt dates use [from,to). Without query parameters, returns the legacy full array. Paginated rows omit pricing snapshots and contain only the latest assignment. VALID/RESUMED payments past validUntil are presented as EXPIRED.',
  })
  @ApiResponse({
    status: 200,
    schema: {
      oneOf: [
        { $ref: getSchemaPath(AdminPaymentPageDto) },
        {
          type: 'array',
          items: { type: 'object' },
          description: 'Legacy response without query parameters.',
        },
      ],
    },
  })
  listAll(@Query() query: ListAdminPaymentsQueryDto = {}) {
    return Object.values(query).some((value) => value !== undefined)
      ? this.payments.listPageForAdmin(query)
      : this.payments.listAll();
  }

  @Get('admin/payments/summary')
  @StaffAuth('payments.view')
  @ApiOperation({
    summary: 'Filtered payment counts and amounts by effective status',
    description:
      'Uses the same search, status, requestType, customer, service and paidAt filters as the paginated list. Counts all matching records; page, limit and sorting are ignored. Read-only: does not expire payments in storage.',
  })
  @ApiResponse({ status: 200, type: AdminPaymentSummaryDto })
  summary(@Query() query: ListAdminPaymentsQueryDto) {
    return this.payments.summaryForAdmin(query);
  }

  @Get('admin/payments/completed')
  @StaffAuth('payments.view')
  listCompleted() {
    return this.payments.listCompletedPayments();
  }

  @Post('admin/payments/completed')
  @StaffAuth('payments.manage')
  createCompleted(
    @Body() dto: CreateCompletedPaymentDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.payments.createCompletedPayment(dto, user.id);
  }

  @Get('admin/payments/completed/:paymentId')
  @StaffAuth('payments.view')
  getCompleted(@Param('paymentId', ParseUUIDPipe) paymentId: string) {
    return this.payments.getCompletedPayment(paymentId);
  }

  @Patch('admin/payments/completed/:paymentId')
  @StaffAuth('payments.manage')
  updateCompleted(
    @Param('paymentId', ParseUUIDPipe) paymentId: string,
    @Body() dto: UpdateCompletedPaymentDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.payments.updateCompletedPayment(paymentId, dto, user.id);
  }

  @Delete('admin/payments/completed/:paymentId')
  @StaffAuth('payments.manage')
  deleteCompleted(
    @Param('paymentId', ParseUUIDPipe) paymentId: string,
    @CurrentUser() user: AuthUser,
  ) {
    return this.payments.deleteCompletedPayment(paymentId, user.id);
  }

  @Patch('admin/payments/:paymentId/extend')
  @StaffAuth('payments.manage')
  extend(
    @Param('paymentId', ParseUUIDPipe) paymentId: string,
    @Body() dto: ExtendPaymentDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.payments.extend(paymentId, dto, user.id);
  }
}
