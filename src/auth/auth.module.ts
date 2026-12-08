import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { AuthService } from './auth.service';
import { AuthController } from './auth.controller';
import { AdminAuthService } from './admin-auth.service';
import { AdminAuthController } from './admin-auth.controller';
import { TotpCryptoService } from './totp-crypto.service';
import { DevOnlyGuard } from './dev-only.guard';
import { JwtStrategy } from './jwt.strategy';
import { SmsModule } from '../sms/sms.module';
import { UsersModule } from '../users/users.module';
import { FirebaseModule } from './firebase.module';
import { GoogleAuthService } from './google-auth.service';
import { AppleAuthService } from './apple-auth.service';
import { EmailService } from '../email/email.service';

@Module({
  imports: [
    PassportModule.register({ defaultStrategy: 'jwt' }),
    JwtModule.register({}),
    SmsModule,
    UsersModule,
    FirebaseModule,
  ],
  controllers: [AuthController, AdminAuthController],
  providers: [
    AuthService,
    JwtStrategy,
    AdminAuthService,
    TotpCryptoService,
    DevOnlyGuard,
    GoogleAuthService,
    AppleAuthService,
    EmailService,
  ],
  exports: [AuthService, JwtStrategy, TotpCryptoService, PassportModule],
})
export class AuthModule {}
