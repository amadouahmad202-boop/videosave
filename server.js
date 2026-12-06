
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const multer = require("multer");
const { execFile } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { randomUUID } = require("crypto");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: [
          "'self'",
          "'unsafe-inline'",
          "https://pagead2.googlesyndication.com",
          "https://googleads.g.doubleclick.net",
          "https://tpc.googlesyndication.com"
        ],
        styleSrc: [
          "'self'",
          "'unsafe-inline'",
          "https://fonts.googleapis.com"
        ],
        fontSrc: [
          "'self'",
          "https://fonts.gstatic.com",
          "data:"
        ],
        imgSrc: ["'self'", "data:", "https:"],
        connectSrc: [
          "'self'",
          "https://pagead2.googlesyndication.com",
          "https://googleads.g.doubleclick.net",
          "https://www.googleapis.com"
        ],
        frameSrc: [
          "'self'",
          "https://googleads.g.doubleclick.net",
          "https://tpc.googlesyndication.com"
        ],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        upgradeInsecureRequests: []
      }
    }
  })
);

app.use(cors());
app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

// Reconnaissance des plateformes
function detectPlatform(url) {
  try {
    const parsed = new URL(url);

    if (!["http:", "https:"].includes(parsed.protocol)) {
      return null;
    }

    const host = parsed.hostname.toLowerCase();

    if (host === "tiktok.com" || host.endsWith(".tiktok.com")) {
      return "TikTok";
    }

    if (host === "instagram.com" || host.endsWith(".instagram.com")) {
      return "Instagram";
    }

    if (
      host === "youtube.com" ||
      host.endsWith(".youtube.com") ||
      host === "youtu.be"
    ) {
      return "YouTube";
    }

    if (
      host === "facebook.com" ||
      host.endsWith(".facebook.com") ||
      host === "fb.watch"
    ) {
      return "Facebook";
    }

    return null;
  } catch {
    return null;
  }
}

// Extraction de l'identifiant YouTube
function getYouTubeVideoId(url) {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();

    let id = null;

    if (host === "youtu.be") {
      id = parsed.pathname.split("/").filter(Boolean)[0];
    } else if (
      host === "youtube.com" ||
      host.endsWith(".youtube.com")
    ) {
      if (parsed.pathname === "/watch") {
        id = parsed.searchParams.get("v");
      } else {
        const match = parsed.pathname.match(
          /^\/(shorts|embed|live)\/([a-zA-Z0-9_-]+)/
        );

        if (match) {
          id = match[2];
        }
      }
    }

    if (!id || !/^[a-zA-Z0-9_-]{11}$/.test(id)) {
      return null;
    }

    return id;
  } catch {
    return null;
  }
}

// Informations publiques YouTube via l'API officielle
async function getYouTubeInfo(videoId) {
  const apiKey = process.env.YOUTUBE_API_KEY;

  if (!apiKey) {
    return {
      available: false,
      message: "La clé YouTube API n'est pas configurée."
    };
  }

  const apiUrl = new URL(
    "https://www.googleapis.com/youtube/v3/videos"
  );

  apiUrl.searchParams.set("part", "snippet,contentDetails");
  apiUrl.searchParams.set("id", videoId);
  apiUrl.searchParams.set("key", apiKey);

  try {
    const response = await fetch(apiUrl);

    if (!response.ok) {
      return {
        available: false,
        message: "Impossible de récupérer les informations YouTube."
      };
    }

    const data = await response.json();
    const video = data.items && data.items[0];

    if (!video) {
      return {
        available: false,
        message: "Vidéo introuvable ou inaccessible."
      };
    }

    const snippet = video.snippet;

    return {
      available: true,
      title: snippet.title,
      channel: snippet.channelTitle,
      thumbnail:
        snippet.thumbnails.high?.url ||
        snippet.thumbnails.medium?.url ||
        snippet.thumbnails.default?.url ||
        null,
      duration: video.contentDetails?.duration || null
    };
  } catch (error) {
    console.error("Erreur YouTube API:", error.message);

    return {
      available: false,
      message: "Erreur lors de la communication avec YouTube."
    };
  }
}

// Vérification FFmpeg
function checkFFmpeg(callback) {
  execFile("ffmpeg", ["-version"], { timeout: 5000 }, (error, stdout) => {
    if (error) {
      return callback(false, null);
    }

    const version = stdout.match(/ffmpeg version ([^\s]+)/);
    callback(true, version ? version[1] : "installé");
  });
}

