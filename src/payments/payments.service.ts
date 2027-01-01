import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  BookingPaymentStatus,
  JobCooperationStatus,
  JobRequestType,
  JobStatus,
  PaymentClaimStatus,
  Prisma,
} from '@prisma/client';
import { randomUUID } from 'crypto';
import { AuditService } from '../audit/audit.service';
import type { AuthUser } from '../common/decorators/auth.decorator';
import { isStaffRole } from '../staff/staff-roles';
import { StorageService } from '../storage/storage.service';
import {
  detectFileType,
  MAX_UPLOAD_BYTES,
  UploadedFileData,
} from '../technicians/documents/file.util';
import { PrismaService } from '../database/prisma.service';
import { paginationMeta, resolveAdminPaging } from '../common/pagination';
import {
  ADMIN_PAYMENT_LIST_SELECT,
  adminPaymentWhere,
  effectivePaymentStatus,
  PaymentListAssignment,
} from './admin-payment-list';
import { ListAdminPaymentsQueryDto } from './dto/list-admin-payments-query.dto';
import { CreateMockPaymentDto } from './dto/create-mock-payment.dto';
import { ExtendPaymentDto } from './dto/extend-payment.dto';
import { RecordProcessedPaymentDto } from './dto/record-processed-payment.dto';
import { CreateCompletedPaymentDto } from './dto/create-completed-payment.dto';
import { UpdateCompletedPaymentDto } from './dto/update-completed-payment.dto';
import { PaymentQuoteDto } from './dto/payment-quote.dto';
import { PaymentAvailabilityDto } from './dto/payment-availability.dto';
import { CreatePaymentClaimDto } from './dto/create-payment-claim.dto';
import {
  CreatePaymentMethodDto,
  UpdatePaymentMethodDto,
} from './dto/payment-method.dto';
import { ListPaymentClaimsDto } from './dto/list-payment-claims.dto';
import { ReviewPaymentClaimDto } from './dto/review-payment-claim.dto';
import { PaymentProvidersService } from './payment-providers.service';
import { PaymentEventsService } from './payment-events.service';
import { signBookingPayment } from './payment-signature';
import {
  calculatePaymentQuote,
  PaymentPricingQuote,
  ServiceForPricing,
} from './payment-pricing';

