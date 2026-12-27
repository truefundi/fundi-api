import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsLatitude,
  IsLongitude,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class ChatReplyDto {
  /** The message this one answers. */
  @IsOptional()
  @IsUUID()
  replyToMessageId?: string;
}

export class PostChatLocationDto extends ChatReplyDto {
  @IsLatitude()
  latitude!: number;

  @IsLongitude()
  longitude!: number;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(300)
  address?: string;
}

export class PostChatContactDto extends ChatReplyDto {
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  name!: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(5)
  @Matches(/^\+?[\d\s().-]{3,30}$/, {
    each: true,
    message: 'Each phone number must be a valid number.',
  })
  phoneNumbers!: string[];
}

export class ChatReactionDto {
  // One emoji: a flag, a keycap, or a picture with its skin tone and joiners.
  @IsString()
  @MaxLength(32)
  @Matches(
    /^(?:\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3|\p{Extended_Pictographic}[\p{Emoji_Modifier}\uFE0F]*(?:\u200D\p{Extended_Pictographic}[\p{Emoji_Modifier}\uFE0F]*)*)$/u,
    { message: 'React with a single emoji.' },
  )
  emoji!: string;
}
