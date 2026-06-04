#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { validateConversations } from "../src/core/schema.js";
import { readStoredZip } from "../src/core/zip-writer.js";

const path = process.argv[2];
if (!path) {
  console.error("Usage: node scripts/validate-export.mjs path/to/chatgpt-conversations-export.zip");
  process.exit(2);
}

const decoder = new TextDecoder();
const zip = await readFile(path);
const entries = readStoredZip(zip);
const required = ["conversations.json", "export_manifest.json"];
const missing = required.filter((entry) => !entries.has(entry));

if (missing.length) {
  console.error(`Invalid export: missing ${missing.join(", ")}`);
  process.exit(1);
}

let conversations;
try {
  conversations = JSON.parse(decoder.decode(entries.get("conversations.json")));
} catch (error) {
  console.error(`Invalid conversations.json: ${error.message}`);
  process.exit(1);
}

const schemaErrors = validateConversations(conversations);
if (schemaErrors.length) {
  console.error("Invalid conversations.json:");
  for (const error of schemaErrors) {
    console.error(`- ${error}`);
  }
  process.exit(1);
}

const assetMap = entries.has("conversation_asset_file_names.json")
  ? JSON.parse(decoder.decode(entries.get("conversation_asset_file_names.json")))
  : {};
const errors = entries.has("export_errors.json")
  ? JSON.parse(decoder.decode(entries.get("export_errors.json")))
  : [];

console.log(`${basename(path)} looks valid.`);
console.log(`conversations: ${conversations.length}`);
console.log(`images: ${Object.keys(assetMap).length}`);
console.log(`reported errors: ${errors.length}`);

