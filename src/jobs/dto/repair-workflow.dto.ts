import { Transform, Type } from 'class-transformer';
import { JobSettlementMethod } from '@prisma/client';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

export class RepairQuoteLineDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  label!: string;

  @IsInt()
  @Min(1)
  @Max(1000)
  quantity!: number;

  @IsInt()
  @Min(0)
  @Max(1_000_000_000)
  unitPrice!: number;
}

export class SubmitRepairQuoteDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(3)
  @MaxLength(2000)
  diagnosis!: string;

  @IsArray()
  @ArrayMaxSize(100)
  @IsOptional()
  @ValidateNested({ each: true })
  @Type(() => RepairQuoteLineDto)
  parts?: RepairQuoteLineDto[];

  @IsInt()
  @Min(0)
  @Max(1_000_000_000)
  labour!: number;
}

export class SubmitAdditionalWorkDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(3)
  @MaxLength(2000)
  reason!: string;

  @IsArray()
  @ArrayMaxSize(100)
  @IsOptional()
  @ValidateNested({ each: true })
  @Type(() => RepairQuoteLineDto)
  parts?: RepairQuoteLineDto[];

  @IsInt()
  @Min(0)
  @Max(1_000_000_000)
  labour!: number;
}

export class RespondToWorkProposalDto {
  @IsBoolean()
  approved!: boolean;
}

export class RecordRepairSettlementDto {
  @IsEnum(JobSettlementMethod)
  method!: JobSettlementMethod;

  @IsInt()
  @Min(0)
  @Max(1_000_000_000)
  amount!: number;
}
