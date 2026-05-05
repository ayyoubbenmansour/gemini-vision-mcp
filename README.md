# gemini-vision-mcp

An MCP (Model Context Protocol) server that uses Google's Gemini API to reason over images. Designed for Jira bug triage workflows — extracts structured evidence from screenshots (errors, metrics, version info).

## Tools Provided

| Tool | Description |
|------|-------------|
| `gemini_describe_image` | Analyze a single image and return structured JSON (summary, evidence lines, metrics, triage value) |
| `gemini_compare_images` | Compare 2+ images and return differences, shared evidence, and regression signals |

## Prerequisites

- **Node.js** ≥ 18 (includes npm)
- A **Google Gemini API key**

## Step 1 — Get a Gemini API Key

1. Go to [https://aistudio.google.com/apikey](https://aistudio.google.com/apikey)
2. Sign in with your Google account
3. Click **"Create API Key"**
4. Copy the key (starts with `AIza...`)

## Step 2 — Clone & Install

```bash
git clone https://github.com/<YOUR_USERNAME>/gemini-vision-mcp.git
cd gemini-vision-mcp
npm install
```

## Step 3 — Build

```bash
npm run build
```

This compiles TypeScript from `src/` into `dist/`.

## Step 4 — Configure Environment Variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `GEMINI_API_KEY` | **Yes** | — | Your Google Gemini API key |
| `GEMINI_API_BASE` | No | `https://generativelanguage.googleapis.com` | API base URL |
| `GEMINI_DEFAULT_MODEL` | No | `gemini-3-flash-preview` | Default Gemini model |

Set them in your shell:

```bash
export GEMINI_API_KEY="AIza..."
```

Or add them to your VS Code MCP settings (see Step 6).

## Step 5 — Run

```bash
npm start
# or directly:
node dist/index.js
```

The server communicates over **stdio** (standard MCP transport).

## Step 6 — Add to VS Code (Copilot MCP)

Add this to your `.vscode/mcp.json` or user `settings.json`:

```json
{
  "servers": {
    "gemini-vision-mcp": {
      "command": "node",
      "args": ["/absolute/path/to/gemini-vision-mcp/dist/index.js"],
      "env": {
        "GEMINI_API_KEY": "AIza..."
      }
    }
  }
}
```

## Development

```bash
npm run dev   # runs with ts-node (no build step)
```

## Security

Never commit your API key. Use environment variables or a `.env` file (add `.env` to `.gitignore`).
