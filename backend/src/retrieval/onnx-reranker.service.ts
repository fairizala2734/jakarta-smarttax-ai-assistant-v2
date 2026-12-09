import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as ort from 'onnxruntime-node';
import { loadAppConfig } from '../config/env';

type PairTokenizer = {
  (
    text: string[],
    options?: Record<string, unknown>,
  ): Promise<{
    input_ids: { data: BigInt64Array | number[]; dims: number[] };
    attention_mask: { data: BigInt64Array | number[]; dims: number[] };
    token_type_ids?: { data: BigInt64Array | number[]; dims: number[] };
  }>;
};

@Injectable()
export class OnnxRerankerService implements OnModuleInit {
  private readonly logger = new Logger(OnnxRerankerService.name);
  private session: ort.InferenceSession | null = null;
  private tokenizer: PairTokenizer | null = null;
  private inputNames = new Set<string>();
  private loadMs = 0;
  private initError: string | null = null;
  private modelLabel = 'madebyaris/rerank-indonesia (ONNX)';

  async onModuleInit(): Promise<void> {
    const cfg = loadAppConfig();
    if (cfg.aiProfile === 'original' && process.env.RERANKER_SIDECAR_URL) {
      this.logger.log(
        `Original profile detected; using GPU reranker sidecar at ${process.env.RERANKER_SIDECAR_URL}`,
      );
      return;
    }

    const start = Date.now();
    try {
      const modelDir = cfg.rerankerModelDir;
      const candidates = [
        path.join(modelDir, 'onnx', 'model_int8.onnx'),
        path.join(modelDir, 'onnx', 'model_quantized.onnx'),
        path.join(modelDir, 'onnx', 'model.onnx'),
        path.join(modelDir, 'model_int8.onnx'),
        path.join(modelDir, 'model.onnx'),
      ];
      const modelPath = candidates.find((p) => fs.existsSync(p)) || candidates[candidates.length - 1];
      if (!fs.existsSync(modelPath)) {
        throw new Error(`ONNX reranker model not found in ${modelDir}`);
      }

      this.modelLabel = /bge/i.test(path.basename(modelDir))
        ? 'BAAI/bge-reranker-v2-m3 (ONNX INT8)'
        : 'madebyaris/rerank-indonesia (ONNX)';

      const transformers = await (Function(
        'return import("@huggingface/transformers")',
      )() as Promise<{
        env: { allowLocalModels: boolean; allowRemoteModels: boolean; localModelPath: string };
        AutoTokenizer: {
          from_pretrained: (
            id: string,
            opts: Record<string, unknown>,
          ) => Promise<PairTokenizer>;
        };
      }>);

      transformers.env.allowLocalModels = true;
      transformers.env.allowRemoteModels = false;
      transformers.env.localModelPath = path.dirname(modelDir);

      const folderName = path.basename(modelDir);
      this.tokenizer = await transformers.AutoTokenizer.from_pretrained(folderName, {
        local_files_only: true,
      });

      const liteThreads = Math.min(6, Math.max(1, os.cpus().length));
      this.session = await ort.InferenceSession.create(modelPath, {
        executionProviders: ['cpu'],
        intraOpNumThreads: cfg.aiProfile === 'original' ? 8 : liteThreads,
        interOpNumThreads: 1,
      });
      this.inputNames = new Set(this.session.inputNames);
      this.loadMs = Date.now() - start;
      this.logger.log(`ONNX Reranker loaded: ${this.modelLabel} (${path.basename(modelPath)}) in ${this.loadMs}ms`);
    } catch (err) {
      this.initError = err instanceof Error ? err.message : String(err);
      this.logger.error(`Failed to initialize ONNX Reranker: ${this.initError}`);
    }
  }

  isReady(): boolean {
    const cfg = loadAppConfig();
    if (cfg.aiProfile === 'original' && process.env.RERANKER_SIDECAR_URL) {
      return true;
    }
    return Boolean(this.session && this.tokenizer);
  }

  getTelemetry() {
    return {
      ready: this.isReady(),
      model: this.modelLabel,
      load_ms: this.loadMs,
      error: this.initError,
    };
  }

  async rerank(
    query: string,
    candidates: Array<{ id: string; text: string }>,
  ): Promise<Map<string, number>> {
    const scores = new Map<string, number>();
    if (!this.session || !this.tokenizer || candidates.length === 0) {
      return scores;
    }

    const capped = candidates.slice(0, 24);
    const batchSize = 4;
    const toInt64 = (arr: BigInt64Array | number[]) =>
      arr instanceof BigInt64Array ? arr : BigInt64Array.from(arr.map((v) => BigInt(v)));

    for (let i = 0; i < capped.length; i += batchSize) {
      const slice = capped.slice(i, i + batchSize);
      const queries = slice.map(() => query);
      const texts = slice.map((c) => c.text.slice(0, 1500));

      const encoded = await this.tokenizer(queries, {
        text_pair: texts,
        padding: true,
        truncation: true,
        max_length: 512,
        return_tensor: true,
      });

      const feeds: Record<string, ort.Tensor> = {};
      if (this.inputNames.has('input_ids')) {
        feeds.input_ids = new ort.Tensor(
          'int64',
          toInt64(encoded.input_ids.data),
          encoded.input_ids.dims,
        );
      }
      if (this.inputNames.has('attention_mask')) {
        feeds.attention_mask = new ort.Tensor(
          'int64',
          toInt64(encoded.attention_mask.data),
          encoded.attention_mask.dims,
        );
      }
      if (this.inputNames.has('token_type_ids')) {
        const ttiData = encoded.token_type_ids
          ? toInt64(encoded.token_type_ids.data)
          : new BigInt64Array(encoded.input_ids.data.length);
        feeds.token_type_ids = new ort.Tensor(
          'int64',
          ttiData,
          encoded.token_type_ids ? encoded.token_type_ids.dims : encoded.input_ids.dims,
        );
      }

      const output = await this.session.run(feeds);
      const logits = output[this.session.outputNames[0]].data as Float32Array;

      for (let j = 0; j < slice.length; j++) {
        scores.set(slice[j].id, Number(logits[j]));
      }
    }

    return scores;
  }
}
