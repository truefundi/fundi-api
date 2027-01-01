import { Transform, Type } from 'class-transformer';
import {
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
} from 'class-validator';
import { JobRequestType } from '@prisma/client';

export class CreatePaymentClaimDto {
  @IsUUID('4')
  serviceCategoryId!: string;

  @IsOptional()
  @IsEnum(JobRequestType)
  requestType?: JobRequestType;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(2_000_000_000)
  amount!: number;

  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim().toUpperCase() : value,
  )
  @IsString()
  @Matches(/^[A-Z0-9][A-Z0-9_]{1,39}$/)
  paymentMethod!: string;

  /** Name on the account the customer paid from. */
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  payerName?: string;

  /** Phone number or reference of the payment; required when there is no payerName. */
  @ValidateIf(
    (dto: CreatePaymentClaimDto) =>
      dto.paymentNumber !== undefined || !dto.payerName,
  )
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  paymentNumber?: string;
}
