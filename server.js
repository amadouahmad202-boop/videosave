
"use strict";

const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const multer = require("multer");
const fs = require("fs");
const os = require("os");
const path = require("path");
const dns = require("dns").promises;
const net = require("net");
const { spawn } = require("child_process");
const { pipeline } = require("stream/promises");
const { Readable } = require("stream");
const crypto = require("crypto");

const app = express();

const PORT = process.env.PORT || 3000;
const MAX_VIDEO_SIZE = 500 * 1024 * 1024;
const MAX_SOCIAL_SIZE = 100 * 1024 * 1024;
const MAX_TRANSCRIPTION_SIZE = 500 * 1024 * 1024;
const MAX_CONCURRENT_JOBS = 1;
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;

const TEMP_ROOT = path.join(os.tmpdir(), "multidown");
fs.mkdirSync(TEMP_ROOT, { recursive: true });

app.disable("x-powered-by");

app.use(cors());

app.use(helmet({
  crossOriginResourcePolicy: { policy: "cross-origin" },
  contentSecurityPolicy: false
}));

app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: true, limit: "2mb" }));

app.use(express.static(path.join(__dirname, "public")));

const upload = multer({
  dest: TEMP_ROOT,
  limits: {
    fileSize: MAX_VIDEO_SIZE,
    files: 1
  }
});

let activeJobs = 0;

/* =====================================================
   OUTILS GÉNÉRAUX
===================================================== */

function createTempFolder() {
  const folder = path.join(
    TEMP_ROOT,
    crypto.randomBytes(16).toString("hex")
  );

  fs.mkdirSync(folder, { recursive: true });
  return folder;
}

function removeFolder(folder) {
  if (!folder) return;

  try {
    fs.rmSync(folder, {
      recursive: true,
      force: true
    });
  } catch (error) {
    console.error("Nettoyage temporaire :", error.message);
  }
}

function removeFile(file) {
  if (!file) return;

  try {
    if (fs.existsSync(file)) {
      fs.unlinkSync(file);
    }
  } catch (error) {
    console.error("Nettoyage fichier :", error.message);
  }
}

function acquireJob(res) {
  if (activeJobs >= MAX_CONCURRENT_JOBS) {
    res.status(429).json({
      ok: false,
      error: "Le serveur traite déjà une autre demande. Réessayez dans quelques instants."
    });

    return false;
  }

  activeJobs++;
  return true;
}

function releaseJob() {
  activeJobs = Math.max(0, activeJobs - 1);
}

function createJobRelease() {
  let released = false;

  return function () {
    if (released) return;
    released = true;
    releaseJob();
  };
}

function safeFilename(name) {
  return String(name || "multidown")
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, "")
    .replace(/\s+/g, "_")
    .slice(0, 120);
}

function getDownloadName(title, extension) {
  const clean = safeFilename(title || "multidown");
  return `${clean}.${extension}`;
}

function sendError(res, error, status = 500) {
  console.error("Erreur :", error);

  if (res.headersSent) return;

  res.status(status).json({
    ok: false,
    error: error.message || "Une erreur est survenue."
  });
}

function runCommand(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      windowsHide: true,
      ...options
    });

    let stdout = "";
    let stderr = "";

    child.stdout?.on("data", data => {
      stdout += data.toString();
    });

    child.stderr?.on("data", data => {
      stderr += data.toString();
    });

    child.on("error", reject);

    child.on("close", code => {
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(new Error(
          stderr.slice(-3000) ||
          `${command} s'est terminé avec le code ${code}`
        ));
      }
    });
  });
}

function checkUrl(value) {
  let parsed;

  try {
    parsed = new URL(value);
  } catch {
    throw new Error("Adresse URL invalide.");
  }

  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new Error("Seules les adresses HTTP et HTTPS sont acceptées.");
  }

  if (parsed.username || parsed.password) {
    throw new Error("Les URL contenant des identifiants ne sont pas autorisées.");
  }

  return parsed;
}

/* =====================================================
   VALIDATION DES ADRESSES RÉSEAU
===================================================== */

