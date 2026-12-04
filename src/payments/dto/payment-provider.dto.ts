import { ApiProperty } from '@nestjs/swagger';
import { MobilePaymentProvider } from '@prisma/client';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsEnum,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

export class PaymentProviderParamsDto {
  @ApiProperty({ enum: MobilePaymentProvider })
  @IsEnum(MobilePaymentProvider)
  provider!: MobilePaymentProvider;
}

export class UpdatePaymentProviderDto {
  @ApiProperty({ required: false, description: 'Expose this method to customers.' })
  @IsOptional()
  @IsBoolean()
  isEnabled?: boolean;

  @ApiProperty({
    required: false,
    description: 'Enable API mode, or disable it for manual approval.',
  })
  @IsBoolean()
  apiEnabled!: boolean;

  @ApiProperty({ required: false, maxLength: 120 })
  @IsOptional()
  @Transform(({ value }) =>
    typeof value === 'string'
      ? value.trim() === ''
        ? null
        : value.trim()
      : value,
  )
  @IsString()
  @MaxLength(120)
  paymentCode?: string | null;

  @ApiProperty({ required: false, maxLength: 1000 })
  @IsOptional()
  @Transform(({ value }) =>
    typeof value === 'string'
      ? value.trim() === ''
        ? null
        : value.trim()
      : value,
  )
  @IsString()
  @MaxLength(1000)
  instructions?: string | null;
}
