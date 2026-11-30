import { ApiProperty } from '@nestjs/swagger';
import { IsString, MaxLength, MinLength } from 'class-validator';

export class FirebaseTokenDto {
  @ApiProperty({
    description:
      'Firebase Authentication ID token issued after Google sign-in.',
  })
  @IsString()
  @MinLength(20)
  @MaxLength(8192)
  idToken!: string;
}