function isPrivateIPv4(ip) {
  const parts = ip.split(".").map(Number);

  if (
    parts.length !== 4 ||
    parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)
  ) {
    return true;
  }

  const [a, b, c] = parts;

  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 192 && b === 0 && c === 0)
  );
}

function isPrivateIP(ip) {
  const version = net.isIP(ip);

  if (version === 4) {
    return isPrivateIPv4(ip);
  }

  if (version === 6) {
    const normalized = ip.toLowerCase();

    if (
      normalized === "::" ||
      normalized === "::1" ||
      normalized.startsWith("fc") ||
      normalized.startsWith("fd") ||
      normalized.startsWith("fe80:")
    ) {
      return true;
    }

    if (normalized.startsWith("::ffff:")) {
      const mapped = normalized.slice(7);

      if (net.isIP(mapped) === 4) {
        return isPrivateIPv4(mapped);
      }
    }

    return false;
  }

  return true;
}

async function validatePublicUrl(value) {
  const url = checkUrl(value);
  const hostname = url.hostname.toLowerCase();

  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local")
  ) {
    throw new Error("Cette adresse n'est pas autorisée.");
  }

  const addresses = await dns.lookup(hostname, {
    all: true,
    verbatim: true
  });

  if (!addresses.length) {
    throw new Error("Impossible de vérifier cette adresse.");
  }

  if (addresses.some(item => isPrivateIP(item.address))) {
    throw new Error("Cette adresse réseau n'est pas autorisée.");
  }

  return url;
}

/* =====================================================
   PLATEFORMES
===================================================== */

function hostnameMatches(host, domain) {
  return host === domain || host.endsWith("." + domain);
}

function getVideoPlatform(value) {
  const host = new URL(value).hostname.toLowerCase();

  if (
    hostnameMatches(host, "youtube.com") ||
    hostnameMatches(host, "youtu.be")
  ) {
    return "YouTube";
  }

  if (hostnameMatches(host, "tiktok.com")) {
    return "TikTok";
  }

  if (
    hostnameMatches(host, "facebook.com") ||
    hostnameMatches(host, "fb.watch")
  ) {
    return "Facebook";
  }

  if (hostnameMatches(host, "instagram.com")) {
    return "Instagram";
  }

  return "unknown";
}

async function validateRemoteVideoUrl(value) {
  const url = checkUrl(value);
  const platform = getVideoPlatform(url.href);

  if (platform === "unknown") {
    throw new Error("Cette plateforme n'est pas prise en charge.");
  }

  await validatePublicUrl(url.href);

  return url;
}

/* =====================================================
   ENVOI DE FICHIERS ET NETTOYAGE
===================================================== */

function sendFileAndCleanup(
  res,
  file,
  filename,
  folder,
  onFinish
) {
  res.download(file, filename, error => {
    removeFolder(folder);

    if (typeof onFinish === "function") {
      onFinish();
    }

    if (error) {
      console.error("Erreur d'envoi du fichier :", error.message);
    }
  });
}

function downloadBlobNotUsed() {
  // Réservé à une éventuelle extension future.
}

/* =====================================================
   INFORMATIONS VIDÉO
===================================================== */

async function getVideoInfo(url) {
  const result = await runCommand("yt-dlp", [
    "--dump-single-json",
    "--no-warnings",
    "--no-playlist",
    url
  ], {
    timeout: 120000
  });

  return JSON.parse(result.stdout);
}

function getRemoteQualities(info) {
  const formats = (info.formats || [])
    .filter(format =>
      format.vcodec &&
      format.vcodec !== "none" &&
      format.height
    )
    .sort((a, b) => (b.height || 0) - (a.height || 0));

  const unique = new Map();

  for (const format of formats) {
    const height = format.height || 0;
    const label = height ? `${height}p` : "Qualité originale";

    if (!unique.has(label)) {
      unique.set(label, {
        formatId: String(format.format_id),
        resolution: label,
        height,
        extension: format.ext || "mp4",
        fps: format.fps || null,
        filesize: format.filesize || format.filesize_approx || null,
        hasAudio: Boolean(
          format.acodec && format.acodec !== "none"
        )
      });
    }
  }

  return Array.from(unique.values());
}

/* =====================================================
   ROUTE : INFORMATIONS SUR UN LIEN
===================================================== */

