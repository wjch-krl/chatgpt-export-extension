# ChatGPT Conversations Exporter

A personal Chrome extension that exports available ChatGPT conversations into a zip shaped like ChatGPT's data download, focused on `conversations.json` plus image assets.

## Install

1. Open Chrome and go to `chrome://extensions`.
2. Enable **Developer mode**.
3. Choose **Load unpacked**.
4. Select this repository folder.
5. Open `https://chatgpt.com` or `https://chat.openai.com` and make sure you are logged in.

After changing extension files, click **Reload** on the extension in `chrome://extensions`, then reload the ChatGPT tab before running another export.

## Use

1. Click the extension icon while the active tab is ChatGPT.
2. Click **Start export**.
3. Keep the ChatGPT tab open until the popup says the export is ready.
4. Click **Download zip**.

The zip is named like:

```text
chatgpt-conversations-export-YYYY-MM-DD-HHMMSS.zip
```

## Zip Contents

- `conversations.json`: normalized conversation records compatible with the official export shape.
- `conversation_asset_file_names.json`: present when images were downloaded, mapping `<file_id>.dat` to the original image filename.
- `<file_id>.dat`: downloaded image assets.
- `export_manifest.json`: a minimal manifest listing files in the zip.
- `export_errors.json`: present when some conversations or images failed but the rest of the export completed.

The first version omits `chat.html`, `user.json`, `user_settings.json`, and non-image file binaries.

## Validate An Export

```sh
npm test
node scripts/validate-export.mjs path/to/chatgpt-conversations-export-2026-06-04-090807.zip
```

The validator checks the uncompressed zip, parses `conversations.json`, and reports conversation/image/error counts.

## Notes And Limits

- This is a personal-use recovery tool.
- It uses your existing logged-in ChatGPT browser session. It does not ask for or store credentials.
- It starts from private ChatGPT web API endpoint patterns under `/backend-api`. Those endpoints can change.
- Business/workspace accounts are probed with discovered account scope headers. If the debug log says `0 unique conversation(s)`, reload the ChatGPT tab after reloading the extension and try again.
- Conversation details are fetched separately so `mapping`, branches, metadata, and attachments are preserved when available.
- Archived listing candidates are attempted and deduped with normal listings.
- Custom GPT conversations are skipped only when the API exposes clear GPT/Gizmo identifiers; ambiguous records are included.
- Image downloads are best effort. PDFs and other non-image files remain as metadata references in `conversations.json`.
- The zip writer stores files uncompressed to avoid a build step or third-party dependency.
