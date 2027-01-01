import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Socket } from 'socket.io';
import { PrismaService } from '../database/prisma.service';
import { EventsGateway } from './events.gateway';

describe('Authenticated event rooms', () => {
  function setup(role = 'ADMIN') {
    const jwt = {
      verifyAsync: jest.fn().mockResolvedValue({
        sub: 'user-1',
        sid: 'session-1',
        typ: 'access',
        role,
      }),
    };
    const prisma = {
      refreshToken: {
        findUnique: jest.fn().mockResolvedValue({
          userId: 'user-1',
          expiresAt: new Date(Date.now() + 60000),
        }),
      },
      user: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: 'user-1', role, status: 'ACTIVE' }),
      },
    };
    const gateway = new EventsGateway(
      jwt as unknown as JwtService,
      {
        get: jest.fn().mockReturnValue('test-secret'),
      } as unknown as ConfigService,
      prisma as unknown as PrismaService,
      { bind: jest.fn(), invalidate: jest.fn() } as never,
      { require: jest.fn().mockResolvedValue({}) } as never,
    );
    return { gateway, jwt, prisma };
  }
  function socket(cookie?: string) {
    return {
      id: 'socket-1',
      handshake: { auth: { accessToken: 'bearer-token' }, headers: { cookie } },
      join: jest.fn(),
    };
  }

  it('uses the dashboard cookie ahead of stale auth tokens and joins only its user room', async () => {
    const { gateway, jwt } = setup();
    const client = socket('other=value; fundi_admin_access=admin-token');
    await gateway.handleConnection(client as unknown as Socket);
    expect(jwt.verifyAsync).toHaveBeenCalledWith(
      'admin-token',
      expect.anything(),
    );
    expect(client.join).toHaveBeenCalledWith('user:user-1');
    expect(client.join).toHaveBeenCalledTimes(1);
  });

  it('rejects bearer-only admin identity and revoked sessions', async () => {
    const { gateway, prisma } = setup();
    const bearer = socket();
    await gateway.handleConnection(bearer as unknown as Socket);
    expect(bearer.join).not.toHaveBeenCalled();
    prisma.refreshToken.findUnique.mockResolvedValue(null);
    const revoked = socket('fundi_admin_access=admin-token');
    await gateway.handleConnection(revoked as unknown as Socket);
    expect(revoked.join).not.toHaveBeenCalled();
  });

  it('retains bearer authentication for client payment updates and rejects refresh tokens', async () => {
    const { gateway, jwt } = setup('CUSTOMER');
    const client = socket();
    await gateway.handleConnection(client as unknown as Socket);
    expect(client.join).toHaveBeenCalledWith('user:user-1');
    jwt.verifyAsync.mockResolvedValue({
      sub: 'user-1',
      sid: 'session-1',
      typ: 'refresh',
      role: 'CUSTOMER',
    });
    client.join.mockClear();
    await gateway.handleConnection(client as unknown as Socket);
    expect(client.join).not.toHaveBeenCalled();
  });
});

describe('Live technician lists', () => {
  const category = '3f0c2b0e-5a53-4a9e-9a8f-0d6c5b7a1e11';
  const other = '8d2b7f6a-1c3e-4f5a-8b9c-2e4d6f8a0b22';

  function setup(profile: unknown) {
    const gateway = new EventsGateway(
      {} as never,
      {} as never,
      {
        technicianProfile: { findUnique: jest.fn().mockResolvedValue(profile) },
      } as never,
      {} as never,
      {} as never,
    );
    const emit = jest.fn();
    const to = jest.fn().mockReturnValue({ emit });
    gateway.server = { to } as never;
    return { gateway, to, emit };
  }
  function client() {
    const rooms = new Set<string>(['socket-1', 'user:user-1']);
    return {
      rooms,
      join: (room: string) => rooms.add(room),
      leave: (room: string) => rooms.delete(room),
    };
  }
  const profile = (changes: object = {}) => ({
    availabilityStatus: 'ONLINE',
    verificationStatus: 'APPROVED',
    user: { status: 'ACTIVE' },
    categories: [{ categoryId: category }],
    ...changes,
  });

  it('follows one service at a time and stops on request', async () => {
    const { gateway } = setup(null);
    const socket = client();
    await gateway.watchTechnicians(socket as never, {
      serviceCategoryId: category,
    });
    await gateway.watchTechnicians(socket as never, {
      serviceCategoryId: other,
    });
    expect([...socket.rooms]).toEqual([
      'socket-1',
      'user:user-1',
      `technician-list:${other}`,
    ]);
    await gateway.unwatchTechnicians(socket as never);
    expect([...socket.rooms]).toEqual(['socket-1', 'user:user-1']);
  });

  it('ignores anything that is not a service id', async () => {
    const { gateway } = setup(null);
    const socket = client();
    for (const body of [undefined, {}, { serviceCategoryId: 'user:user-2' }]) {
      await expect(
        gateway.watchTechnicians(socket as never, body),
      ).resolves.toEqual({ watching: false });
    }
    expect(socket.rooms.size).toBe(2);
  });

  it.each([
    [profile(), true],
    [profile({ availabilityStatus: 'OFFLINE' }), false],
    [profile({ user: { status: 'SUSPENDED' } }), false],
    [profile({ verificationStatus: 'REJECTED' }), false],
  ])('announces the saved availability (%#)', async (saved, available) => {
    const { gateway, to, emit } = setup(saved);
    await gateway.technicianAvailabilityChanged('technician-1');
    expect(to).toHaveBeenCalledWith([`technician-list:${category}`]);
    expect(emit).toHaveBeenCalledWith('technicians:availability', {
      technicianId: 'technician-1',
      available,
    });
  });

  it('says nothing for someone without services, and never throws', async () => {
    const { gateway, emit } = setup(profile({ categories: [] }));
    await gateway.technicianAvailabilityChanged('technician-1');
    expect(emit).not.toHaveBeenCalled();
    const broken = setup(profile());
    broken.to.mockImplementation(() => {
      throw new Error('down');
    });
    await expect(
      broken.gateway.technicianAvailabilityChanged('technician-1'),
    ).resolves.toBeUndefined();
  });
});
