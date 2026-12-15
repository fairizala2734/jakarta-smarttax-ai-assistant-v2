import { Module } from '@nestjs/common';
import { HealthController } from './health.controller';
import { RetrievalModule } from '../retrieval/retrieval.module';
import { InferenceModule } from '../inference/inference.module';

@Module({
  imports: [RetrievalModule, InferenceModule],
  controllers: [HealthController],
})
export class HealthModule {}
