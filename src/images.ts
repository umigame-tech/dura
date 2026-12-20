import { and, desc, eq } from "drizzle-orm";
import type { DB } from "./db";
import { images } from "./db/schema";
import { ApiError, badRequest, notFound, tooLarge } from "./lib/errors";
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
  /** Removes the bytes under the key, if any. */
  delete(key: string): Promise<void>;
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
    async delete(key) {
      await bucket.delete(key);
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
    async delete(key) {
      objects.delete(key);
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

/** The Markdown that shows an image. Brackets, backslashes and line breaks in the alt text would end it early. */
export const imageMarkdown = (image: Image, alt = "image") =>
  `![${alt.replace(/[[\]\\\s]+/g, " ").trim() || "image"}](${imagePath(image.stateId, image.id)})`;

const imageNotFound = (stateId: string, imageId: string) =>
  new ApiError(404, "image_not_found", `Image "${imageId}" of state "${stateId}" was not found.`);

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
  if (data.byteLength > IMAGE_MAX_BYTES) throw tooLarge(IMAGE_MAX_BYTES);
  const contentType = imageType(data);
  if (!contentType) {
    throw new ApiError(415, "unsupported_image_type", "Only PNG, JPEG, WebP and GIF images are accepted (not SVG).");
  }
  const id = randomToken(12);
  // The bytes first: a row whose bytes failed to store would be an image that cannot be shown.
  const key = imageKey(stateId, id);
  await blobs.put(key, data, contentType);
  const row: Image = { stateId, id, contentType, size: data.byteLength, createdBy: actor, createdAt: nowIso() };
  try {
    await db.insert(images).values(row);
  } catch (err) {
    // Without its row nothing can reach the bytes, so do not leave them behind.
    await blobs.delete(key).catch((e: unknown) => console.error("Could not remove the bytes of an image that failed to record", e));
    throw err;
  }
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
    throw imageNotFound(stateId, imageId);
  }
  const data = await blobs.get(imageKey(stateId, imageId));
  if (!data) throw notFound(`The stored bytes of image "${imageId}"`);
  return { image, data };
}

/** A state's images, newest first. */
export async function listImages(db: DB, stateId: string): Promise<Image[]> {
  await getState(db, stateId);
  return db.select().from(images).where(eq(images.stateId, stateId)).orderBy(desc(images.createdAt), desc(images.id));
}

/**
 * Deletes an image for good. Only the human does this, from the web UI, for an image uploaded by mistake:
 * Markdown that still shows it then shows a broken image. Resolves to whether the stored bytes were removed too.
 */
export async function deleteImage(db: DB, store: ImageStore | undefined, stateId: string, imageId: string): Promise<{ bytesRemoved: boolean }> {
  const blobs = requireStore(store);
  const [image] = await db
    .delete(images)
    .where(and(eq(images.stateId, stateId), eq(images.id, imageId)))
    .returning();
  if (!image) {
    await getState(db, stateId);
    throw imageNotFound(stateId, imageId);
  }
  // The row first: a row without bytes would list an image that cannot be shown. Bytes left behind by a failed
  // delete can no longer be reached through dura, but the human is told, since they may have wanted them gone.
  try {
    await blobs.delete(imageKey(stateId, imageId));
    return { bytesRemoved: true };
  } catch (e) {
    console.error(`Could not remove the stored bytes of deleted image ${imageKey(stateId, imageId)}`, e);
    return { bytesRemoved: false };
  }
}
