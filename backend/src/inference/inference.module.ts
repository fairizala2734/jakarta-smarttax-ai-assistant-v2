import { Module } from '@nestjs/common';
import { InferenceQueueService } from './inference-queue.service';
import { LlmClientService } from './llm-client.service';

@Module({
  providers: [InferenceQueueService, LlmClientService],
  exports: [InferenceQueueService, LlmClientService],
})
export class InferenceModule {}
