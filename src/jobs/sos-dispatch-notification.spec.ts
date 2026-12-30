import {
  BookingPaymentStatus,
  JobDispatchStatus,
  JobRequestType,
  JobStatus,
  NotificationType,
} from '@prisma/client';
import { JobsService } from './jobs.service';

describe('SOS dispatch notification', () => {
  function harness(notify: jest.Mock) {
    const job = {
      id: 'job',
      customerId: 'customer',
      requestType: JobRequestType.SOS,
      status: JobStatus.OPEN,
      technicianId: null,
      dispatchStatus: JobDispatchStatus.PENDING,
      dispatchRound: 0,
      sosRoundStartedAt: null,
    };
    const tx = {
      $queryRaw: jest.fn(),
      job: {
        findUnique: jest.fn().mockResolvedValue(job),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      bookingPayment: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'payment',
          status: BookingPaymentStatus.VALID,
          validUntil: new Date(Date.now() + 60_000),
        }),
      },
      jobOffer: {
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(({ data }: { data: object }) =>
          Promise.resolve({
            id: 'offer',
            ...data,
            technician: { userId: 'technician-user' },
            job: { serviceCategory: null, otherServiceName: 'Plumbing' },
          }),
        ),
      },
      technicianProfile: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 'technician', userId: 'technician-user' }),
      },
    };
    const prisma = {
      job: tx.job,
      $transaction: (work: (client: typeof tx) => unknown) => work(tx),
    };
    const events = { notifyTechnician: jest.fn() };
    const service = new JobsService(
      prisma as never,
      {} as never,
      { log: jest.fn() } as never,
      events as never,
      { create: notify } as never,
      { add: jest.fn() } as never,
      {} as never,
      {} as never,
    );
    const internals = service as unknown as {
      findMatches: () => Promise<unknown[]>;
      dispatchNextSosTechnician: (jobId: string) => Promise<void>;
    };
    const matches = jest
      .spyOn(internals, 'findMatches')
      .mockResolvedValue([
        { technicianId: 'technician', matchScore: 90, distanceMeters: 100 },
      ]);
    return {
      events,
      matches,
      dispatch: () => internals.dispatchNextSosTechnician('job'),
    };
  }

  it('alerts the chosen technician for as long as the request is open', async () => {
    const notify = jest.fn().mockResolvedValue({});
    await harness(notify).dispatch();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'technician-user',
        type: NotificationType.JOB_OFFER,
        data: {
          offerId: 'offer',
          jobId: 'job',
          dedupeKey: 'job-offer:offer',
        },
        pushTtlSeconds: 30,
      }),
    );
  });

  it('still sends the request when the alert fails', async () => {
    const { dispatch, events } = harness(
      jest.fn().mockRejectedValue(new Error('down')),
    );
    await expect(dispatch()).resolves.toBeUndefined();
    expect(events.notifyTechnician).toHaveBeenCalled();
  });

  it('alerts nobody when no technician is available', async () => {
    const notify = jest.fn();
    const { dispatch, matches } = harness(notify);
    matches.mockResolvedValue([]);
    await dispatch();
    expect(notify).not.toHaveBeenCalled();
  });
});
