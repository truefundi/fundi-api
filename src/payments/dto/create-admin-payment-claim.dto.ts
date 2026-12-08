import { IsUUID } from 'class-validator';
import { CreatePaymentClaimDto } from './create-payment-claim.dto';

export class CreateAdminPaymentClaimDto extends CreatePaymentClaimDto {
  @IsUUID('4')
  customerId!: string;
}
