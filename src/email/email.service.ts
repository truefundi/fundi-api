import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createTransport } from 'nodemailer';

@Injectable()
export class EmailService {
  constructor(private readonly config: ConfigService) {}

  async sendPhoneVerificationOtp(email: string, otp: string): Promise<void> {
    const host = this.config.get<string>('email.smtpHost');
    const from = this.config.get<string>('email.from');
    if (!host || !from) {
      throw new ServiceUnavailableException(
        'Email delivery is not configured. Add SMTP settings or update your account email before verifying your phone.',
      );
    }

    const user = this.config.get<string>('email.smtpUser');
    const password = this.config.get<string>('email.smtpPassword');
    const ttlSeconds = this.config.get<number>('otp.ttlSeconds', 300);
    const transport = createTransport({
      host,
      port: this.config.get<number>('email.smtpPort', 587),
      secure: this.config.get<boolean>('email.smtpSecure', false),
      ...(user && password ? { auth: { user, pass: password } } : {}),
    });

    await transport.sendMail({
      from,
      to: email,
      subject: 'Verify your Fundi phone number',
      text: `Your Fundi phone verification code is ${otp}. It expires in ${Math.ceil(ttlSeconds / 60)} minutes.`,
      html: `<p>Your Fundi phone verification code is <strong>${otp}</strong>.</p><p>It expires in ${Math.ceil(ttlSeconds / 60)} minutes. If you did not request this, you can ignore this email.</p>`,
    });
  }
}