// Santé du serveur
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

app.get("/api/info-test", (req, res) => {
  res.json({
    ok: true,
    message: "La route API fonctionne correctement."
  });
});

// Analyse des liens
app.post("/api/info", async (req, res) => {
  const { url } = req.body || {};
  const platform =
    typeof url === "string" ? detectPlatform(url) : null;

  if (!platform) {
    return res.status(400).json({
      ok: false,
      error: "Lien non reconnu ou invalide."
    });
  }

  if (platform === "YouTube") {
    const videoId = getYouTubeVideoId(url);

    if (!videoId) {
      return res.status(400).json({
        ok: false,
        error: "Lien YouTube invalide ou format non reconnu."
      });
    }

    const info = await getYouTubeInfo(videoId);

    return res.json({
      ok: true,
      platform: "YouTube",
      status: "detected",
      videoId,
      video: info.available ? info : null,
      downloadAvailable: false,
      message: info.available
        ? "Vidéo reconnue. Les informations publiques sont disponibles, mais le téléchargement direct nécessite une source et une autorisation adaptées."
        : info.message
    });
  }

  return res.json({
    ok: true,
    platform,
    status: "detected",
    downloadAvailable: false,
    message:
      "Lien reconnu. Le téléchargement direct n'est pas encore disponible pour cette plateforme."
  });
});

// Réception des fichiers à convertir
const upload = multer({
  dest: os.tmpdir(),
  limits: {
    fileSize: 100 * 1024 * 1024,
    files: 1
  },
  fileFilter: (req, file, callback) => {
    if (!file.mimetype.startsWith("video/")) {
      return callback(new Error("Choisis un fichier vidéo."));
    }

    callback(null, true);
  }
});

function removeFile(filePath) {
  if (filePath) {
    fs.unlink(filePath, () => {});
  }
}

// Conversion MP4 / MP3
app.post("/api/convert/:format", (req, res) => {
  const format = req.params.format;

  if (!["mp4", "mp3"].includes(format)) {
    return res.status(400).json({
      ok: false,
      error: "Format non pris en charge."
    });
  }

  upload.single("video")(req, res, (uploadError) => {
    if (uploadError) {
      return res.status(400).json({
        ok: false,
        error: uploadError.message
      });
    }

    if (!req.file) {
      return res.status(400).json({
        ok: false,
        error: "Aucune vidéo reçue."
      });
    }

    const inputPath = req.file.path;
    const outputPath = path.join(
      os.tmpdir(),
      `${randomUUID()}.${format}`
    );

    let args;

    if (format === "mp4") {
      args = [
        "-y",
        "-i", inputPath,
        "-map", "0:v:0",
        "-map", "0:a?",
        "-c:v", "libx264",
        "-preset", "veryfast",
        "-crf", "23",
        "-c:a", "aac",
        "-b:a", "128k",
        "-movflags", "+faststart",
        outputPath
      ];
    } else {
      args = [
        "-y",
        "-i", inputPath,
        "-map", "0:a:0",
        "-vn",
        "-codec:a", "libmp3lame",
        "-q:a", "2",
        outputPath
      ];
    }

    execFile("ffmpeg", args, { timeout: 120000 }, (error) => {
      removeFile(inputPath);

      if (error) {
        removeFile(outputPath);

        return res.status(422).json({
          ok: false,
          error:
            format === "mp3"
              ? "Conversion impossible. Vérifie que la vidéo contient du son."
              : "Impossible de convertir cette vidéo."
        });
      }

      res.download(
        outputPath,
        `videosave.${format}`,
        (downloadError) => {
          removeFile(outputPath);

          if (downloadError && !res.headersSent) {
            res.status(500).json({
              ok: false,
              error: "Erreur pendant le téléchargement."
            });
          }
        }
      );
    });
  });
});

// Gestion des erreurs
app.use((err, req, res, next) => {
  console.error(err.message);

  if (!res.headersSent) {
    res.status(400).json({
      ok: false,
      error: err.message || "Une erreur est survenue."
    });
  }
});

app.listen(PORT, () => {
  console.log(`VideoSave est lancé sur le port ${PORT}`);
});
 
