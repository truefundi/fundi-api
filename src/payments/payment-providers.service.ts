import {
  BadRequestException,
  ConflictException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MobilePaymentProvider, Prisma } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { PrismaService } from '../database/prisma.service';

@Injectable()
export class PaymentProvidersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly audit: AuditService,
  ) {}

  simulationAvailable() {
    const environment = this.config.get<string>(
      'environment',
      process.env.NODE_ENV || 'development',
    );
    return environment === 'development' || environment === 'test';
  }

  assertSimulationAvailable() {
    if (!this.simulationAvailable()) {
      throw new ServiceUnavailableException(
        'Mobile money API payments are simulated only in development/test. Use manual payments until live provider integration is configured.',
      );
    }
  }

  private response(
    provider: MobilePaymentProvider,
    setting?: {
      isEnabled: boolean;
      apiEnabled: boolean;
      paymentCode: string | null;
      instructions: string | null;
      updatedAt: Date;
    },
  ) {
    const apiAvailable = this.simulationAvailable();
    const apiEnabled = setting?.apiEnabled ?? false;
    return {
      provider,
      isEnabled: setting?.isEnabled ?? false,
      apiEnabled,
      mode: apiEnabled && apiAvailable ? 'API' : 'MANUAL',
      apiAvailable,
      executionMode: apiAvailable ? 'SIMULATED' : 'UNAVAILABLE',
      paymentCode: setting?.paymentCode ?? null,
      instructions: setting?.instructions ?? null,
      updatedAt: setting?.updatedAt ?? null,
    };
  }

  async list() {
    const settings = await this.prisma.paymentProviderSetting.findMany();
    return Object.values(MobilePaymentProvider).map((provider) =>
      this.response(
        provider,
        settings.find((row) => row.provider === provider),
      ),
    );
  }

  async listEnabled() {
    return (await this.list()).filter(
      (provider) =>
        provider.isEnabled &&
        (provider.mode === 'API' || Boolean(provider.paymentCode)),
    );
  }

  async update(
    provider: MobilePaymentProvider,
    dto: {
      isEnabled?: boolean;
      apiEnabled?: boolean;
      paymentCode?: string | null;
      instructions?: string | null;
    },
    actorId: string,
  ) {
    if (dto.apiEnabled) this.assertSimulationAvailable();
    return this.prisma.$transaction(async (tx) => {
      // Settings are seeded by the migration. Serialize toggles with payment starts.
      await tx.$queryRaw`SELECT "provider" FROM "payment_provider_settings"
        WHERE "provider"::text = ${provider} FOR UPDATE`;
      const previous = await tx.paymentProviderSetting.findUnique({
        where: { provider },
      });
      const next = {
        isEnabled: dto.isEnabled ?? previous?.isEnabled ?? false,
        apiEnabled: dto.apiEnabled ?? previous?.apiEnabled ?? false,
        paymentCode: dto.paymentCode === undefined
          ? previous?.paymentCode ?? null
          : dto.paymentCode,
        instructions: dto.instructions === undefined
          ? previous?.instructions ?? null
          : dto.instructions,
      };
      const effectiveMode =
        next.apiEnabled && this.simulationAvailable() ? 'API' : 'MANUAL';
      if (next.isEnabled && effectiveMode === 'MANUAL' && !next.paymentCode) {
        throw new BadRequestException(
          'Add the manual payment code before enabling this payment method.',
        );
      }
      const setting = await tx.paymentProviderSetting.upsert({
        where: { provider },
        create: { provider, ...next },
        update: next,
      });
      await this.audit.log(
        {
          entityType: 'PaymentProviderSetting',
          entityId: provider,
          action: 'PAYMENT_MODE_UPDATED',
          actorId,
          fromStatus: previous?.apiEnabled ? 'API' : 'MANUAL',
          toStatus: setting.apiEnabled ? 'API' : 'MANUAL',
          metadata: {
            provider,
            isEnabled: setting.isEnabled,
            apiEnabled: setting.apiEnabled,
            mode: effectiveMode,
          },
        },
        tx,
      );
      return this.response(provider, setting);
    });
  }

  async assertEnabled(
    tx: Prisma.TransactionClient,
    provider: MobilePaymentProvider,
  ) {
    await tx.$queryRaw`SELECT "provider" FROM "payment_provider_settings"
      WHERE "provider"::text = ${provider} FOR SHARE`;
    const setting = await tx.paymentProviderSetting.findUnique({
      where: { provider },
    });
    if (!setting?.isEnabled) {
      throw new ConflictException('This payment method is currently unavailable.');
    }
    return setting;
  }

  async assertMode(
    tx: Prisma.TransactionClient,
    provider: MobilePaymentProvider,
    mode: 'API' | 'MANUAL',
  ) {
    const setting = await this.assertEnabled(tx, provider);
    const effectiveMode =
      setting.apiEnabled && this.simulationAvailable() ? 'API' : 'MANUAL';
    if (effectiveMode !== mode) {
      throw new ConflictException({
        message:
          effectiveMode === 'MANUAL'
            ? 'This provider uses manual payments. Pay externally and submit a claim for admin approval.'
            : 'This provider uses API payments. Enter your phone number and initiate payment.',
        provider,
        mode: effectiveMode,
      });
    }
  }
}
