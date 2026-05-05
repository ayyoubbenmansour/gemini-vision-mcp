#!/usr/bin/env node

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  Tool,
} from "@modelcontextprotocol/sdk/types.js";
import * as fs from "fs";
import * as path from "path";
import * as http from "http";
import * as https from "https";
import { URL } from "url";

const GEMINI_API_KEY = process.env.GEMINI_API_KEY ?? "";
const GEMINI_API_BASE = (
  process.env.GEMINI_API_BASE ?? "https://generativelanguage.googleapis.com"
).replace(/\/+$/, "");
const DEFAULT_MODEL = process.env.GEMINI_DEFAULT_MODEL ?? "gemini-3-flash-preview";

const INLINE_LIMIT_BYTES = 20 * 1024 * 1024;

type Mode = "auto" | "inline" | "file_api";
type Format = "text" | "json";

interface HttpResult {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  bodyText: string;
  bodyBuffer: Buffer;
}

function requestUrl(
  method: string,
  rawUrl: string,
  headers: Record<string, string> = {},
  body?: string | Buffer
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const url = new URL(rawUrl);
    const isHttps = url.protocol === "https:";
    const lib = isHttps ? https : http;

    const options: https.RequestOptions = {
      method,
      hostname: url.hostname,
      port: url.port ? Number(url.port) : isHttps ? 443 : 80,
      path: url.pathname + url.search,
      headers,
    };

    const req = lib.request(options, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const bodyBuffer = Buffer.concat(chunks);
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          bodyText: bodyBuffer.toString("utf8"),
          bodyBuffer,
        });
      });
    });

    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function detectMimeType(imagePath: string): string {
  const ext = path.extname(imagePath).toLowerCase();
  switch (ext) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".heic":
      return "image/heic";
    case ".heif":
      return "image/heif";
    default:
      throw new Error(
        `Unsupported image extension '${ext}'. Supported: .png, .jpg, .jpeg, .webp, .heic, .heif`
      );
  }
}

function parseJsonSafe<T>(input: string): T | null {
  try {
    return JSON.parse(input) as T;
  } catch {
    return null;
  }
}

function stripJsonFence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("```") || !trimmed.endsWith("```")) {
    return text;
  }

  const lines = trimmed.split("\n");
  if (lines.length < 3) return text;
  const first = lines[0].trim().toLowerCase();
  if (first !== "```json" && first !== "```") return text;
  return lines.slice(1, -1).join("\n").trim();
}

function extractTextFromGeminiResponse(raw: unknown): string {
  const obj = raw as {
    candidates?: Array<{
      content?: {
        parts?: Array<{
          text?: string;
        }>;
      };
    }>;
  };

  const texts: string[] = [];
  for (const candidate of obj.candidates ?? []) {
    for (const part of candidate.content?.parts ?? []) {
      if (typeof part.text === "string" && part.text.trim() !== "") {
        texts.push(part.text);
      }
    }
  }

  if (texts.length > 0) {
    return texts.join("\n").trim();
  }

  return JSON.stringify(raw);
}

