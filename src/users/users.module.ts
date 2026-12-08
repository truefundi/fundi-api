import { Module } from '@nestjs/common';
import { UsersService } from './users.service';
import { UsersController } from './users.controller';
import { RolesGuard } from '../auth/roles.guard';
import { FirebaseModule } from '../auth/firebase.module';
import { FirebaseAccountDeletionService } from './firebase-account-deletion.service';

@Module({
  imports: [FirebaseModule],
  controllers: [UsersController],
  providers: [UsersService, RolesGuard, FirebaseAccountDeletionService],
  exports: [UsersService],
})
export class UsersModule {}
