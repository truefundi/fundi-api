import {
  JobStatus,
  TechnicianAvailability,
  TechnicianBusinessType,
  VerificationStatus,
} from '@prisma/client';
import { JobsService } from './jobs.service';

describe('Technician capacity events', () => {
  function setup(
    availabilityStatus: TechnicianAvailability,
    capacityAutoOffline: boolean,
    activeJobs: number,
  ) {
    const order: string[] = [];
    const tx = {
      $queryRaw: jest.fn(),
      job: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'job',
          status: JobStatus.ASSIGNED,
          technicianId: 'technician',
          customerPauseRequestedAt: null,
          technicianPauseRequestedAt: new Date(),
        }),
        update: jest.fn(),
        count: jest.fn().mockResolvedValue(activeJobs),
      },
      technicianProfile: {
        findUnique: jest.fn().mockResolvedValue({
          businessType: TechnicianBusinessType.INDIVIDUAL,
          verificationStatus: VerificationStatus.APPROVED,
          availabilityStatus,
          capacityAutoOffline,
        }),
        update: jest.fn(),
      },
    };
    const prisma = {
      $transaction: async (work: (client: typeof tx) => Promise<unknown>) => {
        const result = await work(tx);
        order.push('committed');
        return result;
      },
    };
    const events = {
      technicianAvailabilityChanged: jest.fn(() => {
        order.push('announced');
        return Promise.resolve();
      }),
    };
    const service = new JobsService(
      prisma as never,
      {} as never,
      { log: jest.fn() } as never,
      events as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    jest.spyOn(service, 'getCustomerJob').mockResolvedValue({} as never);
    return {
      events,
      order,
      pause: () => service.requestPause('customer', 'job', 'customer'),
    };
  }

  it('announces a full technician after the change is saved', async () => {
    const { pause, order, events } = setup(
      TechnicianAvailability.ONLINE,
      false,
      3,
    );
    await pause();
    expect(order).toEqual(['committed', 'announced']);
    expect(events.technicianAvailabilityChanged).toHaveBeenCalledWith(
      'technician',
    );
  });

  it('announces a technician who has room again', async () => {
    const { pause, order } = setup(TechnicianAvailability.OFFLINE, true, 2);
    await pause();
    expect(order).toEqual(['committed', 'announced']);
  });

  it('stays quiet when availability did not change', async () => {
    const { pause, order } = setup(TechnicianAvailability.ONLINE, false, 1);
    await pause();
    expect(order).toEqual(['committed']);
  });
});
