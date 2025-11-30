// server/index.js
import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import axios from "axios";
import fs from "fs";
import path from "path";
import { spawn } from "child_process";
import archiver from "archiver";
import os from "os";



dotenv.config();

const app = express();
app.use(cors());
app.use(express.json({ limit: "200mb" }));

const PORT = process.env.PORT || 5000;
const API_KEY = process.env.GEMINI_API_KEY; // optional: used if you call Gemini

if (!API_KEY) {
  console.warn("Warning: GEMINI_API_KEY not set. If you expect AI-generated code this will fail.");
}

// --- In-memory SSE clients: Map<buildId, Set<res>>
const sseClients = new Map();

// --- Map buildId -> preview folder (dist) path
const previewMap = new Map();

// Utility: send simple SSE message to clients for buildId
function sendSSE(buildId, text) {
  const clients = sseClients.get(buildId);
  if (!clients) return;
  for (const res of clients) {
    try {
      res.write(`data: ${text.replace(/\n/g, " ")}\n\n`);
    } catch (e) {
      // ignore
    }
  }
}

// Utility: create safe project name
function makeProjectName(prompt = "ai-project") {
  let p = String(prompt || "ai-project").trim().toLowerCase();
  p = p.replace(/[^a-z0-9\s-]/g, "");
  p = p.replace(/\s+/g, "-");
  if (!p) p = "ai-project";
  return p.slice(0, 40);
}

