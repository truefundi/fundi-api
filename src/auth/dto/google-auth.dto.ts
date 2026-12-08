import { Transform } from 'class-transformer';
import {
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { FULL_NAME_PATTERN } from '../../common/validation/full-name';

export class GoogleLoginDto {
  @ApiProperty({ description: 'Google OAuth ID token issued for this app.' })
  @IsString()
  @MinLength(20)
  idToken!: string;
}

export class GoogleRegisterDto extends GoogleLoginDto {
  @ApiProperty({
    example: 'Prince Example',
    description: 'The full name to use for the new customer account.',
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
    description: 'Optional phone number. It can be added and verified later.',
    required: false,
  })
  @IsOptional()
  @IsString()
  @Matches(/^\+?[1-9]\d{6,14}$/u)
  phoneNumber?: string;
}
