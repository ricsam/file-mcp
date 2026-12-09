/**
 * Content-addressed blob storage on the local filesystem (DATA_DIR/blobs/ab/cd/<sha256>).
 * Identical content is stored once. Writes stream into DATA_DIR/tmp (same filesystem), are fsynced and then
 * renamed into place, so a blob path either holds complete content or does not exist.
 * The blobs table records known blobs; versions reference them. Unreferenced blobs are removed by the files
 * module's garbage collector after a grace period (see server/files), through collect().
 *
 * Pinning: put()/putFile()/putBytes() return with the hash pinned, so the collector cannot remove the blob
 * before the caller has recorded it and inserted the version that references it. Always call release(sha256)
 * afterwards (in a finally block). The server is a single process, so in-memory pins are sufficient.
 */
import { mkdir, open, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { ApiError } from "./http";
import { type DB, now } from "./db";

const SHA256 = /^[0-9a-f]{64}$/;

export interface StoredBlob {
  sha256: string;
  size: number;
}

export class BlobStore {
  readonly root: string;
  readonly tmp: string;
  private readonly pins = new Map<string, number>();
  private readonly deleting = new Map<string, Promise<void>>();

  constructor(dataDir: string) {
    this.root = join(dataDir, "blobs");
    this.tmp = join(dataDir, "tmp");
  }

  async init() {
    await mkdir(this.root, { recursive: true });
    await mkdir(this.tmp, { recursive: true });
  }

  path(sha256: string): string {
    if (!SHA256.test(sha256)) throw new Error("Invalid blob hash");
    return join(this.root, sha256.slice(0, 2), sha256.slice(2, 4), sha256);
  }

  file(sha256: string) {
    return Bun.file(this.path(sha256));
  }

  async exists(sha256: string): Promise<boolean> {
    try {
      await stat(this.path(sha256));
      return true;
    } catch {
      return false;
    }
  }

  tempPath(): string {
    return join(this.tmp, `${crypto.randomUUID()}.part`);
  }

  /**
   * Streams `body` into the store. Throws payload_too_large past maxBytes, and invalid_request when
   * expectedSize is given and does not match. Returns the content hash and size.
   */
  async put(body: ReadableStream<Uint8Array> | null, options: { maxBytes: number; expectedSize?: number }): Promise<StoredBlob> {
    const temp = this.tempPath();
    const handle = await open(temp, "w", 0o600);
    const hasher = new Bun.CryptoHasher("sha256");
    let size = 0;
    try {
      if (body) {
        for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
          size += chunk.byteLength;
          if (size > options.maxBytes) throw new ApiError("payload_too_large", `File exceeds the ${options.maxBytes} byte limit`);
          hasher.update(chunk);
          await handle.write(chunk);
        }
      }
      if (options.expectedSize !== undefined && size !== options.expectedSize)
        throw new ApiError("invalid_request", `Expected ${options.expectedSize} bytes but received ${size}`);
      await handle.sync();
    } catch (error) {
      await handle.close().catch(() => {});
      await rm(temp, { force: true });
      throw error;
    }
    await handle.close();
    const sha256 = hasher.digest("hex");
    await this.adopt(temp, sha256);
    return { sha256, size };
  }

  /**
   * Hashes a complete file (e.g. an assembled chunked upload) and moves it into the store. When `expectedSha256` is
   * given and differs, it throws invalid_request and leaves the file where it is (the caller owns it).
   */
  async putFile(path: string, options: { expectedSha256?: string } = {}): Promise<StoredBlob> {
    const hasher = new Bun.CryptoHasher("sha256");
    let size = 0;
    for await (const chunk of Bun.file(path).stream() as unknown as AsyncIterable<Uint8Array>) {
      hasher.update(chunk);
      size += chunk.byteLength;
    }
    const sha256 = hasher.digest("hex");
    if (options.expectedSha256 !== undefined && options.expectedSha256.toLowerCase() !== sha256)
      throw new ApiError("invalid_request", "The content does not match the expected sha256", { expected: options.expectedSha256.toLowerCase(), actual: sha256 });
    await this.adopt(path, sha256);
    return { sha256, size };
  }

  /** Stores a small in-memory buffer (copies, generated text). */
  async putBytes(bytes: Uint8Array): Promise<StoredBlob> {
    return this.put(new Blob([bytes as Uint8Array<ArrayBuffer>]).stream(), { maxBytes: bytes.byteLength });
  }

  private async adopt(temp: string, sha256: string) {
    // Wait for an in-flight collection of the same content, then pin before checking existence.
    while (this.deleting.has(sha256)) await this.deleting.get(sha256);
    this.pins.set(sha256, (this.pins.get(sha256) ?? 0) + 1);
    try {
      const target = this.path(sha256);
      if (await this.exists(sha256)) {
        await rm(temp, { force: true });
        return;
      }
      await mkdir(join(this.root, sha256.slice(0, 2), sha256.slice(2, 4)), { recursive: true });
      await rename(temp, target);
    } catch (error) {
      this.release(sha256);
      await rm(temp, { force: true });
      throw error;
    }
  }

  /** Unpins a hash returned by put()/putFile()/putBytes() once the referencing version is committed (or abandoned). */
  release(sha256: string) {
    const count = (this.pins.get(sha256) ?? 0) - 1;
    if (count > 0) this.pins.set(sha256, count);
    else this.pins.delete(sha256);
  }

  isPinned(sha256: string): boolean {
    return this.pins.has(sha256);
  }

  /**
   * Removes a blob if it is still unreferenced and unpinned: deletes the row synchronously (so no new version can
   * be committed against it unnoticed), then the file. Returns whether it was removed.
   */
  async collect(db: DB, sha256: string): Promise<boolean> {
    if (this.pins.has(sha256) || this.deleting.has(sha256)) return false;
    const referenced = db.query("SELECT 1 FROM versions WHERE blob_sha256 = ? LIMIT 1").get(sha256);
    if (referenced) return false;
    db.query("DELETE FROM blobs WHERE sha256 = ?").run(sha256);
    const removal = rm(this.path(sha256), { force: true }).finally(() => this.deleting.delete(sha256));
    this.deleting.set(sha256, removal);
    await removal;
    return true;
  }
}

/** Records a stored blob (idempotent). Call in the same transaction that creates the referencing version. */
export function recordBlob(db: DB, blob: StoredBlob) {
  db.query("INSERT OR IGNORE INTO blobs (sha256, size, created_at) VALUES (?, ?, ?)").run(blob.sha256, blob.size, now());
}