const BOOKING_VALIDITY_SECONDS = 7 * 24 * 60 * 60;
const PAYMENT_CLAIM_INCLUDE = {
  customer: { select: { id: true, fullName: true, phoneNumber: true } },
  serviceCategory: { select: { id: true, name: true, slug: true } },
  reviewedBy: { select: { id: true, fullName: true, email: true } },
  bookingPayment: {
    select: {
      id: true,
      jobId: true,
      status: true,
      amount: true,
      paidAt: true,
      validUntil: true,
    },
  },
} satisfies Prisma.PaymentClaimInclude;

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly audit: AuditService,
    private readonly providers: PaymentProvidersService,
    private readonly paymentEvents: PaymentEventsService,
    private readonly storage: StorageService,
  ) {}

  async createMockPayment(customerId: string, dto: CreateMockPaymentDto) {
    this.providers.assertSimulationAvailable();
    const requestType = dto.requestType ?? JobRequestType.NORMAL;
    const category = await this.getServiceForPricing(dto.serviceCategoryId);
    const pricing = calculatePaymentQuote(category, requestType);

    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: customerId },
      select: { phoneNumber: true },
    });
    const key = this.config.get<string>('mockPayment.key');
    const secret = this.config.get<string>('mockPayment.secret');
    if (!key || !secret) {
      throw new ServiceUnavailableException(
        'Mock payment is not configured. Set MOCK_PAYMENT_KEY and MOCK_PAYMENT_SECRET.',
      );
    }

    const id = randomUUID();
    const externalPaymentId = `mock_${randomUUID()}`;
    const phoneNumber = dto.phoneNumber ?? user.phoneNumber;
    if (!phoneNumber) {
      throw new BadRequestException(
        'Provide a phone number before creating a booking payment.',
      );
    }
    const paidAt = new Date();
    const validUntil = new Date(
      paidAt.getTime() + BOOKING_VALIDITY_SECONDS * 1000,
    );
    const signature = this.signPayment(
      secret,
      id,
      externalPaymentId,
      customerId,
      category.id,
      pricing.customerTotal,
      phoneNumber,
      paidAt,
      requestType,
      pricing,
    );
    const payment = await this.prisma.$transaction(async (tx) => {
      const created = await tx.bookingPayment.create({
        data: {
          id,
          customerId,
          serviceCategoryId: category.id,
          externalPaymentId,
          paymentKeyId: key,
          signature,
          phoneNumber,
          amount: pricing.customerTotal,
          pricingSnapshot: pricing,
          requestType,
          paidAt,
          validUntil,
          status: BookingPaymentStatus.VALID,
        },
      });
      await this.audit.log(
        {
          entityType: 'BookingPayment',
          entityId: created.id,
          action: 'MOCK_PAYMENT_SUCCEEDED',
          actorId: customerId,
          toStatus: BookingPaymentStatus.VALID,
          metadata: {
            externalPaymentId,
            serviceCategoryId: category.id,
            amount: pricing.customerTotal,
            phoneNumber,
            paidAt: paidAt.toISOString(),
          },
        },
        tx,
      );
      return created;
    });
    return {
      id: payment.id,
      externalPaymentId,
      status: 'SUCCESS',
      bookingStatus: payment.status,
      serviceCategory: {
        id: category.id,
        name: category.name,
        visitFee: category.visitFee,
        sosBookingFee: category.sosBookingFee,
      },
      requestType: payment.requestType,
      phoneNumber,
      amount: payment.amount,
      currency: 'RWF',
      pricingDetails: pricing,
      paidAt: payment.paidAt,
      validUntil: payment.validUntil,
    };
  }

  async quote(
    dto: PaymentQuoteDto,
    client: Prisma.TransactionClient = this.prisma,
  ): Promise<PaymentPricingQuote> {
    const category = await this.getServiceForPricing(
      dto.serviceCategoryId,
      client,
    );
    return calculatePaymentQuote(
      category,
      dto.requestType ?? JobRequestType.NORMAL,
    );
  }

  async listEnabledPaymentMethods() {
    return this.prisma.checkoutPaymentMethod.findMany({
      where: { isEnabled: true },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      select: {
        code: true,
        name: true,
        paymentCode: true,
        instructions: true,
      },
    });
  }

  async listPaymentMethodsForAdmin() {
    return this.prisma.checkoutPaymentMethod.findMany({
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });
  }

  private assertPaymentMethodReady(
    isEnabled: boolean,
    paymentCode: string | null | undefined,
    instructions: string | null | undefined,
  ) {
    if (isEnabled && !paymentCode?.trim() && !instructions?.trim()) {
      throw new BadRequestException(
        'Add a payment code or payment instructions before enabling this method.',
      );
    }
  }

  async createPaymentMethod(dto: CreatePaymentMethodDto, actorId: string) {
    this.assertPaymentMethodReady(
      dto.isEnabled ?? true,
      dto.paymentCode,
      dto.instructions,
    );
    try {
      return await this.prisma.$transaction(async (tx) => {
        const method = await tx.checkoutPaymentMethod.create({
          data: {
            code: dto.code,
            name: dto.name,
            paymentCode: dto.paymentCode?.trim() || null,
            instructions: dto.instructions?.trim() || null,
            isEnabled: dto.isEnabled ?? true,
            sortOrder: dto.sortOrder ?? 0,
          },
        });
        await this.audit.log(
          {
            entityType: 'CheckoutPaymentMethod',
            entityId: method.id,
            action: 'CREATED',
            actorId,
            metadata: {
              code: method.code,
              name: method.name,
              isEnabled: method.isEnabled,
            },
          },
          tx,
        );
        return method;
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException(
          'A payment method with this code already exists.',
        );
      }
      throw error;
    }
  }

  async updatePaymentMethod(
    id: string,
    dto: UpdatePaymentMethodDto,
    actorId: string,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const current = await tx.checkoutPaymentMethod.findUnique({
        where: { id },
      });
      if (!current) throw new NotFoundException('Payment method not found.');

      const isEnabled = dto.isEnabled ?? current.isEnabled;
      const paymentCode =
        dto.paymentCode !== undefined ? dto.paymentCode : current.paymentCode;
      const instructions =
        dto.instructions !== undefined
          ? dto.instructions
          : current.instructions;
      this.assertPaymentMethodReady(isEnabled, paymentCode, instructions);

      const method = await tx.checkoutPaymentMethod.update({
        where: { id },
        data: {
          ...(dto.name !== undefined ? { name: dto.name } : {}),
          ...(dto.paymentCode !== undefined
            ? { paymentCode: dto.paymentCode?.trim() || null }
            : {}),
          ...(dto.instructions !== undefined
            ? { instructions: dto.instructions?.trim() || null }
            : {}),
          ...(dto.isEnabled !== undefined ? { isEnabled: dto.isEnabled } : {}),
          ...(dto.sortOrder !== undefined ? { sortOrder: dto.sortOrder } : {}),
        },
      });
      await this.audit.log(
        {
          entityType: 'CheckoutPaymentMethod',
          entityId: method.id,
          action: 'UPDATED',
          actorId,
          metadata: {
            code: method.code,
            name: method.name,
            isEnabled: method.isEnabled,
          },
        },
        tx,
      );
      return method;
    });
  }

  async deletePaymentMethod(id: string, actorId: string) {
    return this.prisma.$transaction(async (tx) => {
      const current = await tx.checkoutPaymentMethod.findUnique({
        where: { id },
      });
      if (!current) throw new NotFoundException('Payment method not found.');

      await tx.checkoutPaymentMethod.delete({ where: { id } });
      await this.audit.log(
        {
          entityType: 'CheckoutPaymentMethod',
          entityId: id,
          action: 'DELETED',
          actorId,
          metadata: { code: current.code, name: current.name },
        },
        tx,
      );
      return { id, deleted: true };
    });
  }

  async paymentAvailability(
    customerId: string,
    dto: PaymentAvailabilityDto,
  ) {
    const requestType = dto.requestType ?? JobRequestType.NORMAL;
    const category = await this.getServiceForPricing(dto.serviceCategoryId);
    const now = new Date();
    const paymentWhere = {
      customerId,
      serviceCategoryId: category.id,
      requestType,
      jobId: null,
    };

    await this.prisma.bookingPayment.updateMany({
      where: {
        ...paymentWhere,
        status: {
          in: [BookingPaymentStatus.VALID, BookingPaymentStatus.RESUMED],
        },
        validUntil: { lte: now },
      },
      data: { status: BookingPaymentStatus.EXPIRED },
    });

    const [validPayment, latestClaim] = await Promise.all([
      this.prisma.bookingPayment.findFirst({
        where: {
          ...paymentWhere,
          status: {
            in: [BookingPaymentStatus.VALID, BookingPaymentStatus.RESUMED],
          },
          validUntil: { gt: now },
        },
        select: {
          id: true,
          amount: true,
          paidAt: true,
          validUntil: true,
          status: true,
        },
        orderBy: [{ paidAt: 'desc' }, { id: 'asc' }],
      }),
      this.prisma.paymentClaim.findFirst({
        where: { customerId, serviceCategoryId: category.id, requestType },
        select: {
          id: true,
          status: true,
          paymentMethod: true,
          reviewNote: true,
          createdAt: true,
          bookingPaymentId: true,
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      }),
    ]);

    return { validPayment, latestClaim };
  }

  async submitPaymentClaim(
    customerId: string,
    dto: CreatePaymentClaimDto,
    actorId = customerId,
    screenshot?: UploadedFileData,
  ) {
    // The name also fills paymentNumber when no number is given, so review
    // screens that only read paymentNumber still show who paid.
    const paymentNumber = dto.paymentNumber ?? dto.payerName;
    if (!paymentNumber) {
      throw new BadRequestException('Provide payerName or paymentNumber.');
    }
    if (
      dto.paymentMethod === 'CREDIT_CARD' &&
      [paymentNumber, dto.payerName].some((value) =>
        /^\d{12,19}$/.test((value ?? '').replace(/[\s-]/g, '')),
      )
    ) {
      throw new BadRequestException(
        'Do not submit a full card number. Use the payment provider transaction reference instead.',
      );
    }
    const paymentMethod = await this.prisma.checkoutPaymentMethod.findFirst({
      where: { code: dto.paymentMethod, isEnabled: true },
      select: { id: true },
    });
    if (!paymentMethod) {
      throw new BadRequestException(
        'This payment method is not enabled. Refresh and choose an available method.',
      );
    }
    const requestType = dto.requestType ?? JobRequestType.NORMAL;
    const category = await this.getServiceForPricing(dto.serviceCategoryId);
    const pricing = calculatePaymentQuote(category, requestType);
    if (pricing.customerTotal !== dto.amount) {
      throw new BadRequestException({
        message: `The claimed amount (${dto.amount} RWF) does not match the expected customer total (${pricing.customerTotal} RWF).`,
        expectedAmount: pricing.customerTotal,
        currency: pricing.currency,
        pricingDetails: pricing,
      });
    }

    const storedScreenshot = screenshot
      ? await this.storeClaimScreenshot(customerId, screenshot)
      : undefined;
    const saveClaim = this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "users" WHERE "id" = ${customerId} FOR UPDATE`;
      if (dto.paymentMethod === 'MTN' || dto.paymentMethod === 'AIRTEL') {
        // Manual "I have paid" claims stay available even when the provider is
        // in API mode; only an enabled provider is required here.
        await this.providers.assertEnabled(tx, dto.paymentMethod);
      }
      // Reject duplicate submissions rather than queueing another review.
      const pending = await tx.paymentClaim.findFirst({
        where: {
          customerId,
          serviceCategoryId: category.id,
          requestType,
          paymentMethod: dto.paymentMethod,
          paymentNumber,
          status: PaymentClaimStatus.PENDING,
        },
        select: { id: true },
      });
      if (pending) {
        throw new ConflictException({
          message:
            'You already reported this payment. Fundi is checking it; you will be notified once it is confirmed.',
          existingClaimId: pending.id,
        });
      }
      const claim = await tx.paymentClaim.create({
        data: {
          customerId,
          serviceCategoryId: category.id,
          requestType,
          amount: dto.amount,
          paymentMethod: dto.paymentMethod,
          paymentNumber,
          payerName: dto.payerName,
          ...storedScreenshot,
          pricingSnapshot: pricing,
        },
        include: PAYMENT_CLAIM_INCLUDE,
      });
      await this.audit.log(
        {
          entityType: 'PaymentClaim',
          entityId: claim.id,
          action: 'SUBMITTED',
          actorId,
          toStatus: PaymentClaimStatus.PENDING,
          metadata: {
            serviceCategoryId: category.id,
            requestType,
            amount: dto.amount,
            paymentMethod: dto.paymentMethod,
          },
        },
        tx,
      );
      return this.toPaymentClaimResponse(claim);
    });
    const result = await saveClaim.catch(async (error: unknown) => {
      // Nothing refers to the picture when the claim was refused.
      await this.removeClaimScreenshot(storedScreenshot?.screenshotObjectKey);
      throw error;
    });
    await this.paymentEvents.claimCreated(result);
    return result;
  }

  async downloadClaimScreenshot(
    viewer: Pick<AuthUser, 'id' | 'role'>,
    claimId: string,
  ) {
    const claim = await this.prisma.paymentClaim.findUnique({
      where: { id: claimId },
      select: {
        customerId: true,
        screenshotObjectKey: true,
        screenshotMimeType: true,
      },
    });
    // The same answer for a missing claim and someone else's: ids are not confirmed.
    if (
      !claim?.screenshotObjectKey ||
      (!isStaffRole(viewer.role) && claim.customerId !== viewer.id)
    ) {
      throw new NotFoundException('Payment screenshot not found.');
    }
    const extension = claim.screenshotObjectKey.split('.').pop();
    return {
      buffer: await this.storage.get(claim.screenshotObjectKey),
      mimeType: claim.screenshotMimeType ?? 'application/octet-stream',
      fileName: `payment-${claimId}.${extension}`,
    };
  }

  private async storeClaimScreenshot(
    customerId: string,
    file: UploadedFileData,
  ) {
    if (file.buffer.length > MAX_UPLOAD_BYTES) {
      throw new BadRequestException(
        'The payment screenshot must be 5 MiB or smaller.',
      );
    }
    const detected = detectFileType(file.buffer);
    if (!detected || detected.mime === 'application/pdf') {
      throw new BadRequestException(
        'The payment screenshot must be a JPEG, PNG, or WebP image.',
      );
    }
    const screenshotObjectKey = `payment-claims/${customerId}/${randomUUID()}.${detected.extension}`;
    await this.storage.put(screenshotObjectKey, file.buffer, detected.mime);
    return { screenshotObjectKey, screenshotMimeType: detected.mime };
  }

  /** Best effort: a leftover file must not fail the request. */
  private async removeClaimScreenshot(key: string | null | undefined) {
    if (!key) return;
    try {
      await this.storage.delete(key);
    } catch (error) {
      this.logger.warn(
        `Could not delete payment screenshot ${key}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async listMyPaymentClaims(customerId: string) {
    const claims = await this.prisma.paymentClaim.findMany({
      where: { customerId },
      include: PAYMENT_CLAIM_INCLUDE,
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    });
    return claims.map((claim) => this.toPaymentClaimResponse(claim));
  }

  async listPaymentClaimsForAdmin(query: ListPaymentClaimsDto) {
    const claims = await this.prisma.paymentClaim.findMany({
      where: query.status ? { status: query.status } : undefined,
      include: PAYMENT_CLAIM_INCLUDE,
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    });
    return claims.map((claim) => this.toPaymentClaimResponse(claim));
  }

  async getPaymentClaimForAdmin(id: string) {
    const claim = await this.prisma.paymentClaim.findUnique({
      where: { id },
      include: PAYMENT_CLAIM_INCLUDE,
    });
    if (!claim) throw new NotFoundException('Payment claim not found.');
    return this.toPaymentClaimResponse(claim);
  }

  async reviewPaymentClaim(
    id: string,
    dto: ReviewPaymentClaimDto,
    actorId: string,
  ) {
    const claimReference = await this.prisma.paymentClaim.findUnique({
      where: { id },
      select: { id: true, status: true },
    });
    if (!claimReference)
      throw new NotFoundException('Payment claim not found.');
    if (claimReference.status !== PaymentClaimStatus.PENDING) {
      throw new ConflictException(
        'Only pending payment claims can be reviewed.',
      );
    }

    const result = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT "id" FROM "payment_claims"
        WHERE "id" = ${id}
        FOR UPDATE`;
      const claim = await tx.paymentClaim.findUnique({
        where: { id },
        include: {
          customer: { select: { id: true, fullName: true, phoneNumber: true } },
          serviceCategory: { select: { id: true, name: true, slug: true } },
          reviewedBy: { select: { id: true, fullName: true, email: true } },
          bookingPayment: {
            select: {
              id: true,
              jobId: true,
              status: true,
              amount: true,
              paidAt: true,
              validUntil: true,
            },
          },
        },
      });
      if (!claim) throw new NotFoundException('Payment claim not found.');
      if (claim.status !== PaymentClaimStatus.PENDING) {
        throw new ConflictException(
          'Only pending payment claims can be reviewed.',
        );
      }

      const reviewedAt = new Date();
      let bookingPayment = null;
      if (dto.status === PaymentClaimStatus.APPROVED) {
        const paymentKey = this.config.get<string>('mockPayment.key');
        const paymentSecret = this.config.get<string>('mockPayment.secret');
        if (!paymentKey || !paymentSecret) {
          throw new ServiceUnavailableException(
            'Payment recording is not configured. Set MOCK_PAYMENT_KEY and MOCK_PAYMENT_SECRET before approving claims.',
          );
        }
        const paymentId = randomUUID();
        const externalPaymentId = `claim_${claim.id}`;
        // A claim made by name has no paying number; the account's own is used.
        const phoneNumber =
          claim.payerName && claim.paymentNumber === claim.payerName
            ? (claim.customer.phoneNumber ?? claim.paymentNumber)
            : claim.paymentNumber;
        const validUntil = new Date(
          reviewedAt.getTime() + BOOKING_VALIDITY_SECONDS * 1000,
        );
        const signature = this.signPayment(
          paymentSecret,
          paymentId,
          externalPaymentId,
          claim.customerId,
          claim.serviceCategoryId,
          claim.amount,
          phoneNumber,
          reviewedAt,
          claim.requestType,
          claim.pricingSnapshot,
        );
        bookingPayment = await tx.bookingPayment.create({
          data: {
            id: paymentId,
            customerId: claim.customerId,
            serviceCategoryId: claim.serviceCategoryId,
            externalPaymentId,
            paymentKeyId: `claim:${paymentKey}`,
            signature,
            phoneNumber,
            amount: claim.amount,
            pricingSnapshot: claim.pricingSnapshot as Prisma.InputJsonValue,
            requestType: claim.requestType,
            status: BookingPaymentStatus.VALID,
            paidAt: reviewedAt,
            validUntil,
          },
          select: {
            id: true,
            jobId: true,
            status: true,
            amount: true,
            paidAt: true,
            validUntil: true,
          },
        });
        await this.audit.log(
          {
            entityType: 'BookingPayment',
            entityId: paymentId,
            action: 'PAYMENT_CLAIM_APPROVED',
            actorId,
            toStatus: BookingPaymentStatus.VALID,
            metadata: {
              claimId: claim.id,
              externalPaymentId,
              amount: claim.amount,
              serviceCategoryId: claim.serviceCategoryId,
            },
          },
          tx,
        );
      }

      const updated = await tx.paymentClaim.update({
        where: { id },
        data: {
          status: dto.status,
          reviewNote: dto.reviewNote || null,
          reviewedById: actorId,
          reviewedAt,
          ...(bookingPayment ? { bookingPaymentId: bookingPayment.id } : {}),
        },
        include: PAYMENT_CLAIM_INCLUDE,
      });
      await this.audit.log(
        {
          entityType: 'PaymentClaim',
          entityId: id,
          action:
            dto.status === PaymentClaimStatus.APPROVED
              ? 'APPROVED'
              : 'REJECTED',
          actorId,
          fromStatus: PaymentClaimStatus.PENDING,
          toStatus: dto.status,
          metadata: {
            amount: claim.amount,
            serviceCategoryId: claim.serviceCategoryId,
            bookingPaymentId: bookingPayment?.id ?? null,
            reviewNote: dto.reviewNote || null,
          },
        },
        tx,
      );
      return this.toPaymentClaimResponse(updated);
    });
    await this.paymentEvents.claimReviewed(result);
    return result;
  }

  async deletePaymentClaim(id: string, actorId: string) {
    const screenshotObjectKey = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT "id" FROM "payment_claims"
        WHERE "id" = ${id}
        FOR UPDATE`;
      const claim = await tx.paymentClaim.findUnique({
        where: { id },
        select: {
          id: true,
          customerId: true,
          serviceCategoryId: true,
          amount: true,
          paymentMethod: true,
          status: true,
          bookingPaymentId: true,
          screenshotObjectKey: true,
        },
      });
      if (!claim) throw new NotFoundException('Payment claim not found.');
      await this.audit.log(
        {
          entityType: 'PaymentClaim',
          entityId: id,
          action: 'DELETED',
          actorId,
          fromStatus: claim.status,
          metadata: {
            customerId: claim.customerId,
            serviceCategoryId: claim.serviceCategoryId,
            amount: claim.amount,
            paymentMethod: claim.paymentMethod,
            bookingPaymentId: claim.bookingPaymentId,
          },
        },
        tx,
      );
      await tx.paymentClaim.delete({ where: { id } });
      return claim.screenshotObjectKey;
    });
    await this.removeClaimScreenshot(screenshotObjectKey);
    return { id, deleted: true };
  }

  async recordFrontendProcessedPayment(
    customerId: string,
    dto: RecordProcessedPaymentDto,
  ) {
    const environment = this.config.get<string>(
      'environment',
      process.env.NODE_ENV || 'development',
    );
    if (environment === 'production') {
      throw new ServiceUnavailableException(
        'Frontend-reported payments are disabled in production. Confirm payments through the payment provider on the server.',
      );
    }
    const requestType = dto.requestType ?? JobRequestType.NORMAL;
    const category = await this.getServiceForPricing(dto.serviceCategoryId);
    const pricing = calculatePaymentQuote(category, requestType);
    if (pricing.customerTotal !== dto.amount) {
      throw new BadRequestException({
        message: `The submitted amount (${dto.amount} RWF) does not match the expected customer total (${pricing.customerTotal} RWF).`,
        expectedAmount: pricing.customerTotal,
        currency: pricing.currency,
        pricingDetails: pricing,
      });
    }
    const paidAt = this.parsePastDate(dto.paidAt);
    const key = this.config.get<string>('mockPayment.key');
    const secret = this.config.get<string>('mockPayment.secret');
    if (!key || !secret) {
      throw new ServiceUnavailableException(
        'Payment recording is not configured. Set MOCK_PAYMENT_KEY and MOCK_PAYMENT_SECRET.',
      );
    }
    const id = randomUUID();
    const validUntil = new Date(
      paidAt.getTime() + BOOKING_VALIDITY_SECONDS * 1000,
    );
    const bookingStatus =
      validUntil <= new Date()
        ? BookingPaymentStatus.EXPIRED
        : BookingPaymentStatus.VALID;
    const signature = this.signPayment(
      secret,
      id,
      dto.externalPaymentId,
      customerId,
      category.id,
      dto.amount,
      dto.phoneNumber,
      paidAt,
      requestType,
      pricing,
    );
    try {
      const payment = await this.prisma.$transaction(async (tx) => {
        const created = await tx.bookingPayment.create({
          data: {
            id,
            customerId,
            serviceCategoryId: category.id,
            externalPaymentId: dto.externalPaymentId,
            paymentKeyId: `frontend:${key}`,
            signature,
            phoneNumber: dto.phoneNumber,
            amount: dto.amount,
            pricingSnapshot: pricing,
            requestType,
            paidAt,
            validUntil,
            status: bookingStatus,
          },
        });
        await this.audit.log(
          {
            entityType: 'BookingPayment',
            entityId: created.id,
            action: 'FRONTEND_PAYMENT_RECORDED_UNVERIFIED',
            actorId: customerId,
            toStatus: bookingStatus,
            metadata: {
              externalPaymentId: dto.externalPaymentId,
              serviceCategoryId: category.id,
              amount: dto.amount,
              phoneNumber: dto.phoneNumber,
              paidAt: paidAt.toISOString(),
              providerVerified: false,
            },
          },
          tx,
        );
        return created;
      });
      return {
        id: payment.id,
        externalPaymentId: payment.externalPaymentId,
        status: dto.status,
        bookingStatus: payment.status,
        serviceCategory: {
          id: category.id,
          name: category.name,
          slug: category.slug,
        },
        requestType: payment.requestType,
        phoneNumber: payment.phoneNumber,
        amount: payment.amount,
        currency: 'RWF',
        pricingDetails: pricing,
        paidAt: payment.paidAt,
        validUntil: payment.validUntil,
        providerVerified: false,
      };
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException(
          'A payment with this external payment ID has already been recorded.',
        );
      }
      throw error;
    }
  }

  async listMine(customerId: string) {
    const now = new Date();
    await this.prisma.bookingPayment.updateMany({
      where: {
        customerId,
        status: {
          in: [BookingPaymentStatus.VALID, BookingPaymentStatus.RESUMED],
        },
        validUntil: { lte: now },
      },
      data: { status: BookingPaymentStatus.EXPIRED },
    });
    const payments = await this.prisma.bookingPayment.findMany({
      where: { customerId },
      include: {
        serviceCategory: { select: { id: true, name: true, slug: true } },
        job: {
          include: {
            assignmentHistory: {
              select: {
                technicianId: true,
                technicianName: true,
                acceptedAt: true,
                endedAt: true,
                endReason: true,
                reason: true,
              },
              orderBy: { acceptedAt: 'asc' },
            },
            offers: {
              select: {
                technicianId: true,
                status: true,
                rejectionReason: true,
                dropReason: true,
                offeredAt: true,
                respondedAt: true,
                technician: {
                  select: { user: { select: { fullName: true } } },
                },
              },
              orderBy: [{ round: 'asc' }, { createdAt: 'asc' }],
            },
          },
        },
      },
      orderBy: [{ paidAt: 'desc' }, { id: 'asc' }],
    });
    return payments.map((payment) => ({
      ...this.toSafePayment(payment),
      service: payment.serviceCategory.name,
      job: payment.job
        ? {
            id: payment.job.id,
            status: payment.job.status,
            description: payment.job.description,
            createdAt: payment.job.createdAt,
            completedAt: payment.job.completedAt,
            technicians: this.uniqueTechnicians(
              payment.job.assignmentHistory.map((entry) => ({
                technicianId: entry.technicianId,
                fullName: entry.technicianName,
                acceptedAt: entry.acceptedAt,
                endedAt: entry.endedAt,
                endReason: entry.endReason,
                reason: entry.reason,
              })),
              payment.job.offers.map((offer) => ({
                technicianId: offer.technicianId,
                fullName: offer.technician.user.fullName,
                offerStatus: offer.status,
                offeredAt: offer.offeredAt,
                respondedAt: offer.respondedAt,
                rejectionReason: offer.rejectionReason,
                cancellationReason: offer.dropReason,
              })),
            ),
          }
        : null,
    }));
  }

  async listPageForAdmin(query: ListAdminPaymentsQueryDto) {
    const { page, limit, skip } = resolveAdminPaging(query);
    const now = new Date();
    const where = adminPaymentWhere(query, now);
    const [total, rows] = await Promise.all([
      this.prisma.bookingPayment.count({ where }),
      this.prisma.bookingPayment.findMany({
        where,
        select: ADMIN_PAYMENT_LIST_SELECT,
        orderBy: [
          { [query.sortBy ?? 'paidAt']: query.sortOrder ?? 'desc' },
          { id: 'asc' },
        ],
        skip,
        take: limit,
      }),
    ]);
    const jobIds = [
      ...new Set(rows.flatMap((row) => (row.job ? [row.job.id] : []))),
    ];
    // Prisma's nested take on a to-many relation can fetch all children and trim
    // in the engine. A lateral LIMIT bounds each indexed lookup in PostgreSQL.
    const assignments = jobIds.length
      ? await this.prisma.$queryRaw<PaymentListAssignment[]>`
          SELECT history.*
          FROM (VALUES ${Prisma.join(jobIds.map((id) => Prisma.sql`(${id})`))}) AS requested("jobId")
          JOIN LATERAL (
            SELECT "jobId", "technicianId", "technicianName", "acceptedAt", "endedAt", "endReason", "reason"
            FROM "job_assignment_history"
            WHERE "jobId" = requested."jobId"
            ORDER BY "acceptedAt" DESC, "id" ASC
            LIMIT 1
          ) history ON TRUE`
      : [];
    const latestAssignment = new Map(
      assignments.map(({ jobId, ...assignment }) => [jobId, assignment]),
    );
    return {
      data: rows.map((payment) => ({
        ...payment,
        status: effectivePaymentStatus(payment, now),
        currency: 'RWF',
        job: payment.job
          ? {
              ...payment.job,
              assignmentHistory: latestAssignment.has(payment.job.id)
                ? [latestAssignment.get(payment.job.id)!]
                : [],
            }
          : null,
      })),
      pagination: paginationMeta(page, limit, total),
    };
  }

  async summaryForAdmin(query: ListAdminPaymentsQueryDto = {}) {
    const now = new Date();
    const where = adminPaymentWhere(query, now);
    // Two bounded aggregates instead of transferring every payment to sum it.
    const groupsQuery = this.prisma.bookingPayment.groupBy({
      by: ['status'],
      where,
      _count: { _all: true },
      _sum: { amount: true },
    });
    const overdueQuery = this.prisma.bookingPayment.groupBy({
      by: ['status'],
      where: {
        AND: [
          where,
          {
            status: {
              in: [BookingPaymentStatus.VALID, BookingPaymentStatus.RESUMED],
            },
            validUntil: { lte: now },
          },
        ],
      },
      _count: { _all: true },
      _sum: { amount: true },
    });
    const [groups, overdue] = await this.prisma.$transaction(
      [groupsQuery, overdueQuery],
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
    const byStatus = Object.values(BookingPaymentStatus).map((status) => {
      const group = groups.find((row) => row.status === status);
      const expired = overdue.find((row) => row.status === status);
      return {
        status,
        count: (group?._count._all ?? 0) - (expired?._count._all ?? 0),
        amount: (group?._sum.amount ?? 0) - (expired?._sum.amount ?? 0),
      };
    });
    const expired = byStatus.find(
      (row) => row.status === BookingPaymentStatus.EXPIRED,
    )!;
    for (const row of overdue) {
      expired.count += row._count._all;
      expired.amount += row._sum.amount ?? 0;
    }
    return {
      total: byStatus.reduce((sum, row) => sum + row.count, 0),
      amount: byStatus.reduce((sum, row) => sum + row.amount, 0),
      currency: 'RWF',
      byStatus,
      generatedAt: now.toISOString(),
    };
  }

  // Legacy array and persisted-expiry behavior for existing clients.
  async listAll() {
    const now = new Date();
    await this.prisma.bookingPayment.updateMany({
      where: {
        status: {
          in: [BookingPaymentStatus.VALID, BookingPaymentStatus.RESUMED],
        },
        validUntil: { lte: now },
      },
      data: { status: BookingPaymentStatus.EXPIRED },
    });
    const rows = await this.prisma.bookingPayment.findMany({
      include: {
        customer: { select: { id: true, fullName: true, phoneNumber: true } },
        serviceCategory: { select: { id: true, name: true, slug: true } },
        job: {
          select: {
            id: true,
            status: true,
            description: true,
            createdAt: true,
            completedAt: true,
            assignmentHistory: {
              select: {
                technicianId: true,
                technicianName: true,
                acceptedAt: true,
                endedAt: true,
                endReason: true,
                reason: true,
              },
              orderBy: { acceptedAt: 'asc' },
            },
          },
        },
      },
      orderBy: [{ paidAt: 'desc' }, { id: 'asc' }],
    });
    return rows.map((payment) => this.toSafePayment(payment));
  }

  async listCompletedPayments() {
    const payments = await this.prisma.bookingPayment.findMany({
      where: {
        status: BookingPaymentStatus.COMPLETED,
        job: { is: { status: JobStatus.COMPLETED } },
      },
      include: {
        customer: { select: { id: true, fullName: true, phoneNumber: true } },
        serviceCategory: { select: { id: true, name: true, slug: true } },
        job: {
          select: {
            id: true,
            status: true,
            description: true,
            completedAt: true,
          },
        },
      },
      orderBy: [{ paidAt: 'desc' }, { id: 'asc' }],
    });
    return payments.map((payment) => this.toSafePayment(payment));
  }

  async getCompletedPayment(id: string) {
    const payment = await this.prisma.bookingPayment.findFirst({
      where: {
        id,
        status: BookingPaymentStatus.COMPLETED,
        job: { is: { status: JobStatus.COMPLETED } },
      },
      include: {
        customer: { select: { id: true, fullName: true, phoneNumber: true } },
        serviceCategory: { select: { id: true, name: true, slug: true } },
        job: {
          select: {
            id: true,
            status: true,
            description: true,
            completedAt: true,
          },
        },
      },
    });
    if (!payment) throw new NotFoundException('Completed payment not found.');
    return this.toSafePayment(payment);
  }

  async createCompletedPayment(
    dto: CreateCompletedPaymentDto,
    actorId: string,
  ) {
    const job = await this.prisma.job.findUnique({
      where: { id: dto.jobId },
      include: {
        serviceCategory: {
          select: {
            id: true,
            name: true,
            slug: true,
            visitFee: true,
            sosBookingFee: true,
            serviceCharges: {
              orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
              select: {
                id: true,
                name: true,
                description: true,
                chargeType: true,
                value: true,
                payer: true,
                sortOrder: true,
              },
            },
          },
        },
        bookingPayment: { select: { id: true } },
      },
    });
    if (!job || job.status !== JobStatus.COMPLETED) {
      throw new BadRequestException(
        'Payments can only be recorded for completed jobs.',
      );
    }
    if (!job.serviceCategory) {
      throw new BadRequestException(
        'The completed job has no service category with a valid booking fee.',
      );
    }
    const category = job.serviceCategory;
    const pricing = calculatePaymentQuote(category, job.requestType);
    const amount = pricing.customerTotal;
    if (job.bookingPayment) {
      throw new ConflictException(
        'This completed job already has a booking payment.',
      );
    }
    const paidAt = this.parsePastDate(dto.paidAt);
    const secret = this.config.get<string>('jwt.tokenHashSecret');
    if (!secret) {
      throw new ServiceUnavailableException(
        'Administrator payment signing is not configured.',
      );
    }
    const id = randomUUID();
    const signature = this.signPayment(
      secret,
      id,
      dto.externalPaymentId,
      job.customerId,
      category.id,
      amount,
      dto.phoneNumber,
      paidAt,
      job.requestType,
      pricing,
    );
    try {
      const payment = await this.prisma.$transaction(async (tx) => {
        const created = await tx.bookingPayment.create({
          data: {
            id,
            customerId: job.customerId,
            serviceCategoryId: category.id,
            jobId: job.id,
            externalPaymentId: dto.externalPaymentId,
            paymentKeyId: 'admin-reconciled',
            signature,
            phoneNumber: dto.phoneNumber,
            amount,
            pricingSnapshot: pricing,
            requestType: job.requestType,
            paidAt,
            validUntil: new Date(
              paidAt.getTime() + BOOKING_VALIDITY_SECONDS * 1000,
            ),
            status: BookingPaymentStatus.COMPLETED,
          },
        });
        await this.audit.log(
          {
            entityType: 'BookingPayment',
            entityId: created.id,
            action: 'COMPLETED_JOB_PAYMENT_CREATED',
            actorId,
            toStatus: BookingPaymentStatus.COMPLETED,
            metadata: {
              jobId: job.id,
              externalPaymentId: dto.externalPaymentId,
              amount,
              phoneNumber: dto.phoneNumber,
              paidAt: paidAt.toISOString(),
            },
          },
          tx,
        );
        return created;
      });
      return this.toSafePayment(payment);
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException(
          'A payment with this external payment ID or job already exists.',
        );
      }
      throw error;
    }
  }

  async updateCompletedPayment(
    id: string,
    dto: UpdateCompletedPaymentDto,
    actorId: string,
  ) {
    const payment = await this.prisma.bookingPayment.findFirst({
      where: {
        id,
        status: BookingPaymentStatus.COMPLETED,
        job: { is: { status: JobStatus.COMPLETED } },
      },
    });
    if (!payment) throw new NotFoundException('Completed payment not found.');
    const externalPaymentId =
      dto.externalPaymentId ?? payment.externalPaymentId;
    const phoneNumber = dto.phoneNumber ?? payment.phoneNumber;
    const paidAt = dto.paidAt ? this.parsePastDate(dto.paidAt) : payment.paidAt;
    const secret = this.config.get<string>('jwt.tokenHashSecret');
    if (!secret) {
      throw new ServiceUnavailableException(
        'Administrator payment signing is not configured.',
      );
    }
    const signature = this.signPayment(
      secret,
      payment.id,
      externalPaymentId,
      payment.customerId,
      payment.serviceCategoryId,
      payment.amount,
      phoneNumber,
      paidAt,
      payment.requestType,
      payment.pricingSnapshot,
    );
    try {
      const updated = await this.prisma.$transaction(async (tx) => {
        const saved = await tx.bookingPayment.update({
          where: { id },
          data: {
            externalPaymentId,
            phoneNumber,
            paidAt,
            validUntil: new Date(
              paidAt.getTime() + BOOKING_VALIDITY_SECONDS * 1000,
            ),
            signature,
          },
        });
        await this.audit.log(
          {
            entityType: 'BookingPayment',
            entityId: id,
            action: 'COMPLETED_JOB_PAYMENT_UPDATED',
            actorId,
            fromStatus: BookingPaymentStatus.COMPLETED,
            toStatus: BookingPaymentStatus.COMPLETED,
            metadata: {
              previous: {
                externalPaymentId: payment.externalPaymentId,
                phoneNumber: payment.phoneNumber,
                paidAt: payment.paidAt.toISOString(),
              },
              updated: {
                externalPaymentId,
                phoneNumber,
                paidAt: paidAt.toISOString(),
              },
            },
          },
          tx,
        );
        return saved;
      });
      return this.toSafePayment(updated);
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException(
          'A payment with this external payment ID has already been recorded.',
        );
      }
      throw error;
    }
  }

  async deleteCompletedPayment(id: string, actorId: string) {
    const payment = await this.prisma.bookingPayment.findFirst({
      where: {
        id,
        status: BookingPaymentStatus.COMPLETED,
        job: { is: { status: JobStatus.COMPLETED } },
      },
      include: {
        job: { select: { id: true } },
      },
    });
    if (!payment) throw new NotFoundException('Completed payment not found.');
    await this.prisma.$transaction(async (tx) => {
      await this.audit.log(
        {
          entityType: 'BookingPayment',
          entityId: id,
          action: 'COMPLETED_JOB_PAYMENT_DELETED',
          actorId,
          fromStatus: BookingPaymentStatus.COMPLETED,
          metadata: {
            jobId: payment.job?.id ?? null,
            customerId: payment.customerId,
            serviceCategoryId: payment.serviceCategoryId,
            externalPaymentId: payment.externalPaymentId,
            phoneNumber: payment.phoneNumber,
            amount: payment.amount,
            paidAt: payment.paidAt.toISOString(),
          },
        },
        tx,
      );
      await tx.bookingPayment.delete({ where: { id } });
    });
    return { id, deleted: true };
  }

  private parsePastDate(value: string) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime()) || date.getTime() > Date.now()) {
      throw new BadRequestException('paidAt must be a valid time in the past.');
    }
    return date;
  }

  private async getServiceForPricing(
    serviceCategoryId: string,
    client: Prisma.TransactionClient = this.prisma,
  ): Promise<ServiceForPricing> {
    // Mobile clients may send the service's id, slug or display name.
    const key = serviceCategoryId.trim();
    const isUuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        key,
      );
    const category = await client.serviceCategory.findFirst({
      where: {
        isActive: true,
        category: { isActive: true },
        ...(isUuid
          ? { id: key }
          : {
              OR: [
                { slug: key.toLowerCase() },
                { name: { equals: key, mode: 'insensitive' } },
              ],
            }),
      },
      select: {
        id: true,
        name: true,
        slug: true,
        visitFee: true,
        sosBookingFee: true,
        serviceCharges: {
          orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
          select: {
            id: true,
            name: true,
            description: true,
            chargeType: true,
            value: true,
            payer: true,
            sortOrder: true,
          },
        },
      },
    });
    if (!category) throw new NotFoundException('Service category not found.');
    return category;
  }

  private signPayment(
    secret: string,
    id: string,
    externalPaymentId: string,
    customerId: string,
    serviceCategoryId: string,
    amount: number,
    phoneNumber: string,
    paidAt: Date,
    requestType: JobRequestType,
    pricingSnapshot: unknown = null,
  ) {
    return signBookingPayment(
      secret,
      id,
      externalPaymentId,
      customerId,
      serviceCategoryId,
      amount,
      phoneNumber,
      paidAt,
      requestType,
      pricingSnapshot,
    );
  }

  private toSafePayment<
    T extends {
      signature: string;
      paymentKeyId: string;
      pricingSnapshot?: unknown;
    },
  >(payment: T) {
    const {
      signature: _signature,
      paymentKeyId: _key,
      pricingSnapshot,
      ...safe
    } = payment;
    return {
      ...safe,
      pricingDetails: pricingSnapshot ?? null,
      currency: 'RWF',
    };
  }

  private toPaymentClaimResponse<
    T extends {
      id: string;
      pricingSnapshot: unknown;
      screenshotObjectKey: string | null;
      screenshotMimeType: string | null;
    },
  >(claim: T) {
    const {
      pricingSnapshot,
      screenshotObjectKey,
      screenshotMimeType: _mimeType,
      ...safe
    } = claim;
    return {
      ...safe,
      screenshotUrl: screenshotObjectKey
        ? `/api/v1/payments/claims/${claim.id}/screenshot`
        : null,
      pricingDetails: pricingSnapshot,
    };
  }

  async extend(id: string, dto: ExtendPaymentDto, actorId: string) {
    const paymentReference = await this.prisma.bookingPayment.findUnique({
      where: { id },
      select: { id: true, jobId: true },
    });
    if (!paymentReference) {
      throw new NotFoundException('Booking payment not found.');
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      if (paymentReference.jobId) {
        await tx.$queryRaw`
          SELECT "id" FROM "jobs"
          WHERE "id" = ${paymentReference.jobId}
          FOR UPDATE`;
      }
      const payment = await tx.bookingPayment.findUnique({
        where: { id },
        include: { job: { select: { cooperationStatus: true } } },
      });
      if (!payment) {
        throw new NotFoundException('Booking payment not found.');
      }
      if (payment.job?.cooperationStatus === JobCooperationStatus.CONFIRMED) {
        throw new ConflictException(
          'A payment expires when both job participants confirm cooperation and can no longer be extended.',
        );
      }
      if (payment.status === BookingPaymentStatus.COMPLETED) {
        throw new ConflictException(
          'A completed booking payment can no longer be extended.',
        );
      }

      const now = new Date();
      const effectiveStatus =
        payment.status !== BookingPaymentStatus.PAUSED &&
        payment.validUntil <= now
          ? BookingPaymentStatus.EXPIRED
          : payment.status;
      const addedSeconds = dto.days * 24 * 60 * 60;
      let update: Prisma.BookingPaymentUpdateInput;
      if (effectiveStatus === BookingPaymentStatus.PAUSED) {
        update = {
          remainingValiditySeconds:
            (payment.remainingValiditySeconds ?? 0) + addedSeconds,
        };
      } else {
        const base = Math.max(now.getTime(), payment.validUntil.getTime());
        update = {
          validUntil: new Date(base + addedSeconds * 1000),
          status:
            effectiveStatus === BookingPaymentStatus.EXPIRED
              ? BookingPaymentStatus.RESUMED
              : effectiveStatus,
        };
      }
      const saved = await tx.bookingPayment.update({
        where: { id },
        data: { ...update, extensionCount: { increment: 1 } },
      });
      await this.audit.log(
        {
          entityType: 'BookingPayment',
          entityId: id,
          action: 'VALIDITY_EXTENDED',
          actorId,
          fromStatus: effectiveStatus,
          toStatus: saved.status,
          metadata: { days: dto.days, validUntil: saved.validUntil },
        },
        tx,
      );
      return saved;
    });
    const { signature: _signature, paymentKeyId: _key, ...safe } = updated;
    return safe;
  }

  private uniqueTechnicians<
    T extends { technicianId: string | null },
    U extends { technicianId: string | null },
  >(assignments: T[], offers: U[]): Array<T | U> {
    const seen = new Set<string>();
    return [...assignments, ...offers].filter((entry) => {
      if (!entry.technicianId || seen.has(entry.technicianId)) return false;
      seen.add(entry.technicianId);
      return true;
    });
  }
}
