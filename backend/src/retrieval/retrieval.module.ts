import { Module } from '@nestjs/common';
import { OnnxEmbeddingService } from './onnx-embedding.service';
import { OnnxRerankerService } from './onnx-reranker.service';
import { HybridSearchService } from './hybrid-search.service';
import { StructuredContextService } from './structured-context.service';
import { RetrievalController } from './retrieval.controller';

@Module({
  controllers: [RetrievalController],
  providers: [
    OnnxEmbeddingService,
    OnnxRerankerService,
    HybridSearchService,
    StructuredContextService,
  ],
  exports: [
    OnnxEmbeddingService,
    OnnxRerankerService,
    HybridSearchService,
    StructuredContextService,
  ],
})
export class RetrievalModule {}
