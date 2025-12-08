// server/index.js
import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import axios from "axios";
import fs from "fs";
import path from "path";
import archiver from "archiver";
import os from "os";

dotenv.config();

const app = express();
app.use(cors());
app.use(express.json({ limit: "200mb" }));

const PORT = process.env.PORT || 5000;
const API_KEY = process.env.GEMINI_API_KEY;

if (!API_KEY) {
  console.log("⚠️ No Gemini key → using fallback AI templates only.");
}

// ==== SSE Clients ====
const sseClients = new Map();

// Send SSE message
function sendSSE(buildId, text) {
  const clients = sseClients.get(buildId);
  if (!clients) return;
  for (const res of clients) {
    try {
      res.write(`data: ${text.replace(/\n/g, " ")}\n\n`);
    } catch {}
  }
}

// Create safe folder name
function makeProjectName(prompt = "project") {
  let p = prompt.toLowerCase().replace(/[^a-z0-9\s-]/g, "").trim().slice(0, 40);
  return p || "project";
}

// ==== BASE TEMPLATE FILES ====
const BASE_FILES = {
  "package.json": JSON.stringify({
    name: "ai-generated",
    version: "1.0.0",
    private: true,
    scripts: { dev: "vite" },
    dependencies: {
      react: "^18.2.0",
      "react-dom": "^18.2.0",
      "react-router-dom": "^6.22.3",
    },
    devDependencies: {
      vite: "^5.0.0",
      "@vitejs/plugin-react": "^4.0.0",
      tailwindcss: "^3.4.0",
      postcss: "^8.4.38",
      autoprefixer: "^10.4.19",
    },
  }, null, 2),

  "vite.config.js": `import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
export default defineConfig({ plugins: [react()] });`,

  "index.html": `<!DOCTYPE html>
<html>
  <head><meta charset="UTF-8" /><title>Preview</title></head>
  <body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body>
</html>`,

  "src/main.jsx": `import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App.jsx";
ReactDOM.createRoot(document.getElementById("root")).render(<App />);`,

  "src/index.css": `@tailwind base;
@tailwind components;
@tailwind utilities;`,
};

// ==== AI File Generator (fallback only when no API key) ====
async function generateAIFiles(prompt) {
  if (!API_KEY) {
    return {
      steps: ["npm install", "npm run dev"],
      files: {
        "src/App.jsx": `export default function App(){
  return <div style={{padding:20}}>
    <h1 style={{fontSize:32,fontWeight:"bold"}}>AI Fallback Site</h1>
    <p>No Gemini API key provided.</p>
  </div>;
}`,
      },
    };
  }

  try {
    const system = `
You are an expert React + Tailwind developer. Return ONLY JSON:
{ "steps": [...], "files": { "src/App.jsx": "...", "...": "..." } }
No markdown.
`;

    const resp = await axios.post(
      `https://generativelanguage.googleapis.com/v1/models/gemini-2.5-flash:generateContent?key=${API_KEY}`,
      {
        contents: [
          {
            role: "user",
            parts: [{ text: system }, { text: `Prompt: ${prompt}` }],
          },
        ],
      }
    );

    let text = resp.data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    text = text.replace(/```json/gi, "").replace(/```/gi, "").trim();

    return JSON.parse(text);
  } catch {
    return {
      steps: ["npm install", "npm run dev"],
      files: {
        "src/App.jsx": `export default function App(){
  return <h1>Error parsing Gemini. Using fallback.</h1>;
}`,
      },
    };
  }
}

// Write files into folder
function writeFiles(base, files) {
  for (const [file, content] of Object.entries(files)) {
    const full = path.join(base, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
}

// ============================================
// 🟢 MAIN ENDPOINT — /generate
// ============================================
app.post("/generate", async (req, res) => {
  try {
    const { prompt } = req.body;
    if (!prompt) return res.status(400).json({ error: "Prompt required" });

    const projectName = makeProjectName(prompt);
    const buildId = `${projectName}-${Date.now()}`;
    const basePath = path.join(os.tmpdir(), buildId);

    fs.mkdirSync(basePath, { recursive: true });

    // Write base files
    writeFiles(basePath, BASE_FILES);

    // AI-generated files
    const ai = await generateAIFiles(prompt);
    writeFiles(basePath, ai.files);

    // Create ZIP
    const zipPath = path.join(os.tmpdir(), `${projectName}.zip`);
    await new Promise((resolve, reject) => {
      const output = fs.createWriteStream(zipPath);
      const archive = archiver("zip", { zlib: { level: 9 } });

      archive.on("error", reject);
      output.on("close", resolve);

      archive.pipe(output);
      archive.directory(basePath, false);
      archive.finalize();
    });

    // Simulate build logs through SSE (no real build)
    setTimeout(() => sendSSE(buildId, "Creating virtual build..."), 200);
    setTimeout(() => sendSSE(buildId, "Optimizing components..."), 400);
    setTimeout(() => sendSSE(buildId, "Preparing preview..."), 600);
    setTimeout(() => sendSSE(buildId, "DONE"), 800);

    // Respond
    res.json({
      projectName,
      buildId,
      previewUrl: `/preview/${buildId}/index.html`,
      downloadUrl: `/download/${projectName}.zip`,
      files: ai.files,
      steps: ai.steps,
    });
  } catch (err) {
    console.error("❌ SERVER ERROR:", err);
    res.status(500).json({ error: err.message });
  }
});

// ============================================
// 🟢 SSE — Build Logs
// ============================================
app.get("/events/:buildId", (req, res) => {
  const { buildId } = req.params;

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  const clients = sseClients.get(buildId) || new Set();
  clients.add(res);
  sseClients.set(buildId, clients);

  res.write(`data: CONNECTED\n\n`);

  const heartbeat = setInterval(() => {
    try {
      res.write(": keepalive\n\n");
    } catch {}
  }, 15000);

  req.on("close", () => {
    clearInterval(heartbeat);
    clients.delete(res);
  });
});

// ============================================
// 🟢 Preview raw source (no build)
// ============================================
app.get("/preview/:buildId/*", (req, res) => {
  const buildId = req.params.buildId;
  const filePath = req.params[0];

  const basePath = path.join(os.tmpdir(), buildId);
  const fullPath = path.join(basePath, filePath);

  if (!fs.existsSync(fullPath)) {
    return res.status(404).send("File not found.");
  }

  res.sendFile(fullPath);
});

// ============================================
// 🟢 ZIP DOWNLOAD
// ============================================
app.get("/download/:zipName", (req, res) => {
  const p = path.join(os.tmpdir(), req.params.zipName);
  if (!fs.existsSync(p)) return res.status(404).send("Zip not found");
  res.download(p);
});

// START SERVER
app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));
