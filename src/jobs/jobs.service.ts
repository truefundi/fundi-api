import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ChatRealtimeService } from '../chat/chat-realtime.service';
import { InjectQueue } from '@nestjs/bullmq';
import {
  ConversationMessageType,
  ConversationSender,
  ConversationStatus,
  JobDispatchStatus,
  Job,
  JobMediaType,
  JobOfferStatus,
  JobPriority,
  JobWorkStatus,
  JobApprovalStatus,
  JobSettlementMethod,
  JobCooperationStatus,
  JobRequestType,
  JobStatus,
  NotificationType,
  BookingPaymentStatus,
  CancellationRequestStatus,
  CancellationRequester,
  ChatRoomStatus,
  Prisma,
  PriceOfferStatus,
  TechnicianAvailability,
  TechnicianBusinessType,
  UserRole,
  UserStatus,
  VerificationStatus,
} from '@prisma/client';
import type { Queue } from 'bullmq';
import { randomUUID } from 'crypto';
import { AuditService } from '../audit/audit.service';
import { isStaffRole } from '../staff/staff-roles';
import { PermissionsService } from '../staff/permissions.service';
import { PagedQueryDto } from '../common/dto/paged-query.dto';
import {
  DEFAULT_PAGE,
  DEFAULT_PAGE_LIMIT,
} from '../common/dto/pagination.constants';
import { PrismaService } from '../database/prisma.service';
import { paginationMeta, resolveAdminPaging } from '../common/pagination';
import {
  ADMIN_JOB_LIST_SELECT,
  adminJobListResponse,
  adminJobWhere,
} from './admin-job-list';
import { ListAdminJobsQueryDto } from './dto/list-admin-jobs-query.dto';
import { StorageService } from '../storage/storage.service';
import { EventsGateway } from '../websockets/events.gateway';
import { NotificationsService } from '../notifications/notifications.service';
import {
  canRespondToOffer,
  isOfferExpired,
} from '../conversations/negotiation.util';
import {
  JOB_MATCH_RADIUS_METERS,
  JOB_MINIMUM_MATCH_SCORE,
  JOB_OFFER_RESPONSE_SECONDS,
  SOS_JOB_OFFER_RESPONSE_SECONDS,
  OFFLINE_JOB_OFFER_RESPONSE_SECONDS,
  JOB_COMPLETION_CONFIRMATION_SECONDS,
} from './job.constants';
import { AdminCreateJobDto } from './dto/admin-create-job.dto';
import { AdminRateJobDto } from './dto/admin-rate-job.dto';
import { CreateJobDto } from './dto/create-job.dto';
import {
  DropJobDto,
  JobWorkStatusDto,
  RejectJobOfferDto,
} from './dto/job-action.dto';
import { UpdateJobDto } from './dto/update-job.dto';
import { AdminUpdateJobDto } from './dto/admin-update-job.dto';
import {
  MatchingTechniciansDto,
  ProposeTechnicianDto,
} from './dto/matching-technicians.dto';
import { MatchingTechniciansByLocationDto } from './dto/matching-technicians-by-location.dto';
import { LocationSuggestionsDto } from './dto/location-suggestions.dto';
import { CancelJobDto, ReviewCancellationDto } from './dto/cancel-job.dto';
import {
  RecordRepairSettlementDto,
  RespondToWorkProposalDto,
  SubmitAdditionalWorkDto,
  SubmitRepairQuoteDto,
} from './dto/repair-workflow.dto';
import { GeocodingService } from './geocoding.service';
import { calculateJobMatchScore } from './job-matching.util';
import {
  JobUpload,
  safeJobFileName,
  validateJobUploads,
  ValidatedJobUpload,
} from './job-media.util';
import {
  JOB_PIPELINE_STAGES,
  JOB_PIPELINE_STAGE_MAP,
  JobPipelineStage,
  JobPipelineStageConfig,
} from './job-pipeline';

const JOB_INCLUDE = {
  customer: {
    select: { id: true, fullName: true, phoneNumber: true, email: true },
  },
  technician: {
    include: {
      user: {
        select: {
          id: true,
          fullName: true,
          phoneNumber: true,
          email: true,
        },
      },
      company: {
        select: { id: true, name: true, phoneNumber: true, email: true },
      },
      categories: {
        where: { status: VerificationStatus.APPROVED },
        include: {
          category: { select: { id: true, name: true, slug: true } },
        },
      },
    },
  },
  serviceCategory: { select: { id: true, name: true, slug: true } },
  company: { select: { id: true, name: true, phoneNumber: true, email: true } },
  media: { orderBy: { createdAt: 'asc' as const } },
  assignmentHistory: {
    include: {
      technician: {
        select: {
          id: true,
          user: { select: { fullName: true } },
        },
      },
    },
    orderBy: { acceptedAt: 'asc' as const },
  },
  bookingPayment: {
    select: {
      id: true,
      externalPaymentId: true,
      requestType: true,
      amount: true,
      status: true,
      paidAt: true,
      validUntil: true,
      remainingValiditySeconds: true,
      serviceCategory: { select: { id: true, name: true, slug: true } },
      paymentTransaction: { select: { provider: true } },
      paymentClaim: { select: { paymentMethod: true } },
    },
  },
  conversation: { select: { agreedAmount: true } },
  dispute: {
    include: { resolvedBy: { select: { fullName: true } } },
  },
} satisfies Prisma.JobInclude;

// Admin responses add every offer with the technician's name, so the details
// view can show the full matching history. The list, detail, and pipeline
// endpoints share this include to keep their shapes identical.
const ADMIN_JOB_INCLUDE = {
  ...JOB_INCLUDE,
  offers: {
    include: {
      technician: {
        include: { user: { select: { id: true, fullName: true } } },
      },
    },
    orderBy: [{ round: 'asc' as const }, { matchScore: 'desc' as const }],
  },
} satisfies Prisma.JobInclude;

type JobWithDetails = Prisma.JobGetPayload<{ include: typeof JOB_INCLUDE }>;
type AdminJobWithDetails = Prisma.JobGetPayload<{
  include: typeof ADMIN_JOB_INCLUDE;
}>;
type MatchCandidate = {
  technicianId: string;
  matchScore: number;
  distanceMeters: number | null;
  rejectionCount: number;
  cancellationCount: number;
};

// The slice of a conversation a customer-facing action needs: the running messages
// (each carrying the offer it answered, when there was one) so the outstanding
// offer can be resolved. Job state itself is read from the job row.
const CUSTOMER_JOB_CONVERSATION_INCLUDE = {
  messages: {
    orderBy: { createdAt: 'asc' as const },
    include: { offer: true },
  },
} satisfies Prisma.ConversationInclude;

type CustomerConversation = Prisma.ConversationGetPayload<{
  include: typeof CUSTOMER_JOB_CONVERSATION_INCLUDE;
}>;
type CustomerMessage = CustomerConversation['messages'][number];
type CustomerOffer = NonNullable<CustomerMessage['offer']>;

interface MediaInput {
  upload: JobUpload;
  validated: ValidatedJobUpload;
}

/** The technician just marked the work finished (the client must confirm). */
function newlyFinished(status: JobWorkStatus, side: 'customer' | 'technician') {
  return side === 'technician' && status === JobWorkStatus.COMPLETED;
}

@Injectable()
export class JobsService {
  private readonly logger = new Logger(JobsService.name);

  static shouldRetainSingleMatchOffer(waitingOfferCount: number): boolean {
    return waitingOfferCount === 1;
  }

  static selectOfferForDispatch<T extends { id: string }>(
    waitingOffers: T[],
  ): T | null {
    if (!waitingOffers.length) return null;
    if (JobsService.shouldRetainSingleMatchOffer(waitingOffers.length)) {
      return waitingOffers[0];
    }
    return waitingOffers[0];
  }

  static adjustMatchScore(
    score: number,
    rejectionCount: number,
    cancellationCount: number,
  ): number {
    const penalty = Math.min(40, (rejectionCount + cancellationCount) * 5);
    return Math.max(0, score - penalty);
  }

