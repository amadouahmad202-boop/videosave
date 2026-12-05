const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const { execFile } = require("child_process");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(helmet());
app.use(cors());
app.use(express.json({ limit: "1mb" }));
app.use(express.static("public"));

function detectPlatform(url) {
  try {
    const parsed = new URL(url);

    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }

    const host = parsed.hostname.toLowerCase();

    if (host === "tiktok.com" || host.endsWith(".tiktok.com")) return "TikTok";
    if (host === "instagram.com" || host.endsWith(".instagram.com")) return "Instagram";
    if (host === "youtube.com" || host.endsWith(".youtube.com") || host === "youtu.be") return "YouTube";
    if (host === "facebook.com" || host.endsWith(".facebook.com") || host === "fb.watch") return "Facebook";

    return null;
  } catch {
    return null;
  }
}

function checkFFmpeg(callback) {
  execFile("ffmpeg", ["-version"], { timeout: 5000 }, (error, stdout) => {
    if (error) {
      return callback(false, null);
    }

    const version = stdout.match(/ffmpeg version ([^\s]+)/);
    callback(true, version ? version[1] : "installé");
  });
}

app.get("/api/health", (req, res) => {
  checkFFmpeg((available, version) => {
    res.json({
      ok: true,
      service: "VideoSave",
      status: "online",
      ffmpeg: {
        available,
        version
      }
    });
  });
});

app.post("/api/info", (req, res) => {
  const { url } = req.body || {};
  const platform = typeof url === "string" ? detectPlatform(url) : null;

  if (!platform) {
    return res.status(400).json({
      ok: false,
      error: "Lien non reconnu ou invalide."
    });
  }

  res.json({
    ok: true,
    platform,
    status: "detected",
    downloadAvailable: false,
    message: "Une source vidéo autorisée est nécessaire pour poursuivre."
  });
});

app.get("/api/info-test", (req, res) => {
  res.json({
    ok: true,
    message: "La route API fonctionne correctement."
  });
});

app.post("/api/download", (req, res) => {
  res.status(501).json({
    ok: false,
    error: "Téléchargement non configuré.",
    message: "Une source de fichier autorisée est nécessaire."
  });
});

app.listen(PORT, () => {
  console.log(`VideoSave est lancé sur le port ${PORT}`);
});
