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
  console.log("❌ Gemini API key missing. AI output will fallback.");
}

// =================================================================
// Safe Project Name Generator (Fix for your crash)
// =================================================================
function makeProjectName(prompt = "project") {
  let p = String(prompt)
    .toLowerCase()
    .replace(/[\n\r]+/g, " ") // remove new lines
    .replace(/[^a-z0-9\s-]/g, "") // remove special symbols
    .replace(/\s+/g, "-") // convert spaces
    .trim()
    .slice(0, 40);

  return p || "project";
}

// =================================================================
// In-memory SSE Client Map
// =================================================================
const sseClients = new Map();

function sendSSE(buildId, text) {
  const clients = sseClients.get(buildId);
  if (!clients) return;
  for (const res of clients) {
    res.write(`data: ${text.replace(/\n/g, " ")}\n\n`);
  }
}

// =================================================================
// Base Template Files (NO build required)
// =================================================================
const BASE_FILES = {
  "index.html": `<!DOCTYPE html>
<html>
  <head>
    <meta charset="UTF-8" />
    <title>Preview</title>
  </head>
  <body style="margin:0;padding:0;">
    <div id="root"></div>
    <script type="module" src="/src/main.jsx"></script>
  </body>
</html>`,

  "src/main.jsx": `import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App.jsx";
import "./index.css";
ReactDOM.createRoot(document.getElementById("root")).render(<App />);`,

  "src/index.css": `@tailwind base;
@tailwind components;
@tailwind utilities;`,
};

// =================================================================
// Gemini AI Generator (with safe fallback)
// =================================================================
const GEMINI_URL =
  "https://generativelanguage.googleapis.com/v1/models/gemini-2.5-flash:generateContent";

async function generateAIFiles(prompt) {
  try {
    const systemPrompt = `
You are an expert React + Tailwind engineer.

Generate a complete mini React project with:
- Navbar
- Hero section
- Upload UI
- Instructions input
- Dropdown
- Right info panel
- Placeholder image section
- Components: UploadBox.jsx, PromptBox.jsx, ResultImage.jsx, InfoPanel.jsx
- App.jsx with full layout

Return ONLY valid JSON like:
{
  "steps": [...],
  "files": {
     "src/App.jsx": "...",
     "src/components/UploadBox.jsx": "...",
     ...
  }
}
NO MARKDOWN.
`;

    const aiRes = await axios.post(
      `${GEMINI_URL}?key=${API_KEY}`,
      {
        contents: [
          {
            role: "user",
            parts: [{ text: systemPrompt }, { text: `User Prompt: ${prompt}` }],
          },
        ],
      },
      { headers: { "Content-Type": "application/json" } }
    );

    let text =
      aiRes.data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    text = text.replace(/```json/gi, "").replace(/```/gi, "").trim();

    let json;

    try {
      json = JSON.parse(text);
    } catch {
      console.log("❌ Gemini JSON parse failed.");
      throw new Error("Invalid Gemini output");
    }

    return json;
  } catch (err) {
    console.log("❌ Gemini failed. Using fallback.");
    return {
      steps: ["npm install", "npm run dev"],
      files: {
        "src/App.jsx": `
export default function App(){
  return (
    <div style={{padding:20}}>
      <h1 style={{fontSize:"30px"}}>Fallback UI</h1>
      <p>Gemini failed to generate UI. Placeholder displayed.</p>
    </div>
  );
}`,
      },
    };
  }
}

// =================================================================
// Write Files
// =================================================================
function writeFiles(base, fileObj) {
  for (const [file, content] of Object.entries(fileObj)) {
    const full = path.join(base, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
}

// =================================================================
// POST /generate  (Main Route)
// =================================================================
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

    // AI files (real)
    const ai = await generateAIFiles(prompt);

    writeFiles(basePath, ai.files);

    // Create ZIP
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
    setTimeout(() => sendSSE(buildId, "Preparing files..."), 200);
    setTimeout(() => sendSSE(buildId, "Generating UI..."), 500);
    setTimeout(() => sendSSE(buildId, "DONE"), 1000);

    // Response
    res.json({
      buildId,
      projectName,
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

// =================================================================
// SSE Build Log Stream
// =================================================================
app.get("/events/:buildId", (req, res) => {
  const { buildId } = req.params;

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");

  const clients = sseClients.get(buildId) || new Set();
  clients.add(res);
  sseClients.set(buildId, clients);

  res.write(`data: CONNECTED\n\n`);

  const keepAlive = setInterval(() => {
    res.write(": keepalive\n\n");
  }, 15000);

  req.on("close", () => {
    clearInterval(keepAlive);
    clients.delete(res);
  });
});

// =================================================================
// Serve Raw Preview Files
// =================================================================
app.get("/preview/:buildId/*", (req, res) => {
  const { buildId } = req.params;
  const rel = req.params[0];
  const file = path.join(os.tmpdir(), buildId, rel);

  if (!fs.existsSync(file)) return res.status(404).send("Not found");

  res.sendFile(file);
});

// =================================================================
// Download ZIP
// =================================================================
app.get("/download/:zipName", (req, res) => {
  const file = path.join(os.tmpdir(), req.params.zipName);
  if (!fs.existsSync(file)) return res.status(404).send("Not found");
  res.download(file);
});

// =================================================================
app.listen(PORT, () =>
  console.log(`🔥 Backend running perfectly on ${PORT}`)
);