  /** Technicians put on or off duty by each open transaction. */
  private readonly availabilityChanges = new WeakMap<
    Prisma.TransactionClient,
    Set<string>
  >();

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    private readonly events: EventsGateway,
    private readonly notifications: NotificationsService,
    @InjectQueue('job-dispatch') private readonly dispatchQueue: Queue,
    private readonly geocoding: GeocodingService,
    private readonly permissions: PermissionsService,
    // Optional so unit tests can build the service without the chat socket.
    @Optional() private readonly chatRealtime?: ChatRealtimeService,
  ) {}

  /** Tells an open chat that its job changed, so the screen reloads at once. */
  private async publishToJobChat(jobId: string) {
    if (!this.chatRealtime) return;
    const rooms = await this.prisma.chatRoom.findMany({
      where: { jobId },
      select: { id: true },
    });
    for (const room of rooms) {
      this.chatRealtime.publish(room.id, 'chat:job:updated', { id: jobId });
    }
  }

  async confirmCooperation(
    userId: string,
    jobId: string,
    side: 'customer' | 'technician',
  ) {
    const profile =
      side === 'technician' ? await this.getTechnicianProfile(userId) : null;
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "jobs" WHERE "id" = ${jobId} FOR UPDATE`;
      const job = await tx.job.findFirst({
        where:
          side === 'customer'
            ? { id: jobId, customerId: userId }
            : { id: jobId, technicianId: profile!.id },
      });
      if (!job) throw new NotFoundException('Job not found.');
      if (job.cooperationStatus === JobCooperationStatus.CONFIRMED) return;
      if (
        (job.status !== JobStatus.ASSIGNED &&
          job.status !== JobStatus.PAUSED) ||
        !job.technicianId
      ) {
        throw new ConflictException(
          'Cooperation can only be confirmed for an assigned job.',
        );
      }
      if (
        (side === 'customer' && job.customerConfirmedAt) ||
        (side === 'technician' && job.technicianConfirmedAt)
      ) {
        return;
      }

      await this.recordCooperation(tx, job, [side], userId);
    });
    return side === 'customer'
      ? this.getCustomerJob(userId, jobId)
      : this.getTechnicianJob(userId, jobId);
  }

  /**
   * Confirms cooperation for both sides as part of a price agreement: one side
   * offered the price and the other accepted it, so the agreement is the
   * confirmation. Runs inside the caller's transaction so the agreed price and
   * the confirmed job commit together. Returns false when the job is already
   * confirmed.
   */
  async confirmCooperationForAgreement(
    tx: Prisma.TransactionClient,
    jobId: string,
    actorId: string,
  ): Promise<boolean> {
    await tx.$queryRaw`SELECT "id" FROM "jobs" WHERE "id" = ${jobId} FOR UPDATE`;
    const job = await tx.job.findUnique({ where: { id: jobId } });
    if (!job) throw new NotFoundException('Job not found.');
    if (job.cooperationStatus === JobCooperationStatus.CONFIRMED) return false;
    if (
      (job.status !== JobStatus.ASSIGNED && job.status !== JobStatus.PAUSED) ||
      !job.technicianId
    ) {
      throw new ConflictException(
        'A price can only be agreed while a technician is assigned.',
      );
    }
    await this.recordCooperation(tx, job, ['customer', 'technician'], actorId);
    return true;
  }

  private async recordCooperation(
    tx: Prisma.TransactionClient,
    job: Job,
    sides: Array<'customer' | 'technician'>,
    actorId: string,
  ): Promise<void> {
    const jobId = job.id;
    const payment = await tx.bookingPayment.findFirst({
      where: { jobId, status: BookingPaymentStatus.PAUSED },
      select: { id: true },
    });
    if (!payment) {
      throw new ConflictException(
        'The assigned job does not have a paused booking payment.',
      );
    }

    const now = new Date();
    const customerConfirmedAt = sides.includes('customer')
      ? (job.customerConfirmedAt ?? now)
      : job.customerConfirmedAt;
    const technicianConfirmedAt = sides.includes('technician')
      ? (job.technicianConfirmedAt ?? now)
      : job.technicianConfirmedAt;
    const bothConfirmed = Boolean(customerConfirmedAt && technicianConfirmedAt);

    if (bothConfirmed) {
      const expiredPayment = await tx.bookingPayment.updateMany({
        where: { id: payment.id, status: BookingPaymentStatus.PAUSED },
        data: {
          status: BookingPaymentStatus.EXPIRED,
          validUntil: now,
          remainingValiditySeconds: 0,
        },
      });
      if (!expiredPayment.count) {
        throw new ConflictException(
          'The booking payment changed before cooperation was confirmed.',
        );
      }
    }

    await tx.job.update({
      where: { id: jobId },
      data: {
        customerConfirmedAt,
        technicianConfirmedAt,
        ...(bothConfirmed && {
          cooperationStatus: JobCooperationStatus.CONFIRMED,
        }),
      },
    });
    await this.audit.log(
      {
        entityType: 'Job',
        entityId: jobId,
        action: bothConfirmed
          ? 'JOB_COOPERATION_CONFIRMED'
          : 'JOB_COOPERATION_CONFIRMATION_RECORDED',
        actorId,
        fromStatus: job.cooperationStatus,
        toStatus: bothConfirmed
          ? JobCooperationStatus.CONFIRMED
          : JobCooperationStatus.PENDING,
        metadata: {
          confirmedBy: sides.length > 1 ? 'price-agreement' : sides[0],
          bookingPaymentExpired: bothConfirmed,
        },
      },
      tx,
    );
  }

  async denyPartnership(
    actorId: string,
    jobId: string,
    side: 'customer' | 'technician',
    dto: DropJobDto,
  ) {
    const profile =
      side === 'technician' ? await this.getTechnicianProfile(actorId) : null;
    const job = await this.findJob(jobId);
    if (
      (side === 'customer' && job.customerId !== actorId) ||
      (side === 'technician' && job.technicianId !== profile?.id)
    ) {
      throw new NotFoundException('Job not found.');
    }

    await this.availabilityTransaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "jobs" WHERE "id" = ${jobId} FOR UPDATE`;
      const current = await tx.job.findUnique({ where: { id: jobId } });
      if (!current) throw new NotFoundException('Job not found.');
      if (
        (side === 'customer' && current.customerId !== actorId) ||
        (side === 'technician' && current.technicianId !== profile?.id)
      ) {
        throw new NotFoundException('Job not found.');
      }
      if (
        current.cooperationStatus === JobCooperationStatus.CONFIRMED ||
        (current.status !== JobStatus.ASSIGNED &&
          current.status !== JobStatus.PAUSED)
      ) {
        throw new ConflictException(
          'Partnership can only be denied before mutual confirmation.',
        );
      }

      await this.releaseAssignment(
        tx,
        current,
        dto.reason,
        side === 'technician',
      );
      await tx.jobCancellationRequest.create({
        data: {
          jobId,
          actorId,
          requester:
            side === 'customer'
              ? CancellationRequester.CUSTOMER
              : CancellationRequester.TECHNICIAN,
          reason: dto.reason,
          status: CancellationRequestStatus.APPROVED,
          reviewedAt: new Date(),
          reviewNote:
            'Partnership declined before mutual confirmation; assignment released.',
        },
      });
      await this.audit.log(
        {
          entityType: 'Job',
          entityId: jobId,
          action: 'JOB_PARTNERSHIP_DENIED',
          actorId,
          fromStatus: current.status,
          toStatus: JobStatus.OPEN,
          metadata: { side, reason: dto.reason },
        },
        tx,
      );
    });

    if (job.requestType === JobRequestType.SOS) {
      await this.dispatchNextSosTechnician(jobId);
    }
    return side === 'customer'
      ? this.getCustomerJob(actorId, jobId)
      : this.getTechnicianJob(actorId, jobId);
  }

  async create(
    customerId: string,
    dto: CreateJobDto,
    photos: JobUpload[],
    video?: JobUpload,
    actorId = customerId,
    requestType = dto.requestType ?? JobRequestType.NORMAL,
    responseFor: 'customer' | 'admin' = 'customer',
  ) {
    if (dto.scheduledFor && requestType === JobRequestType.SOS) {
      throw new BadRequestException('SOS jobs cannot be scheduled.');
    }
    const scheduledFor = dto.scheduledFor
      ? new Date(`${dto.scheduledFor}T00:00:00.000Z`)
      : null;
    const todayUtc = new Date();
    todayUtc.setUTCHours(0, 0, 0, 0);
    if (scheduledFor && scheduledFor < todayUtc) {
      throw new BadRequestException(
        'The scheduled date cannot be in the past.',
      );
    }
    const selection = await this.resolveServiceSelection(
      dto.serviceCategoryId,
      dto.otherServiceName,
    );
    const media = this.prepareMedia(photos, video);
    const candidates = await this.findMatches({
      serviceCategoryId: selection.serviceCategoryId,
      otherServiceName: selection.otherServiceName,
      latitude: dto.latitude,
      longitude: dto.longitude,
      locationAddress: dto.locationAddress,
    });
    const jobId = randomUUID();
    const storedKeys: string[] = [];
    try {
      await this.storeMedia(jobId, media, storedKeys);
      await this.prisma.$transaction(async (tx) => {
        if (!selection.serviceCategoryId) {
          throw new BadRequestException(
            'A priced service category is required for booking payments.',
          );
        }
        // A request is created once. Sending the same request again (a retry, a
        // double tap, a second copy on the phone) must not open a second job.
        const duplicate = await tx.job.findFirst({
          where: {
            customerId,
            customerHiddenAt: null,
            requestType,
            serviceCategoryId: selection.serviceCategoryId,
            status: {
              in: [JobStatus.OPEN, JobStatus.ASSIGNED, JobStatus.PAUSED],
            },
            description: {
              equals: dto.description.trim(),
              mode: 'insensitive',
            },
            locationAddress: {
              equals: dto.locationAddress.trim(),
              mode: 'insensitive',
            },
          },
          select: { id: true, reference: true },
        });
        if (duplicate) {
          throw new ConflictException({
            message: `You already have this request open (${duplicate.reference}). Continue it instead of sending it again.`,
            existingJobId: duplicate.id,
          });
        }
        const now = new Date();
        const payment = await tx.bookingPayment.findFirst({
          where: {
            id: dto.paymentId,
            customerId,
            serviceCategoryId: selection.serviceCategoryId,
            jobId: null,
          },
          select: {
            id: true,
            status: true,
            validUntil: true,
            requestType: true,
          },
        });
        if (
          payment &&
          (payment.status === BookingPaymentStatus.VALID ||
            payment.status === BookingPaymentStatus.RESUMED) &&
          payment.validUntil <= now
        ) {
          await tx.bookingPayment.update({
            where: { id: payment.id },
            data: { status: BookingPaymentStatus.EXPIRED },
          });
        }
        if (
          !payment ||
          payment.requestType !== requestType ||
          (payment.status !== BookingPaymentStatus.VALID &&
            payment.status !== BookingPaymentStatus.RESUMED) ||
          payment.validUntil <= now
        ) {
          throw new ConflictException(
            'A valid, unused booking payment for this service category is required.',
          );
        }
        const account = await tx.user.findUnique({
          where: { id: customerId },
          select: { role: true, phoneVerifiedAt: true },
        });
        if (!account) throw new NotFoundException('Account not found.');
        // Confirming a code makes it the account's verified number, so a verified
        // account (customer or technician hiring) needs no per-job code. A code
        // sent along anyway is only recorded while still usable: the booking fee
        // may be confirmed by an admin long after the code's few minutes ran out,
        // and that must not turn a paid request away.
        const accountPhoneIsVerified =
          account.role !== UserRole.ADMIN && account.phoneVerifiedAt !== null;
        let phoneVerificationId: string | null = null;
        if (dto.phoneVerificationId) {
          const phoneVerification =
            await tx.customerPhoneVerification.findFirst({
              where: {
                id: dto.phoneVerificationId,
                customerId,
                verifiedAt: { not: null },
                consumedAt: null,
                expiresAt: { gt: now },
              },
              select: { id: true },
            });
          phoneVerificationId = phoneVerification?.id ?? null;
        }
        if (!phoneVerificationId && !accountPhoneIsVerified) {
          throw new ConflictException(
            'Verify your phone number for this job request before submitting it.',
          );
        }
        const reference = await this.nextJobReference(tx);
        await tx.job.create({
          data: {
            id: jobId,
            reference,
            customerId,
            ...selection,
            phoneVerificationId,
            description: dto.description.trim(),
            locationAddress: dto.locationAddress.trim(),
            latitude: dto.latitude,
            longitude: dto.longitude,
            // The price is agreed later in the chat; 0 means "not set yet".
            offeredAmount: dto.offeredAmount ?? 0,
            priority: dto.priority ?? JobPriority.NORMAL,
            requestType,
            scheduledFor,
            dispatchStatus: JobDispatchStatus.PENDING,
            ...(media.length
              ? {
                  media: {
                    create: media.map((item, index) =>
                      this.mediaCreateData(storedKeys[index], item),
                    ),
                  },
                }
              : {}),
          },
        });
        if (
          typeof dto.latitude === 'number' &&
          typeof dto.longitude === 'number'
        ) {
          await tx.$executeRaw`
            UPDATE "jobs"
            SET "location" = ST_SetSRID(
              ST_MakePoint(${dto.longitude}::double precision, ${dto.latitude}::double precision),
              4326
            )::geography
            WHERE "id" = ${jobId}`;
        }
        const attached = await tx.bookingPayment.updateMany({
          where: { id: payment.id, customerId, jobId: null },
          data: { jobId },
        });
        if (!attached.count) {
          throw new ConflictException(
            'The booking payment has already been used.',
          );
        }
        if (phoneVerificationId) {
          const consumed = await tx.customerPhoneVerification.updateMany({
            where: {
              id: phoneVerificationId,
              customerId,
              verifiedAt: { not: null },
              consumedAt: null,
              expiresAt: { gt: now },
            },
            data: { consumedAt: now },
          });
          if (!consumed.count) {
            throw new ConflictException(
              'Phone verification has already been used. Verify again.',
            );
          }
        }
        await this.audit.log(
          {
            entityType: 'Job',
            entityId: jobId,
            action: 'JOB_CREATED',
            actorId,
            toStatus: JobStatus.OPEN,
            metadata: {
              reference,
              priority: dto.priority ?? JobPriority.NORMAL,
              matchCount: candidates.length,
              paymentId: payment.id,
              requestType,
              phoneVerificationId,
            },
          },
          tx,
        );
      });
    } catch (error) {
      await this.deleteStoredFiles(storedKeys);
      throw error;
    }

    if (requestType === JobRequestType.SOS) {
      await this.dispatchNextSosTechnician(jobId);
    }
    return responseFor === 'admin'
      ? this.getForAdmin(jobId)
      : this.getCustomerJob(customerId, jobId);
  }

  async createSos(
    customerId: string,
    dto: CreateJobDto,
    photos: JobUpload[],
    video?: JobUpload,
  ) {
    return this.create(
      customerId,
      dto,
      photos,
      video,
      customerId,
      JobRequestType.SOS,
    );
  }

  /**
   * Admin creates a request on a customer's behalf. The customer must be an
   * active account; the job then dispatches like any customer request.
   */
  async createForAdmin(dto: AdminCreateJobDto, adminId: string) {
    const { customerId, ...jobInput } = dto;
    const customer = await this.prisma.user.findUnique({
      where: { id: customerId },
      select: { id: true, role: true, status: true },
    });
    if (!customer || customer.role !== UserRole.CUSTOMER) {
      throw new NotFoundException('Customer not found.');
    }
    if (customer.status !== UserStatus.ACTIVE) {
      throw new ConflictException(
        'The customer account is not active, so a job cannot be created for it.',
      );
    }
    return this.create(
      customer.id,
      jobInput,
      [],
      undefined,
      adminId,
      jobInput.requestType ?? JobRequestType.NORMAL,
      'admin',
    );
  }

  async listForCustomer(customerId: string) {
    const where: Prisma.JobWhereInput = {
      customerId,
      customerHiddenAt: null,
    };
    const jobs = await this.prisma.job.findMany({
      where,
      include: JOB_INCLUDE,
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    });
    return Promise.all(jobs.map((job) => this.toResponse(job, 'customer')));
  }

  async getCustomerJob(customerId: string, jobId: string) {
    const job = await this.findJob(jobId);
    if (job.customerId !== customerId || job.customerHiddenAt)
      throw new NotFoundException('Job not found.');
    return this.toResponse(job, 'customer');
  }

  async previewMatchingTechnicians(dto: MatchingTechniciansDto) {
    const selection = await this.resolveServiceSelection(
      dto.serviceCategoryId,
      dto.otherServiceName,
    );
    const candidates = await this.findMatches(
      {
        ...selection,
        latitude: dto.latitude,
        longitude: dto.longitude,
        locationAddress: dto.locationAddress,
      },
      dto.includeOffline === true,
      true,
    );
    return this.toMatchingTechnicianResponses(candidates);
  }

  async geocodeLocation(location: string) {
    const [result] = await this.geocoding.geocodeMany([location.trim()]);
    return {
      displayName: result.displayName,
      latitude: result.latitude,
      longitude: result.longitude,
    };
  }

  async suggestLocations(dto: LocationSuggestionsDto) {
    let bias = { latitude: -1.9441, longitude: 30.0619 };
    if (typeof dto.latitude === 'number' && typeof dto.longitude === 'number') {
      bias = { latitude: dto.latitude, longitude: dto.longitude };
    } else if (
      typeof dto.latitude === 'number' ||
      typeof dto.longitude === 'number'
    ) {
      throw new BadRequestException(
        'latitude and longitude must be provided together.',
      );
    }
    return this.geocoding.suggest(dto.query, bias);
  }

  async previewMatchingTechniciansByGeocodedLocation(
    dto: MatchingTechniciansByLocationDto,
  ) {
    if (!dto.locations?.length) {
      throw new BadRequestException(
        'Provide at least one location name to geocode.',
      );
    }
    const selection = await this.resolveServiceSelection(dto.serviceCategoryId);
    const locations = await this.geocoding.geocodeMany(dto.locations);
    const matchesByTechnician = new Map<
      string,
      {
        matchScore: number;
        distanceMeters: number | null;
        matchedLocations: string[];
      }
    >();
    for (const location of locations) {
      const candidates = await this.findMatches({
        ...selection,
        latitude: location.latitude,
        longitude: location.longitude,
      });
      for (const candidate of candidates) {
        const existing = matchesByTechnician.get(candidate.technicianId);
        if (existing) {
          existing.matchedLocations.push(location.query);
          if (candidate.matchScore > existing.matchScore) {
            existing.matchScore = candidate.matchScore;
            existing.distanceMeters = candidate.distanceMeters;
          }
        } else {
          matchesByTechnician.set(candidate.technicianId, {
            matchScore: candidate.matchScore,
            distanceMeters: candidate.distanceMeters,
            matchedLocations: [location.query],
          });
        }
      }
    }
    const candidates = [...matchesByTechnician.entries()]
      .map(([technicianId, result]) => ({
        technicianId,
        matchScore: result.matchScore,
        distanceMeters: result.distanceMeters,
      }))
      .sort(
        (a, b) =>
          b.matchScore - a.matchScore ||
          (a.distanceMeters ?? Number.POSITIVE_INFINITY) -
            (b.distanceMeters ?? Number.POSITIVE_INFINITY) ||
          a.technicianId.localeCompare(b.technicianId),
      );
    const results = await this.toMatchingTechnicianResponses(candidates);
    const locationsByTechnician = new Map(
      [...matchesByTechnician.entries()].map(([id, result]) => [
        id,
        result.matchedLocations,
      ]),
    );
    return results.map((result) => ({
      ...result,
      matchedLocations: locationsByTechnician.get(result.technicianId) ?? [],
    }));
  }

  async previewMatchingTechniciansByLocationName(
    dto: MatchingTechniciansByLocationDto,
  ) {
    const hasLatitude = typeof dto.latitude === 'number';
    const hasLongitude = typeof dto.longitude === 'number';
    if (hasLatitude !== hasLongitude) {
      throw new BadRequestException(
        'latitude and longitude must be provided together.',
      );
    }
    if (!dto.locations?.length && !hasLatitude) {
      throw new BadRequestException(
        'Provide one or more location names, a latitude/longitude pair, or both.',
      );
    }
    const category = await this.prisma.serviceCategory.findFirst({
      where: { id: dto.serviceCategoryId, isActive: true },
      select: { id: true },
    });
    if (!category) {
      throw new BadRequestException(
        'The selected service category is invalid or inactive.',
      );
    }
    const matchesByTechnician = new Map<
      string,
      {
        matchScore: number;
        distanceMeters: number | null;
        matchedLocations: string[];
      }
    >();
    if (dto.locations?.length) {
      const rows = await this.prisma.technicianProfile.findMany({
        where: {
          verificationStatus: VerificationStatus.APPROVED,
          availabilityStatus: TechnicianAvailability.ONLINE,
          user: {
            is: { status: UserStatus.ACTIVE, role: UserRole.TECHNICIAN },
          },
          categories: {
            some: {
              categoryId: category.id,
              status: VerificationStatus.APPROVED,
            },
          },
          OR: dto.locations.flatMap((location) => [
            { baseAddress: { contains: location, mode: 'insensitive' } },
            {
              publicLocationLabel: {
                contains: location,
                mode: 'insensitive',
              },
            },
          ]),
        },
        select: {
          id: true,
          rejectionCount: true,
          cancellationCount: true,
          baseAddress: true,
          publicLocationLabel: true,
        },
      });
      for (const row of rows) {
        const matchedLocations = dto.locations.filter((location) => {
          const normalized = this.normalizeService(location);
          return (
            this.normalizeService(row.baseAddress).includes(normalized) ||
            this.normalizeService(row.publicLocationLabel ?? '').includes(
              normalized,
            )
          );
        });
        const matchScore = JobsService.adjustMatchScore(
          100,
          row.rejectionCount,
          row.cancellationCount,
        );
        if (matchScore < JOB_MINIMUM_MATCH_SCORE) continue;
        matchesByTechnician.set(row.id, {
          matchScore,
          distanceMeters: null,
          matchedLocations,
        });
      }
    }

    if (typeof dto.latitude === 'number' && typeof dto.longitude === 'number') {
      const geographicMatches = await this.findMatches({
        serviceCategoryId: category.id,
        otherServiceName: null,
        latitude: dto.latitude,
        longitude: dto.longitude,
      });
      for (const candidate of geographicMatches) {
        const existing = matchesByTechnician.get(candidate.technicianId);
        if (
          !existing ||
          candidate.matchScore > existing.matchScore ||
          (candidate.matchScore === existing.matchScore &&
            (existing.distanceMeters === null ||
              (candidate.distanceMeters ?? Number.POSITIVE_INFINITY) <
                existing.distanceMeters))
        ) {
          matchesByTechnician.set(candidate.technicianId, {
            matchScore: candidate.matchScore,
            distanceMeters: candidate.distanceMeters,
            matchedLocations: existing?.matchedLocations ?? [],
          });
        } else {
          existing.distanceMeters = candidate.distanceMeters;
        }
      }
    }

    const candidates = [...matchesByTechnician.entries()]
      .map(([technicianId, result]) => ({
        technicianId,
        matchScore: result.matchScore,
        distanceMeters: result.distanceMeters,
        matchedLocations: result.matchedLocations,
      }))
      .sort(
        (a, b) =>
          b.matchScore - a.matchScore ||
          (a.distanceMeters ?? Number.POSITIVE_INFINITY) -
            (b.distanceMeters ?? Number.POSITIVE_INFINITY) ||
          a.technicianId.localeCompare(b.technicianId),
      );
    const results = await this.toMatchingTechnicianResponses(candidates);
    const locationsByTechnician = new Map(
      candidates.map((candidate) => [
        candidate.technicianId,
        candidate.matchedLocations,
      ]),
    );
    return results.map((result) => ({
      ...result,
      matchedLocations: locationsByTechnician.get(result.technicianId) ?? [],
    }));
  }

  private async toMatchingTechnicianResponses(
    candidates: Array<{
      technicianId: string;
      matchScore: number;
      distanceMeters: number | null;
    }>,
  ) {
    const profiles = await this.prisma.technicianProfile.findMany({
      where: {
        id: { in: candidates.map((candidate) => candidate.technicianId) },
      },
      include: {
        user: { select: { fullName: true } },
        company: {
          select: { id: true, name: true, verificationStatus: true },
        },
        categories: {
          where: { status: VerificationStatus.APPROVED },
          include: {
            category: { select: { id: true, name: true, slug: true } },
          },
        },
      },
    });
    const byId = new Map(profiles.map((profile) => [profile.id, profile]));
    const profilePictureUrls = new Map<string, string | null>();
    await Promise.all(
      profiles.map(async (profile) => {
        if (profile.profilePictureObjectKey) {
          try {
            const url = await this.storage.getDownloadUrl(
              profile.profilePictureObjectKey,
            );
            profilePictureUrls.set(profile.id, url);
          } catch {
            profilePictureUrls.set(profile.id, null);
          }
        }
      }),
    );
    return candidates.map((candidate) => {
      const profile = byId.get(candidate.technicianId);
      if (!profile) {
        throw new ConflictException(
          'A matching technician changed during the search. Please retry.',
        );
      }
      return {
        technicianId: profile.id,
        fullName: profile.user.fullName,
        matchAccuracy: candidate.matchScore,
        distanceMeters:
          candidate.distanceMeters === null
            ? null
            : Math.round(candidate.distanceMeters),
        gender: profile.gender,
        yearsOfExperience: profile.categories.length
          ? Math.max(...profile.categories.map((row) => row.yearsOfExperience))
          : 0,
        serviceExperiences: profile.categories.map((row) => ({
          categoryId: row.categoryId,
          category: row.category,
          customName: row.customName,
          yearsOfExperience: row.yearsOfExperience,
        })),
        publicLocationLabel: profile.publicLocationLabel,
        profilePictureUrl: profilePictureUrls.get(profile.id) ?? null,
        // ONLINE technicians get a normal request; OFFLINE ones the two-hour one.
        availabilityStatus: profile.availabilityStatus,
        // An approved company is requested through POST /jobs/mine/:jobId/company-requests.
        company:
          profile.businessType === TechnicianBusinessType.COMPANY &&
          profile.company?.verificationStatus === VerificationStatus.APPROVED
            ? { id: profile.company.id, name: profile.company.name }
            : null,
      };
    });
  }

  async proposeTechnician(
    customerId: string,
    jobId: string,
    dto: ProposeTechnicianDto,
    targetAvailability: TechnicianAvailability = TechnicianAvailability.ONLINE,
    companyId: string | null = null,
  ) {
    const job = await this.findJob(jobId);
    this.assertCustomerOwnsJob(job, customerId);
    if (job.customerHiddenAt) throw new NotFoundException('Job not found.');
    if (job.status !== JobStatus.OPEN || job.technicianId) {
      throw new ConflictException(
        'A technician can only be proposed for an open, unassigned job.',
      );
    }
    if (!job.serviceCategoryId) {
      throw new BadRequestException(
        'A priced service category is required before selecting a technician.',
      );
    }
    const candidates = await this.findMatches(
      {
        serviceCategoryId: job.serviceCategoryId,
        otherServiceName: job.otherServiceName,
        latitude: job.latitude,
        longitude: job.longitude,
        locationAddress: job.locationAddress,
      },
      true,
    );
    const candidate = candidates.find(
      (match) => match.technicianId === dto.technicianId,
    );
    if (!candidate) {
      throw new BadRequestException(
        'The selected technician is no longer an eligible match.',
      );
    }

    const now = new Date();
    const round = job.dispatchRound + 1;
    const responseSeconds =
      targetAvailability === TechnicianAvailability.OFFLINE
        ? OFFLINE_JOB_OFFER_RESPONSE_SECONDS
        : job.requestType === JobRequestType.SOS
          ? SOS_JOB_OFFER_RESPONSE_SECONDS
          : JOB_OFFER_RESPONSE_SECONDS;
    const expiresAt = new Date(now.getTime() + responseSeconds * 1000);
    const offer = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "jobs" WHERE "id" = ${jobId} FOR UPDATE`;
      const payment = await tx.bookingPayment.findFirst({
        where: {
          jobId,
          customerId,
          requestType: job.requestType,
          status: {
            in: [BookingPaymentStatus.VALID, BookingPaymentStatus.RESUMED],
          },
        },
      });
      if (!payment || payment.validUntil <= now) {
        if (payment && payment.validUntil <= now) {
          await tx.bookingPayment.update({
            where: { id: payment.id },
            data: { status: BookingPaymentStatus.EXPIRED },
          });
        }
        throw new ConflictException(
          'The booking payment has expired. Make another payment before selecting a technician.',
        );
      }
      const selectedTechnician = await tx.technicianProfile.findFirst({
        where: {
          id: dto.technicianId,
          verificationStatus: VerificationStatus.APPROVED,
          availabilityStatus: targetAvailability,
          user: {
            is: { role: UserRole.TECHNICIAN, status: UserStatus.ACTIVE },
          },
        },
        select: { id: true, userId: true },
      });
      if (!selectedTechnician) {
        throw new ConflictException(
          targetAvailability === TechnicianAvailability.OFFLINE
            ? 'The selected technician is no longer offline or approved.'
            : 'The selected technician is no longer available.',
        );
      }
      // The same technician must not receive a second request from this client
      // while the first is still waiting for them or being worked on.
      const alreadyWithTechnician = await tx.job.findFirst({
        where: {
          id: { not: jobId },
          customerId,
          customerHiddenAt: null,
          status: {
            in: [JobStatus.OPEN, JobStatus.ASSIGNED, JobStatus.PAUSED],
          },
          OR: [
            { technicianId: selectedTechnician.id },
            {
              offers: {
                some: {
                  technicianId: selectedTechnician.id,
                  status: JobOfferStatus.OFFERED,
                  expiresAt: { gt: now },
                },
              },
            },
          ],
        },
        select: { id: true, reference: true },
      });
      if (alreadyWithTechnician) {
        throw new ConflictException({
          message: `This technician already has your request ${alreadyWithTechnician.reference}. Continue that request instead.`,
          existingJobId: alreadyWithTechnician.id,
        });
      }
      if (companyId) {
        const company = await tx.company.findFirst({
          where: {
            id: companyId,
            technicianId: selectedTechnician.id,
            verificationStatus: VerificationStatus.APPROVED,
          },
          select: { id: true },
        });
        if (!company) {
          throw new ConflictException(
            'The selected company is no longer approved.',
          );
        }
      }
      if (job.requestType === JobRequestType.SOS) {
        await tx.jobOffer.updateMany({
          where: {
            jobId,
            status: { in: [JobOfferStatus.WAITING, JobOfferStatus.OFFERED] },
          },
          data: {
            status: JobOfferStatus.CANCELLED,
            respondedAt: now,
          },
        });
      }
      const changed = await tx.job.updateMany({
        where: {
          id: jobId,
          customerId,
          status: JobStatus.OPEN,
          technicianId: null,
          ...(job.requestType === JobRequestType.NORMAL && {
            dispatchStatus: { not: JobDispatchStatus.OFFERED },
          }),
          dispatchRound: job.dispatchRound,
        },
        data: {
          dispatchRound: round,
          dispatchStatus: JobDispatchStatus.OFFERED,
          companyId,
        },
      });
      if (!changed.count) {
        throw new ConflictException(
          'This job already has an active technician request.',
        );
      }
      const created = await tx.jobOffer.create({
        data: {
          jobId,
          technicianId: selectedTechnician.id,
          round,
          matchScore: candidate.matchScore,
          distanceMeters: candidate.distanceMeters,
          status: JobOfferStatus.OFFERED,
          offeredAt: now,
          expiresAt,
        },
        include: {
          technician: { select: { userId: true } },
          job: {
            select: {
              priority: true,
              description: true,
              locationAddress: true,
              offeredAmount: true,
              currency: true,
              otherServiceName: true,
              serviceCategory: { select: { name: true } },
              customer: { select: { id: true, fullName: true } },
            },
          },
        },
      });
      await this.audit.log(
        {
          entityType: 'Job',
          entityId: jobId,
          action: 'TECHNICIAN_PROPOSED',
          actorId: customerId,
          metadata: {
            offerId: created.id,
            technicianId: selectedTechnician.id,
            matchScore: candidate.matchScore,
            round,
          },
        },
        tx,
      );
      return created;
    });

    try {
      await this.dispatchQueue.add(
        'expire-offer',
        { offerId: offer.id },
        {
          jobId: `job-offer-expiry-${offer.id}`,
          delay: responseSeconds * 1000,
          attempts: 3,
          removeOnComplete: true,
        },
      );
    } catch (error) {
      await this.prisma.$transaction(async (tx) => {
        await tx.jobOffer.updateMany({
          where: { id: offer.id, status: JobOfferStatus.OFFERED },
          data: { status: JobOfferStatus.CANCELLED, respondedAt: new Date() },
        });
        await tx.job.updateMany({
          where: {
            id: jobId,
            status: JobStatus.OPEN,
            dispatchRound: round,
            dispatchStatus: JobDispatchStatus.OFFERED,
          },
          data: {
            dispatchStatus: JobDispatchStatus.PENDING,
            companyId: null,
          },
        });
      });
      this.logger.error(
        `Could not schedule expiry for job offer ${offer.id}: ${this.errorMessage(error)}`,
      );
      throw new ServiceUnavailableException(
        'The request was saved but could not be scheduled. Please select a technician again shortly.',
      );
    }
    this.events.notifyTechnician(offer.technician.userId, 'job:offer', {
      offerId: offer.id,
      jobId: offer.jobId,
      matchScore: offer.matchScore,
      distanceMeters:
        offer.distanceMeters === null ? null : Math.round(offer.distanceMeters),
      expiresAt: offer.expiresAt!.toISOString(),
      service: offer.job.serviceCategory?.name ?? offer.job.otherServiceName,
      description: offer.job.description,
      locationAddress: offer.job.locationAddress,
      offeredAmount: offer.job.offeredAmount,
      currency: offer.job.currency,
      priority: offer.job.priority,
      customer: offer.job.customer,
    });
    await this.notifications
      .create({
        userId: offer.technician.userId,
        type: NotificationType.JOB_OFFER,
        title: 'New service request',
        body: 'A client sent you a service request. Open it to accept or decline.',
        data: {
          offerId: offer.id,
          jobId: offer.jobId,
          dedupeKey: `job-offer:${offer.id}`,
        },
      })
      .catch(() => undefined);
    return this.getCustomerJob(customerId, jobId);
  }

  async proposeOfflineTechnician(
    customerId: string,
    jobId: string,
    dto: ProposeTechnicianDto,
  ) {
    return this.proposeTechnician(
      customerId,
      jobId,
      dto,
      TechnicianAvailability.OFFLINE,
    );
  }

  async proposeCompany(customerId: string, jobId: string, companyId: string) {
    const job = await this.findJob(jobId);
    this.assertCustomerOwnsJob(job, customerId);
    if (job.customerHiddenAt) throw new NotFoundException('Job not found.');
    const company = await this.prisma.company.findFirst({
      where: {
        id: companyId,
        verificationStatus: VerificationStatus.APPROVED,
        technician: {
          is: {
            businessType: TechnicianBusinessType.COMPANY,
            verificationStatus: VerificationStatus.APPROVED,
            user: {
              is: { role: UserRole.TECHNICIAN, status: UserStatus.ACTIVE },
            },
          },
        },
      },
      select: {
        id: true,
        technicianId: true,
        technician: { select: { availabilityStatus: true } },
      },
    });
    if (!company) {
      throw new NotFoundException('Approved company not found.');
    }
    return this.proposeTechnician(
      customerId,
      jobId,
      { technicianId: company.technicianId },
      company.technician.availabilityStatus,
      company.id,
    );
  }

  async update(customerId: string, jobId: string, dto: UpdateJobDto) {
    const current = await this.findJob(jobId);
    this.assertCustomerOwnsJob(current, customerId);
    this.assertEditable(current);
    await this.applyOpenJobUpdate(current, dto, customerId);
    return this.getCustomerJob(customerId, jobId);
  }

  /**
   * Customer accepts the technician's outstanding price offer, which agrees the
   * price, closes the negotiation and confirms cooperation for both sides (the
   * booking fee is used up). The dispatch-time technician acceptance (the job
   * assignment itself) is a separate step.
   */
  async acceptTechnicianOffer(customerId: string, jobId: string) {
    const job = await this.findJob(jobId);
    this.assertCustomerOwnsJob(job, customerId);

    const conversation = await this.prisma.conversation.findUnique({
      where: { jobId },
      include: CUSTOMER_JOB_CONVERSATION_INCLUDE,
    });
    if (!conversation) {
      throw new ConflictException('No negotiation is open for this job.');
    }
    if (conversation.status === ConversationStatus.PENDING) {
      throw new ConflictException(
        'The technician has not accepted the job request yet.',
      );
    }
    if (conversation.status !== ConversationStatus.NEGOTIATING) {
      throw new ConflictException('This negotiation is already closed.');
    }

    const offer = this.outstandingOffer(conversation);
    if (!offer) {
      throw new ConflictException(
        'There is no outstanding price offer to accept.',
      );
    }
    // The responder check comes first: a customer cannot accept an offer the
    // customer made themselves, and the refusal should not depend on the
    // offer's expiry.
    if (!canRespondToOffer(offer.senderRole, ConversationSender.CUSTOMER)) {
      throw new ForbiddenException('You cannot respond to your own offer.');
    }
    const now = new Date();
    if (isOfferExpired(offer.expiresAt)) {
      await this.prisma.$transaction(async (tx) => {
        const expired = await tx.priceOffer.updateMany({
          where: { id: offer.id, status: PriceOfferStatus.PENDING },
          data: { status: PriceOfferStatus.EXPIRED, respondedAt: now },
        });
        if (!expired.count) {
          return;
        }
        await tx.conversationMessage.create({
          data: {
            conversationId: conversation.id,
            senderRole: ConversationSender.SYSTEM,
            type: ConversationMessageType.SYSTEM,
            text: 'A price offer expired.',
          },
        });
        await tx.conversation.update({
          where: { id: conversation.id },
          data: { lastMessageAt: now },
        });
        await this.audit.log(
          {
            entityType: 'Conversation',
            entityId: conversation.id,
            action: 'PRICE_OFFER_EXPIRED',
            metadata: { offerId: offer.id },
          },
          tx,
        );
      });
      throw new ConflictException('This offer has expired.');
    }

    await this.prisma.$transaction(async (tx) => {
      const accepted = await tx.priceOffer.updateMany({
        where: { id: offer.id, status: PriceOfferStatus.PENDING },
        data: { status: PriceOfferStatus.ACCEPTED, respondedAt: now },
      });
      if (!accepted.count) {
        throw new ConflictException(
          'This offer is no longer awaiting a response.',
        );
      }
      await tx.conversation.update({
        where: { id: conversation.id },
        data: {
          status: ConversationStatus.AGREED,
          agreedAmount: offer.amount,
          lastMessageAt: now,
          closedAt: now,
        },
      });
      await this.confirmCooperationForAgreement(tx, jobId, customerId);
      await tx.conversationMessage.create({
        data: {
          conversationId: conversation.id,
          senderRole: ConversationSender.SYSTEM,
          type: ConversationMessageType.SYSTEM,
          text: `Agreed at ${offer.amount} ${offer.currency}. The job is confirmed.`,
        },
      });
      await this.audit.log(
        {
          entityType: 'Conversation',
          entityId: conversation.id,
          action: 'CONVERSATION_AGREED',
          actorId: customerId,
          fromStatus: ConversationStatus.NEGOTIATING,
          toStatus: ConversationStatus.AGREED,
          metadata: { offerId: offer.id, amount: offer.amount },
        },
        tx,
      );
    });

    return this.getCustomerJob(customerId, jobId);
  }

  /**
   * Admin edit. An unassigned open job is updated and re-dispatched exactly like
   * the customer flow. Once a technician is assigned the job keeps its technician
   * and is not re-matched, but the admin can still correct every field (the
   * service and address are often what was wrong).
   */
  async adminUpdate(jobId: string, dto: UpdateJobDto, adminId: string) {
    const current = await this.findJob(jobId);
    if (current.status === JobStatus.OPEN && !current.technicianId) {
      await this.applyOpenJobUpdate(current, dto, adminId);
      return this.getForAdmin(jobId);
    }

    if (current.status !== JobStatus.ASSIGNED) {
      throw new ConflictException('Only open or assigned jobs can be edited.');
    }
    if (!Object.keys(dto).length) {
      throw new BadRequestException(
        'Provide at least one job field to update.',
      );
    }
    if (
      (dto.latitude === undefined) !== (dto.longitude === undefined) &&
      (dto.latitude !== undefined || dto.longitude !== undefined)
    ) {
      throw new BadRequestException(
        'latitude and longitude must be updated together.',
      );
    }
    const hasServiceChange =
      dto.serviceCategoryId !== undefined || dto.otherServiceName !== undefined;
    const selection = hasServiceChange
      ? await this.resolveServiceSelection(
          dto.serviceCategoryId,
          dto.otherServiceName,
        )
      : {};
    await this.prisma.$transaction(async (tx) => {
      await tx.job.update({
        where: { id: jobId },
        data: {
          ...selection,
          ...(dto.description !== undefined && {
            description: dto.description.trim(),
          }),
          ...(dto.locationAddress !== undefined && {
            locationAddress: dto.locationAddress.trim(),
          }),
          ...(dto.latitude !== undefined && { latitude: dto.latitude }),
          ...(dto.longitude !== undefined && { longitude: dto.longitude }),
          ...(dto.offeredAmount !== undefined && {
            offeredAmount: dto.offeredAmount,
          }),
          ...(dto.priority !== undefined && { priority: dto.priority }),
        },
      });
      if (dto.latitude !== undefined && dto.longitude !== undefined) {
        await tx.$executeRaw`
          UPDATE "jobs"
          SET "location" = ST_SetSRID(
            ST_MakePoint(${dto.longitude}::double precision, ${dto.latitude}::double precision),
            4326
          )::geography
          WHERE "id" = ${jobId}`;
      }
      await this.audit.log(
        {
          entityType: 'Job',
          entityId: jobId,
          action: 'JOB_UPDATED',
          actorId: adminId,
          metadata: { changedFields: Object.keys(dto) },
        },
        tx,
      );
    });
    return this.getForAdmin(jobId);
  }

  /** Shared by the customer and admin edit paths for an unassigned open job. */
  private async applyOpenJobUpdate(
    current: JobWithDetails,
    dto: UpdateJobDto,
    actorId: string,
  ) {
    const jobId = current.id;
    if (!Object.keys(dto).length) {
      throw new BadRequestException(
        'Provide at least one job field to update.',
      );
    }
    if (
      (dto.latitude === undefined) !== (dto.longitude === undefined) &&
      (dto.latitude !== undefined || dto.longitude !== undefined)
    ) {
      throw new BadRequestException(
        'latitude and longitude must be updated together.',
      );
    }

    const hasServiceChange =
      dto.serviceCategoryId !== undefined || dto.otherServiceName !== undefined;
    const selection = hasServiceChange
      ? await this.resolveServiceSelection(
          dto.serviceCategoryId,
          dto.otherServiceName,
        )
      : {
          serviceCategoryId: current.serviceCategoryId,
          otherServiceName: current.otherServiceName,
        };
    if (
      hasServiceChange &&
      selection.serviceCategoryId !== current.serviceCategoryId
    ) {
      throw new ConflictException(
        'The service category cannot be changed after the booking payment is attached. Cancel this job and create a new paid request instead.',
      );
    }
    const latitude = dto.latitude ?? current.latitude;
    const longitude = dto.longitude ?? current.longitude;
    const candidates = await this.findMatches({
      serviceCategoryId: selection.serviceCategoryId,
      otherServiceName: selection.otherServiceName,
      latitude,
      longitude,
      locationAddress: dto.locationAddress ?? current.locationAddress,
    });

    await this.prisma.$transaction(async (tx) => {
      const updateResult = await tx.job.updateMany({
        where: {
          id: jobId,
          customerId: current.customerId,
          status: JobStatus.OPEN,
          technicianId: null,
          dispatchRound: current.dispatchRound,
        },
        data: {
          ...selection,
          ...(dto.description !== undefined && {
            description: dto.description.trim(),
          }),
          ...(dto.locationAddress !== undefined && {
            locationAddress: dto.locationAddress.trim(),
          }),
          ...(dto.latitude !== undefined && { latitude: dto.latitude }),
          ...(dto.longitude !== undefined && { longitude: dto.longitude }),
          ...(dto.offeredAmount !== undefined && {
            offeredAmount: dto.offeredAmount,
          }),
          ...(dto.priority !== undefined && { priority: dto.priority }),
          dispatchRound: { increment: 1 },
          dispatchStatus: JobDispatchStatus.PENDING,
        },
      });
      if (!updateResult.count) {
        throw new ConflictException('This job can no longer be edited.');
      }
      await tx.jobOffer.updateMany({
        where: {
          jobId,
          round: current.dispatchRound,
          status: { in: [JobOfferStatus.WAITING, JobOfferStatus.OFFERED] },
        },
        data: { status: JobOfferStatus.CANCELLED, respondedAt: new Date() },
      });
      if (dto.latitude !== undefined && dto.longitude !== undefined) {
        await tx.$executeRaw`
          UPDATE "jobs"
          SET "location" = ST_SetSRID(
            ST_MakePoint(${dto.longitude}::double precision, ${dto.latitude}::double precision),
            4326
          )::geography
          WHERE "id" = ${jobId}`;
      }
      await this.audit.log(
        {
          entityType: 'Job',
          entityId: jobId,
          action: 'JOB_UPDATED',
          actorId,
          metadata: {
            changedFields: Object.keys(dto),
            matchCount: candidates.length,
          },
        },
        tx,
      );
    });
  }

  /**
   * Records the customer's rating for a completed job on their behalf. The
   * admin dashboard uses this when a rating is collected after a dispute.
   */
  async adminRate(jobId: string, dto: AdminRateJobDto, adminId: string) {
    const job = await this.findJob(jobId);
    if (
      job.status !== JobStatus.COMPLETED &&
      job.status !== JobStatus.ASSIGNED
    ) {
      throw new ConflictException(
        'Only an assigned or completed job can be rated.',
      );
    }
    if (job.ratedAt) {
      throw new ConflictException('This job has already been rated.');
    }
    const comment = dto.comment?.trim() || null;
    const ratedAt = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.job.update({
        where: { id: jobId },
        data: {
          ratingOverall: dto.overall,
          ratingQuality: dto.quality,
          ratingProfessionalism: dto.professionalism,
          ratingArrival: dto.arrival,
          ratingCommunication: dto.communication,
          ratingValue: dto.value,
          ratingComment: comment,
          ratedAt,
        },
      });
      await this.audit.log(
        {
          entityType: 'Job',
          entityId: jobId,
          action: 'JOB_RATED',
          actorId: adminId,
          metadata: { ...dto, comment },
        },
        tx,
      );
    });

    const updated = await this.findJob(jobId);
    if (this.notifications && updated.technician?.userId) {
      await this.notifications
        .create({
          userId: updated.technician.userId,
          type: NotificationType.SYSTEM,
          title: 'You received a rating',
          body: `A customer rated your work ${dto.overall}/5.`,
          data: { jobId, rating: dto.overall, dedupeKey: `job-rated:${jobId}` },
        })
        .catch(() => undefined);
    }
    return this.toResponse(updated, 'admin');
  }

  async retryDispatch(customerId: string, jobId: string) {
    const job = await this.findJob(jobId);
    this.assertCustomerOwnsJob(job, customerId);
    this.assertEditable(job);
    if (job.requestType === JobRequestType.SOS) {
      // Everyone was asked and nobody accepted: start a new round.
      if (
        job.status === JobStatus.OPEN &&
        !job.technicianId &&
        job.dispatchStatus === JobDispatchStatus.EXHAUSTED
      ) {
        await this.prisma.job.update({
          where: { id: jobId },
          data: { sosRoundStartedAt: new Date() },
        });
      }
      await this.dispatchNextSosTechnician(jobId);
      return this.getCustomerJob(customerId, jobId);
    }
    if (job.technicianId || job.dispatchStatus === JobDispatchStatus.OFFERED) {
      throw new ConflictException(
        'This job already has an active technician request.',
      );
    }
    // Route the request to the best eligible technician who has not already
    // been asked about this job, so a decline or a missed request moves on
    // without the customer having to pick again.
    const candidates = await this.findMatches({
      serviceCategoryId: job.serviceCategoryId,
      otherServiceName: job.otherServiceName,
      latitude: job.latitude,
      longitude: job.longitude,
      locationAddress: job.locationAddress,
    });
    const asked = await this.prisma.jobOffer.findMany({
      where: { jobId },
      select: { technicianId: true },
    });
    const askedIds = new Set(asked.map((offer) => offer.technicianId));
    const next = candidates.find(
      (candidate) => !askedIds.has(candidate.technicianId),
    );
    if (!next) {
      throw new ConflictException(
        'No other technician is available for this request right now. Try again shortly.',
      );
    }
    return this.proposeTechnician(customerId, jobId, {
      technicianId: next.technicianId,
    });
  }

  async cancelJob(
    actorId: string,
    jobId: string,
    side: 'customer' | 'technician',
    dto: CancelJobDto,
  ) {
    const job = await this.findJob(jobId);
    const profile =
      side === 'technician' ? await this.getTechnicianProfile(actorId) : null;
    if (
      (side === 'customer' && job.customerId !== actorId) ||
      (side === 'technician' && job.technicianId !== profile?.id)
    ) {
      throw new NotFoundException('Job not found.');
    }
    if (side === 'technician') {
      if (
        job.status !== JobStatus.ASSIGNED &&
        job.status !== JobStatus.PAUSED
      ) {
        throw new ConflictException(
          'Only an assigned job can be submitted for cancellation.',
        );
      }
      const pending = await this.prisma.jobCancellationRequest.findFirst({
        where: {
          jobId,
          requester: CancellationRequester.TECHNICIAN,
          status: CancellationRequestStatus.PENDING,
        },
        select: { id: true },
      });
      if (pending) {
        throw new ConflictException(
          'A cancellation request is already awaiting administrator review.',
        );
      }
    } else if (
      job.status !== JobStatus.ASSIGNED &&
      job.status !== JobStatus.PAUSED &&
      job.status !== JobStatus.OPEN
    ) {
      throw new ConflictException('This job can no longer be cancelled.');
    }

    await this.availabilityTransaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "jobs" WHERE "id" = ${jobId} FOR UPDATE`;
      const current = await tx.job.findUnique({ where: { id: jobId } });
      if (!current) throw new NotFoundException('Job not found.');
      if (
        (side === 'customer' && current.customerId !== actorId) ||
        (side === 'technician' && current.technicianId !== profile?.id)
      ) {
        throw new NotFoundException('Job not found.');
      }
      if (side === 'technician') {
        if (
          current.status !== JobStatus.ASSIGNED &&
          current.status !== JobStatus.PAUSED
        ) {
          throw new ConflictException(
            'Only an assigned job can be submitted for cancellation.',
          );
        }
        const pending = await tx.jobCancellationRequest.findFirst({
          where: {
            jobId,
            requester: CancellationRequester.TECHNICIAN,
            status: CancellationRequestStatus.PENDING,
          },
          select: { id: true },
        });
        if (pending) {
          throw new ConflictException(
            'A cancellation request is already awaiting administrator review.',
          );
        }
        await tx.jobCancellationRequest.create({
          data: {
            jobId,
            actorId,
            requester: CancellationRequester.TECHNICIAN,
            reason: dto.reason,
          },
        });
      } else if (
        current.status === JobStatus.ASSIGNED ||
        current.status === JobStatus.PAUSED
      ) {
        await this.releaseAssignment(tx, current, dto.reason, false);
        await tx.jobCancellationRequest.create({
          data: {
            jobId,
            actorId,
            requester: CancellationRequester.CUSTOMER,
            reason: dto.reason,
            status: CancellationRequestStatus.APPROVED,
            reviewedAt: new Date(),
            reviewNote: 'Customer cancellation is immediate.',
          },
        });
      } else {
        if (current.status !== JobStatus.OPEN || current.technicianId) {
          throw new ConflictException('This job can no longer be cancelled.');
        }
        await tx.job.update({
          where: { id: jobId },
          data: {
            status: JobStatus.CANCELLED,
            dispatchStatus: JobDispatchStatus.STOPPED,
          },
        });
        await tx.jobOffer.updateMany({
          where: {
            jobId,
            status: { in: [JobOfferStatus.WAITING, JobOfferStatus.OFFERED] },
          },
          data: { status: JobOfferStatus.CANCELLED, respondedAt: new Date() },
        });
      }
      await this.audit.log(
        {
          entityType: 'Job',
          entityId: jobId,
          action:
            side === 'technician'
              ? 'TECHNICIAN_CANCELLATION_REQUESTED'
              : 'CUSTOMER_CANCELLED',
          actorId,
          fromStatus: current.status,
          toStatus:
            side === 'technician'
              ? current.status
              : current.technicianId
                ? current.cooperationStatus === JobCooperationStatus.CONFIRMED
                  ? JobStatus.CANCELLED
                  : JobStatus.OPEN
                : JobStatus.CANCELLED,
          metadata: { reason: dto.reason },
        },
        tx,
      );
    });
    if (side === 'customer') {
      if (
        job.requestType === JobRequestType.SOS &&
        job.technicianId &&
        job.cooperationStatus !== JobCooperationStatus.CONFIRMED
      ) {
        await this.dispatchNextSosTechnician(jobId);
      }
      return this.getCustomerJob(actorId, jobId);
    }
    return { message: 'Cancellation request sent for administrator review.' };
  }

  async requestPause(
    userId: string,
    jobId: string,
    side: 'customer' | 'technician',
  ) {
    const profile =
      side === 'technician' ? await this.getTechnicianProfile(userId) : null;
    await this.availabilityTransaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "jobs" WHERE "id" = ${jobId} FOR UPDATE`;
      const job = await tx.job.findFirst({
        where:
          side === 'customer'
            ? { id: jobId, customerId: userId }
            : { id: jobId, technicianId: profile!.id },
      });
      if (!job) throw new NotFoundException('Job not found.');
      if (job.status !== JobStatus.ASSIGNED) {
        throw new ConflictException(
          'Only an active assigned job can be paused.',
        );
      }
      const now = new Date();
      const customerPauseRequestedAt =
        side === 'customer' ? now : job.customerPauseRequestedAt;
      const technicianPauseRequestedAt =
        side === 'technician' ? now : job.technicianPauseRequestedAt;
      const bothRequested = Boolean(
        customerPauseRequestedAt && technicianPauseRequestedAt,
      );
      await tx.job.update({
        where: { id: jobId },
        data: {
          customerPauseRequestedAt,
          technicianPauseRequestedAt,
          ...(bothRequested && { status: JobStatus.PAUSED }),
        },
      });
      if (bothRequested && job.technicianId) {
        await this.refreshTechnicianAvailability(tx, job.technicianId);
      }
      await this.audit.log(
        {
          entityType: 'Job',
          entityId: jobId,
          action: bothRequested ? 'JOB_PAUSED' : 'JOB_PAUSE_REQUESTED',
          actorId: userId,
          fromStatus: job.status,
          toStatus: bothRequested ? JobStatus.PAUSED : job.status,
          metadata: { requestedBy: side },
        },
        tx,
      );
    });
    return side === 'customer'
      ? this.getCustomerJob(userId, jobId)
      : this.getTechnicianJob(userId, jobId);
  }

  async requestResume(
    userId: string,
    jobId: string,
    side: 'customer' | 'technician',
  ) {
    const profile =
      side === 'technician' ? await this.getTechnicianProfile(userId) : null;
    await this.availabilityTransaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "jobs" WHERE "id" = ${jobId} FOR UPDATE`;
      const job = await tx.job.findFirst({
        where:
          side === 'customer'
            ? { id: jobId, customerId: userId }
            : { id: jobId, technicianId: profile!.id },
      });
      if (!job) throw new NotFoundException('Job not found.');
      if (job.status !== JobStatus.PAUSED || !job.technicianId) {
        throw new ConflictException(
          'Only a mutually paused job can be resumed.',
        );
      }
      const now = new Date();
      const customerResumeRequestedAt =
        side === 'customer' ? now : job.customerResumeRequestedAt;
      const technicianResumeRequestedAt =
        side === 'technician' ? now : job.technicianResumeRequestedAt;
      const bothRequested = Boolean(
        customerResumeRequestedAt && technicianResumeRequestedAt,
      );
      if (bothRequested) {
        const technician = await tx.technicianProfile.findUniqueOrThrow({
          where: { id: job.technicianId },
          select: { businessType: true },
        });
        const otherActiveJobs = await tx.job.count({
          where: {
            technicianId: job.technicianId,
            status: { in: [JobStatus.ASSIGNED, JobStatus.PAUSED] },
            id: { not: jobId },
          },
        });
        if (
          technician.businessType === TechnicianBusinessType.INDIVIDUAL &&
          otherActiveJobs >= 3
        ) {
          throw new ConflictException(
            'The technician can have at most three active jobs.',
          );
        }
      }
      await tx.job.update({
        where: { id: jobId },
        data: {
          customerResumeRequestedAt,
          technicianResumeRequestedAt,
          ...(bothRequested && {
            status: JobStatus.ASSIGNED,
            ...(job.workStatus === JobWorkStatus.ON_HOLD && {
              workStatus: JobWorkStatus.IN_PROGRESS,
              workStatusReason: null,
            }),
            customerPauseRequestedAt: null,
            technicianPauseRequestedAt: null,
            customerResumeRequestedAt: null,
            technicianResumeRequestedAt: null,
          }),
        },
      });
      if (bothRequested) {
        await this.refreshTechnicianAvailability(tx, job.technicianId);
      }
      await this.audit.log(
        {
          entityType: 'Job',
          entityId: jobId,
          action: bothRequested ? 'JOB_RESUMED' : 'JOB_RESUME_REQUESTED',
          actorId: userId,
          fromStatus: job.status,
          toStatus: bothRequested ? JobStatus.ASSIGNED : job.status,
          metadata: { requestedBy: side },
        },
        tx,
      );
    });
    return side === 'customer'
      ? this.getCustomerJob(userId, jobId)
      : this.getTechnicianJob(userId, jobId);
  }

  async hideJobForUser(
    userId: string,
    jobId: string,
    side: 'customer' | 'technician',
  ) {
    const profile =
      side === 'technician' ? await this.getTechnicianProfile(userId) : null;
    const job = await this.prisma.job.findFirst({
      where:
        side === 'customer'
          ? { id: jobId, customerId: userId }
          : {
              id: jobId,
              OR: [
                { technicianId: profile!.id },
                { assignmentHistory: { some: { technicianId: profile!.id } } },
              ],
            },
      include: { assignmentHistory: { select: { technicianId: true } } },
    });
    if (!job) throw new NotFoundException('Job not found.');
    if (
      job.status !== JobStatus.COMPLETED &&
      job.status !== JobStatus.CANCELLED
    ) {
      throw new ConflictException(
        'Only completed or cancelled jobs can be hidden from your history.',
      );
    }
    await this.prisma.job.update({
      where: { id: jobId },
      data:
        side === 'customer'
          ? { customerHiddenAt: new Date() }
          : { technicianHiddenAt: new Date() },
    });
    await this.audit.log({
      entityType: 'Job',
      entityId: jobId,
      action: 'JOB_HIDDEN',
      actorId: userId,
      metadata: { hiddenBy: side },
    });
    return { message: 'Job hidden from your history.' };
  }

  async deleteUnacceptedCustomerRequest(customerId: string, jobId: string) {
    let objectKeys: string[] = [];
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT "id" FROM "jobs"
        WHERE "id" = ${jobId} AND "customerId" = ${customerId}
        FOR UPDATE`;
      const job = await tx.job.findFirst({
        where: { id: jobId, customerId },
        select: {
          id: true,
          status: true,
          technicianId: true,
          media: { select: { objectKey: true } },
        },
      });
      if (!job) throw new NotFoundException('Job not found.');
      if (job.status !== JobStatus.OPEN || job.technicianId) {
        throw new ConflictException(
          'This request can no longer be deleted because a technician may have accepted it.',
        );
      }

      const acceptedOffer = await tx.jobOffer.findFirst({
        where: { jobId, status: JobOfferStatus.ACCEPTED },
        select: { id: true },
      });
      if (acceptedOffer) {
        throw new ConflictException(
          'This request has already been accepted and cannot be deleted.',
        );
      }

      const deleted = await tx.job.deleteMany({
        where: {
          id: jobId,
          customerId,
          status: JobStatus.OPEN,
          technicianId: null,
        },
      });
      if (!deleted.count) {
        throw new ConflictException(
          'This request has already been accepted and cannot be deleted.',
        );
      }
      objectKeys = job.media.map((item) => item.objectKey);
      await this.audit.log(
        {
          entityType: 'Job',
          entityId: jobId,
          action: 'CUSTOMER_JOB_REQUEST_DELETED',
          actorId: customerId,
          fromStatus: job.status,
        },
        tx,
      );
    });
    await this.deleteStoredFiles(objectKeys);
    return { message: 'Job request deleted.' };
  }

  async listCancellationRequests() {
    return this.prisma.jobCancellationRequest.findMany({
      include: {
        job: {
          select: {
            id: true,
            reference: true,
            status: true,
            description: true,
            customer: {
              select: { id: true, fullName: true, phoneNumber: true },
            },
            technician: {
              select: {
                id: true,
                user: { select: { id: true, fullName: true } },
              },
            },
          },
        },
      },
      orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
    });
  }

  async reviewCancellation(
    requestId: string,
    dto: ReviewCancellationDto,
    adminId: string,
  ) {
    return this.availabilityTransaction(async (tx) => {
      await tx.$queryRaw`
        SELECT "id" FROM "job_cancellation_requests"
        WHERE "id" = ${requestId}
        FOR UPDATE`;
      const request = await tx.jobCancellationRequest.findUnique({
        where: { id: requestId },
      });
      if (!request)
        throw new NotFoundException('Cancellation request not found.');
      await tx.$queryRaw`
        SELECT "id" FROM "jobs" WHERE "id" = ${request.jobId} FOR UPDATE`;
      const currentJob = await tx.job.findUniqueOrThrow({
        where: { id: request.jobId },
      });
      if (
        request.status !== CancellationRequestStatus.PENDING ||
        request.requester !== CancellationRequester.TECHNICIAN
      ) {
        throw new ConflictException(
          'Only pending technician cancellation requests can be reviewed.',
        );
      }
      if (dto.decision === 'APPROVE') {
        if (
          !currentJob.technicianId ||
          (currentJob.status !== JobStatus.ASSIGNED &&
            currentJob.status !== JobStatus.PAUSED)
        ) {
          throw new ConflictException(
            'The job assignment changed before this request was reviewed.',
          );
        }
        await this.releaseAssignment(tx, currentJob, request.reason, true);
      }
      const status =
        dto.decision === 'APPROVE'
          ? CancellationRequestStatus.APPROVED
          : CancellationRequestStatus.REJECTED;
      const updated = await tx.jobCancellationRequest.update({
        where: { id: requestId },
        data: {
          status,
          reviewedById: adminId,
          reviewedAt: new Date(),
          reviewNote: dto.reviewNote || null,
        },
      });
      await this.audit.log(
        {
          entityType: 'JobCancellationRequest',
          entityId: requestId,
          action: `CANCELLATION_${dto.decision}`,
          actorId: adminId,
          fromStatus: request.status,
          toStatus: status,
          metadata: { jobId: request.jobId, reviewNote: dto.reviewNote },
        },
        tx,
      );
      return updated;
    });
  }

  /**
   * Admin cancel: allowed while the job is open or assigned. The reason is kept
   * on the job for the record, pending offers are withdrawn, the assignment is
   * closed, and any open conversation is declined so the request cannot still be
   * accepted after cancellation.
   */
  async adminCancel(
    jobId: string,
    reason: string | undefined,
    adminId: string,
  ) {
    const job = await this.findJob(jobId);
    if (job.status !== JobStatus.OPEN && job.status !== JobStatus.ASSIGNED) {
      throw new ConflictException('This job can no longer be cancelled.');
    }
    const trimmedReason = reason?.trim() || null;
    const now = new Date();
    await this.availabilityTransaction(async (tx) => {
      const cancelled = await tx.job.updateMany({
        where: {
          id: jobId,
          status: { in: [JobStatus.OPEN, JobStatus.ASSIGNED] },
        },
        data: {
          status: JobStatus.CANCELLED,
          dispatchStatus: JobDispatchStatus.STOPPED,
          cancellationReason: trimmedReason,
        },
      });
      if (!cancelled.count) {
        throw new ConflictException('This job can no longer be cancelled.');
      }
      await tx.jobOffer.updateMany({
        where: {
          jobId,
          status: { in: [JobOfferStatus.WAITING, JobOfferStatus.OFFERED] },
        },
        data: { status: JobOfferStatus.CANCELLED, respondedAt: now },
      });
      await tx.jobOffer.updateMany({
        where: { jobId, status: JobOfferStatus.ACCEPTED },
        data: {
          status: JobOfferStatus.DROPPED,
          respondedAt: now,
          dropReason: 'CANCELLED_BY_ADMIN',
        },
      });
      await tx.jobAssignmentHistory.updateMany({
        where: { jobId, endedAt: null },
        data: {
          endedAt: now,
          endReason: 'CANCELLED',
          reason: trimmedReason,
        },
      });
      await tx.chatRoom.updateMany({
        where: {
          jobId,
          status: { in: [ChatRoomStatus.ACTIVE, ChatRoomStatus.DISABLED] },
        },
        data: {
          status: ChatRoomStatus.DISABLED,
          disabledAt: now,
          disabledById: adminId,
          disabledReason:
            trimmedReason ?? 'The job was cancelled by an administrator.',
        },
      });
      await tx.conversation.updateMany({
        where: {
          jobId,
          status: {
            in: [ConversationStatus.PENDING, ConversationStatus.NEGOTIATING],
          },
        },
        data: {
          status: ConversationStatus.DECLINED,
          declinedById: adminId,
          declineReason: 'Job cancelled by Fundi admin.',
          closedAt: now,
        },
      });
      if (job.technicianId) {
        await this.refreshTechnicianAvailability(tx, job.technicianId);
      }
      await this.audit.log(
        {
          entityType: 'Job',
          entityId: jobId,
          action: 'JOB_CANCELLED',
          actorId: adminId,
          fromStatus: job.status,
          toStatus: JobStatus.CANCELLED,
          metadata: { reason: trimmedReason, by: 'ADMIN' },
        },
        tx,
      );
    });
    if (this.notifications) {
      const recipients = [job.customerId, job.technician?.userId].filter(
        (id): id is string => Boolean(id),
      );
      for (const recipient of new Set(recipients)) {
        await this.notifications
          .create({
            userId: recipient,
            type: NotificationType.JOB_CANCELLED,
            title: 'Job cancelled',
            body: trimmedReason
              ? `The job was cancelled by Fundi admin: ${trimmedReason}`
              : 'The job was cancelled by Fundi admin.',
            data: { jobId, dedupeKey: `job-cancelled:${jobId}` },
          })
          .catch(() => undefined);
      }
    }
    return this.getForAdmin(jobId);
  }

  /**
   * Admin reassignment: hand an open or assigned job to another technician. The
   * previous assignment is closed, pending offers are withdrawn, and the new
   * technician starts with fresh progress. The job's conversation, if open, stays
   * in place: access follows the currently assigned technician.
   */
  async adminReassign(jobId: string, technicianId: string, adminId: string) {
    const job = await this.findJob(jobId);
    if (job.status !== JobStatus.OPEN && job.status !== JobStatus.ASSIGNED) {
      throw new ConflictException(
        'Only open or assigned jobs can be reassigned.',
      );
    }
    const technician = await this.prisma.technicianProfile.findUnique({
      where: { id: technicianId },
      select: {
        id: true,
        businessType: true,
        verificationStatus: true,
        company: { select: { id: true } },
        user: {
          select: { id: true, fullName: true, role: true, status: true },
        },
      },
    });
    if (!technician || technician.user.role !== UserRole.TECHNICIAN) {
      throw new NotFoundException('Technician not found.');
    }
    if (technician.verificationStatus !== VerificationStatus.APPROVED) {
      throw new ConflictException(
        'Only technicians with an approved verification can be assigned.',
      );
    }
    if (technician.user.status !== UserStatus.ACTIVE) {
      throw new ConflictException('The technician account is not active.');
    }
    if (job.technicianId === technician.id) {
      return this.getForAdmin(jobId);
    }

    const previousTechnicianId = job.technicianId;
    const now = new Date();
    await this.availabilityTransaction(async (tx) => {
      await tx.$queryRaw`
        SELECT "id" FROM "technician_profiles"
        WHERE "id" = ${technician.id}
        FOR UPDATE`;
      if (technician.businessType === TechnicianBusinessType.INDIVIDUAL) {
        const activeJobs = await tx.job.count({
          where: {
            technicianId: technician.id,
            status: { in: [JobStatus.ASSIGNED, JobStatus.PAUSED] },
          },
        });
        if (activeJobs >= 3) {
          throw new ConflictException(
            'A technician can have at most three active jobs.',
          );
        }
      }
      const updated = await tx.job.updateMany({
        where: {
          id: jobId,
          status: { in: [JobStatus.OPEN, JobStatus.ASSIGNED] },
        },
        data: {
          technicianId: technician.id,
          companyId: technician.company?.id ?? null,
          status: JobStatus.ASSIGNED,
          dispatchStatus: JobDispatchStatus.STOPPED,
          assignedAt: now,
          workStatus: JobWorkStatus.PENDING,
          workStatusReason: null,
          cooperationStatus: JobCooperationStatus.PENDING,
          customerConfirmedAt: null,
          technicianConfirmedAt: null,
          completionConfirmationDueAt: null,
          completionConfirmedAt: null,
          completionAutoCompletedAt: null,
          completedAt: null,
        },
      });
      if (!updated.count) {
        throw new ConflictException('This job can no longer be reassigned.');
      }
      await tx.jobOffer.updateMany({
        where: {
          jobId,
          status: { in: [JobOfferStatus.WAITING, JobOfferStatus.OFFERED] },
        },
        data: { status: JobOfferStatus.CANCELLED, respondedAt: now },
      });
      await tx.jobOffer.updateMany({
        where: { jobId, status: JobOfferStatus.ACCEPTED },
        data: {
          status: JobOfferStatus.DROPPED,
          respondedAt: now,
          dropReason: 'REASSIGNED_BY_ADMIN',
        },
      });
      await tx.jobOffer.upsert({
        where: {
          jobId_technicianId_round: {
            jobId,
            technicianId: technician.id,
            round: job.dispatchRound,
          },
        },
        create: {
          jobId,
          technicianId: technician.id,
          round: job.dispatchRound,
          matchScore: 0,
          distanceMeters: 0,
          status: JobOfferStatus.ACCEPTED,
          offeredAt: now,
          respondedAt: now,
        },
        update: {
          status: JobOfferStatus.ACCEPTED,
          offeredAt: now,
          expiresAt: null,
          respondedAt: now,
          rejectionReason: null,
          dropReason: null,
        },
      });
      await tx.jobAssignmentHistory.updateMany({
        where: { jobId, endedAt: null },
        data: { endedAt: now, endReason: 'REASSIGNED' },
      });
      const assignment = await tx.jobAssignmentHistory.create({
        data: {
          jobId,
          technicianId: technician.id,
          technicianName: technician.user.fullName,
        },
      });
      await tx.chatRoom.updateMany({
        where: { jobId, status: ChatRoomStatus.ACTIVE },
        data: {
          status: ChatRoomStatus.DISABLED,
          disabledAt: now,
          disabledById: adminId,
          disabledReason: 'The job was reassigned.',
        },
      });
      await this.createChatRoom(
        tx,
        jobId,
        assignment.id,
        job.customerId,
        technician.user.id,
      );
      if (previousTechnicianId) {
        await this.refreshTechnicianAvailability(tx, previousTechnicianId);
      }
      await this.refreshTechnicianAvailability(tx, technician.id);
      await this.audit.log(
        {
          entityType: 'Job',
          entityId: jobId,
          action: 'JOB_REASSIGNED',
          actorId: adminId,
          metadata: {
            previousTechnicianId,
            technicianId: technician.id,
          },
        },
        tx,
      );
    });
    if (this.notifications) {
      await this.notifications
        .create({
          userId: technician.user.id,
          type: NotificationType.JOB_ASSIGNED,
          title: 'New job assigned',
          body: 'Fundi admin assigned a job to you.',
          data: {
            jobId,
            dedupeKey: `job-reassigned:${jobId}:${technician.id}`,
          },
        })
        .catch(() => undefined);
    }
    return this.getForAdmin(jobId);
  }

  /**
   * Admin delete for mistaken or duplicate requests. Jobs that are assigned or
   * completed must be cancelled instead so the record stays traceable.
   */
  async adminDelete(jobId: string, adminId: string) {
    const job = await this.findJob(jobId);
    if (job.status !== JobStatus.OPEN && job.status !== JobStatus.CANCELLED) {
      throw new ConflictException(
        'Only open or cancelled jobs can be deleted.',
      );
    }
    const objectKeys = job.media.map((item) => item.objectKey);
    await this.prisma.$transaction(async (tx) => {
      await this.audit.log(
        {
          entityType: 'Job',
          entityId: jobId,
          action: 'JOB_DELETED',
          actorId: adminId,
          fromStatus: job.status,
          metadata: {
            description: job.description,
            offeredAmount: job.offeredAmount,
          },
        },
        tx,
      );
      const deleted = await tx.job.deleteMany({
        where: {
          id: jobId,
          status: { in: [JobStatus.OPEN, JobStatus.CANCELLED] },
        },
      });
      if (!deleted.count) {
        throw new ConflictException('This job can no longer be deleted.');
      }
    });
    await this.deleteStoredFiles(objectKeys);
    return { message: 'Job deleted.' };
  }

  async listTechnicianOffers(technicianUserId: string) {
    const profile = await this.getTechnicianProfile(technicianUserId);
    const offers = await this.prisma.jobOffer.findMany({
      where: {
        technicianId: profile.id,
        OR: [
          {
            status: {
              in: [
                JobOfferStatus.REJECTED,
                JobOfferStatus.EXPIRED,
                JobOfferStatus.ACCEPTED,
                JobOfferStatus.DROPPED,
                JobOfferStatus.CANCELLED,
              ],
            },
          },
          {
            status: JobOfferStatus.OFFERED,
            expiresAt: { gt: new Date() },
          },
        ],
      },
      include: {
        job: {
          include: {
            serviceCategory: { select: { id: true, name: true, slug: true } },
            media: { orderBy: { createdAt: 'asc' } },
            customer: { select: { id: true, fullName: true } },
          },
        },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    });
    return Promise.all(
      offers.map(async (offer) => ({
        id: offer.id,
        // Who is asking, so the technician's inbox can show the client by name.
        customer: offer.job.customer,
        status: offer.status,
        round: offer.round,
        matchScore: offer.matchScore,
        distanceMeters:
          offer.distanceMeters === null
            ? null
            : Math.round(offer.distanceMeters),
        offeredAt: offer.offeredAt,
        expiresAt: offer.expiresAt,
        respondedAt: offer.respondedAt,
        rejectionReason: offer.rejectionReason,
        dropReason: offer.dropReason,
        job: {
          id: offer.job.id,
          reference: offer.job.reference,
          service: this.serviceName(offer.job),
          description: offer.job.description,
          locationAddress: offer.job.locationAddress,
          latitude: offer.job.latitude,
          longitude: offer.job.longitude,
          offeredAmount: offer.job.offeredAmount,
          currency: offer.job.currency,
          priority: offer.job.priority,
          status: offer.job.status,
          createdAt: offer.job.createdAt,
          media:
            offer.status === JobOfferStatus.OFFERED
              ? await this.mediaResponse(offer.job.id, offer.job.media)
              : [],
        },
      })),
    );
  }

  async listTechnicianJobs(technicianUserId: string) {
    const profile = await this.getTechnicianProfile(technicianUserId);
    const where: Prisma.JobWhereInput = {
      technicianHiddenAt: null,
      OR: [
        { technicianId: profile.id },
        { assignmentHistory: { some: { technicianId: profile.id } } },
      ],
    };
    const jobs = await this.prisma.job.findMany({
      where,
      include: JOB_INCLUDE,
      orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
    });
    return Promise.all(jobs.map((job) => this.toResponse(job, 'technician')));
  }

  async acceptOffer(technicianUserId: string, offerId: string) {
    const profile = await this.getTechnicianProfile(technicianUserId);
    try {
      await this.availabilityTransaction(
        async (tx) => {
          await tx.$queryRaw`
            SELECT "id" FROM "technician_profiles"
            WHERE "id" = ${profile.id}
            FOR UPDATE`;
          const technician = await tx.technicianProfile.findUniqueOrThrow({
            where: { id: profile.id },
            select: {
              businessType: true,
              availabilityStatus: true,
            },
          });
          const activeJobs = await tx.job.count({
            where: {
              technicianId: profile.id,
              status: { in: [JobStatus.ASSIGNED, JobStatus.PAUSED] },
            },
          });
          if (
            technician.businessType === TechnicianBusinessType.INDIVIDUAL &&
            activeJobs >= 3
          ) {
            throw new ConflictException(
              'A technician can have at most three active jobs.',
            );
          }
          const offer = await tx.jobOffer.findFirst({
            where: {
              id: offerId,
              technicianId: profile.id,
              status: JobOfferStatus.OFFERED,
              expiresAt: { gt: new Date() },
              technician: {
                is: {
                  verificationStatus: VerificationStatus.APPROVED,
                  user: {
                    is: {
                      status: UserStatus.ACTIVE,
                      role: UserRole.TECHNICIAN,
                    },
                  },
                },
              },
            },
            include: { job: true },
          });
          if (!offer) {
            throw new ConflictException(
              'This job offer is no longer available.',
            );
          }
          const payment = await tx.bookingPayment.findFirst({
            where: {
              jobId: offer.jobId,
              requestType: offer.job.requestType,
              status: {
                in: [BookingPaymentStatus.VALID, BookingPaymentStatus.RESUMED],
              },
              validUntil: { gt: new Date() },
            },
            select: { id: true, validUntil: true },
          });
          if (!payment) {
            throw new ConflictException(
              'The booking payment is no longer valid for this job.',
            );
          }
          const claimed = await tx.job.updateMany({
            where: {
              id: offer.jobId,
              status: JobStatus.OPEN,
              technicianId: null,
              dispatchRound: offer.round,
            },
            data: {
              technicianId: profile.id,
              status: JobStatus.ASSIGNED,
              cooperationStatus: JobCooperationStatus.PENDING,
              dispatchStatus: JobDispatchStatus.STOPPED,
              workStatus: JobWorkStatus.PENDING,
              workStatusReason: null,
              completionConfirmationDueAt: null,
              completionConfirmedAt: null,
              completionAutoCompletedAt: null,
              customerConfirmedAt: null,
              technicianConfirmedAt: null,
              assignedAt: new Date(),
              customerPauseRequestedAt: null,
              technicianPauseRequestedAt: null,
              customerResumeRequestedAt: null,
              technicianResumeRequestedAt: null,
            },
          });
          if (!claimed.count) {
            throw new ConflictException(
              'Another technician has already taken this job.',
            );
          }
          await tx.jobOffer.update({
            where: { id: offer.id },
            data: { status: JobOfferStatus.ACCEPTED, respondedAt: new Date() },
          });
          await tx.jobOffer.updateMany({
            where: {
              jobId: offer.jobId,
              round: offer.round,
              id: { not: offer.id },
              status: JobOfferStatus.WAITING,
            },
            data: { status: JobOfferStatus.CANCELLED, respondedAt: new Date() },
          });
          await tx.bookingPayment.update({
            where: { id: payment.id },
            data: {
              status: BookingPaymentStatus.PAUSED,
              remainingValiditySeconds: Math.max(
                0,
                Math.floor((payment.validUntil.getTime() - Date.now()) / 1000),
              ),
            },
          });
          if (
            technician.businessType === TechnicianBusinessType.INDIVIDUAL &&
            activeJobs + 1 >= 3 &&
            technician.availabilityStatus === TechnicianAvailability.ONLINE
          ) {
            await tx.technicianProfile.update({
              where: { id: profile.id },
              data: {
                availabilityStatus: TechnicianAvailability.OFFLINE,
                capacityAutoOffline: true,
              },
            });
            this.availabilityChanges.get(tx)?.add(profile.id);
          }
          const user = await tx.user.findUniqueOrThrow({
            where: { id: technicianUserId },
            select: { fullName: true },
          });
          const assignment = await tx.jobAssignmentHistory.create({
            data: {
              jobId: offer.jobId,
              technicianId: profile.id,
              technicianName: user.fullName,
            },
          });
          await this.createChatRoom(
            tx,
            offer.jobId,
            assignment.id,
            offer.job.customerId,
            technicianUserId,
          );
          await this.audit.log(
            {
              entityType: 'Job',
              entityId: offer.jobId,
              action: 'JOB_ACCEPTED',
              actorId: technicianUserId,
              fromStatus: JobStatus.OPEN,
              toStatus: JobStatus.ASSIGNED,
              metadata: { offerId: offer.id, matchScore: offer.matchScore },
            },
            tx,
          );
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      );
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2034'
      ) {
        throw new ConflictException(
          'Another technician has already taken this job.',
        );
      }
      throw error;
    }
    const job = await this.findJobByTechnician(technicianUserId, offerId);
    if (this.notifications) {
      await this.notifications
        .create({
          userId: job.customerId,
          type: NotificationType.JOB_ASSIGNED,
          title: 'Technician accepted your request',
          body: 'Your technician accepted. Agree on a price in the chat to confirm the job.',
          data: { jobId: job.id, dedupeKey: `job-assigned:${job.id}` },
        })
        .catch(() => undefined);
    }
    return this.toResponse(job, 'technician');
  }

  async rejectOffer(
    technicianUserId: string,
    offerId: string,
    dto: RejectJobOfferDto,
  ) {
    const profile = await this.getTechnicianProfile(technicianUserId);
    const offer = await this.prisma.jobOffer.findFirst({
      where: {
        id: offerId,
        technicianId: profile.id,
        status: JobOfferStatus.OFFERED,
        expiresAt: { gt: new Date() },
      },
      select: { id: true, jobId: true, round: true },
    });
    if (!offer)
      throw new ConflictException('This job offer is no longer available.');
    await this.prisma.$transaction(async (tx) => {
      const result = await tx.jobOffer.updateMany({
        where: { id: offerId, status: JobOfferStatus.OFFERED },
        data: {
          status: JobOfferStatus.REJECTED,
          respondedAt: new Date(),
          rejectionReason: dto.reason?.trim() || null,
        },
      });
      if (!result.count)
        throw new ConflictException('This job offer is no longer available.');
      await tx.job.updateMany({
        where: {
          id: offer.jobId,
          status: JobStatus.OPEN,
          technicianId: null,
          dispatchRound: offer.round,
        },
        data: { dispatchStatus: JobDispatchStatus.PENDING },
      });
      await this.audit.log(
        {
          entityType: 'Job',
          entityId: offer.jobId,
          action: 'JOB_OFFER_REJECTED',
          actorId: technicianUserId,
          metadata: { offerId, reason: dto.reason?.trim() || null },
        },
        tx,
      );
      await tx.technicianProfile.update({
        where: { id: profile.id },
        data: { rejectionCount: { increment: 1 } },
      });
    });
    await this.dispatchNextSosTechnician(offer.jobId);
    return { message: 'Job offer rejected.' };
  }

  async dropJob(technicianUserId: string, jobId: string, dto: DropJobDto) {
    const profile = await this.getTechnicianProfile(technicianUserId);
    const job = await this.prisma.job.findFirst({
      where: { id: jobId, technicianId: profile.id },
    });
    if (!job) throw new NotFoundException('Job not found.');
    if (
      job.requestType === JobRequestType.SOS &&
      job.cooperationStatus !== JobCooperationStatus.CONFIRMED &&
      (job.status === JobStatus.ASSIGNED || job.status === JobStatus.PAUSED)
    ) {
      await this.availabilityTransaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "jobs" WHERE "id" = ${jobId} FOR UPDATE`;
        const current = await tx.job.findFirst({
          where: { id: jobId, technicianId: profile.id },
        });
        if (
          !current ||
          current.requestType !== JobRequestType.SOS ||
          current.cooperationStatus === JobCooperationStatus.CONFIRMED ||
          (current.status !== JobStatus.ASSIGNED &&
            current.status !== JobStatus.PAUSED)
        ) {
          throw new ConflictException(
            'This SOS assignment can no longer be released to the matching queue.',
          );
        }
        await this.releaseAssignment(tx, current, dto.reason, true);
        await tx.jobCancellationRequest.create({
          data: {
            jobId,
            actorId: technicianUserId,
            requester: CancellationRequester.TECHNICIAN,
            reason: dto.reason,
            status: CancellationRequestStatus.APPROVED,
            reviewedAt: new Date(),
            reviewNote:
              'SOS assignment released before mutual cooperation confirmation; matching queue resumed.',
          },
        });
        await this.audit.log(
          {
            entityType: 'Job',
            entityId: jobId,
            action: 'SOS_TECHNICIAN_RELEASED',
            actorId: technicianUserId,
            fromStatus: current.status,
            toStatus: JobStatus.OPEN,
            metadata: { reason: dto.reason },
          },
          tx,
        );
      });
      await this.dispatchNextSosTechnician(jobId);
      return this.getCustomerJob(job.customerId, jobId);
    }
    return this.cancelJob(technicianUserId, jobId, 'technician', {
      reason: dto.reason,
    });
  }

  async updateWorkStatus(
    userId: string,
    jobId: string,
    side: 'customer' | 'technician',
    dto: JobWorkStatusDto,
  ) {
    const reason = dto.reason?.trim() || null;
    if (side === 'customer' && dto.status !== JobWorkStatus.COMPLETED) {
      throw new BadRequestException(
        'The technician updates the work status; confirm the job once it is marked finished.',
      );
    }
    if (dto.status === JobWorkStatus.ON_HOLD && !reason) {
      throw new BadRequestException(
        'A reason is required when placing a job on hold.',
      );
    }

    await this.availabilityTransaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "jobs" WHERE "id" = ${jobId} FOR UPDATE`;
      const job = await tx.job.findFirst({
        where:
          side === 'customer'
            ? {
                id: jobId,
                customerId: userId,
                status: { in: [JobStatus.ASSIGNED, JobStatus.PAUSED] },
              }
            : {
                id: jobId,
                technician: { is: { userId } },
                status: { in: [JobStatus.ASSIGNED, JobStatus.PAUSED] },
              },
      });
      if (!job) throw new NotFoundException('Assigned job not found.');
      if (job.cooperationStatus !== JobCooperationStatus.CONFIRMED) {
        throw new ConflictException(
          'Work status can only be changed after both parties confirm cooperation.',
        );
      }

      const customerConfirmingCompletion = side === 'customer';
      if (customerConfirmingCompletion) {
        if (
          job.workStatus !== JobWorkStatus.COMPLETED ||
          !job.completionConfirmationDueAt ||
          job.completionConfirmedAt
        ) {
          throw new ConflictException(
            'The technician must mark the job completed before you can confirm it.',
          );
        }
      } else {
        this.assertWorkStatusTransition(job.workStatus, dto.status);
      }

      const now = new Date();
      const newCompletionDueAt =
        side === 'technician' && dto.status === JobWorkStatus.COMPLETED
          ? new Date(now.getTime() + JOB_COMPLETION_CONFIRMATION_SECONDS * 1000)
          : null;
      const dueAt = newCompletionDueAt ?? job.completionConfirmationDueAt;
      const completed = customerConfirmingCompletion;
      const nextJobStatus = completed
        ? JobStatus.COMPLETED
        : dto.status === JobWorkStatus.ON_HOLD
          ? JobStatus.PAUSED
          : dto.status === JobWorkStatus.IN_PROGRESS &&
              job.status === JobStatus.PAUSED
            ? JobStatus.ASSIGNED
            : job.status;

      if (newCompletionDueAt) {
        await this.dispatchQueue.add(
          'auto-complete-job',
          { jobId, dueAt: dueAt!.toISOString() },
          {
            jobId: `job-auto-complete-${jobId}-${dueAt!.getTime()}`,
            delay: JOB_COMPLETION_CONFIRMATION_SECONDS * 1000,
            attempts: 3,
            removeOnComplete: true,
          },
        );
      }

      await tx.job.update({
        where: { id: jobId },
        data: {
          workStatus: dto.status,
          workStatusReason:
            dto.status === JobWorkStatus.ON_HOLD ? reason : null,
          status: nextJobStatus,
          ...(dto.status === JobWorkStatus.IN_PROGRESS &&
            job.status === JobStatus.PAUSED && {
              customerPauseRequestedAt: null,
              technicianPauseRequestedAt: null,
              customerResumeRequestedAt: null,
              technicianResumeRequestedAt: null,
            }),
          ...(completed && { completionConfirmedAt: now }),
          ...(newCompletionDueAt && { completionConfirmationDueAt: dueAt }),
          ...(completed && {
            completedAt: now,
            completionConfirmationDueAt: null,
            completionAutoCompletedAt: null,
            dispatchStatus: JobDispatchStatus.STOPPED,
          }),
        },
      });

      if (completed) {
        await this.finalizeJobCompletion(tx, jobId, now);
        if (job.technicianId) {
          await this.refreshTechnicianAvailability(tx, job.technicianId);
        }
      }
      await this.audit.log(
        {
          entityType: 'Job',
          entityId: jobId,
          action: completed
            ? 'JOB_COMPLETION_CONFIRMED'
            : `${side.toUpperCase()}_WORK_STATUS_UPDATED`,
          actorId: userId,
          fromStatus: job.workStatus,
          toStatus: dto.status,
          metadata: {
            reason: dto.status === JobWorkStatus.ON_HOLD ? reason : null,
            completionConfirmationDueAt: dueAt?.toISOString() ?? null,
          },
        },
        tx,
      );
    });

    const updated = await this.findJob(jobId);
    const recipients = [updated.customerId, updated.technician?.userId].filter(
      (id): id is string => Boolean(id),
    );
    for (const recipient of recipients) {
      this.events.notifyUser(recipient, 'job:updated', {
        jobId,
        status: updated.status,
        workStatus: updated.workStatus,
        completionConfirmationDueAt: updated.completionConfirmationDueAt,
      });
    }
    if (updated.status === JobStatus.COMPLETED) {
      for (const recipient of recipients) {
        await this.notifications
          .create({
            userId: recipient,
            type: NotificationType.JOB_COMPLETED,
            title: 'Job completed',
            body: 'The client confirmed the job is done.',
            data: { jobId, dedupeKey: `job-completed:${jobId}` },
          })
          .catch(() => undefined);
      }
    } else if (newlyFinished(dto.status, side)) {
      await this.notifications
        .create({
          userId: updated.customerId,
          type: NotificationType.SYSTEM,
          title: 'Job marked finished',
          body: `Confirm the work is done. The job completes on its own in ${JOB_COMPLETION_CONFIRMATION_SECONDS / 60} minutes.`,
          data: {
            kind: 'JOB_COMPLETION_CONFIRMATION',
            jobId,
            dedupeKey: `job-finished:${jobId}:${updated.completionConfirmationDueAt?.getTime() ?? ''}`,
          },
        })
        .catch(() => undefined);
    }
    return this.toResponse(updated, side);
  }

  async submitRepairQuote(
    technicianUserId: string,
    jobId: string,
    dto: SubmitRepairQuoteDto,
  ) {
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "jobs" WHERE "id" = ${jobId} FOR UPDATE`;
      const job = await tx.job.findFirst({
        where: {
          id: jobId,
          technician: { is: { userId: technicianUserId } },
          status: { in: [JobStatus.ASSIGNED, JobStatus.PAUSED] },
        },
      });
      if (!job) throw new NotFoundException('Assigned job not found.');
      if (job.cooperationStatus !== JobCooperationStatus.CONFIRMED) {
        throw new ConflictException(
          'A repair quote can only be submitted after both parties confirm cooperation.',
        );
      }
      if (
        job.workStatus !== JobWorkStatus.ARRIVED &&
        job.workStatus !== JobWorkStatus.IN_PROGRESS
      ) {
        throw new ConflictException(
          'A repair quote can only be submitted after the technician arrives.',
        );
      }
      if (job.repairQuoteStatus === JobApprovalStatus.PENDING) {
        throw new ConflictException(
          'The customer must respond to the current repair quote first.',
        );
      }

      const repairQuote = {
        parts: (dto.parts ?? []).map(({ label, quantity, unitPrice }) => ({
          label,
          quantity,
          unitPrice,
        })),
        labour: dto.labour,
      } satisfies Prisma.InputJsonObject;
      await tx.job.update({
        where: { id: jobId },
        data: {
          diagnosis: dto.diagnosis,
          repairQuote,
          repairQuoteStatus: JobApprovalStatus.PENDING,
          repairQuoteSubmittedAt: now,
          repairQuoteRespondedAt: null,
        },
      });
      await this.audit.log(
        {
          entityType: 'Job',
          entityId: jobId,
          action: 'REPAIR_QUOTE_SUBMITTED',
          actorId: technicianUserId,
          metadata: { diagnosis: dto.diagnosis, ...repairQuote },
        },
        tx,
      );
    });

    const updated = await this.findJob(jobId);
    await this.publishToJobChat(jobId);
    this.events.notifyUser(updated.customerId, 'job:updated', {
      jobId,
      repairQuoteStatus: updated.repairQuoteStatus,
    });
    return this.toResponse(updated, 'technician');
  }

  async respondToRepairQuote(
    customerId: string,
    jobId: string,
    dto: RespondToWorkProposalDto,
  ) {
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "jobs" WHERE "id" = ${jobId} FOR UPDATE`;
      const job = await tx.job.findFirst({
        where: {
          id: jobId,
          customerId,
          status: { in: [JobStatus.ASSIGNED, JobStatus.PAUSED] },
        },
      });
      if (!job) throw new NotFoundException('Assigned job not found.');
      if (job.repairQuoteStatus !== JobApprovalStatus.PENDING) {
        throw new ConflictException(
          'There is no repair quote awaiting a response.',
        );
      }
      const status = dto.approved
        ? JobApprovalStatus.APPROVED
        : JobApprovalStatus.DECLINED;
      await tx.job.update({
        where: { id: jobId },
        data: {
          repairQuoteStatus: status,
          repairQuoteRespondedAt: now,
          ...(dto.approved && { workStatus: JobWorkStatus.IN_PROGRESS }),
        },
      });
      await this.audit.log(
        {
          entityType: 'Job',
          entityId: jobId,
          action: dto.approved
            ? 'REPAIR_QUOTE_APPROVED'
            : 'REPAIR_QUOTE_DECLINED',
          actorId: customerId,
          fromStatus: JobApprovalStatus.PENDING,
          toStatus: status,
        },
        tx,
      );
    });

    const updated = await this.findJob(jobId);
    await this.publishToJobChat(jobId);
    if (updated.technician?.userId) {
      this.events.notifyUser(updated.technician.userId, 'job:updated', {
        jobId,
        repairQuoteStatus: updated.repairQuoteStatus,
        workStatus: updated.workStatus,
      });
    }
    return this.toResponse(updated, 'customer');
  }

  async submitAdditionalWork(
    technicianUserId: string,
    jobId: string,
    dto: SubmitAdditionalWorkDto,
  ) {
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "jobs" WHERE "id" = ${jobId} FOR UPDATE`;
      const job = await tx.job.findFirst({
        where: {
          id: jobId,
          technician: { is: { userId: technicianUserId } },
          status: { in: [JobStatus.ASSIGNED, JobStatus.PAUSED] },
        },
      });
      if (!job) throw new NotFoundException('Assigned job not found.');
      if (
        job.cooperationStatus !== JobCooperationStatus.CONFIRMED ||
        job.repairQuoteStatus !== JobApprovalStatus.APPROVED ||
        (job.workStatus !== JobWorkStatus.IN_PROGRESS &&
          job.workStatus !== JobWorkStatus.ON_HOLD)
      ) {
        throw new ConflictException(
          'Additional work can only be proposed during an approved repair.',
        );
      }
      if (job.additionalWorkStatus === JobApprovalStatus.PENDING) {
        throw new ConflictException(
          'The customer must respond to the current additional-work proposal first.',
        );
      }

      const additionalWork = {
        reason: dto.reason,
        parts: (dto.parts ?? []).map(({ label, quantity, unitPrice }) => ({
          label,
          quantity,
          unitPrice,
        })),
        labour: dto.labour,
      } satisfies Prisma.InputJsonObject;
      await tx.job.update({
        where: { id: jobId },
        data: {
          additionalWork,
          additionalWorkStatus: JobApprovalStatus.PENDING,
          additionalWorkSubmittedAt: now,
          additionalWorkRespondedAt: null,
        },
      });
      await this.audit.log(
        {
          entityType: 'Job',
          entityId: jobId,
          action: 'ADDITIONAL_WORK_SUBMITTED',
          actorId: technicianUserId,
          metadata: additionalWork,
        },
        tx,
      );
    });

    const updated = await this.findJob(jobId);
    await this.publishToJobChat(jobId);
    this.events.notifyUser(updated.customerId, 'job:updated', {
      jobId,
      additionalWorkStatus: updated.additionalWorkStatus,
    });
    return this.toResponse(updated, 'technician');
  }

  async respondToAdditionalWork(
    customerId: string,
    jobId: string,
    dto: RespondToWorkProposalDto,
  ) {
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "jobs" WHERE "id" = ${jobId} FOR UPDATE`;
      const job = await tx.job.findFirst({
        where: {
          id: jobId,
          customerId,
          status: { in: [JobStatus.ASSIGNED, JobStatus.PAUSED] },
        },
      });
      if (!job) throw new NotFoundException('Assigned job not found.');
      if (job.additionalWorkStatus !== JobApprovalStatus.PENDING) {
        throw new ConflictException(
          'There is no additional-work proposal awaiting a response.',
        );
      }
      const status = dto.approved
        ? JobApprovalStatus.APPROVED
        : JobApprovalStatus.DECLINED;
      await tx.job.update({
        where: { id: jobId },
        data: {
          additionalWorkStatus: status,
          additionalWorkRespondedAt: now,
        },
      });
      await this.audit.log(
        {
          entityType: 'Job',
          entityId: jobId,
          action: dto.approved
            ? 'ADDITIONAL_WORK_APPROVED'
            : 'ADDITIONAL_WORK_DECLINED',
          actorId: customerId,
          fromStatus: JobApprovalStatus.PENDING,
          toStatus: status,
        },
        tx,
      );
    });

    const updated = await this.findJob(jobId);
    await this.publishToJobChat(jobId);
    if (updated.technician?.userId) {
      this.events.notifyUser(updated.technician.userId, 'job:updated', {
        jobId,
        additionalWorkStatus: updated.additionalWorkStatus,
      });
    }
    return this.toResponse(updated, 'customer');
  }

  async recordRepairSettlement(
    userId: string,
    jobId: string,
    dto: RecordRepairSettlementDto,
  ) {
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "jobs" WHERE "id" = ${jobId} FOR UPDATE`;
      const job = await tx.job.findFirst({
        where: {
          id: jobId,
          customerId: userId,
          status: {
            in: [JobStatus.ASSIGNED, JobStatus.PAUSED, JobStatus.COMPLETED],
          },
        },
      });
      if (!job) throw new NotFoundException('Assigned job not found.');
      if (
        job.workStatus !== JobWorkStatus.COMPLETED ||
        job.repairQuoteStatus !== JobApprovalStatus.APPROVED ||
        job.additionalWorkStatus === JobApprovalStatus.PENDING
      ) {
        throw new ConflictException(
          'Repair settlement can only be recorded after the approved work is complete.',
        );
      }
      await tx.job.update({
        where: { id: jobId },
        data: {
          repairSettlementMethod: dto.method,
          repairSettlementAmount: dto.amount,
          repairSettlementRecordedAt: new Date(),
          repairSettlementRecordedById: userId,
        },
      });
      await this.audit.log(
        {
          entityType: 'Job',
          entityId: jobId,
          action: 'REPAIR_SETTLEMENT_RECORDED',
          actorId: userId,
          metadata: { method: dto.method, amount: dto.amount },
        },
        tx,
      );
    });
    await this.publishToJobChat(jobId);
    return this.getCustomerJob(userId, jobId);
  }

  async autoCompleteAfterConfirmation(jobId: string, dueAtValue: string) {
    const dueAt = new Date(dueAtValue);
    if (Number.isNaN(dueAt.getTime())) {
      throw new Error('Invalid completion-confirmation deadline.');
    }
    const completed = await this.availabilityTransaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "jobs" WHERE "id" = ${jobId} FOR UPDATE`;
      const job = await tx.job.findUnique({
        where: { id: jobId },
        select: {
          id: true,
          customerId: true,
          technicianId: true,
          status: true,
          workStatus: true,
          completionConfirmationDueAt: true,
          technician: { select: { userId: true } },
        },
      });
      if (
        !job ||
        (job.status !== JobStatus.ASSIGNED &&
          job.status !== JobStatus.PAUSED) ||
        job.workStatus !== JobWorkStatus.COMPLETED ||
        !job.completionConfirmationDueAt ||
        job.completionConfirmationDueAt.getTime() !== dueAt.getTime() ||
        job.completionConfirmationDueAt.getTime() > Date.now()
      ) {
        return null;
      }
      const openDispute = await tx.dispute.findFirst({
        where: { jobId, resolvedAt: null },
        select: { id: true },
      });
      if (openDispute) return null;

      const now = new Date();
      await tx.job.update({
        where: { id: jobId },
        data: {
          status: JobStatus.COMPLETED,
          completedAt: now,
          completionAutoCompletedAt: now,
          dispatchStatus: JobDispatchStatus.STOPPED,
        },
      });
      await this.finalizeJobCompletion(tx, jobId, now);
      if (job.technicianId) {
        await this.refreshTechnicianAvailability(tx, job.technicianId);
      }
      await this.audit.log(
        {
          entityType: 'Job',
          entityId: jobId,
          action: 'JOB_AUTO_COMPLETED',
          fromStatus: job.status,
          toStatus: JobStatus.COMPLETED,
          metadata: { completionConfirmationDueAt: dueAt.toISOString() },
        },
        tx,
      );
      return job;
    });

    if (!completed) return;
    await this.publishToJobChat(jobId).catch((error: unknown) => {
      this.logger.warn(
        `Could not tell the chat that job ${jobId} was auto-completed: ${this.errorMessage(error)}`,
      );
    });
    for (const recipient of [
      completed.customerId,
      completed.technician?.userId,
    ]) {
      if (recipient) {
        this.events.notifyUser(recipient, 'job:updated', {
          jobId,
          status: JobStatus.COMPLETED,
          workStatus: JobWorkStatus.COMPLETED,
          autoCompleted: true,
        });
        await this.notifications
          .create({
            userId: recipient,
            type: NotificationType.JOB_COMPLETED,
            title: 'Job automatically completed',
            body: 'The 10-minute completion confirmation period ended.',
            data: {
              jobId,
              dedupeKey: `job-auto-completed:${jobId}`,
            },
          })
          .catch((error: unknown) => {
            this.logger.warn(
              `Could not notify ${recipient} that job ${jobId} was auto-completed: ${this.errorMessage(error)}`,
            );
          });
      }
    }
  }

  async getTechnicianJob(technicianUserId: string, jobId: string) {
    const profile = await this.getTechnicianProfile(technicianUserId);
    const job = await this.prisma.job.findFirst({
      where: {
        id: jobId,
        technicianHiddenAt: null,
        OR: [
          { technicianId: profile.id },
          { assignmentHistory: { some: { technicianId: profile.id } } },
        ],
      },
      include: JOB_INCLUDE,
    });
    if (!job) throw new NotFoundException('Job not found.');
    return this.toResponse(job, 'technician');
  }

  async listPageForAdmin(query: ListAdminJobsQueryDto) {
    const { page, limit, skip } = resolveAdminPaging(query);
    const where = adminJobWhere(query);
    const [total, jobs] = await Promise.all([
      this.prisma.job.count({ where }),
      this.prisma.job.findMany({
        where,
        select: ADMIN_JOB_LIST_SELECT,
        orderBy: [
          { [query.sortBy ?? 'createdAt']: query.sortOrder ?? 'desc' },
          { id: 'asc' },
        ],
        skip,
        take: limit,
      }),
    ]);
    return {
      data: jobs.map(adminJobListResponse),
      pagination: paginationMeta(page, limit, total),
    };
  }

  // Compatibility path for clients that have not opted into paging yet.
  async listForAdmin() {
    const jobs = await this.prisma.job.findMany({
      include: ADMIN_JOB_INCLUDE,
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    });
    return Promise.all(jobs.map((job) => this.adminJobResponse(job)));
  }

  // Counts the jobs the admin dashboard summarises. In-flight jobs are those
  // still OPEN or ASSIGNED; FAILED, CANCELLED, and COMPLETED are terminal.
  // A dispute counts as open until an admin records a resolution.
  async summaryForAdmin() {
    const [active, completed, openDisputes] = await Promise.all([
      this.prisma.job.count({
        where: {
          status: {
            in: [JobStatus.OPEN, JobStatus.ASSIGNED, JobStatus.PAUSED],
          },
        },
      }),
      this.prisma.job.count({ where: { status: JobStatus.COMPLETED } }),
      this.prisma.dispute.count({ where: { resolvedAt: null } }),
    ]);
    return { active, completed, openDisputes };
  }

  // Returns the ten lifecycle stages in order. Only stages backed by stored
  // job state get a number; the rest report `tracked: false` and a null count.
  async pipelineForAdmin() {
    const counts = await Promise.all(
      JOB_PIPELINE_STAGES.map((stage) =>
        stage.where ? this.prisma.job.count({ where: stage.where }) : null,
      ),
    );
    return {
      stages: JOB_PIPELINE_STAGES.map((stage, index) =>
        this.pipelineStageResponse(stage, counts[index]),
      ),
      generatedAt: new Date().toISOString(),
    };
  }

  // One page of jobs at a single pipeline stage, in the same admin shape the
  // list and detail endpoints return. Untracked stages return an empty page.
  async pipelineStageForAdmin(
    stage: JobPipelineStage,
    query: PagedQueryDto = {},
  ) {
    const config = JOB_PIPELINE_STAGE_MAP[stage];
    if (!config) throw new BadRequestException('Unknown job pipeline stage.');
    const page = query.page ?? DEFAULT_PAGE;
    const limit = query.limit ?? DEFAULT_PAGE_LIMIT;
    if (!config.where) {
      return {
        stage: this.pipelineStageResponse(config, null),
        data: [],
        pagination: { page, limit, total: 0, totalPages: 0 },
      };
    }
    const [total, jobs] = await Promise.all([
      this.prisma.job.count({ where: config.where }),
      this.prisma.job.findMany({
        where: config.where,
        include: ADMIN_JOB_INCLUDE,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);
    return {
      stage: this.pipelineStageResponse(config, total),
      data: await Promise.all(jobs.map((job) => this.adminJobResponse(job))),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  async getForAdmin(jobId: string) {
    const job = await this.prisma.job.findUnique({
      where: { id: jobId },
      include: ADMIN_JOB_INCLUDE,
    });
    if (!job) throw new NotFoundException('Job not found.');
    return this.adminJobResponse(job);
  }

  private async adminJobResponse(job: AdminJobWithDetails) {
    return {
      ...(await this.toResponse(job, 'admin')),
      offers: job.offers.map((offer) => ({
        id: offer.id,
        technicianId: offer.technicianId,
        technicianName: offer.technician.user.fullName,
        round: offer.round,
        matchScore: offer.matchScore,
        distanceMeters:
          offer.distanceMeters === null
            ? null
            : Math.round(offer.distanceMeters),
        status: offer.status,
        offeredAt: offer.offeredAt,
        expiresAt: offer.expiresAt,
        respondedAt: offer.respondedAt,
        rejectionReason: offer.rejectionReason,
        dropReason: offer.dropReason,
      })),
    };
  }

  private pipelineStageResponse(
    config: JobPipelineStageConfig,
    count: number | null,
  ) {
    return {
      key: config.key,
      label: config.label,
      count,
      tracked: config.tracked,
      description: config.description,
    };
  }

  async updateByAdmin(jobId: string, dto: AdminUpdateJobDto, adminId: string) {
    if (!Object.keys(dto).length) {
      throw new BadRequestException(
        'Provide at least one job field to update.',
      );
    }
    const current = await this.findJob(jobId);
    const updated = await this.prisma.$transaction(async (tx) => {
      const saved = await tx.job.update({
        where: { id: jobId },
        data: {
          ...(dto.description !== undefined && {
            description: dto.description.trim(),
          }),
          ...(dto.locationAddress !== undefined && {
            locationAddress: dto.locationAddress.trim(),
          }),
          ...(dto.offeredAmount !== undefined && {
            offeredAmount: dto.offeredAmount,
          }),
        },
      });
      await this.audit.log(
        {
          entityType: 'Job',
          entityId: jobId,
          action: 'ADMIN_JOB_UPDATED',
          actorId: adminId,
          fromStatus: current.status,
          toStatus: saved.status,
          metadata: { changedFields: Object.keys(dto) },
        },
        tx,
      );
      return saved;
    });
    return this.getForAdmin(updated.id);
  }

  async permanentlyDelete(jobId: string, adminId: string) {
    const job = await this.findJob(jobId);
    if (
      job.status !== JobStatus.COMPLETED &&
      job.status !== JobStatus.CANCELLED
    ) {
      throw new ConflictException(
        'Only completed or cancelled jobs can be permanently deleted.',
      );
    }
    let chatObjectKeys: string[] = [];
    await this.prisma.$transaction(async (tx) => {
      const chatMedia = await tx.chatMessage.findMany({
        where: { room: { jobId } },
        select: { objectKey: true },
      });
      chatObjectKeys = chatMedia.flatMap((message) =>
        message.objectKey ? [message.objectKey] : [],
      );
      await tx.job.delete({ where: { id: jobId } });
      await this.audit.log(
        {
          entityType: 'Job',
          entityId: jobId,
          action: 'ADMIN_JOB_PERMANENTLY_DELETED',
          actorId: adminId,
          fromStatus: job.status,
          metadata: {
            paymentHistoryRetained: Boolean(job.bookingPayment),
            deletedMediaCount: job.media.length,
            deletedChatMediaCount: chatObjectKeys.length,
          },
        },
        tx,
      );
    });
    await this.deleteStoredFiles([
      ...job.media.map((media) => media.objectKey),
      ...chatObjectKeys,
    ]);
    return {
      message: 'Job permanently deleted; payment and audit history retained.',
    };
  }

  async addMedia(
    customerId: string,
    jobId: string,
    photos: JobUpload[],
    video?: JobUpload,
  ) {
    const job = await this.findJob(jobId);
    this.assertCustomerOwnsJob(job, customerId);
    this.assertEditable(job);
    const prepared = this.prepareMedia(photos, video);
    if (!prepared.length) {
      throw new BadRequestException(
        'Choose at least one photo or video to upload.',
      );
    }
    const photoCount = job.media.filter(
      (item) => item.type === JobMediaType.PHOTO,
    ).length;
    const videoCount = job.media.filter(
      (item) => item.type === JobMediaType.VIDEO,
    ).length;
    if (photoCount + photos.length > 5 || videoCount + (video ? 1 : 0) > 1) {
      throw new ConflictException(
        'A job can contain at most five photos and one video.',
      );
    }
    const keys: string[] = [];
    try {
      await this.storeMedia(jobId, prepared, keys);
      await this.prisma.$transaction(async (tx) => {
        await tx.jobMedia.createMany({
          data: prepared.map((item, index) => ({
            ...this.mediaCreateData(keys[index], item),
            jobId,
          })),
        });
        const edited = await tx.job.updateMany({
          where: {
            id: jobId,
            status: JobStatus.OPEN,
            technicianId: null,
            dispatchRound: job.dispatchRound,
          },
          data: {
            dispatchRound: { increment: 1 },
            dispatchStatus: JobDispatchStatus.PENDING,
          },
        });
        if (!edited.count) {
          throw new ConflictException('This job can no longer be changed.');
        }
        await tx.jobOffer.updateMany({
          where: {
            jobId,
            round: job.dispatchRound,
            status: { in: [JobOfferStatus.WAITING, JobOfferStatus.OFFERED] },
          },
          data: { status: JobOfferStatus.CANCELLED, respondedAt: new Date() },
        });
        await this.audit.log(
          {
            entityType: 'Job',
            entityId: jobId,
            action: 'JOB_MEDIA_ADDED',
            actorId: customerId,
          },
          tx,
        );
      });
    } catch (error) {
      await this.deleteStoredFiles(keys);
      throw error;
    }
    return this.getCustomerJob(customerId, jobId);
  }

  async deleteMedia(customerId: string, jobId: string, mediaId: string) {
    const job = await this.findJob(jobId);
    this.assertCustomerOwnsJob(job, customerId);
    this.assertEditable(job);
    const media = await this.prisma.jobMedia.findFirst({
      where: { id: mediaId, jobId },
    });
    if (!media) throw new NotFoundException('Job media not found.');
    await this.prisma.$transaction(async (tx) => {
      await tx.jobMedia.delete({ where: { id: mediaId } });
      const edited = await tx.job.updateMany({
        where: {
          id: jobId,
          status: JobStatus.OPEN,
          technicianId: null,
          dispatchRound: job.dispatchRound,
        },
        data: {
          dispatchRound: { increment: 1 },
          dispatchStatus: JobDispatchStatus.PENDING,
        },
      });
      if (!edited.count) {
        throw new ConflictException('This job can no longer be changed.');
      }
      await tx.jobOffer.updateMany({
        where: {
          jobId,
          round: job.dispatchRound,
          status: { in: [JobOfferStatus.WAITING, JobOfferStatus.OFFERED] },
        },
        data: { status: JobOfferStatus.CANCELLED, respondedAt: new Date() },
      });
      await this.audit.log(
        {
          entityType: 'Job',
          entityId: jobId,
          action: 'JOB_MEDIA_REMOVED',
          actorId: customerId,
        },
        tx,
      );
    });
    await this.deleteStoredFiles([media.objectKey]);
    return this.getCustomerJob(customerId, jobId);
  }

  async downloadMedia(
    userId: string,
    role: UserRole,
    jobId: string,
    mediaId: string,
  ) {
    if (isStaffRole(role))
      await this.permissions.require(userId, ['jobs.view']);
    const job = await this.prisma.job.findUnique({
      where: { id: jobId },
      select: {
        id: true,
        customerId: true,
        technicianId: true,
        offers: {
          where: {
            technician: { userId },
            OR: [
              { status: JobOfferStatus.ACCEPTED },
              {
                status: JobOfferStatus.OFFERED,
                expiresAt: { gt: new Date() },
              },
            ],
          },
          select: { id: true },
          take: 1,
        },
      },
    });
    if (!job) throw new NotFoundException('Job not found.');
    if (
      !isStaffRole(role) &&
      job.customerId !== userId &&
      !(await this.isAssignedTechnician(job.technicianId, userId)) &&
      job.offers.length === 0
    ) {
      throw new NotFoundException('Job media not found.');
    }
    const media = await this.prisma.jobMedia.findFirst({
      where: { id: mediaId, jobId },
    });
    if (!media) throw new NotFoundException('Job media not found.');
    return {
      buffer: await this.storage.get(media.objectKey),
      mimeType: media.mimeType,
      fileName: media.originalFileName,
    };
  }

  async expireOffer(offerId: string) {
    const offer = await this.prisma.jobOffer.findUnique({
      where: { id: offerId },
      select: {
        id: true,
        jobId: true,
        round: true,
        status: true,
        expiresAt: true,
        job: { select: { requestType: true } },
      },
    });
    if (
      !offer ||
      offer.status !== JobOfferStatus.OFFERED ||
      !offer.expiresAt ||
      offer.expiresAt.getTime() > Date.now()
    ) {
      return;
    }
    const expired = await this.prisma.$transaction(async (tx) => {
      const expired = await tx.jobOffer.updateMany({
        where: {
          id: offer.id,
          status: JobOfferStatus.OFFERED,
          expiresAt: { lte: new Date() },
        },
        data: { status: JobOfferStatus.EXPIRED, respondedAt: new Date() },
      });
      if (!expired.count) return false;
      await tx.job.updateMany({
        where: {
          id: offer.jobId,
          status: JobStatus.OPEN,
          technicianId: null,
          dispatchRound: offer.round,
        },
        data: { dispatchStatus: JobDispatchStatus.PENDING },
      });
      await this.audit.log(
        {
          entityType: 'Job',
          entityId: offer.jobId,
          action: 'JOB_OFFER_EXPIRED',
          metadata: { offerId: offer.id },
        },
        tx,
      );
      return true;
    });
    if (expired && offer.job.requestType === JobRequestType.SOS) {
      await this.dispatchNextSosTechnician(offer.jobId);
    }
  }

  private async dispatchNextSosTechnician(jobId: string) {
    const job = await this.prisma.job.findUnique({
      where: { id: jobId },
      select: {
        id: true,
        customerId: true,
        serviceCategoryId: true,
        otherServiceName: true,
        requestType: true,
        status: true,
        technicianId: true,
        dispatchStatus: true,
        dispatchRound: true,
        latitude: true,
        longitude: true,
        locationAddress: true,
      },
    });
    if (
      !job ||
      job.requestType !== JobRequestType.SOS ||
      job.status !== JobStatus.OPEN ||
      job.technicianId ||
      (job.dispatchStatus !== JobDispatchStatus.PENDING &&
        job.dispatchStatus !== JobDispatchStatus.EXHAUSTED)
    ) {
      return;
    }

    const candidates = await this.findMatches({
      serviceCategoryId: job.serviceCategoryId,
      otherServiceName: job.otherServiceName,
      latitude: job.latitude,
      longitude: job.longitude,
      locationAddress: job.locationAddress,
    });
    const offer = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "jobs" WHERE "id" = ${jobId} FOR UPDATE`;
      const current = await tx.job.findUnique({ where: { id: jobId } });
      if (
        !current ||
        current.requestType !== JobRequestType.SOS ||
        current.status !== JobStatus.OPEN ||
        current.technicianId ||
        (current.dispatchStatus !== JobDispatchStatus.PENDING &&
          current.dispatchStatus !== JobDispatchStatus.EXHAUSTED)
      ) {
        return null;
      }

      const now = new Date();
      const payment = await tx.bookingPayment.findFirst({
        where: {
          jobId,
          customerId: current.customerId,
          requestType: JobRequestType.SOS,
          status: {
            in: [BookingPaymentStatus.VALID, BookingPaymentStatus.RESUMED],
          },
        },
        select: { id: true, status: true, validUntil: true },
      });
      if (!payment || payment.validUntil <= now) {
        if (payment) {
          await tx.bookingPayment.update({
            where: { id: payment.id },
            data: { status: BookingPaymentStatus.EXPIRED },
          });
        }
        await tx.job.update({
          where: { id: jobId },
          data: { dispatchStatus: JobDispatchStatus.EXHAUSTED },
        });
        return null;
      }

      const previousOffers = await tx.jobOffer.findMany({
        where: { jobId },
        select: { technicianId: true, status: true, offeredAt: true },
      });
      // Within a round nobody is asked twice. A technician who declined or
      // dropped the job is never asked again; one who only let an offer from
      // an earlier round expire can be asked again after the customer retries.
      const roundStart = current.sosRoundStartedAt;
      const previouslyOffered = new Set(
        previousOffers
          .filter(
            (previous) =>
              !roundStart ||
              previous.status === JobOfferStatus.REJECTED ||
              previous.status === JobOfferStatus.DROPPED ||
              previous.status === JobOfferStatus.ACCEPTED ||
              (previous.offeredAt ?? roundStart) >= roundStart,
          )
          .map((previous) => previous.technicianId),
      );
      let candidate: MatchCandidate | undefined;
      let selectedTechnician: { id: string; userId: string } | null = null;
      for (const match of candidates) {
        if (previouslyOffered.has(match.technicianId)) continue;
        const available = await tx.technicianProfile.findFirst({
          where: {
            id: match.technicianId,
            verificationStatus: VerificationStatus.APPROVED,
            availabilityStatus: TechnicianAvailability.ONLINE,
            user: {
              is: { role: UserRole.TECHNICIAN, status: UserStatus.ACTIVE },
            },
          },
          select: { id: true, userId: true },
        });
        if (available) {
          candidate = match;
          selectedTechnician = available;
          break;
        }
      }

      if (!candidate || !selectedTechnician) {
        await tx.job.update({
          where: { id: jobId },
          data: { dispatchStatus: JobDispatchStatus.EXHAUSTED },
        });
        await this.audit.log(
          {
            entityType: 'Job',
            entityId: jobId,
            action: 'SOS_DISPATCH_EXHAUSTED',
            actorId: current.customerId,
            metadata: { previouslyOfferedTechnicians: previouslyOffered.size },
          },
          tx,
        );
        return null;
      }

      const round = current.dispatchRound + 1;
      const expiresAt = new Date(
        now.getTime() + SOS_JOB_OFFER_RESPONSE_SECONDS * 1000,
      );
      const claimed = await tx.job.updateMany({
        where: {
          id: jobId,
          status: JobStatus.OPEN,
          technicianId: null,
          dispatchRound: current.dispatchRound,
          dispatchStatus: {
            in: [JobDispatchStatus.PENDING, JobDispatchStatus.EXHAUSTED],
          },
        },
        data: {
          dispatchRound: round,
          dispatchStatus: JobDispatchStatus.OFFERED,
        },
      });
      if (!claimed.count) return null;

      const created = await tx.jobOffer.create({
        data: {
          jobId,
          technicianId: selectedTechnician.id,
          round,
          matchScore: candidate.matchScore,
          distanceMeters: candidate.distanceMeters,
          status: JobOfferStatus.OFFERED,
          offeredAt: now,
          expiresAt,
        },
        include: {
          technician: { select: { userId: true } },
          job: {
            select: {
              priority: true,
              description: true,
              locationAddress: true,
              offeredAmount: true,
              currency: true,
              otherServiceName: true,
              serviceCategory: { select: { name: true } },
              customer: { select: { id: true, fullName: true } },
            },
          },
        },
      });
      await this.audit.log(
        {
          entityType: 'Job',
          entityId: jobId,
          action: 'SOS_TECHNICIAN_OFFERED',
          actorId: current.customerId,
          metadata: {
            offerId: created.id,
            technicianId: selectedTechnician.id,
            matchScore: candidate.matchScore,
            round,
            expiresAt: expiresAt.toISOString(),
          },
        },
        tx,
      );
      return created;
    });

    if (!offer) return;
    try {
      await this.dispatchQueue.add(
        'expire-offer',
        { offerId: offer.id },
        {
          jobId: `job-offer-expiry-${offer.id}`,
          delay: Math.max(0, offer.expiresAt!.getTime() - Date.now()),
          attempts: 3,
          removeOnComplete: true,
        },
      );
    } catch (error) {
      await this.prisma.$transaction(async (tx) => {
        await tx.jobOffer.updateMany({
          where: { id: offer.id, status: JobOfferStatus.OFFERED },
          data: { status: JobOfferStatus.CANCELLED, respondedAt: new Date() },
        });
        await tx.job.updateMany({
          where: {
            id: jobId,
            status: JobStatus.OPEN,
            dispatchRound: offer.round,
            dispatchStatus: JobDispatchStatus.OFFERED,
          },
          data: { dispatchStatus: JobDispatchStatus.EXHAUSTED },
        });
      });
      this.logger.error(
        `Could not schedule expiry for SOS job offer ${offer.id}: ${this.errorMessage(error)}`,
      );
      throw new ServiceUnavailableException(
        'The SOS job was saved but its technician offer could not be scheduled. Retry dispatch shortly.',
      );
    }

    this.events.notifyTechnician(offer.technician.userId, 'job:offer', {
      offerId: offer.id,
      jobId: offer.jobId,
      matchScore: offer.matchScore,
      distanceMeters:
        offer.distanceMeters === null ? null : Math.round(offer.distanceMeters),
      expiresAt: offer.expiresAt!.toISOString(),
      service: offer.job.serviceCategory?.name ?? offer.job.otherServiceName,
      description: offer.job.description,
      locationAddress: offer.job.locationAddress,
      offeredAmount: offer.job.offeredAmount,
      currency: offer.job.currency,
      priority: offer.job.priority,
      customer: offer.job.customer,
      requestType: JobRequestType.SOS,
    });
    await this.notifications
      .create({
        userId: offer.technician.userId,
        type: NotificationType.JOB_OFFER,
        title: 'New SOS request',
        body: `A client needs urgent help. You have ${SOS_JOB_OFFER_RESPONSE_SECONDS} seconds to answer.`,
        data: {
          offerId: offer.id,
          jobId: offer.jobId,
          dedupeKey: `job-offer:${offer.id}`,
        },
        // Pointless once the request has moved on to the next technician.
        pushTtlSeconds: SOS_JOB_OFFER_RESPONSE_SECONDS,
      })
      .catch(() => undefined);
  }

  private async findMatches(
    input: {
      serviceCategoryId: string | null;
      otherServiceName: string | null;
      latitude?: number | null;
      longitude?: number | null;
      locationAddress?: string;
    },
    includeOffline = false,
    includeBelowMinimumScore = false,
  ): Promise<MatchCandidate[]> {
    const hasLatitude = typeof input.latitude === 'number';
    const hasLongitude = typeof input.longitude === 'number';
    if (hasLatitude !== hasLongitude) {
      throw new BadRequestException(
        'latitude and longitude must be provided together.',
      );
    }
    if (!hasLatitude || !hasLongitude) {
      return input.locationAddress
        ? this.findMatchesByLocationText(
            {
              serviceCategoryId: input.serviceCategoryId,
              locationAddress: input.locationAddress,
            },
            includeOffline,
            includeBelowMinimumScore,
          )
        : [];
    }

    const serviceName = this.normalizeService(input.otherServiceName ?? '');
    const technicians = await this.prisma.$queryRaw<
      Array<{
        technicianId: string;
        distanceMeters: number;
        rejectionCount: number;
        cancellationCount: number;
      }>
    >`
      SELECT DISTINCT ON (tp."id")
        tp."id" AS "technicianId",
        tp."rejectionCount",
        tp."cancellationCount",
        ST_Distance(
          tp."baseLocation",
          ST_SetSRID(
            ST_MakePoint(${input.longitude}::double precision, ${input.latitude}::double precision),
            4326
          )::geography
        )::double precision AS "distanceMeters"
      FROM "technician_profiles" tp
      JOIN "users" u ON u."id" = tp."userId"
      JOIN "technician_categories" tc ON tc."technicianId" = tp."id"
      LEFT JOIN "service_categories" sc ON sc."id" = tc."categoryId"
      WHERE tp."verificationStatus" = 'APPROVED'
        AND (${includeOffline} OR tp."availabilityStatus" = 'ONLINE')
        AND tp."baseLocation" IS NOT NULL
        AND u."status" = 'ACTIVE'
        AND u."role" = 'TECHNICIAN'
        AND tc."status" = 'APPROVED'
        AND (tc."categoryId" IS NULL OR sc."isActive" = TRUE)
        AND ST_DWithin(
          tp."baseLocation",
          ST_SetSRID(
            ST_MakePoint(${input.longitude}::double precision, ${input.latitude}::double precision),
            4326
          )::geography,
          ${JOB_MATCH_RADIUS_METERS}
        )
        AND (
          (
            CAST(${input.serviceCategoryId} AS text) IS NOT NULL
            AND tc."categoryId" = CAST(${input.serviceCategoryId} AS text)
          )
          OR
          (
            CAST(${input.serviceCategoryId} AS text) IS NULL
            AND (
              tc."customNameNormalized" = ${serviceName}
              OR LOWER(BTRIM(sc."name")) = ${serviceName}
            )
          )
        )
      ORDER BY tp."id", "distanceMeters" ASC`;
    const hasServiceSelection =
      Boolean(input.serviceCategoryId) ||
      Boolean(input.otherServiceName?.trim());
    const matches: MatchCandidate[] = [];
    for (const technician of technicians) {
      const distanceMeters = Number(technician.distanceMeters);
      const matchScore = calculateJobMatchScore(
        hasServiceSelection,
        distanceMeters,
      );
      if (matchScore === null) continue;
      const adjustedScore = JobsService.adjustMatchScore(
        matchScore,
        technician.rejectionCount,
        technician.cancellationCount,
      );
      if (
        adjustedScore < JOB_MINIMUM_MATCH_SCORE &&
        !includeBelowMinimumScore
      ) {
        continue;
      }
      matches.push({
        technicianId: technician.technicianId,
        matchScore: adjustedScore,
        distanceMeters,
        rejectionCount: technician.rejectionCount,
        cancellationCount: technician.cancellationCount,
      });
    }
    return matches.sort(
      (a, b) =>
        b.matchScore - a.matchScore ||
        (a.distanceMeters ?? Number.POSITIVE_INFINITY) -
          (b.distanceMeters ?? Number.POSITIVE_INFINITY) ||
        a.technicianId.localeCompare(b.technicianId),
    );
  }

  private async findMatchesByLocationText(
    input: {
      serviceCategoryId: string | null;
      locationAddress: string;
    },
    includeOffline: boolean,
    includeBelowMinimumScore: boolean,
  ): Promise<MatchCandidate[]> {
    if (!input.serviceCategoryId) return [];
    const locationTerms = [
      ...new Set([
        input.locationAddress.trim(),
        ...input.locationAddress.split(/[,\n]/u).map((term) => term.trim()),
        ...input.locationAddress
          .split(/[\s,.\n]+/u)
          .filter(
            (term) =>
              term.length >= 4 &&
              ![
                'near',
                'close',
                'around',
                'behind',
                'opposite',
                'beside',
                'next',
              ].includes(term.toLowerCase()),
          ),
      ]),
    ].filter((term) => term.length >= 3);
    if (!locationTerms.length) return [];

    const technicians = await this.prisma.technicianProfile.findMany({
      where: {
        verificationStatus: VerificationStatus.APPROVED,
        ...(includeOffline
          ? {}
          : { availabilityStatus: TechnicianAvailability.ONLINE }),
        user: {
          is: { status: UserStatus.ACTIVE, role: UserRole.TECHNICIAN },
        },
        categories: {
          some: {
            categoryId: input.serviceCategoryId,
            status: VerificationStatus.APPROVED,
          },
        },
        OR: locationTerms.flatMap((location) => [
          { baseAddress: { contains: location, mode: 'insensitive' } },
          {
            publicLocationLabel: {
              contains: location,
              mode: 'insensitive',
            },
          },
        ]),
      },
      select: {
        id: true,
        rejectionCount: true,
        cancellationCount: true,
      },
    });

    return technicians
      .map((technician) => ({
        technicianId: technician.id,
        matchScore: JobsService.adjustMatchScore(
          100,
          technician.rejectionCount,
          technician.cancellationCount,
        ),
        distanceMeters: null,
        rejectionCount: technician.rejectionCount,
        cancellationCount: technician.cancellationCount,
      }))
      .filter(
        (match) =>
          includeBelowMinimumScore ||
          match.matchScore >= JOB_MINIMUM_MATCH_SCORE,
      )
      .sort(
        (a, b) =>
          b.matchScore - a.matchScore ||
          a.technicianId.localeCompare(b.technicianId),
      );
  }

  private async resolveServiceSelection(
    categoryId?: string | null,
    customName?: string | null,
  ): Promise<{
    serviceCategoryId: string | null;
    otherServiceName: string | null;
  }> {
    const hasCategory = Boolean(categoryId);
    const hasCustomName = Boolean(customName?.trim());
    if (hasCategory === hasCustomName) {
      throw new BadRequestException(
        'Provide exactly one of serviceCategoryId or otherServiceName.',
      );
    }
    if (categoryId) {
      const category = await this.prisma.serviceCategory.findFirst({
        where: { id: categoryId, isActive: true },
        select: { id: true },
      });
      if (!category) {
        throw new BadRequestException(
          'The selected service category is invalid or inactive.',
        );
      }
      return { serviceCategoryId: category.id, otherServiceName: null };
    }
    return {
      serviceCategoryId: null,
      otherServiceName: customName!.trim(),
    };
  }

  private prepareMedia(photos: JobUpload[], video?: JobUpload): MediaInput[] {
    const validated = validateJobUploads(photos, video);
    const files = [...photos, ...(video ? [video] : [])];
    return files.map((upload, index) => ({
      upload,
      validated: validated[index],
    }));
  }

  private async storeMedia(
    jobId: string,
    media: MediaInput[],
    storedKeys: string[],
  ) {
    for (const item of media) {
      const objectKey = `jobs/${jobId}/${randomUUID()}.${item.validated.extension}`;
      await this.storage.put(
        objectKey,
        item.upload.buffer,
        item.validated.mimeType,
      );
      storedKeys.push(objectKey);
    }
  }

  private mediaCreateData(
    objectKey: string,
    item: MediaInput,
  ): Prisma.JobMediaCreateWithoutJobInput {
    return {
      type: item.validated.type,
      objectKey,
      mimeType: item.validated.mimeType,
      originalFileName: safeJobFileName(item.upload.originalname),
      sizeBytes: item.upload.buffer.length,
      durationSeconds: item.validated.durationSeconds,
    };
  }

  // Builds the next human-readable job reference, e.g. FD-1126003: the
  // creation month (MMYY, Kigali time) plus a per-month sequence. The counter
  // row is allocated inside the creation transaction, so concurrent requests
  // never share a number and a rolled-back job does not consume one.
  private async nextJobReference(
    tx: Prisma.TransactionClient,
  ): Promise<string> {
    const rows = await tx.$queryRaw<
      Array<{ monthKey: string; lastNumber: number }>
    >`
      INSERT INTO "job_number_counters" ("monthKey", "lastNumber")
      VALUES (to_char(now() AT TIME ZONE 'Africa/Kigali', 'MMYY'), 1)
      ON CONFLICT ("monthKey")
      DO UPDATE SET "lastNumber" = "job_number_counters"."lastNumber" + 1
      RETURNING "monthKey", "lastNumber"`;
    const { monthKey, lastNumber } = rows[0];
    return `FD-${monthKey}${String(lastNumber).padStart(3, '0')}`;
  }

  private async deleteStoredFiles(keys: string[]) {
    for (const key of keys) {
      try {
        await this.storage.delete(key);
      } catch (error) {
        this.logger.error(
          `Could not remove job media ${key}: ${this.errorMessage(error)}`,
        );
      }
    }
  }

  private async toResponse(
    job: JobWithDetails,
    viewer: 'customer' | 'technician' | 'admin',
  ) {
    const quote = this.jsonObject(job.repairQuote);
    const additionalWork = this.jsonObject(job.additionalWork);
    const showContactDetails =
      viewer === 'admin' ||
      job.cooperationStatus === JobCooperationStatus.CONFIRMED;
    // While a job is still open, the customer sees which technician their request is
    // waiting on (any request type), or who last declined or let it lapse.
    const offerSelect = {
      id: true,
      status: true,
      matchScore: true,
      distanceMeters: true,
      expiresAt: true,
      respondedAt: true,
      technician: {
        select: {
          id: true,
          profilePictureObjectKey: true,
          user: { select: { fullName: true } },
        },
      },
    } satisfies Prisma.JobOfferSelect;
    const openForCustomer =
      viewer === 'customer' && job.status === JobStatus.OPEN;
    const activeOffer = openForCustomer
      ? await this.prisma.jobOffer.findFirst({
          where: {
            jobId: job.id,
            status: JobOfferStatus.OFFERED,
            expiresAt: { gt: new Date() },
          },
          select: offerSelect,
        })
      : null;
    const lastOffer =
      openForCustomer && !activeOffer
        ? await this.prisma.jobOffer.findFirst({
            where: {
              jobId: job.id,
              status: { in: [JobOfferStatus.REJECTED, JobOfferStatus.EXPIRED] },
            },
            orderBy: [{ respondedAt: 'desc' }, { offeredAt: 'desc' }],
            select: offerSelect,
          })
        : null;
    const offerResponse = async (offer: NonNullable<typeof activeOffer>) => ({
      id: offer.id,
      status: offer.status,
      technicianId: offer.technician.id,
      technicianName: offer.technician.user.fullName,
      technicianProfilePictureUrl: offer.technician.profilePictureObjectKey
        ? await this.storage
            .getDownloadUrl(offer.technician.profilePictureObjectKey)
            .catch(() => null)
        : null,
      matchAccuracy: offer.matchScore,
      distanceMeters:
        offer.distanceMeters === null ? null : Math.round(offer.distanceMeters),
      expiresAt: offer.expiresAt,
      respondedAt: offer.respondedAt,
    });
    const currentTechnician = job.technician
      ? {
          id: job.technician.id,
          fullName: job.technician.user.fullName,
          ...(showContactDetails && {
            phoneNumber: job.technician.user.phoneNumber,
            email: job.technician.user.email,
          }),
          businessType: job.technician.businessType,
          profile: {
            gender: job.technician.gender,
            yearsOfExperience: job.technician.categories.length
              ? Math.max(
                  ...job.technician.categories.map(
                    (category) => category.yearsOfExperience,
                  ),
                )
              : 0,
            serviceExperiences: job.technician.categories.map((category) => ({
              categoryId: category.categoryId,
              category: category.category,
              customName: category.customName,
              yearsOfExperience: category.yearsOfExperience,
            })),
            publicLocationLabel: job.technician.publicLocationLabel,
            profilePictureUrl: job.technician.profilePictureObjectKey
              ? await this.storage.getDownloadUrl(
                  job.technician.profilePictureObjectKey,
                )
              : null,
          },
        }
      : null;
    const response = {
      id: job.id,
      // Human-readable job number (FD-1126003) for display; the UUID stays the id.
      reference: job.reference,
      service: this.serviceName(job),
      serviceCategory: job.serviceCategory,
      otherServiceName: job.otherServiceName,
      description: job.description,
      location: {
        address: job.locationAddress,
        latitude: job.latitude,
        longitude: job.longitude,
      },
      offeredAmount: job.offeredAmount,
      agreedAmount: job.conversation?.agreedAmount ?? null,
      currency: job.currency,
      priority: job.priority,
      requestType: job.requestType,
      scheduledFor: job.scheduledFor?.toISOString().slice(0, 10) ?? null,
      status: job.status,
      workStatus: job.workStatus,
      workStatusReason: job.workStatusReason,
      quote: quote
        ? {
            diagnosis: job.diagnosis ?? '',
            parts: Array.isArray(quote.parts) ? quote.parts : [],
            labour: typeof quote.labour === 'number' ? quote.labour : 0,
          }
        : null,
      quoteStatus: job.repairQuoteStatus,
      quoteSubmittedAt: job.repairQuoteSubmittedAt,
      quoteRespondedAt: job.repairQuoteRespondedAt,
      additionalWork: additionalWork
        ? {
            reason:
              typeof additionalWork.reason === 'string'
                ? additionalWork.reason
                : '',
            parts: Array.isArray(additionalWork.parts)
              ? additionalWork.parts
              : [],
            labour:
              typeof additionalWork.labour === 'number'
                ? additionalWork.labour
                : 0,
          }
        : null,
      additionalWorkStatus: job.additionalWorkStatus,
      additionalWorkApproved:
        job.additionalWorkStatus === JobApprovalStatus.APPROVED,
      additionalWorkSubmittedAt: job.additionalWorkSubmittedAt,
      additionalWorkRespondedAt: job.additionalWorkRespondedAt,
      repairSettlementMethod: job.repairSettlementMethod,
      repairSettlementAmount: job.repairSettlementAmount,
      repairSettlementRecordedAt: job.repairSettlementRecordedAt,
      settlementMethod: this.settlementLabel(job.repairSettlementMethod),
      completionConfirmationDueAt: job.completionConfirmationDueAt,
      completionConfirmedAt: job.completionConfirmedAt,
      completionAutoCompletedAt: job.completionAutoCompletedAt,
      cooperationStatus: job.cooperationStatus,
      cooperationConfirmations: {
        customerConfirmedAt: job.customerConfirmedAt,
        technicianConfirmedAt: job.technicianConfirmedAt,
      },
      dispatchStatus: job.dispatchStatus,
      // SOS jobs always carried activeOffer; customers now get it for every request type.
      ...((viewer === 'customer' || job.requestType === JobRequestType.SOS) && {
        activeOffer: activeOffer ? await offerResponse(activeOffer) : null,
      }),
      ...(viewer === 'customer' && {
        lastOffer: lastOffer ? await offerResponse(lastOffer) : null,
      }),
      pauseRequests: {
        customerRequested: Boolean(job.customerPauseRequestedAt),
        technicianRequested: Boolean(job.technicianPauseRequestedAt),
      },
      resumeRequests: {
        customerRequested: Boolean(job.customerResumeRequestedAt),
        technicianRequested: Boolean(job.technicianResumeRequestedAt),
      },
      ...(viewer !== 'technician' && {
        bookingPayment: job.bookingPayment
          ? {
              id: job.bookingPayment.id,
              externalPaymentId: job.bookingPayment.externalPaymentId,
              requestType: job.bookingPayment.requestType,
              serviceCategory: job.bookingPayment.serviceCategory,
              amount: job.bookingPayment.amount,
              currency: 'RWF',
              status: job.bookingPayment.status,
              paidAt: job.bookingPayment.paidAt,
              validUntil: job.bookingPayment.validUntil,
              provider:
                job.bookingPayment.paymentTransaction?.provider ??
                job.bookingPayment.paymentClaim?.paymentMethod ??
                null,
              remainingValiditySeconds:
                job.bookingPayment.remainingValiditySeconds,
            }
          : null,
      }),
      assignedAt: job.assignedAt,
      completedAt: job.completedAt,
      cancellationReason: job.cancellationReason,
      rating:
        viewer === 'technician' || job.ratingOverall === null
          ? null
          : {
              overall: job.ratingOverall,
              quality: job.ratingQuality,
              professionalism: job.ratingProfessionalism,
              arrival: job.ratingArrival,
              communication: job.ratingCommunication,
              value: job.ratingValue,
              comment: job.ratingComment ?? '',
              ratedAt: job.ratedAt,
            },
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      media: await this.mediaResponse(job.id, job.media),
      currentTechnician,
      company: job.company
        ? {
            id: job.company.id,
            name: job.company.name,
            ...(showContactDetails && {
              phoneNumber: job.company.phoneNumber,
              email: job.company.email,
            }),
          }
        : null,
      dispute: job.dispute
        ? {
            reason: job.dispute.reason,
            openedBy: job.dispute.openedBy,
            openedAt: job.dispute.openedAt,
            ...(job.dispute.resolvedAt
              ? {
                  resolution: {
                    outcome: job.dispute.outcome,
                    amount: job.dispute.amount,
                    note: job.dispute.note,
                    resolvedAt: job.dispute.resolvedAt,
                    resolvedBy: job.dispute.resolvedBy?.fullName ?? null,
                  },
                }
              : {}),
          }
        : null,
      ...(viewer === 'admin' ||
      viewer === 'customer' ||
      (viewer === 'technician' && showContactDetails)
        ? {
            customer: {
              id: job.customer.id,
              fullName: job.customer.fullName,
              ...(showContactDetails
                ? {
                    phoneNumber: job.customer.phoneNumber,
                    email: job.customer.email,
                  }
                : {}),
            },
            assignmentHistory: job.assignmentHistory.map((entry) => ({
              technicianId: entry.technicianId,
              technicianName:
                entry.technician?.user.fullName ?? entry.technicianName,
              acceptedAt: entry.acceptedAt,
              endedAt: entry.endedAt,
              endReason: entry.endReason,
              reason: entry.reason,
            })),
          }
        : {}),
    };
    return response;
  }

  private async mediaResponse(
    jobId: string,
    media: Array<{
      id: string;
      type: JobMediaType;
      mimeType: string;
      originalFileName: string;
      sizeBytes: number;
      durationSeconds: number | null;
      createdAt: Date;
    }>,
  ) {
    return media.map((item) => ({
      id: item.id,
      type: item.type,
      mimeType: item.mimeType,
      fileName: item.originalFileName,
      sizeBytes: item.sizeBytes,
      durationSeconds: item.durationSeconds,
      createdAt: item.createdAt,
      downloadPath: `/api/v1/jobs/${jobId}/media/${item.id}`,
    }));
  }

  private serviceName(job: {
    otherServiceName: string | null;
    serviceCategory?: { name: string } | null;
  }) {
    return job.serviceCategory?.name ?? job.otherServiceName;
  }

  private jsonObject(value: Prisma.JsonValue | null): Prisma.JsonObject | null {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      return null;
    return value;
  }

  private settlementLabel(method: JobSettlementMethod | null) {
    if (!method) return null;
    const labels: Record<JobSettlementMethod, string> = {
      [JobSettlementMethod.FUNDI]: 'Fundi',
      [JobSettlementMethod.CASH]: 'Cash',
      [JobSettlementMethod.MOBILE_MONEY]: 'Mobile Money',
      [JobSettlementMethod.OTHER]: 'Other',
    };
    return labels[method];
  }

  private async releaseAssignment(
    tx: Prisma.TransactionClient,
    job: Job,
    reason: string,
    countTechnicianCancellation: boolean,
  ) {
    if (!job.technicianId) {
      throw new ConflictException(
        'This job does not have an assigned technician.',
      );
    }
    const now = new Date();
    const offer = await tx.jobOffer.findFirst({
      where: {
        jobId: job.id,
        technicianId: job.technicianId,
        status: JobOfferStatus.ACCEPTED,
      },
      orderBy: { round: 'desc' },
      select: { id: true },
    });
    if (offer) {
      await tx.jobOffer.update({
        where: { id: offer.id },
        data: {
          status: JobOfferStatus.DROPPED,
          respondedAt: now,
          dropReason: reason,
        },
      });
    }
    const history = await tx.jobAssignmentHistory.findFirst({
      where: { jobId: job.id, technicianId: job.technicianId, endedAt: null },
      orderBy: { acceptedAt: 'desc' },
    });
    if (history) {
      await tx.jobAssignmentHistory.update({
        where: { id: history.id },
        data: { endedAt: now, endReason: 'CANCELLED', reason },
      });
      await tx.chatRoom.updateMany({
        where: { assignmentHistoryId: history.id },
        data: {
          status: ChatRoomStatus.DISABLED,
          disabledAt: now,
          disabledById: null,
          disabledReason: 'The assignment ended.',
        },
      });
    }
    const confirmedCooperation =
      job.cooperationStatus === JobCooperationStatus.CONFIRMED;
    // The price negotiation belonged to this assignment: close it so nobody can
    // keep messaging or offering into it while the job has no technician. The
    // next technician's acceptance reopens it with fresh offer limits.
    await tx.priceOffer.updateMany({
      where: {
        conversation: { is: { jobId: job.id } },
        status: PriceOfferStatus.PENDING,
      },
      data: { status: PriceOfferStatus.SUPERSEDED, respondedAt: now },
    });
    await tx.conversation.updateMany({
      where: {
        jobId: job.id,
        status: {
          in: [ConversationStatus.PENDING, ConversationStatus.NEGOTIATING],
        },
      },
      data: {
        status: ConversationStatus.DECLINED,
        declineReason: reason,
        closedAt: now,
      },
    });
    await tx.job.update({
      where: { id: job.id },
      data: {
        technicianId: null,
        status: confirmedCooperation ? JobStatus.CANCELLED : JobStatus.OPEN,
        dispatchStatus: confirmedCooperation
          ? JobDispatchStatus.STOPPED
          : JobDispatchStatus.PENDING,
        ...(confirmedCooperation ? {} : { dispatchRound: { increment: 1 } }),
        assignedAt: null,
        ...(confirmedCooperation
          ? {}
          : {
              workStatus: JobWorkStatus.PENDING,
              workStatusReason: null,
              completionConfirmationDueAt: null,
              completionConfirmedAt: null,
              completionAutoCompletedAt: null,
              cooperationStatus: JobCooperationStatus.PENDING,
              customerConfirmedAt: null,
              technicianConfirmedAt: null,
            }),
        customerPauseRequestedAt: null,
        technicianPauseRequestedAt: null,
        customerResumeRequestedAt: null,
        technicianResumeRequestedAt: null,
      },
    });
    const payment = await tx.bookingPayment.findFirst({
      where: { jobId: job.id, status: BookingPaymentStatus.PAUSED },
    });
    if (payment) {
      const remaining =
        payment.remainingValiditySeconds ??
        Math.floor((payment.validUntil.getTime() - now.getTime()) / 1000);
      if (remaining > 0) {
        await tx.bookingPayment.update({
          where: { id: payment.id },
          data: {
            status: BookingPaymentStatus.RESUMED,
            validUntil: new Date(now.getTime() + remaining * 1000),
            remainingValiditySeconds: null,
          },
        });
      } else {
        await tx.bookingPayment.update({
          where: { id: payment.id },
          data: {
            status: BookingPaymentStatus.EXPIRED,
            remainingValiditySeconds: 0,
          },
        });
      }
    }
    if (countTechnicianCancellation) {
      await tx.technicianProfile.update({
        where: { id: job.technicianId },
        data: { cancellationCount: { increment: 1 } },
      });
    }
    await this.refreshTechnicianAvailability(tx, job.technicianId);
  }

  private async createChatRoom(
    tx: Prisma.TransactionClient,
    jobId: string,
    assignmentHistoryId: string,
    customerId: string,
    technicianUserId: string,
  ) {
    await tx.chatRoom.create({
      data: {
        jobId,
        assignmentHistoryId,
        members: {
          create: [
            { userId: customerId, role: UserRole.CUSTOMER },
            { userId: technicianUserId, role: UserRole.TECHNICIAN },
          ],
        },
      },
    });
    await this.openNegotiationForAssignment(tx, jobId, technicianUserId);
  }

  /**
   * Opens the job's price negotiation the moment a technician is assigned.
   * Accepting the job offer is the technician's acceptance of the request, so
   * the conversation starts in NEGOTIATING and either side can make the first
   * offer straight away. A conversation left by a previous technician is
   * reopened; its history stays and its offers are no longer outstanding.
   */
  async openNegotiationForAssignment(
    tx: Prisma.TransactionClient,
    jobId: string,
    technicianUserId: string,
  ): Promise<void> {
    const now = new Date();
    const job = await tx.job.findUniqueOrThrow({
      where: { id: jobId },
      select: {
        description: true,
        locationAddress: true,
        latitude: true,
        longitude: true,
        otherServiceName: true,
        serviceCategory: { select: { name: true } },
      },
    });
    const existing = await tx.conversation.findUnique({
      where: { jobId },
      select: { id: true, status: true },
    });
    let conversationId: string;
    if (!existing) {
      const created = await tx.conversation.create({
        data: {
          jobId,
          status: ConversationStatus.NEGOTIATING,
          lastMessageAt: now,
        },
        select: { id: true },
      });
      conversationId = created.id;
      await tx.conversationMessage.create({
        data: {
          conversationId,
          senderRole: ConversationSender.SYSTEM,
          type: ConversationMessageType.SERVICE_REQUEST,
          metadata: {
            service: job.serviceCategory?.name ?? job.otherServiceName,
            description: job.description,
            locationAddress: job.locationAddress,
            latitude: job.latitude,
            longitude: job.longitude,
          },
        },
      });
    } else {
      conversationId = existing.id;
      await tx.priceOffer.updateMany({
        where: { conversationId, status: PriceOfferStatus.PENDING },
        data: { status: PriceOfferStatus.SUPERSEDED, respondedAt: now },
      });
      await tx.conversation.update({
        where: { id: conversationId },
        data: {
          status: ConversationStatus.NEGOTIATING,
          agreedAmount: null,
          offerCount: 0,
          declinedById: null,
          declineReason: null,
          closedAt: null,
          lastMessageAt: now,
        },
      });
      if (existing.status !== ConversationStatus.PENDING) {
        await tx.conversationMessage.create({
          data: {
            conversationId,
            senderRole: ConversationSender.SYSTEM,
            type: ConversationMessageType.SYSTEM,
            text: 'A new technician took the request.',
          },
        });
      }
    }
    await tx.conversationMessage.create({
      data: {
        conversationId,
        senderId: technicianUserId,
        senderRole: ConversationSender.TECHNICIAN,
        type: ConversationMessageType.TECHNICIAN_RESPONSE,
        metadata: { decision: 'ACCEPTED' },
      },
    });
    await this.audit.log(
      {
        entityType: 'Conversation',
        entityId: conversationId,
        action: 'JOB_REQUEST_ACCEPTED',
        actorId: technicianUserId,
        fromStatus: existing?.status ?? null,
        toStatus: ConversationStatus.NEGOTIATING,
        metadata: { jobId, openedOnAssignment: true },
      },
      tx,
    );
  }

  private async findJob(jobId: string): Promise<JobWithDetails> {
    const job = await this.prisma.job.findUnique({
      where: { id: jobId },
      include: JOB_INCLUDE,
    });
    if (!job) throw new NotFoundException('Job not found.');
    return job;
  }

  private async getTechnicianProfile(userId: string) {
    const profile = await this.prisma.technicianProfile.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (!profile) throw new NotFoundException('Technician profile not found.');
    return profile;
  }

  private async findJobByTechnician(
    technicianUserId: string,
    offerId: string,
  ): Promise<JobWithDetails> {
    const profile = await this.getTechnicianProfile(technicianUserId);
    const offer = await this.prisma.jobOffer.findFirst({
      where: { id: offerId, technician: { userId: technicianUserId } },
      select: { jobId: true },
    });
    if (!offer) throw new NotFoundException('Job offer not found.');
    const job = await this.prisma.job.findFirst({
      where: { id: offer.jobId, technicianId: profile.id },
      include: JOB_INCLUDE,
    });
    if (!job) throw new NotFoundException('Assigned job not found.');
    return job;
  }

  private async isAssignedTechnician(
    profileId: string | null,
    userId: string,
  ): Promise<boolean> {
    if (!profileId) return false;
    const profile = await this.prisma.technicianProfile.findFirst({
      where: { id: profileId, userId },
      select: { id: true },
    });
    return Boolean(profile);
  }

  private assertCustomerOwnsJob(job: JobWithDetails, customerId: string) {
    if (job.customerId !== customerId)
      throw new NotFoundException('Job not found.');
  }

  private outstandingOffer(
    conversation: CustomerConversation,
  ): CustomerOffer | null {
    for (let index = conversation.messages.length - 1; index >= 0; index -= 1) {
      const offer = conversation.messages[index].offer;
      if (offer?.status === PriceOfferStatus.PENDING) return offer;
    }
    return null;
  }

  private assertEditable(job: JobWithDetails) {
    if (job.status !== JobStatus.OPEN || job.technicianId) {
      throw new ConflictException(
        'Only an unassigned open job can be changed or cancelled.',
      );
    }
  }

  private async finalizeJobCompletion(
    tx: Prisma.TransactionClient,
    jobId: string,
    now: Date,
  ) {
    const history = await tx.jobAssignmentHistory.findFirst({
      where: { jobId, endedAt: null },
      orderBy: { acceptedAt: 'desc' },
    });
    if (history) {
      await tx.jobAssignmentHistory.update({
        where: { id: history.id },
        data: { endedAt: now, endReason: JobStatus.COMPLETED },
      });
      await tx.chatRoom.updateMany({
        where: { assignmentHistoryId: history.id },
        data: {
          status: ChatRoomStatus.COMPLETED,
          disabledAt: now,
          disabledById: null,
          disabledReason: 'The job was completed.',
        },
      });
    }
    await tx.bookingPayment.updateMany({
      where: {
        jobId,
        status: {
          in: [BookingPaymentStatus.PAUSED, BookingPaymentStatus.EXPIRED],
        },
      },
      data: {
        status: BookingPaymentStatus.COMPLETED,
        remainingValiditySeconds: null,
      },
    });
  }

  /**
   * A transaction that may put a technician on or off duty (three active jobs
   * is the limit). Client lists hear about it once the change is committed.
   */
  private async availabilityTransaction<T>(
    work: (tx: Prisma.TransactionClient) => Promise<T>,
    options?: { isolationLevel?: Prisma.TransactionIsolationLevel },
  ): Promise<T> {
    const changed = new Set<string>();
    const result = await this.prisma.$transaction((tx) => {
      this.availabilityChanges.set(tx, changed);
      return work(tx);
    }, options);
    for (const technicianId of changed) {
      void this.events.technicianAvailabilityChanged(technicianId);
    }
    return result;
  }

  private async refreshTechnicianAvailability(
    tx: Prisma.TransactionClient,
    technicianId: string,
  ) {
    const profile = await tx.technicianProfile.findUnique({
      where: { id: technicianId },
      select: {
        businessType: true,
        verificationStatus: true,
        availabilityStatus: true,
        capacityAutoOffline: true,
      },
    });
    if (
      !profile ||
      profile.businessType === TechnicianBusinessType.COMPANY ||
      profile.verificationStatus !== VerificationStatus.APPROVED
    ) {
      return;
    }
    const activeJobs = await tx.job.count({
      where: {
        technicianId,
        status: { in: [JobStatus.ASSIGNED, JobStatus.PAUSED] },
      },
    });
    if (
      activeJobs >= 3 &&
      profile.availabilityStatus === TechnicianAvailability.ONLINE
    ) {
      await tx.technicianProfile.update({
        where: { id: technicianId },
        data: {
          availabilityStatus: TechnicianAvailability.OFFLINE,
          capacityAutoOffline: true,
        },
      });
      this.availabilityChanges.get(tx)?.add(technicianId);
    } else if (activeJobs < 3 && profile.capacityAutoOffline) {
      await tx.technicianProfile.update({
        where: { id: technicianId },
        data: {
          availabilityStatus: TechnicianAvailability.ONLINE,
          capacityAutoOffline: false,
        },
      });
      this.availabilityChanges.get(tx)?.add(technicianId);
    }
  }

  private assertWorkStatusTransition(
    current: JobWorkStatus,
    next: JobWorkStatus,
  ) {
    const allowed: Record<JobWorkStatus, JobWorkStatus[]> = {
      PENDING: [
        JobWorkStatus.HEADING_TO_LOCATION,
        JobWorkStatus.ARRIVED,
        JobWorkStatus.IN_PROGRESS,
        JobWorkStatus.ON_HOLD,
        JobWorkStatus.COMPLETED,
      ],
      HEADING_TO_LOCATION: [
        JobWorkStatus.ARRIVED,
        JobWorkStatus.IN_PROGRESS,
        JobWorkStatus.ON_HOLD,
        JobWorkStatus.COMPLETED,
      ],
      ARRIVED: [
        JobWorkStatus.IN_PROGRESS,
        JobWorkStatus.ON_HOLD,
        JobWorkStatus.COMPLETED,
      ],
      IN_PROGRESS: [JobWorkStatus.ON_HOLD, JobWorkStatus.COMPLETED],
      ON_HOLD: [JobWorkStatus.IN_PROGRESS, JobWorkStatus.COMPLETED],
      COMPLETED: [],
    };
    if (!allowed[current].includes(next)) {
      throw new ConflictException(
        `Work status cannot change from ${current} to ${next}.`,
      );
    }
  }

  private normalizeService(value: string) {
    return value.normalize('NFKC').trim().toLowerCase();
  }

  private errorMessage(error: unknown) {
    return error instanceof Error ? error.message : String(error);
  }
}
