import { and, eq } from "drizzle-orm";
import type { DB } from "./db";
import { images } from "./db/schema";
import { ApiError, badRequest, notFound } from "./lib/errors";
import { nowIso, randomToken } from "./lib/util";
import { IMAGE_MAX_BYTES } from "./ops/spec";
import { getState } from "./store";

/**
 * Where image bytes live. Workers keep them in an R2 bucket, the Node server in files next to its database.
 * The database only records which images a state has; the bytes are kept here under `<state id>/<image id>`.
 */
export interface ImageStore {
  put(key: string, data: Uint8Array, contentType: string): Promise<void>;
  /** The bytes, or null when nothing is stored under the key. */
  get(key: string): Promise<Uint8Array | null>;
}

/** Workers: an R2 bucket binding. */
export function r2ImageStore(bucket: R2Bucket): ImageStore {
  return {
    async put(key, data, contentType) {
      await bucket.put(key, data, { httpMetadata: { contentType } });
    },
    async get(key) {
      const object = await bucket.get(key);
      return object ? new Uint8Array(await object.arrayBuffer()) : null;
    },
  };
}

/** In memory, for tests. */
export function memoryImageStore(): ImageStore {
  const objects = new Map<string, Uint8Array>();
  return {
    async put(key, data) {
      objects.set(key, data.slice());
    },
    async get(key) {
      return objects.get(key)?.slice() ?? null;
    },
  };
}

/**
 * The image formats accepted, told apart by their first bytes rather than by the Content-Type the client sends.
 * SVG is not among them: it can carry scripts.
 */
const FORMATS: { type: string; matches: (b: Uint8Array) => boolean }[] = [
  { type: "image/png", matches: (b) => startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
  { type: "image/jpeg", matches: (b) => startsWith(b, [0xff, 0xd8, 0xff]) },
  { type: "image/gif", matches: (b) => ascii(b, 0, "GIF87a") || ascii(b, 0, "GIF89a") },
  { type: "image/webp", matches: (b) => ascii(b, 0, "RIFF") && ascii(b, 8, "WEBP") },
];

const startsWith = (b: Uint8Array, prefix: number[]) => prefix.every((x, i) => b[i] === x);
const ascii = (b: Uint8Array, offset: number, text: string) => [...text].every((ch, i) => b[offset + i] === ch.charCodeAt(0));

/** The content type of an accepted image format, or undefined. */
export function imageType(data: Uint8Array): string | undefined {
  return FORMATS.find((f) => f.matches(data))?.type;
}

export type Image = typeof images.$inferSelect;

/** The path an image is served at, for Markdown references. */
export const imagePath = (stateId: string, imageId: string) =>
  `/api/states/${encodeURIComponent(stateId)}/images/${encodeURIComponent(imageId)}`;

const imageKey = (stateId: string, imageId: string) => `${stateId}/${imageId}`;

function requireStore(store: ImageStore | undefined): ImageStore {
  if (!store) {
    throw new ApiError(
      501,
      "images_not_configured",
      "This server has no image storage. Workers need an R2 bucket bound as IMAGES (see the README, Cloudflare Workers + D1).",
    );
  }
  return store;
}

export async function uploadImage(db: DB, store: ImageStore | undefined, stateId: string, data: Uint8Array, actor: string): Promise<Image> {
  const blobs = requireStore(store);
  await getState(db, stateId);
  if (data.byteLength === 0) throw badRequest("The image is empty: send the bytes of a PNG, JPEG, WebP or GIF file as the request body.");
  if (data.byteLength > IMAGE_MAX_BYTES) {
    throw new ApiError(413, "image_too_large", `The image is ${data.byteLength} bytes; the limit is ${IMAGE_MAX_BYTES} bytes (10 MB).`);
  }
  const contentType = imageType(data);
  if (!contentType) {
    throw new ApiError(415, "unsupported_image_type", "Only PNG, JPEG, WebP and GIF images are accepted (not SVG).");
  }
  const id = randomToken(12);
  // The bytes first: a row whose bytes failed to store would be an image that cannot be shown.
  await blobs.put(imageKey(stateId, id), data, contentType);
  const row: Image = { stateId, id, contentType, size: data.byteLength, createdBy: actor, createdAt: nowIso() };
  await db.insert(images).values(row);
  return row;
}

export async function getImage(db: DB, store: ImageStore | undefined, stateId: string, imageId: string): Promise<{ image: Image; data: Uint8Array }> {
  const blobs = requireStore(store);
  const [image] = await db
    .select()
    .from(images)
    .where(and(eq(images.stateId, stateId), eq(images.id, imageId)));
  if (!image) {
    await getState(db, stateId);
    throw new ApiError(404, "image_not_found", `Image "${imageId}" of state "${stateId}" was not found.`);
  }
  const data = await blobs.get(imageKey(stateId, imageId));
  if (!data) throw notFound(`The stored bytes of image "${imageId}"`);
  return { image, data };
}
