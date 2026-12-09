import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { UserRole } from '@prisma/client';
import {
  Auth,
  AuthUser,
  CurrentUser,
} from '../common/decorators/auth.decorator';
import { CreateJobRatingDto, UpdateJobRatingDto } from './dto/job-rating.dto';
import { RatingsService } from './ratings.service';

@ApiTags('Job ratings')
@Controller('api/v1/jobs/mine/:jobId')
@Auth(UserRole.CUSTOMER, UserRole.TECHNICIAN)
export class JobRatingsController {
  constructor(private readonly ratings: RatingsService) {}

  @Get('rating-items')
  @ApiOperation({
    summary: 'List rating items for a completed job owned by the caller',
  })
  listItems(
    @CurrentUser() user: AuthUser,
    @Param('jobId', ParseUUIDPipe) jobId: string,
  ) {
    return this.ratings.listItemsForJob(user.id, jobId);
  }

  @Get('rating')
  @ApiOperation({ summary: 'Get the caller’s submitted job rating' })
  getRating(
    @CurrentUser() user: AuthUser,
    @Param('jobId', ParseUUIDPipe) jobId: string,
  ) {
    return this.ratings.getJobRatingForOwner(user.id, jobId);
  }

  @Post('rating')
  @ApiOperation({
    summary: 'Rate the assigned technician for a completed job',
    description:
      'Optional: the job owner may submit one score from 1 to 5 for every active rating item. Submitted ratings are final.',
  })
  submit(
    @CurrentUser() user: AuthUser,
    @Param('jobId', ParseUUIDPipe) jobId: string,
    @Body() dto: CreateJobRatingDto,
  ) {
    return this.ratings.submitJobRating(user.id, jobId, dto);
  }

  @Patch('rating')
  @ApiOperation({
    summary: 'Attempt to change the caller’s rating for a completed job',
    description:
      'Customer-submitted ratings cannot be changed. Only administrators can correct a rating.',
  })
  update(
    @CurrentUser() user: AuthUser,
    @Param('jobId', ParseUUIDPipe) jobId: string,
    @Body() dto: UpdateJobRatingDto,
  ) {
    return this.ratings.updateJobRatingAsOwner(user.id, jobId, dto);
  }
}
