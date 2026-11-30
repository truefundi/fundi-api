import { Module } from '@nestjs/common';
import { FirebaseIdentityService } from './firebase-identity.service';

@Module({
  providers: [FirebaseIdentityService],
  exports: [FirebaseIdentityService],
})
export class FirebaseModule {}
