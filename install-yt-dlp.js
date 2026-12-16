import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { binary, filename } from "./server/binary.js";

if (!process.env.YT_DLP_PATH) {
  const digest = process.platform === "win32"
    ? "622ed48023cac1daa52a3bf3a6ac38f03514de214b5f0fa069389fd0f6d17e5c"
    : "e8665ed64d6b9172773e812f891fb707a0cb1ee8d9ef4fc1acb00cabee4c5256";
  const verified = bytes => createHash("sha256").update(bytes).digest("hex") === digest;
  const existing = await readFile(binary).catch(() => null);
  if (!existing || !verified(existing)) {
    const url = "https://github.com/yt-dlp/yt-dlp/releases/download/2026.11.23/" + filename;
    const response = await fetch(url, { signal: AbortSignal.timeout(90000) });
    if (!response.ok) throw new Error("yt-dlp download failed: " + response.status);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (!verified(bytes)) throw new Error("yt-dlp SHA-256 mismatch");
    await mkdir(new URL("./bin/", import.meta.url), { recursive: true });
    const temporary = binary + "." + process.pid;
    await writeFile(temporary, bytes, { mode: 0o755, flag: "wx" });
    await rename(temporary, binary);
  }
}