async function callGenerateContent(
  model: string,
  contents: Array<Record<string, unknown>>,
  responseFormat: Format
): Promise<{ text: string; raw: unknown }> {
  const payload: Record<string, unknown> = { contents: [{ parts: contents }] };

  if (responseFormat === "json") {
    payload.generationConfig = { responseMimeType: "application/json" };
  }

  const url = `${GEMINI_API_BASE}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const response = await requestUrl(
    "POST",
    url,
    {
      "x-goog-api-key": GEMINI_API_KEY,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    JSON.stringify(payload)
  );

  if (response.status < 200 || response.status >= 300) {
    throw new Error(
      `Gemini generateContent failed (${response.status}): ${response.bodyText.slice(0, 1000)}`
    );
  }

  const parsed = parseJsonSafe<unknown>(response.bodyText);
  if (parsed === null) {
    throw new Error("Gemini generateContent returned non-JSON response.");
  }

  return {
    text: extractTextFromGeminiResponse(parsed),
    raw: parsed,
  };
}

async function uploadFileToGemini(imagePath: string, mimeType: string): Promise<{ uri: string; mimeType: string }> {
  const fileData = fs.readFileSync(imagePath);
  const sizeBytes = fileData.length;

  const startUrl = `${GEMINI_API_BASE}/upload/v1beta/files`;
  const startBody = JSON.stringify({
    file: { display_name: path.basename(imagePath) },
  });

  const startRes = await requestUrl(
    "POST",
    startUrl,
    {
      "x-goog-api-key": GEMINI_API_KEY,
      "X-Goog-Upload-Protocol": "resumable",
      "X-Goog-Upload-Command": "start",
      "X-Goog-Upload-Header-Content-Length": String(sizeBytes),
      "X-Goog-Upload-Header-Content-Type": mimeType,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    startBody
  );

  if (startRes.status < 200 || startRes.status >= 300) {
    throw new Error(`Gemini upload start failed (${startRes.status}): ${startRes.bodyText.slice(0, 1000)}`);
  }

  const uploadUrlHeader = startRes.headers["x-goog-upload-url"];
  const uploadUrl = Array.isArray(uploadUrlHeader) ? uploadUrlHeader[0] : uploadUrlHeader;
  if (!uploadUrl) {
    throw new Error("Gemini upload start response missing x-goog-upload-url header.");
  }

  const uploadRes = await requestUrl(
    "POST",
    uploadUrl,
    {
      "x-goog-api-key": GEMINI_API_KEY,
      "Content-Length": String(sizeBytes),
      "X-Goog-Upload-Offset": "0",
      "X-Goog-Upload-Command": "upload, finalize",
      Accept: "application/json",
    },
    fileData
  );

  if (uploadRes.status < 200 || uploadRes.status >= 300) {
    throw new Error(`Gemini upload finalize failed (${uploadRes.status}): ${uploadRes.bodyText.slice(0, 1000)}`);
  }

  const parsed = parseJsonSafe<{
    file?: {
      uri?: string;
      mimeType?: string;
    };
  }>(uploadRes.bodyText);

  const uri = parsed?.file?.uri;
  if (!uri) {
    throw new Error("Gemini upload did not return file.uri.");
  }

  return {
    uri,
    mimeType: parsed?.file?.mimeType ?? mimeType,
  };
}

function buildDefaultPrompt(single: boolean): string {
  if (single) {
    return [
      "You are analyzing a Jira bug screenshot for EDA/HLS triage.",
      "Extract: (1) visible tool/version/stage, (2) exact error/info lines,",
      "(3) timing/memory numbers, (4) whether this supports a regression claim.",
      "Return strict JSON with keys: summary, evidence_lines, metrics, inferred_stage, triage_value, confidence.",
    ].join(" ");
  }

  return [
    "Compare these images for Jira bug triage.",
    "Return strict JSON with keys: summary, shared_evidence, differences, regression_signal, confidence.",
  ].join(" ");
}

async function describeSingleImage(args: Record<string, unknown>): Promise<string> {
  if (!GEMINI_API_KEY) {
    return JSON.stringify({ error: "GEMINI_API_KEY environment variable is not set." });
  }

  const imagePath = args.image_path as string;
  const prompt = (args.prompt as string | undefined) ?? buildDefaultPrompt(true);
  const model = (args.model as string | undefined) ?? DEFAULT_MODEL;
  const mode = (args.mode as Mode | undefined) ?? "auto";
  const responseFormat = (args.response_format as Format | undefined) ?? "json";

  if (!imagePath || !path.isAbsolute(imagePath)) {
    return JSON.stringify({ error: "image_path is required and must be an absolute path." });
  }
  if (!fs.existsSync(imagePath)) {
    return JSON.stringify({ error: `Image file not found: ${imagePath}` });
  }

  const stat = fs.statSync(imagePath);
  if (!stat.isFile()) {
    return JSON.stringify({ error: `Path is not a file: ${imagePath}` });
  }

  const mimeType = detectMimeType(imagePath);
  const fileSize = stat.size;

  let modeUsed: "inline" | "file_api";
  if (mode === "inline") {
    if (fileSize > INLINE_LIMIT_BYTES) {
      return JSON.stringify({
        error: `Image size ${fileSize} bytes exceeds inline request limit ${INLINE_LIMIT_BYTES}. Use mode 'file_api' or 'auto'.`,
      });
    }
    modeUsed = "inline";
  } else if (mode === "file_api") {
    modeUsed = "file_api";
  } else {
    modeUsed = fileSize > INLINE_LIMIT_BYTES ? "file_api" : "inline";
  }

  try {
    let result;
    if (modeUsed === "inline") {
      const imageBytes = fs.readFileSync(imagePath);
      result = await callGenerateContent(
        model,
        [
          {
            inline_data: {
              mime_type: mimeType,
              data: imageBytes.toString("base64"),
            },
          },
          { text: prompt },
        ],
        responseFormat
      );
    } else {
      const uploaded = await uploadFileToGemini(imagePath, mimeType);
      result = await callGenerateContent(
        model,
        [
          {
            file_data: {
              mime_type: uploaded.mimeType,
              file_uri: uploaded.uri,
            },
          },
          { text: prompt },
        ],
        responseFormat
      );
    }

    const normalized = {
      image_path: imagePath,
      mime_type: mimeType,
      file_size_bytes: fileSize,
      mode_used: modeUsed,
      model,
      response_format: responseFormat,
      response_text: result.text,
      response_json: responseFormat === "json" ? parseJsonSafe<unknown>(stripJsonFence(result.text)) : null,
      raw_response: result.raw,
    };

    return JSON.stringify(normalized, null, 2);
  } catch (err) {
    return JSON.stringify({
      error: "Gemini image reasoning request failed.",
      details: String(err),
      image_path: imagePath,
      mode_used: modeUsed,
      model,
    });
  }
}

async function compareImages(args: Record<string, unknown>): Promise<string> {
  if (!GEMINI_API_KEY) {
    return JSON.stringify({ error: "GEMINI_API_KEY environment variable is not set." });
  }

  const imagePaths = (args.image_paths as string[] | undefined) ?? [];
  const prompt = (args.prompt as string | undefined) ?? buildDefaultPrompt(false);
  const model = (args.model as string | undefined) ?? DEFAULT_MODEL;
  const mode = (args.mode as Mode | undefined) ?? "auto";
  const responseFormat = (args.response_format as Format | undefined) ?? "json";

  if (!Array.isArray(imagePaths) || imagePaths.length < 2) {
    return JSON.stringify({ error: "image_paths must contain at least 2 absolute image paths." });
  }

  const invalid = imagePaths.find((p) => !path.isAbsolute(p) || !fs.existsSync(p));
  if (invalid) {
    return JSON.stringify({ error: `Invalid image path: ${invalid}. Paths must be absolute and existing files.` });
  }

  type ImgInfo = { path: string; mimeType: string; size: number };
  const infos: ImgInfo[] = imagePaths.map((p) => {
    const stat = fs.statSync(p);
    if (!stat.isFile()) {
      throw new Error(`Path is not a file: ${p}`);
    }
    return { path: p, mimeType: detectMimeType(p), size: stat.size };
  });

  const totalBytes = infos.reduce((acc, it) => acc + it.size, 0);
  let modeUsed: "inline" | "file_api";
  if (mode === "inline") {
    if (totalBytes > INLINE_LIMIT_BYTES) {
      return JSON.stringify({
        error: `Total image size ${totalBytes} bytes exceeds inline request limit ${INLINE_LIMIT_BYTES}. Use mode 'file_api' or 'auto'.`,
      });
    }
    modeUsed = "inline";
  } else if (mode === "file_api") {
    modeUsed = "file_api";
  } else {
    modeUsed = totalBytes > INLINE_LIMIT_BYTES ? "file_api" : "inline";
  }

  try {
    const parts: Array<Record<string, unknown>> = [];
    if (modeUsed === "inline") {
      for (const info of infos) {
        const imageBytes = fs.readFileSync(info.path);
        parts.push({
          inline_data: {
            mime_type: info.mimeType,
            data: imageBytes.toString("base64"),
          },
        });
      }
    } else {
      for (const info of infos) {
        const uploaded = await uploadFileToGemini(info.path, info.mimeType);
        parts.push({
          file_data: {
            mime_type: uploaded.mimeType,
            file_uri: uploaded.uri,
          },
        });
      }
    }

    parts.push({ text: prompt });

    const result = await callGenerateContent(model, parts, responseFormat);

    return JSON.stringify(
      {
        image_paths: imagePaths,
        total_bytes: totalBytes,
        mode_used: modeUsed,
        model,
        response_format: responseFormat,
        response_text: result.text,
        response_json: responseFormat === "json" ? parseJsonSafe<unknown>(stripJsonFence(result.text)) : null,
        raw_response: result.raw,
      },
      null,
      2
    );
  } catch (err) {
    return JSON.stringify({
      error: "Gemini image comparison request failed.",
      details: String(err),
      image_paths: imagePaths,
      mode_used: modeUsed,
      model,
    });
  }
}

const tools: Tool[] = [
  {
    name: "gemini_describe_image",
    description:
      "Reason over an image with Gemini and return a structured description suitable for Jira triage.",
    inputSchema: {
      type: "object",
      properties: {
        image_path: {
          type: "string",
          description: "Absolute path to an image file.",
        },
        prompt: {
          type: "string",
          description:
            "Optional custom instruction. If omitted, uses a Jira-triage extraction prompt.",
        },
        model: {
          type: "string",
          description: `Gemini model name (default: ${DEFAULT_MODEL}).`,
        },
        mode: {
          type: "string",
          enum: ["auto", "inline", "file_api"],
          description: "Input transport mode. auto uses inline for <=20MB and File API for larger files.",
          default: "auto",
        },
        response_format: {
          type: "string",
          enum: ["text", "json"],
          description: "Whether to request plain text or JSON-style output from Gemini.",
          default: "json",
        },
      },
      required: ["image_path"],
    },
    annotations: {
      readOnlyHint: true,
    },
  },
  {
    name: "gemini_compare_images",
    description:
      "Reason jointly over multiple images with Gemini and summarize similarities/differences for regression analysis.",
    inputSchema: {
      type: "object",
      properties: {
        image_paths: {
          type: "array",
          items: { type: "string" },
          description: "Array of absolute image paths (at least 2).",
        },
        prompt: {
          type: "string",
          description: "Optional custom comparison prompt.",
        },
        model: {
          type: "string",
          description: `Gemini model name (default: ${DEFAULT_MODEL}).`,
        },
        mode: {
          type: "string",
          enum: ["auto", "inline", "file_api"],
          description: "Input transport mode. auto uses total image size threshold of 20MB.",
          default: "auto",
        },
        response_format: {
          type: "string",
          enum: ["text", "json"],
          description: "Whether to request plain text or JSON-style output from Gemini.",
          default: "json",
        },
      },
      required: ["image_paths"],
    },
    annotations: {
      readOnlyHint: true,
    },
  },
];

async function main() {
  const server = new Server(
    { name: "gemini-vision-mcp", version: "1.0.0" },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const safeArgs = (args ?? {}) as Record<string, unknown>;

    let result: string;
    switch (name) {
      case "gemini_describe_image":
        result = await describeSingleImage(safeArgs);
        break;
      case "gemini_compare_images":
        result = await compareImages(safeArgs);
        break;
      default:
        result = JSON.stringify({ error: `Unknown tool: ${name}` });
        break;
    }

    return { content: [{ type: "text", text: result }] };
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(
    `Gemini vision MCP server running. Base: ${GEMINI_API_BASE}, model: ${DEFAULT_MODEL}`
  );
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
