import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { ExportBuilder, exportFileName } from "../src/core/export-builder.js";
import { normalizeConversation, validateConversations } from "../src/core/schema.js";
import { readStoredZip } from "../src/core/zip-writer.js";

const fixture = JSON.parse(
  await readFile(new URL("./fixtures/conversation-with-image.json", import.meta.url), "utf8")
);

test("normalizes export-compatible top-level conversation fields", () => {
  const normalized = normalizeConversation({
    id: "conv_123",
    title: "Hello",
    create_time: 10,
    update_time: 20,
    current_node: "root",
    mapping: {
      root: {
        message: null
      }
    },
    extra_field: "ignored"
  });

  assert.equal(normalized.id, "conv_123");
  assert.equal(normalized.conversation_id, "conv_123");
  assert.equal(normalized.is_archived, false);
  assert.equal(normalized.is_read_only, null);
  assert.deepEqual(Object.keys(normalized.mapping.root), ["id", "message", "parent"]);
  assert.equal("extra_field" in normalized, false);
});

test("validates required conversation and mapping fields", () => {
  assert.deepEqual(validateConversations([normalizeConversation(fixture)]), []);
  assert.match(validateConversations([{ id: "x", mapping: null }]).join("\n"), /missing conversation_id/);
});

test("builds an official-shape zip with conversations, image map, assets, manifest, and errors", () => {
  const builder = new ExportBuilder(new Date("2026-06-04T10:20:30Z"));
  assert.equal(builder.addConversation(fixture), true);
  assert.equal(builder.addImage({
    fileId: "file_test_image_001",
    fileName: "example.png",
    mimeType: "image/png",
    data: new Uint8Array([137, 80, 78, 71])
  }), true);
  builder.addError({ phase: "test", id: "x", message: "sanitized failure" });

  const zip = builder.buildZip();
  const entries = readStoredZip(zip);

  assert.equal(entries.has("conversations.json"), true);
  assert.equal(entries.has("conversation_asset_file_names.json"), true);
  assert.equal(entries.has("file_test_image_001.dat"), true);
  assert.equal(entries.has("export_errors.json"), true);
  assert.equal(entries.has("export_manifest.json"), true);

  const decoder = new TextDecoder();
  const conversations = JSON.parse(decoder.decode(entries.get("conversations.json")));
  const assetNames = JSON.parse(decoder.decode(entries.get("conversation_asset_file_names.json")));
  const manifest = JSON.parse(decoder.decode(entries.get("export_manifest.json")));

  assert.equal(conversations[0].id, "conv_test_001");
  assert.equal(conversations[0].mapping["client-created-root"].message, null);
  assert.equal(assetNames["file_test_image_001.dat"], "example.png");
  assert.equal(manifest.logical_files["conversations.json"].sharded, false);
});

test("uses timestamped export filenames", () => {
  assert.equal(
    exportFileName(new Date(2026, 5, 4, 9, 8, 7)),
    "chatgpt-conversations-export-2026-06-04-090807.zip"
  );
});

