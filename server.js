
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(helmet());
app.use(cors());
app.use(express.json({ limit: "1mb" }));

function detectPlatform(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();

    if (host.includes("tiktok.com")) return "TikTok";
    if (host.includes("instagram.com")) return "Instagram";
    if (host.includes("youtube.com") || host === "youtu.be") return "YouTube";
    if (host.includes("facebook.com") || host === "fb.watch") return "Facebook";

    return null;
  } catch {
    return null;
  }
}

app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    service: "VideoSave",
    status: "online"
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

  return res.json({
    ok: true,
    platform,
    status: "detected",
    downloadAvailable: false,
    message: "Plateforme détectée. Une connexion autorisée est nécessaire pour analyser et télécharger le fichier."
  });
});

app.post("/api/download", (req, res) => {
  res.status(501).json({
    ok: false,
    error: "Le téléchargement autorisé n'est pas encore configuré.",
    message: "Cette fonction sera activée avec une source de fichier autorisée."
  });
});

app.listen(PORT, () => {
  console.log(`VideoSave est lancé sur le port ${PORT}`);
});
