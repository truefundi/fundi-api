import {
  JobApprovalStatus,
  JobCooperationStatus,
  JobStatus,
  JobWorkStatus,
} from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { JobsService } from './jobs.service';

function setup(jobOverrides: Record<string, unknown> = {}) {
  const job = {
    id: 'job-id',
    customerId: 'customer-id',
    status: JobStatus.ASSIGNED,
    cooperationStatus: JobCooperationStatus.CONFIRMED,
    workStatus: JobWorkStatus.ARRIVED,
    repairQuoteStatus: null,
    additionalWorkStatus: null,
    ...jobOverrides,
  };
  const tx = {
    $queryRaw: jest.fn(),
    job: {
      findFirst: jest.fn().mockResolvedValue(job),
      update: jest.fn().mockResolvedValue(job),
    },
  };
  const prisma = {
    $transaction: jest.fn((callback: (transaction: typeof tx) => unknown) =>
      callback(tx),
    ),
  };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const events = { notifyUser: jest.fn() };
  const service = new JobsService(
    prisma as unknown as PrismaService,
    undefined as never,
    audit as never,
    events as never,
    undefined as never,
    undefined as never,
    undefined as never,
    undefined as never,
  );
  const internals = service as unknown as {
    findJob: jest.Mock;
    toResponse: jest.Mock;
  };
  internals.findJob = jest.fn().mockResolvedValue({
    ...job,
    technician: { userId: 'technician-id' },
  });
  internals.toResponse = jest.fn().mockResolvedValue({ id: job.id });
  return { service, tx, audit };
}

describe('JobsService repair workflow', () => {
  it('persists technician diagnosis and quote as a customer approval request', async () => {
    const { service, tx, audit } = setup();
    const quote = {
      diagnosis: 'The pump seal has failed.',
      parts: [{ label: 'Pump seal', quantity: 2, unitPrice: 5000 }],
      labour: 10000,
    };

    await expect(
      service.submitRepairQuote('technician-id', 'job-id', quote),
    ).resolves.toEqual({ id: 'job-id' });

    expect(tx.job.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'job-id' },
        data: expect.objectContaining({
          diagnosis: quote.diagnosis,
          repairQuote: { parts: quote.parts, labour: quote.labour },
          repairQuoteStatus: JobApprovalStatus.PENDING,
        }),
      }),
    );
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'REPAIR_QUOTE_SUBMITTED' }),
      tx,
    );
  });

  it('does not accept a repair quote before both sides confirm cooperation', async () => {
    const { service, tx } = setup({
      cooperationStatus: JobCooperationStatus.PENDING,
    });

    await expect(
      service.submitRepairQuote('technician-id', 'job-id', {
        diagnosis: 'A pump seal has failed.',
        parts: [],
        labour: 10000,
      }),
    ).rejects.toThrow('A repair quote can only be submitted after both parties confirm cooperation.');
    expect(tx.job.update).not.toHaveBeenCalled();
  });

  it('requires completed work before recording repair settlement', async () => {
    const { service, tx } = setup({
      workStatus: JobWorkStatus.IN_PROGRESS,
      repairQuoteStatus: JobApprovalStatus.APPROVED,
    });

    await expect(
      service.recordRepairSettlement('customer-id', 'job-id', {
        method: 'CASH',
        amount: 15000,
      }),
    ).rejects.toThrow('Repair settlement can only be recorded after the approved work is complete.');
    expect(tx.job.update).not.toHaveBeenCalled();
  });
});
