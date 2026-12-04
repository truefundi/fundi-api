import { Transform } from 'class-transformer';
import {
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import {
  normalizeRwandaPhoneNumber,
  RWANDA_PHONE_NUMBER_PATTERN,
} from '../../common/validation/rwanda-phone-number';
import { FULL_NAME_PATTERN } from '../../common/validation/full-name';
import { FirebaseTokenDto } from './firebase-token.dto';

export class GoogleRegisterDto implements FirebaseTokenDto {
  @ApiProperty({
    description:
      'Firebase Authentication ID token issued after Google sign-in.',
  })
  @IsString()
  @MinLength(20)
  @MaxLength(8192)
  idToken!: string;

  @ApiProperty({
    example: 'Prince Example',
    description: 'The customer’s full name.',
    minLength: 2,
    maxLength: 120,
  })
  @IsString()
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim().replace(/\s+/gu, ' ') : value,
  )
  @MinLength(2)
  @MaxLength(120)
  @Matches(FULL_NAME_PATTERN)
  fullName!: string;

  @ApiProperty({
    example: '+250788123456',
    description:
      'Optional Rwandan mobile number. It must be verified before creating a job or applying as a technician.',
    required: false,
    nullable: true,
  })
  @IsOptional()
  @Transform(({ value }) => normalizeRwandaPhoneNumber(value))
  @IsString()
  @MinLength(13)
  @MaxLength(13)
  @Matches(RWANDA_PHONE_NUMBER_PATTERN)
  phoneNumber?: string | null;
}
