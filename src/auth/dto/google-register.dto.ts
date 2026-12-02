import { Transform } from 'class-transformer';
import { IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { PhoneDto } from './phone.dto';
import { FULL_NAME_PATTERN } from '../../common/validation/full-name';
import { FirebaseTokenDto } from './firebase-token.dto';

export class GoogleRegisterDto extends PhoneDto implements FirebaseTokenDto {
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
}
