import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { Readable } from "node:stream";
import type { Request, Response } from "express";
import { getDataDir } from "./db.ts";

export function getCasDir(): string {
  const dir = path.join(getDataDir(), "cas");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getBlobPath(sha256: string): string | null {
  const cleanHash = sha256.toLowerCase().replace(/[^a-f0-9]/g, "");
  if (cleanHash.length !== 64) return null;
  const filePath = path.join(getCasDir(), cleanHash);
  return fs.existsSync(filePath) ? filePath : null;
}

export function hasBlob(sha256: string): boolean {
  return getBlobPath(sha256) !== null;
}

export async function computeFileHashAndStore(tempPath: string): Promise<{ sha256: string; size: number }> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(tempPath);
    let size = 0;

    stream.on("data", chunk => {
      size += chunk.length;
      hash.update(chunk);
    });

    stream.on("error", err => reject(err));
    stream.on("end", () => {
      const sha256 = hash.digest("hex");
      const targetPath = path.join(getCasDir(), sha256);

      if (!fs.existsSync(targetPath)) {
        // Move or copy to target CAS location
        try {
          fs.renameSync(tempPath, targetPath);
        } catch {
          fs.copyFileSync(tempPath, targetPath);
          try { fs.unlinkSync(tempPath); } catch {}
        }
      } else {
        // Already exists in CAS (deduplication)
        try { fs.unlinkSync(tempPath); } catch {}
      }

      resolve({ sha256, size });
    });
  });
}

export async function storeBufferAsBlob(buffer: Buffer): Promise<{ sha256: string; size: number }> {
  const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");
  const targetPath = path.join(getCasDir(), sha256);
  if (!fs.existsSync(targetPath)) {
    fs.writeFileSync(targetPath, buffer);
  }
  return { sha256, size: buffer.length };
}

export async function verifyBlob(sha256: string): Promise<boolean> {
  const blobPath = getBlobPath(sha256);
  if (!blobPath) return false;

  return new Promise(resolve => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(blobPath);
    stream.on("data", chunk => hash.update(chunk));
    stream.on("error", () => resolve(false));
    stream.on("end", () => {
      const calculated = hash.digest("hex");
      resolve(calculated.toLowerCase() === sha256.toLowerCase());
    });
  });
}

export function streamBlob(
  req: Request,
  res: Response,
  sha256: string,
  mimeType: string,
  downloadName?: string,
  asAttachment = false
) {
  const blobPath = getBlobPath(sha256);
  if (!blobPath) {
    return res.status(404).json({ error: "Blob not found in local CAS storage." });
  }

  const stat = fs.statSync(blobPath);
  const totalSize = stat.size;
  const disposition = asAttachment ? "attachment" : "inline";
  const filename = downloadName ? encodeURIComponent(downloadName) : sha256;

  // Content-addressed blobs are immutable: enable aggressive client caching to save LAN bandwidth across 20+ devices
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
  res.setHeader("Content-Type", mimeType || "application/octet-stream");
  res.setHeader("Content-Disposition", `${disposition}; filename*=UTF-8''${filename}`);

  const range = req.headers.range;
  if (range) {
    const match = /bytes=(\d*)-(\d*)/.exec(range);
    if (!match) {
      return res.status(416).setHeader("Content-Range", `bytes */${totalSize}`).end();
    }
    const start = match[1] ? parseInt(match[1], 10) : 0;
    const end = match[2] ? parseInt(match[2], 10) : totalSize - 1;

    if (start > end || start >= totalSize || end >= totalSize) {
      return res.status(416).setHeader("Content-Range", `bytes */${totalSize}`).end();
    }

    res.status(206);
    res.setHeader("Content-Range", `bytes ${start}-${end}/${totalSize}`);
    res.setHeader("Content-Length", end - start + 1);

    const stream = fs.createReadStream(blobPath, { start, end, highWaterMark: 256 * 1024 });
    stream.pipe(res);
  } else {
    res.status(200);
    res.setHeader("Content-Length", totalSize);
    const stream = fs.createReadStream(blobPath, { highWaterMark: 256 * 1024 });
    stream.pipe(res);
  }
}
