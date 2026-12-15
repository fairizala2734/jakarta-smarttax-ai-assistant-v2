import { Module } from '@nestjs/common';
import { RetrievalModule } from '../retrieval/retrieval.module';
import { InferenceModule } from '../inference/inference.module';
import { KnowledgeController } from './knowledge.controller';
import { KmUploadService } from './km-upload.service';
import { KmIngestionService } from './km-ingestion.service';

@Module({
  imports: [RetrievalModule, InferenceModule],
  controllers: [KnowledgeController],
  providers: [KmUploadService, KmIngestionService],
  exports: [KmUploadService, KmIngestionService],
})
export class KnowledgeModule {}
