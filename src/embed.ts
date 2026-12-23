import { EMBEDDING_DIM, EMBEDDING_MODEL, TRANSFORMERS_CACHE } from "./config.js";

type Extractor = (
  text: string,
  options: { pooling: "mean"; normalize: boolean },
) => Promise<{ data: Float32Array | number[] }>;

let extractorPromise: Promise<Extractor> | null = null;

async function loadExtractor(): Promise<Extractor> {
  const transformers = await import("@xenova/transformers");
  transformers.env.cacheDir = TRANSFORMERS_CACHE;
  transformers.env.allowLocalModels = true;
  // The default quantized ONNX weights were not stable across calls in this
  // environment: the same text could produce a different vector. Unquantized
  // weights stayed consistent, so the demo loads those.
  const pipe = await transformers.pipeline("feature-extraction", EMBEDDING_MODEL, {
    quantized: false,
  });
  return pipe as unknown as Extractor;
}

export async function embed(text: string): Promise<number[]> {
  if (!extractorPromise) {
    extractorPromise = loadExtractor();
  }
  const extractor = await extractorPromise;
  const output = await extractor(text, { pooling: "mean", normalize: true });
  const values = Array.from(output.data);
  if (values.length !== EMBEDDING_DIM) {
    throw new Error(`Expected ${EMBEDDING_DIM}-d embedding, got ${values.length}`);
  }
  return values;
}

export function embeddingText(title: string, body: string, subjectName: string): string {
  return `${subjectName}. ${title}. ${body}`.slice(0, 2000);
}
