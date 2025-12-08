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
  console.log("❌ ERROR: Gemini API key missing! AI generation will fail.");
}

// ===== SSE Clients =====
const sseClients = new Map();
function sendSSE(buildId, text) {
  const clients = sseClients.get(buildId);
  if (!clients) return;
  for (const res of clients) res.write(`data: ${text}\n\n`);
}

// ===== Clean project name =====
function makeProjectName(prompt = "project") {
  let p = prompt.toLowerCase().replace(/[^a-z0-9\s-]/g, "").trim();
  return p || "project";
}

// ===== Base React + Vite + Tailwind =====
const BASE_FILES = {
  "index.html": `<!DOCTYPE html>
<html>
  <head><meta charset="UTF-8" /><title>Preview</title></head>
  <body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body>
</html>`,

  "src/main.jsx": `import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App.jsx";
import "./index.css";
ReactDOM.createRoot(document.getElementById("root")).render(<App />);`,

  "src/index.css": `@tailwind base;
@tailwind components;
@tailwind utilities;`,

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
  }, null, 2),
};

// ===== Gemini AI =====
const GEMINI_URL =
  "https://generativelanguage.googleapis.com/v1/models/gemini-2.5-flash:generateContent";

async function generateAIFiles(prompt) {
  try {
    const instruct = `
You are an expert React + Tailwind developer. 
Generate a COMPLETE mini React project structure.

Return ONLY JSON like this (NO MARKDOWN):
{
  "steps": ["npm install", "npm run dev"],
  "files": {
      "src/App.jsx": "...",
      "src/components/Hero.jsx": "...",
      "src/pages/Home.jsx": "..."
  }
}
The JSON MUST be valid. The code must be real JSX with imports.
Add at least: Navbar, Hero section, Footer.
`;

    const res = await axios.post(
      `${GEMINI_URL}?key=${API_KEY}`,
      {
        contents: [
          {
            role: "user",
            parts: [{ text: instruct }, { text: `User Prompt: ${prompt}` }],
          },
        ],
      },
      { headers: { "Content-Type": "application/json" } }
    );

    let txt =
      res.data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || "";

    txt = txt.replace(/```json/gi, "").replace(/```/gi, "").trim();

    return JSON.parse(txt);
  } catch (err) {
    console.log("❌ Gemini AI Error:", err.message);
    return {
      steps: ["npm install", "npm run dev"],
      files: {
        "src/App.jsx": `export default function App(){
  return <h1 style={{padding:20}}>Gemini failed. Fallback used.</h1>;
}`,
      },
    };
  }
}

// ===== Write files =====
function writeFiles(base, files) {
  for (const [file, content] of Object.entries(files)) {
    const fullPath = path.join(base, file);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content);
  }
}

// ==============================================================
//  POST /generate
// ==============================================================
app.post("/generate", async (req, res) => {
  try {
    const { prompt } = req.body;

    if (!prompt) return res.status(400).json({ error: "Prompt required" });

    const projectName = makeProjectName(prompt);
    const buildId = `${projectName}-${Date.now()}`;
    const basePath = path.join(os.tmpdir(), buildId);

    fs.mkdirSync(basePath, { recursive: true });

    // Write base template
    writeFiles(basePath, BASE_FILES);

    // Generate AI Files
    const ai = await generateAIFiles(prompt);

    writeFiles(basePath, ai.files);

    // Zip file
    const zipPath = path.join(os.tmpdir(), `${projectName}.zip`);
    await new Promise((resolve, reject) => {
      const output = fs.createWriteStream(zipPath);
      const archive = archiver("zip", { zlib: { level: 9 } });

      archive.pipe(output);
      archive.directory(basePath, false);

      archive.on("error", reject);
      output.on("close", resolve);

      archive.finalize();
    });

    // Fake Build Logs (SSE)
    setTimeout(() => sendSSE(buildId, "Generating files..."), 200);
    setTimeout(() => sendSSE(buildId, "Preparing preview..."), 500);
    setTimeout(() => sendSSE(buildId, "DONE"), 1200);

    res.json({
      buildId,
      projectName,
      previewUrl: `/preview/${buildId}/index.html`,
      downloadUrl: `/download/${projectName}.zip`,
      files: ai.files,
      steps: ai.steps,
    });
  } catch (err) {
    console.log("❌ SERVER ERROR:", err);
    res.status(500).json({ error: err.message });
  }
});

// ==============================================================
//  SSE build logs
// ==============================================================
app.get("/events/:buildId", (req, res) => {
  const { buildId } = req.params;

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");

  const clients = sseClients.get(buildId) || new Set();
  clients.add(res);
  sseClients.set(buildId, clients);

  res.write(`data: CONNECTED\n\n`);

  const heartbeat = setInterval(() => {
    res.write(": keepalive\n\n");
  }, 15000);

  req.on("close", () => {
    clearInterval(heartbeat);
    clients.delete(res);
  });
});

// ==============================================================
//  Preview raw files
// ==============================================================
app.get("/preview/:buildId/*", (req, res) => {
  const buildId = req.params.buildId;
  const filePath = req.params[0];

  const bp = path.join(os.tmpdir(), buildId);
  const full = path.join(bp, filePath);

  if (!fs.existsSync(full)) return res.status(404).send("Not found");
  res.sendFile(full);
});

// ==============================================================
//  Download ZIP
// ==============================================================
app.get("/download/:zipName", (req, res) => {
  const file = path.join(os.tmpdir(), req.params.zipName);
  if (!fs.existsSync(file)) return res.status(404).send("Not found");
  res.download(file);
});

// ==============================================================

app.listen(PORT, () =>
  console.log(`🚀 Backend running perfectly on port ${PORT}`)
);
