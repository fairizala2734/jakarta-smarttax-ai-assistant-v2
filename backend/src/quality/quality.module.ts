import { Module } from '@nestjs/common';
import {
  AdminChatFeedbackController,
  ChatFeedbackController,
} from './chat-feedback.controller';
import { ChatFeedbackService } from './chat-feedback.service';
import { QualityController } from './quality.controller';
import { QualityRepository } from './quality.repository';
import { QualityService } from './quality.service';

@Module({
  controllers: [QualityController, ChatFeedbackController, AdminChatFeedbackController],
  providers: [QualityRepository, QualityService, ChatFeedbackService],
  exports: [QualityRepository, QualityService, ChatFeedbackService],
})
export class QualityModule {}