// --- Basic base files for a runnable Vite + React + Tailwind project
const BASE_FILES = {
  "package.json": JSON.stringify({
    name: "ai-generated-project",
    version: "1.0.0",
    private: true,
    scripts: {
      dev: "vite",
      build: "vite build",
      preview: "vite preview",
    },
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

export default defineConfig({
  base: "",
  plugins: [react()],
});

`,

  "postcss.config.js": `export default {
  plugins: {
    tailwindcss: {},
    autoprefixer: {}
  }
};
`,

  "tailwind.config.js": `export default {
  content: ["./index.html", "./src/**/*.{js,jsx}"],
  theme: { extend: {} },
  plugins: []
};
`,

  "index.html": `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>AI Project</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="./src/main.jsx"></script>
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

// ===================================================================
// AI generation helper (OPTIONAL) - calls Gemini if API_KEY present.
// If you don't have API_KEY, you can replace this with static template
// or send pre-made components from the frontend instead.
// ===================================================================
const GEMINI_URL = "https://generativelanguage.googleapis.com/v1/models/gemini-2.5-flash:generateContent";

async function generateAIFiles(prompt) {
  if (!API_KEY) {
    // Minimal fallback: simple App.jsx to avoid failure
    return {
      steps: [
        "npm install",
        "npm install react-router-dom",
        "npm install axios",
        "npm install tailwindcss postcss autoprefixer -D",
        "npx tailwindcss init -p",
        "npm run build",
      ],
      files: {
        "src/App.jsx": `export default function App(){ return (<div className="p-8"><h1 className="text-3xl font-bold">AI fallback site</h1><p>Generated fallback App.jsx because no GEMINI_API_KEY is set.</p></div>); }`,
      },
    };
  }

  const system = `
You are a senior React + Tailwind frontend engineer.
Return a JSON object with keys "steps" (array of install/setup commands) and "files" (an object mapping relative paths to file contents).
Do NOT include package.json or build config. Use real imports and include App.jsx, at least one page and one component.
Return only valid JSON (no backticks, no markdown).
`;

  const resp = await axios.post(`${GEMINI_URL}?key=${API_KEY}`, {
    contents: [{
      role: "user",
      parts: [{ text: system }, { text: `User Prompt: ${prompt}` }]
    }]
  }, { headers: { "Content-Type": "application/json" } });

  let text = resp.data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
  text = text.replace(/```json/gi, "").replace(/```/gi, "").trim();

  try {
    return JSON.parse(text);
  } catch (e) {
    // If parsing fails, fall back to minimal content to avoid crashing
    return {
      steps: [
        "npm install",
        "npm install react-router-dom",
        "npm install axios",
        "npm install tailwindcss postcss autoprefixer -D",
        "npx tailwindcss init -p",
        "npm run build",
      ],
      files: {
        "src/App.jsx": `export default function App(){ return (<div className="p-8"><h1 className="text-3xl font-bold">AI parse failed</h1><p>Could not parse AI output. Use fallback.</p></div>); }`,
      },
    };
  }
}

// ===================================================================
// Helper: write all files to disk
// ===================================================================
function writeFilesToFolder(basePath, filesObj) {
  for (const [relative, content] of Object.entries(filesObj)) {
    const full = path.join(basePath, relative);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
}

// ===================================================================
// Spawn a command and stream simplified messages to SSE (B1 simple mode)
// ===================================================================
function runCommandWithSimpleSSE(buildId, cmd, args, cwd) {
  return new Promise((resolve, reject) => {
    sendSSE(buildId, `▶ ${cmd} ${args.join(" ")}`);
    const child = spawn(cmd, args, { cwd, shell: true });

    let lastSent = "";
    child.stdout.on("data", (data) => {
      const lines = String(data).split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      // send only the last non-empty line to keep SSE simple
      if (lines.length) {
        lastSent = lines[lines.length - 1];
        sendSSE(buildId, lastSent);
      }
    });

    child.stderr.on("data", (data) => {
      const lines = String(data).split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      if (lines.length) {
        // send important error/warning lines
        sendSSE(buildId, `ERR: ${lines[lines.length - 1]}`);
      }
    });

    child.on("close", (code) => {
      if (code === 0) {
        sendSSE(buildId, `✔ ${cmd} finished`);
        resolve();
      } else {
        sendSSE(buildId, `✖ ${cmd} exited with code ${code}`);
        reject(new Error(`${cmd} ${args.join(" ")} exited with code ${code}`));
      }
    });
  });
}

// ===================================================================
// Generate endpoint
// - 1) create folder name from prompt
// - 2) write base files + AI files
// - 3) spawn npm install and npm run build (streaming SSE B1)
// - 4) zip files (for download) and set preview map entry
// ===================================================================
app.post("/generate", async (req, res) => {
  try {
    const { prompt } = req.body;
    if (!prompt) return res.status(400).json({ error: "Prompt required" });

    const projectName = makeProjectName(prompt);
    const buildId = `${projectName}-${Date.now()}`;
    const basePath = path.join(os.tmpdir(), buildId);


    fs.mkdirSync(basePath, { recursive: true });

    // Write base project files
    writeFilesToFolder(basePath, BASE_FILES);

    // Ask AI (or fallback) for files
    const ai = await generateAIFiles(prompt);
    const aiFiles = ai.files || {};
    const aiSteps = Array.isArray(ai.steps) ? ai.steps : [];

    // Write AI files into project
    writeFilesToFolder(basePath, aiFiles);

    // Write README with prompt
    fs.writeFileSync(path.join(basePath, "README.md"), `# ${projectName}\n\nPrompt: ${prompt}\n`);

    // Prepare steps (installation commands) to return immediately
    const installSteps = aiSteps.length ? aiSteps : [
      "npm install",
      "npm install react-router-dom",
      "npm install axios",
      "npm install tailwindcss postcss autoprefixer -D",
      "npx tailwindcss init -p",
      "npm run build"
    ];

    // Create ZIP file for download (named by projectName)
    const zipPath = path.join(os.tmpdir(), `${projectName}.zip`);
    await new Promise((resolveZip, rejectZip) => {
      const output = fs.createWriteStream(zipPath);
      const archive = archiver("zip", { zlib: { level: 9 } });
      output.on("close", resolveZip);
      archive.on("error", rejectZip);
      archive.pipe(output);
      archive.directory(basePath, false);
      archive.finalize();
    });

    // Now start the background install & build (spawn) but return immediately with buildId.
    // Consumers should connect to /events/:buildId to receive logs.
    (async () => {
      try {
        sendSSE(buildId, "Starting installation and build...");

        // npm install
        await runCommandWithSimpleSSE(buildId, "npm", ["install"], basePath);

        // Ensure Tailwind CLI not required here; user can run npx tailwindcss init -p locally if needed.
        // npm run build
        await runCommandWithSimpleSSE(buildId, "npm", ["run", "build"], basePath);

        // After successful build, dist exists. Map preview path
        const distPath = path.join(basePath, "dist");
        if (fs.existsSync(distPath)) {
          previewMap.set(buildId, distPath);
          sendSSE(buildId, "Build finished. Preview available.");
          sendSSE(buildId, "DONE"); // sentinel indicating finished
        } else {
          sendSSE(buildId, "Build finished but dist folder not found.");
          sendSSE(buildId, "DONE");
        }
      } catch (err) {
        sendSSE(buildId, `BUILD_ERROR: ${err.message}`);
        sendSSE(buildId, "DONE");
      } finally {
        // close SSE clients gracefully after a small delay
        setTimeout(() => {
          const clients = sseClients.get(buildId);
          if (clients) {
            for (const r of clients) {
              try { r.end(); } catch (e) {}
            }
            sseClients.delete(buildId);
          }
        }, 2000);
      }
    })();

    // Response to client: immediate
    res.json({
      projectName,
      buildId,
      previewUrl: `/preview/${buildId}/index.html`,
      downloadUrl: `/download/${projectName}.zip?realName=${buildId}`,
      steps: installSteps,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// ===================================================================
// SSE endpoint: frontend connects to /events/:buildId to receive simple logs
// ===================================================================
app.get("/events/:buildId", (req, res) => {
  const { buildId } = req.params;

  // Headers for SSE
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  // Register client
  const clients = sseClients.get(buildId) || new Set();
  clients.add(res);
  sseClients.set(buildId, clients);

  // Send welcome message
  res.write(`data: CONNECTED\n\n`);

  // Keep connection alive with comments
  const interval = setInterval(() => {
    try { res.write(": keepalive\n\n"); } catch (e) {}
  }, 20000);

  req.on("close", () => {
    clearInterval(interval);
    const setClients = sseClients.get(buildId);
    if (setClients) {
      setClients.delete(res);
      if (setClients.size === 0) sseClients.delete(buildId);
    }
  });
});

// ===================================================================
// Serve built preview for a buildId at /preview/:buildId/*
// ===================================================================
app.get("/preview/:buildId/*", (req, res) => {
  const { buildId } = req.params;
  const distDir = previewMap.get(buildId);
  if (!distDir) return res.status(404).send("Preview not ready yet");

  const relPath = req.params[0] || "index.html";

  // Normalize & resolve for Windows
  const filePath = path.resolve(path.join(distDir, relPath));

  // Must stay inside dist folder for security
  if (!filePath.startsWith(path.resolve(distDir))) {
    return res.status(403).send("Forbidden");
  }

  if (!fs.existsSync(filePath)) {
    return res.status(404).send("Not found");
  }

  res.sendFile(filePath);
});

// Also serve index at /preview/:buildId
app.get("/preview/:buildId", (req, res) => {
  const { buildId } = req.params;
  const distPath = previewMap.get(buildId);
  if (!distPath) return res.status(404).send("Preview not ready yet");
  res.sendFile(path.join(distPath, "index.html"));
});

// ===================================================================
// Download endpoint: serves the generated zip by projectName
// ===================================================================
app.get("/download/:zipName", (req, res) => {
  const { zipName } = req.params;

  // Use OS temp directory instead of /tmp
  const zipPath = path.join(os.tmpdir(), zipName);

  if (!fs.existsSync(zipPath)) {
    console.log("Zip not found:", zipPath);
    return res.status(404).send("No such zip");
  }

  return res.download(zipPath);
});

// ===================================================================
app.listen(PORT, () => console.log(`🚀 Server running at http://localhost:${PORT}`));
