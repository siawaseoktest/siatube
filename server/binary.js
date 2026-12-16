import { fileURLToPath } from "node:url";

export const filename = process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp";
export const binary = process.env.YT_DLP_PATH || fileURLToPath(new URL("../bin/" + filename, import.meta.url));
