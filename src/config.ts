import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const DATABASE_URL =
  process.env.DATABASE_URL ??
  "postgres://signal:signal@localhost:54329/signal_memory";

export const TRANSFORMERS_CACHE =
  process.env.TRANSFORMERS_CACHE ?? path.join(root, ".cache", "transformers");

export const EMBEDDING_MODEL = "Xenova/all-MiniLM-L6-v2";
export const EMBEDDING_DIM = 384;

/** Demo default only. Cnvrted's guide says there is no universal freshness window. */
export const STALE_AFTER_DAYS = 14;

export const MERGE_SIMILARITY_WITH_FTS = 0.78;
export const MERGE_SIMILARITY_STRONG = 0.88;
export const REPOST_SIMILARITY = 0.9;
export const CLOSE_SIMILARITY = 0.72;
