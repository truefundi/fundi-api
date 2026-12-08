import {
  ExecutionContext,
  INestApplication,
  UnauthorizedException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AuthGuard } from '@nestjs/passport';
import * as request from 'supertest';
import { JobsController } from './jobs.controller';
import { JobsService } from './jobs.service';
import { AuthService } from '../auth/auth.service';

describe('Job phone status endpoint (HTTP)', () => {
  let app: INestApplication;

  const customerId = '0a1b2c3d-0000-4000-8000-000000000001';
  const status = {
    phoneNumber: '+250788123456',
    verified: true,
    verifiedAt: '2026-12-01T10:00:00.000Z',
  };
  const authService = {
    customerJobPhoneStatus: jest.fn(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    authService.customerJobPhoneStatus.mockResolvedValue(status);

    const moduleRef = await Test.createTestingModule({
      controllers: [JobsController],
      providers: [
        { provide: JobsService, useValue: {} },
        { provide: AuthService, useValue: authService },
      ],
    })
      .overrideGuard(AuthGuard('jwt'))
      .useValue({
        canActivate: (context: ExecutionContext) => {
          const req = context.switchToHttp().getRequest<{
            headers: Record<string, string>;
            user?: unknown;
          }>();
          const role = req.headers['x-test-role'];
          if (!role) throw new UnauthorizedException();
          req.user = { userId: customerId, role };
          return true;
        },
      })
      .compile();

    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it('returns the authenticated account status without requesting an OTP', async () => {
    const { body } = await request(app.getHttpServer())
      .get('/api/v1/jobs/phone-verification/status')
      .set('x-test-role', 'CUSTOMER')
      .expect(200);

    expect(body).toEqual(status);
    expect(authService.customerJobPhoneStatus).toHaveBeenCalledWith(
      customerId,
    );
  });

  it('requires authentication', async () => {
    await request(app.getHttpServer())
      .get('/api/v1/jobs/phone-verification/status')
      .expect(401);
  });
});
