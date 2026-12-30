import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { AuditModule } from '../audit/audit.module';
import { DatabaseModule } from '../database/database.module';
import { JobsModule } from '../jobs/jobs.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { StorageModule } from '../storage/storage.module';
import { AdminChatController } from './admin-chat.controller';
import { ChatController } from './chat.controller';
import { ChatMediaConverter } from './chat-media-converter.service';
import { ChatGateway } from './chat.gateway';
import { ChatRealtimeModule } from './chat-realtime.module';
import { ChatService } from './chat.service';

@Module({
  imports: [
    JwtModule.register({}),
    DatabaseModule,
    AuditModule,
    JobsModule,
    ChatRealtimeModule,
    NotificationsModule,
    StorageModule,
  ],
  controllers: [ChatController, AdminChatController],
  providers: [ChatService, ChatGateway, ChatMediaConverter],
  exports: [ChatService],
})
export class ChatModule {}
