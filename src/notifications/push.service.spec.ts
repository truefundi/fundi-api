import { PrismaService } from '../database/prisma.service';
import { PushService } from './push.service';

describe('PushService', () => {
  const token = 'ExponentPushToken[abc]';
  const prisma = {
    pushToken: {
      findMany: jest.fn().mockResolvedValue([{ token }]),
      deleteMany: jest.fn(),
    },
  };
  const service = new PushService(prisma as unknown as PrismaService);
  let request: jest.SpyInstance;

  beforeEach(() => {
    request = jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ data: [{ status: 'ok' }] }),
    } as Response);
  });
  afterEach(() => request.mockRestore());

  const sent = () =>
    (
      JSON.parse(
        (request.mock.calls[0] as [string, { body: string }])[1].body,
      ) as Record<string, unknown>[]
    )[0];

  it('passes on how long an alert is worth delivering', async () => {
    await service.sendToUser('u1', { title: 't', body: 'b', ttlSeconds: 30 });
    expect(sent()).toMatchObject({ to: token, title: 't', ttl: 30 });
  });

  it('leaves the lifetime out when none is given', async () => {
    await service.sendToUser('u1', { title: 't', body: 'b' });
    expect(sent()).not.toHaveProperty('ttl');
  });

  it('never throws when delivery fails', async () => {
    request.mockRejectedValue(new Error('offline'));
    await expect(
      service.sendToUser('u1', { title: 't', body: 'b' }),
    ).resolves.toBeUndefined();
  });
});
