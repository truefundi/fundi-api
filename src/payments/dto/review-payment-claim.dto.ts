import { Transform } from 'class-transformer';
import { PaymentClaimStatus } from '@prisma/client';
import {
  IsIn,
  IsString,
  MaxLength,
  MinLength,
  ValidateIf,
} from 'class-validator';

export class ReviewPaymentClaimDto {
  @IsIn([PaymentClaimStatus.APPROVED, PaymentClaimStatus.REJECTED])
  status!: PaymentClaimStatus;

  @ValidateIf(
    (dto: ReviewPaymentClaimDto) => dto.status === PaymentClaimStatus.REJECTED,
  )
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(2)
  @MaxLength(500)
  reviewNote?: string;
}
