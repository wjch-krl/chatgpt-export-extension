import { normalizeConversation, sortConversations, validateConversations } from "./schema.js";
import { bytesFrom, createZip, stringToBytes } from "./zip-writer.js";

export class ExportBuilder {
  constructor(now = new Date()) {
    this.now = now;
    this.conversations = new Map();
    this.images = new Map();
    this.assetFileNames = {};
    this.errors = [];
  }

  addConversation(conversation) {
    const normalized = normalizeConversation(conversation);
    if (!normalized.id) {
      this.addError({
        phase: "conversation",
        message: "Skipped conversation with no id"
      });
      return false;
    }

    this.conversations.set(normalized.id, normalized);
    return true;
  }

  addImage(image) {
    const fileId = image?.fileId ?? image?.id;
    if (!fileId || !image?.data) {
      this.addError({
        phase: "image",
        id: fileId ?? null,
        message: "Skipped image with missing id or data"
      });
      return false;
    }

    const mimeType = image.mimeType ?? "";
    if (mimeType && !mimeType.startsWith("image/")) {
      return false;
    }

    const path = `${fileId}.dat`;
    if (this.images.has(path)) {
      return false;
    }

    this.images.set(path, bytesFrom(image.data));
    this.assetFileNames[path] = image.fileName ?? image.name ?? defaultImageName(fileId, mimeType);
    return true;
  }

  addError(error) {
    this.errors.push({
      time: new Date().toISOString(),
      ...error,
      message: error?.message ? String(error.message) : "Unknown error"
    });
  }

  getCounts() {
    return {
      conversations: this.conversations.size,
      images: this.images.size,
      errors: this.errors.length
    };
  }

  buildFiles() {
    const conversations = sortConversations([...this.conversations.values()]);
    const validationErrors = validateConversations(conversations);
    if (validationErrors.length) {
      throw new Error(`Generated conversations.json is invalid:\n${validationErrors.join("\n")}`);
    }

    const files = new Map();
    files.set("conversations.json", prettyJson(conversations));

    if (this.images.size > 0) {
      files.set("conversation_asset_file_names.json", prettyJson(this.assetFileNames));
      for (const [path, data] of this.images.entries()) {
        files.set(path, data);
      }
    }

    if (this.errors.length > 0) {
      files.set("export_errors.json", prettyJson(this.errors));
    }

    const manifest = this.createManifest(files);
    files.set("export_manifest.json", manifest);
    return files;
  }

  buildZip() {
    const files = this.buildFiles();
    const entries = [...files.entries()].map(([name, data]) => ({
      name,
      data: typeof data === "string" ? stringToBytes(data) : data,
      date: this.now
    }));

    return createZip(entries);
  }

  createManifest(files) {
    let manifest = "";

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const manifestBytes = stringToBytes(manifest || "{}").byteLength;
      const exportFiles = [...files.entries()]
        .map(([path, data]) => ({
          path,
          size_bytes: dataSize(data)
        }))
        .concat({
          path: "export_manifest.json",
          size_bytes: manifestBytes
        })
        .sort((left, right) => left.path.localeCompare(right.path));

      const logicalFiles = {};
      for (const file of exportFiles) {
        logicalFiles[file.path] = {
          files: [file.path],
          sharded: false
        };
      }

      const nextManifest = prettyJson({
        export_files: exportFiles,
        logical_files: logicalFiles,
        manifest_file: "export_manifest.json",
        version: 1
      });

      if (stringToBytes(nextManifest).byteLength === manifestBytes) {
        return nextManifest;
      }

      manifest = nextManifest;
    }

    return manifest;
  }
}

export function exportFileName(now = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  const stamp = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate())
  ].join("-") + "-" + [
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds())
  ].join("");

  return `chatgpt-conversations-export-${stamp}.zip`;
}

function prettyJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function dataSize(data) {
  return typeof data === "string" ? stringToBytes(data).byteLength : bytesFrom(data).byteLength;
}

function defaultImageName(fileId, mimeType) {
  const extension = mimeType === "image/png" ? "png" : mimeType === "image/webp" ? "webp" : "jpg";
  return `${fileId}.${extension}`;
}

