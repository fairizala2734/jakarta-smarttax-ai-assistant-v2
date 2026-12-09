import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as ort from 'onnxruntime-node';
import { loadAppConfig } from '../config/env';

type TransformersTokenizer = {
  (
    text: string | string[],
    options?: Record<string, unknown>,
  ): Promise<{
    input_ids: { data: BigInt64Array | number[]; dims: number[] };
    attention_mask: { data: BigInt64Array | number[]; dims: number[] };
    token_type_ids?: { data: BigInt64Array | number[]; dims: number[] };
  }>;
};

@Injectable()
export class OnnxEmbeddingService implements OnModuleInit {
  private readonly logger = new Logger(OnnxEmbeddingService.name);
  private session: ort.InferenceSession | null = null;
  private tokenizer: TransformersTokenizer | null = null;
  private inputNames = new Set<string>();
  private loadMs = 0;
  private initError: string | null = null;
  private isBgeModel = false;
  private modelLabel = 'intfloat/multilingual-e5-small (ONNX INT8)';

  async onModuleInit(): Promise<void> {
    const cfg = loadAppConfig();
    if (cfg.aiProfile === 'original' && process.env.EMBEDDING_SIDECAR_URL) {
      this.logger.log(
        `Original profile detected; using GPU embedding sidecar at ${process.env.EMBEDDING_SIDECAR_URL}`,
      );
      return;
    }

    const start = Date.now();
    try {
      const modelDir = cfg.embeddingModelDir;
      const candidates = [
        path.join(modelDir, 'onnx', 'model_int8_avx2.onnx'),
        path.join(modelDir, 'onnx', 'model_int8.onnx'),
        path.join(modelDir, 'onnx', 'model_quantized.onnx'),
        path.join(modelDir, 'onnx', 'model.onnx'),
        path.join(modelDir, 'model_int8.onnx'),
        path.join(modelDir, 'model.onnx'),
      ];
      const modelPath = candidates.find((p) => fs.existsSync(p)) || candidates[candidates.length - 1];

      if (!fs.existsSync(modelPath)) {
        throw new Error(`ONNX embedding model not found in ${modelDir}`);
      }

      this.isBgeModel = /bge/i.test(path.basename(modelDir));
      this.modelLabel = this.isBgeModel
        ? `BAAI/bge-m3 (ONNX INT8, ${cfg.embeddingDim}-dim)`
        : `intfloat/multilingual-e5-small (ONNX INT8, ${cfg.embeddingDim}-dim)`;

      const transformers = await (Function(
        'return import("@huggingface/transformers")',
      )() as Promise<{
        env: { allowLocalModels: boolean; allowRemoteModels: boolean; localModelPath: string };
        AutoTokenizer: {
          from_pretrained: (
            id: string,
            opts: Record<string, unknown>,
          ) => Promise<TransformersTokenizer>;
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
      this.logger.log(
        `ONNX Embedding loaded: ${this.modelLabel} (${path.basename(modelPath)}) in ${this.loadMs}ms`,
      );
    } catch (err) {
      this.initError = err instanceof Error ? err.message : String(err);
      this.logger.error(`Failed to initialize ONNX Embedding: ${this.initError}`);
    }
  }

  isReady(): boolean {
    const cfg = loadAppConfig();
    if (cfg.aiProfile === 'original' && process.env.EMBEDDING_SIDECAR_URL) {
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

  async embedQuery(text: string): Promise<number[]> {
    const vectors = await this.embedBatch([text], true);
    return vectors[0];
  }

  async embedPassages(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const results: number[][] = [];
    const batchSize = 8;

    // Windowed embedding for long passages (> 1800 chars): embed head + tail overlap and L2-normalize average
    const expanded: string[] = [];
    const owners: number[] = [];
    texts.forEach((t, idx) => {
      if (t.length > 1800) {
        expanded.push(t.slice(0, 1600));
        owners.push(idx);
        expanded.push(t.slice(Math.max(0, t.length - 1600)));
        owners.push(idx);
      } else {
        expanded.push(t);
        owners.push(idx);
      }
    });

    const rawVectors: number[][] = [];
    for (let i = 0; i < expanded.length; i += batchSize) {
      const slice = expanded.slice(i, i + batchSize);
      const batchVectors = await this.embedBatch(slice, false);
      rawVectors.push(...batchVectors);
    }

    const grouped = new Map<number, number[][]>();
    rawVectors.forEach((vec, i) => {
      const owner = owners[i];
      const list = grouped.get(owner) || [];
      list.push(vec);
      grouped.set(owner, list);
    });

    for (let idx = 0; idx < texts.length; idx++) {
      const vecs = grouped.get(idx) || [];
      if (vecs.length === 1) {
        results.push(vecs[0]);
      } else {
        const dim = vecs[0].length;
        const avg = new Array<number>(dim).fill(0);
        for (const v of vecs) {
          for (let d = 0; d < dim; d++) avg[d] += v[d];
        }
        let normSq = 0;
        for (let d = 0; d < dim; d++) {
          avg[d] /= vecs.length;
          normSq += avg[d] * avg[d];
        }
        const norm = Math.max(Math.sqrt(normSq), 1e-12);
        results.push(avg.map((x) => Number((x / norm).toFixed(6))));
      }
    }

    return results;
  }

  private async embedBatch(texts: string[], isQuery: boolean): Promise<number[][]> {
    if (!this.session || !this.tokenizer) {
      throw new Error(
        `ONNX embedding engine not ready: ${this.initError || 'uninitialized'}`,
      );
    }

    // E5 models require 'query: ' / 'passage: ' prefixes; BGE-M3 takes raw text directly
    const prepared = this.isBgeModel
      ? texts
      : texts.map((t) => `${isQuery ? 'query: ' : 'passage: '}${t}`);

    const encoded = await this.tokenizer(prepared, {
      padding: true,
      truncation: true,
      max_length: 512,
      return_tensor: true,
    });

    const feeds: Record<string, ort.Tensor> = {};
    const toInt64 = (arr: BigInt64Array | number[]) =>
      arr instanceof BigInt64Array ? arr : BigInt64Array.from(arr.map((v) => BigInt(v)));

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
    const preferredKey =
      this.session.outputNames.find((n) => n === 'sentence_embedding' || n === 'dense_vecs') ||
      this.session.outputNames[0];
    const hiddenTensor = output[preferredKey];
    const hidden = hiddenTensor.data as Float32Array;
    const dims = hiddenTensor.dims;

    // 2D pooled output [batchSize, dim] (e.g. sentence_embedding / dense_vecs)
    if (dims.length === 2) {
      const [batchSize, dim] = dims;
      const vectors: number[][] = [];
      for (let b = 0; b < batchSize; b++) {
        const offset = b * dim;
        let normSq = 0;
        for (let d = 0; d < dim; d++) normSq += hidden[offset + d] * hidden[offset + d];
        const norm = Math.max(Math.sqrt(normSq), 1e-12);
        const out = new Array<number>(dim);
        for (let d = 0; d < dim; d++) out[d] = Number((hidden[offset + d] / norm).toFixed(6));
        vectors.push(out);
      }
      return vectors;
    }

    // 3D token hidden states [batchSize, seqLen, dim]:
    // BGE-M3 uses CLS pooling (token index 0); E5 uses attention-masked mean pooling.
    const [batchSize, seqLen, dim] = dims;
    const mask = encoded.attention_mask.data;

    const vectors: number[][] = [];
    for (let b = 0; b < batchSize; b++) {
      const vec = new Float64Array(dim);
      if (this.isBgeModel) {
        const clsOffset = b * seqLen * dim;
        for (let d = 0; d < dim; d++) vec[d] = hidden[clsOffset + d];
      } else {
        let maskSum = 0;
        for (let s = 0; s < seqLen; s++) {
          const m = Number(mask[b * seqLen + s]);
          if (m === 0) continue;
          maskSum += m;
          const offset = (b * seqLen + s) * dim;
          for (let d = 0; d < dim; d++) {
            vec[d] += hidden[offset + d] * m;
          }
        }
        const denom = Math.max(maskSum, 1e-12);
        for (let d = 0; d < dim; d++) vec[d] /= denom;
      }
      let normSq = 0;
      for (let d = 0; d < dim; d++) normSq += vec[d] * vec[d];
      const norm = Math.max(Math.sqrt(normSq), 1e-12);
      const out = new Array<number>(dim);
      for (let d = 0; d < dim; d++) {
        out[d] = Number((vec[d] / norm).toFixed(6));
      }
      vectors.push(out);
    }

    return vectors;
  }
}
