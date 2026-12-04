import { Module } from '@nestjs/common';
import { RetrievalModule } from '../retrieval/retrieval.module';
import { KnowledgeController } from './knowledge.controller';
import { KmUploadService } from './km-upload.service';
import { KmIngestionService } from './km-ingestion.service';

@Module({
  imports: [RetrievalModule],
  controllers: [KnowledgeController],
  providers: [KmUploadService, KmIngestionService],
  exports: [KmUploadService, KmIngestionService],
})
export class KnowledgeModule {}