app.post("/api/info", async (req, res) => {
  try {
    const url = checkUrl(req.body?.url).href;
    const platform = getVideoPlatform(url);

    /*
      Les liens directs MP4 sont traités séparément.
    */

    if (
      platform === "unknown" &&
      /\.mp4(?:$|[?#])/i.test(url)
    ) {
      await validatePublicUrl(url);

      return res.json({
        ok: true,
        platform: "Lien direct MP4",
        video: {
          title: "Vidéo MP4"
        },
        downloadAvailable: true,
        downloadUrl:
          "/api/download-direct?url=" + encodeURIComponent(url),
        formats: []
      });
    }

    if (platform === "unknown") {
      throw new Error("Cette plateforme n'est pas prise en charge.");
    }

    await validateRemoteVideoUrl(url);

    const info = await getVideoInfo(url);

    res.json({
      ok: true,
      platform,
      video: {
        title: info.title || "Vidéo sans titre",
        thumbnail: info.thumbnail || null,
        duration: info.duration || null,
        uploader: info.uploader || null
      },
      downloadAvailable: true,
      formats: getRemoteQualities(info)
    });

  } catch (error) {
    sendError(res, error, 400);
  }
});

/* =====================================================
   ROUTE : INFORMATIONS SUR LES QUALITÉS DISTANTES
===================================================== */

app.post("/api/media/remote/info", async (req, res) => {
  try {
    const url = await validateRemoteVideoUrl(req.body?.url);
    const info = await getVideoInfo(url.href);
    const qualities = getRemoteQualities(info);

    res.json({
      ok: true,
      title: info.title || "Vidéo sans titre",
      thumbnail: info.thumbnail || null,
      duration: info.duration || null,
      platform: getVideoPlatform(url.href),
      qualities
    });

  } catch (error) {
    sendError(res, error, 400);
  }
});

/* =====================================================
   TÉLÉCHARGEMENT DE VIDÉOS DISTANTES
===================================================== */

async function downloadRemoteFile(
  url,
  folder,
  formatId,
  info
) {
  const output = path.join(folder, "%(title).100B.%(ext)s");

  const args = [
    "--no-warnings",
    "--no-playlist",
    "--restrict-filenames",
    "--max-filesize", "500M",
    "-o", output
  ];

  if (formatId) {
    if (!/^[\w.-]+$/.test(String(formatId))) {
      throw new Error("Format vidéo invalide.");
    }

    const selected = (info.formats || []).find(
      item => String(item.format_id) === String(formatId)
    );

    if (!selected) {
      throw new Error("La qualité sélectionnée n'est plus disponible.");
    }

    if (selected.acodec && selected.acodec !== "none") {
      args.push("-f", String(formatId));
    } else {
      args.push("-f", `${formatId}+bestaudio/best`);
    }
  } else {
    args.push(
      "-f",
      "bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best"
    );
  }

  args.push("--merge-output-format", "mp4");
  args.push(url);

  await runCommand("yt-dlp", args, {
    timeout: 600000
  });

  const files = fs.readdirSync(folder)
    .map(name => path.join(folder, name))
    .filter(file => fs.statSync(file).isFile());

  if (!files.length) {
    throw new Error("Le téléchargement n'a produit aucun fichier.");
  }

  const file = files[0];

  if (fs.statSync(file).size > MAX_VIDEO_SIZE) {
    throw new Error("Le fichier dépasse la limite autorisée.");
  }

  return file;
}

app.get("/api/media/remote/download", async (req, res) => {
  if (!acquireJob(res)) return;

  const release = createJobRelease();
  const folder = createTempFolder();

  try {
    const url = await validateRemoteVideoUrl(req.query.url);
    const formatId = req.query.formatId || null;

    const info = await getVideoInfo(url.href);

    const file = await downloadRemoteFile(
      url.href,
      folder,
      formatId,
      info
    );

    const extension =
      path.extname(file).slice(1).toLowerCase() || "mp4";

    sendFileAndCleanup(
      res,
      file,
      getDownloadName(info.title, extension),
      folder,
      release
    );

  } catch (error) {
    removeFolder(folder);
    release();
    sendError(res, error, 400);
  }
});

/* =====================================================
   TÉLÉCHARGEMENT DIRECT
===================================================== */

app.get("/api/download-direct", async (req, res) => {
  if (!acquireJob(res)) return;

  const release = createJobRelease();
  const folder = createTempFolder();

  try {
    const url = await validatePublicUrl(req.query.url);

    const response = await fetch(url.href, {
      redirect: "error",
      signal: AbortSignal.timeout(60000)
    });

    if (!response.ok) {
      throw new Error("Impossible de récupérer ce fichier.");
    }

    const contentType = response.headers.get("content-type") || "";

    if (
      !contentType.includes("video") &&
      !contentType.includes("octet-stream")
    ) {
      throw new Error("Cette adresse ne semble pas pointer vers une vidéo.");
    }

    const contentLength = Number(
      response.headers.get("content-length") || 0
    );

    if (contentLength > MAX_VIDEO_SIZE) {
      throw new Error("Le fichier est trop volumineux.");
    }

    const file = path.join(folder, "video.mp4");

    await pipeline(
      Readable.fromWeb(response.body),
      fs.createWriteStream(file)
    );

    if (fs.statSync(file).size > MAX_VIDEO_SIZE) {
      throw new Error("Le fichier est trop volumineux.");
    }

    sendFileAndCleanup(
      res,
      file,
      "video.mp4",
      folder,
      release
    );

  } catch (error) {
    removeFolder(folder);
    release();
    sendError(res, error, 400);
  }
});

/* =====================================================
   TÉLÉCHARGEMENT SOCIAL
===================================================== */

app.get("/api/download-social", async (req, res) => {
  if (!acquireJob(res)) return;

  const release = createJobRelease();
  const folder = createTempFolder();

  try {
    const url = await validateRemoteVideoUrl(req.query.url);
    const info = await getVideoInfo(url.href);

    const file = await downloadRemoteFile(
      url.href,
      folder,
      null,
      info
    );

    if (fs.statSync(file).size > MAX_SOCIAL_SIZE) {
      throw new Error("Cette vidéo dépasse la limite autorisée.");
    }

    sendFileAndCleanup(
      res,
      file,
      getDownloadName(
        info.title,
        path.extname(file).slice(1) || "mp4"
      ),
      folder,
      release
    );

  } catch (error) {
    removeFolder(folder);
    release();
    sendError(res, error, 400);
  }
});

/* =====================================================
   CONVERSION MP4 / MP3 / M4A / WAV
===================================================== */

const conversionFormats = {
  mp4: {
    extension: "mp4",
    args: [
      "-c:v", "libx264",
      "-preset", "veryfast",
      "-crf", "23",
      "-c:a", "aac",
      "-b:a", "192k",
      "-movflags", "+faststart"
    ]
  },

  mp3: {
    extension: "mp3",
    args: [
      "-vn",
      "-c:a", "libmp3lame",
      "-b:a", "192k"
    ]
  },

  m4a: {
    extension: "m4a",
    args: [
      "-vn",
      "-c:a", "aac",
      "-b:a", "192k"
    ]
  },

  wav: {
    extension: "wav",
    args: [
      "-vn",
      "-c:a", "pcm_s16le"
    ]
  }
};

async function convertFile(input, output, format) {
  const settings = conversionFormats[format];

  if (!settings) {
    throw new Error("Format de conversion non pris en charge.");
  }

  await runCommand("ffmpeg", [
    "-y",
    "-i", input,
    ...settings.args,
    output
  ], {
    timeout: 600000
  });
}

/* =====================================================
   TRANSCRIPTION OPENAI
===================================================== */

async function transcribeAudioChunk(file) {
  if (!OPENAI_API_KEY) {
    const error = new Error(
      "La transcription n'est pas configurée. Ajoutez OPENAI_API_KEY dans les variables d'environnement."
    );

    error.status = 503;
    throw error;
  }

  const stats = fs.statSync(file);

  if (stats.size > 24 * 1024 * 1024) {
    throw new Error("Le segment audio dépasse la limite autorisée.");
  }

  const audio = fs.readFileSync(file);
  const form = new FormData();

  form.append(
    "file",
    new Blob([audio], { type: "audio/mpeg" }),
    path.basename(file)
  );

  form.append("model", "gpt-transcribe");
  form.append("response_format", "json");

  form.append(
    "prompt",
    "Transcribe exactly what is spoken. Preserve the original spoken language. Do not translate. Use natural punctuation."
  );

  const response = await fetch(
    "https://api.openai.com/v1/audio/transcriptions",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${OPENAI_API_KEY}`
      },
      body: form,
      signal: AbortSignal.timeout(300000)
    }
  );

  let result;

  try {
    result = await response.json();
  } catch {
    throw new Error("Réponse invalide du service de transcription.");
  }

  if (!response.ok) {
    throw new Error(
      result.error?.message ||
      "Le service de transcription OpenAI a rencontré une erreur."
    );
  }

  if (typeof result.text !== "string") {
    throw new Error("Aucun texte n'a été retourné.");
  }

  return result.text.trim();
}

/* =====================================================
   PRÉPARATION ET DÉCOUPAGE AUDIO
===================================================== */

async function prepareAudioChunks(input, folder) {
  const audioFile = path.join(folder, "audio.mp3");

  await runCommand("ffmpeg", [
    "-y",
    "-i", input,
    "-vn",
    "-ac", "1",
    "-ar", "16000",
    "-b:a", "48k",
    audioFile
  ], {
    timeout: 600000
  });

  const pattern = path.join(folder, "segment_%03d.mp3");

  await runCommand("ffmpeg", [
    "-y",
    "-i", audioFile,
    "-f", "segment",
    "-segment_time", "480",
    "-reset_timestamps", "1",
    "-c", "copy",
    pattern
  ], {
    timeout: 600000
  });

  const chunks = fs.readdirSync(folder)
    .filter(name => /^segment_\d+\.mp3$/.test(name))
    .sort()
    .map(name => path.join(folder, name));

  if (!chunks.length) {
    throw new Error("Impossible de préparer l'audio.");
  }

  return chunks;
}

async function transcribeAudioFile(input, folder) {
  const chunks = await prepareAudioChunks(input, folder);
  const results = [];

  for (const chunk of chunks) {
    const text = await transcribeAudioChunk(chunk);

    if (text) {
      results.push(text);
    }
  }

  return results.join("\n\n").trim();
}

async function transcribeLocalFile(input, folder) {
  if (!fs.existsSync(input)) {
    throw new Error("Le fichier à transcrire est introuvable.");
  }

  if (fs.statSync(input).size > MAX_TRANSCRIPTION_SIZE) {
    throw new Error("Le fichier dépasse la limite de transcription.");
  }

  return transcribeAudioFile(input, folder);
}

/* =====================================================
   ROUTE DE CONVERSION ET TRANSCRIPTION LOCALE
===================================================== */

app.post(
  "/api/convert/:format",
  upload.single("video"),
  async (req, res) => {
    const folder = createTempFolder();

    try {
      if (!req.file) {
        throw new Error("Aucun fichier reçu.");
      }

      const format = String(req.params.format || "").toLowerCase();

      if (format === "transcription") {
        const text = await transcribeLocalFile(
          req.file.path,
          folder
        );

        res.json({
          ok: true,
          text
        });

        return;
      }

      if (!conversionFormats[format]) {
        throw new Error("Format non pris en charge.");
      }

      const originalExtension =
        path.extname(req.file.originalname).toLowerCase();

      const extension = /^\.[a-z0-9]{1,10}$/.test(originalExtension)
        ? originalExtension
        : ".mp4";

      const input = path.join(folder, `source${extension}`);
      const output = path.join(folder, `resultat.${format}`);

      fs.renameSync(req.file.path, input);

      await convertFile(input, output, format);

      sendFileAndCleanup(
        res,
        output,
        getDownloadName(
          path.parse(req.file.originalname).name,
          format
        ),
        folder
      );

    } catch (error) {
      removeFile(req.file?.path);
      removeFolder(folder);

      sendError(res, error, error.status || 400);

    } finally {
      removeFile(req.file?.path);
    }
  }
);

/* =====================================================
   TRANSCRIPTION D'UNE VIDÉO DISTANTE
===================================================== */

app.post(
  "/api/media/remote/transcribe",
  async (req, res) => {
    if (!acquireJob(res)) return;

    const folder = createTempFolder();

    try {
      if (!OPENAI_API_KEY) {
        return res.status(503).json({
          ok: false,
          error: "La transcription n'est pas encore configurée sur le serveur."
        });
      }

      const url = await validateRemoteVideoUrl(req.body?.url);

      const audioOutput = path.join(
        folder,
        "audio.%(ext)s"
      );

      await runCommand("yt-dlp", [
        "--no-warnings",
        "--no-playlist",
        "--max-filesize", "500M",
        "-x",
        "--audio-format", "mp3",
        "--audio-quality", "5",
        "-o", audioOutput,
        url.href
      ], {
        timeout: 600000
      });

      const files = fs.readdirSync(folder)
        .filter(name => name.startsWith("audio."))
        .map(name => path.join(folder, name));

      if (!files.length) {
        throw new Error("Impossible d'extraire l'audio de cette vidéo.");
      }

      const text = await transcribeAudioFile(
        files[0],
        folder
      );

      res.json({
        ok: true,
        text
      });

    } catch (error) {
      sendError(res, error, error.status || 400);

    } finally {
      removeFolder(folder);
      releaseJob();
    }
  }
);

/* =====================================================
   PISTES AUDIO
   ROUTES CONSERVÉES CÔTÉ SERVEUR
===================================================== */

app.post(
  "/api/media/tracks",
  upload.single("video"),
  async (req, res) => {
    const folder = createTempFolder();

    try {
      if (!req.file) {
        throw new Error("Aucun fichier reçu.");
      }

      const output = await runCommand("ffprobe", [
        "-v", "quiet",
        "-print_format", "json",
        "-show_streams",
        req.file.path
      ]);

      const data = JSON.parse(output.stdout);

      const tracks = (data.streams || [])
        .filter(stream => stream.codec_type === "audio")
        .map((stream, index) => ({
          index,
          codec: stream.codec_name,
          language: stream.tags?.language || "und",
          title: stream.tags?.title || `Piste audio ${index + 1}`,
          channels: stream.channels
        }));

      res.json({
        ok: true,
        tracks
      });

    } catch (error) {
      sendError(res, error, 400);

    } finally {
      removeFile(req.file?.path);
      removeFolder(folder);
    }
  }
);

app.get(
  "/api/media/audio/:index/:format",
  (req, res) => {
    res.status(410).json({
      ok: false,
      error: "Cette ancienne route nécessite un fichier source."
    });
  }
);

app.get(
  "/api/media/subtitles/:index/:format",
  (req, res) => {
    res.status(410).json({
      ok: false,
      error: "Cette ancienne route nécessite un fichier source."
    });
  }
);

app.post(
  "/api/media/remote/subtitles",
  (req, res) => {
    res.status(410).json({
      ok: false,
      error: "L'export des sous-titres n'est pas disponible dans cette version."
    });
  }
);

/* =====================================================
   COMPRESSION DÉSACTIVÉE
===================================================== */

app.post("/api/compress/:level", (req, res) => {
  res.status(410).json({
    ok: false,
    error: "La compression vidéo est désactivée."
  });
});

/* =====================================================
   GESTION DES ERREURS
===================================================== */

app.use((req, res) => {
  res.status(404).json({
    ok: false,
    error: "Route introuvable."
  });
});

app.use((error, req, res, next) => {
  console.error("Erreur serveur :", error);

  if (res.headersSent) {
    return next(error);
  }

  if (error instanceof multer.MulterError) {
    const status = error.code === "LIMIT_FILE_SIZE" ? 413 : 400;

    return res.status(status).json({
      ok: false,
      error: error.code === "LIMIT_FILE_SIZE"
        ? "Le fichier dépasse la limite de 500 Mo."
        : "Erreur lors de l'envoi du fichier."
    });
  }

  res.status(error.status || 500).json({
    ok: false,
    error: error.message || "Erreur interne du serveur."
  });
});

/* =====================================================
   DÉMARRAGE
===================================================== */

app.listen(PORT, () => {
  console.log(`Multi Down démarré sur le port ${PORT}`);
});
