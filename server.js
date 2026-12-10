
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const multer = require("multer");
const { execFile, spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const dns = require("dns").promises;
const net = require("net");
const { Readable, Transform } = require("stream");
const { pipeline } = require("stream/promises");
const { randomUUID } = require("crypto");

require("dns").setDefaultResultOrder("ipv4first");

const app = express();
const PORT = process.env.PORT || 3000;
const MAX_VIDEO_SIZE = 500 * 1024 * 1024; 

// Vérification de yt-dlp
execFile(
  process.env.YT_DLP_PATH || "yt-dlp",
  ["--version"],
  (error, stdout, stderr) => {
    console.log("YT-DLP VERSION:", stdout);
    if (error) console.log("YT-DLP ERROR:", error.message);
    if (stderr) console.log("YT-DLP STDERR:", stderr);
  }
);

execFile("deno", ["--version"], (error, stdout, stderr) => {
  console.log("DENO VERSION:", stdout);
  if (error) console.log("DENO ERROR:", error.message);
  if (stderr) console.log("DENO STDERR:", stderr);
});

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
          "https://tpc.googlesyndication.com",
          "https://www.instagram.com",
          "https://connect.facebook.net"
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
        imgSrc: [
          "'self'",
          "data:",
          "https:"
        ],
        connectSrc: [
          "'self'",
          "https://pagead2.googlesyndication.com",
          "https://googleads.g.doubleclick.net",
          "https://www.googleapis.com",
          "https://graph.facebook.com"
        ],
        frameSrc: [
          "'self'",
          "https://www.tiktok.com",
          "https://googleads.g.doubleclick.net",
          "https://tpc.googlesyndication.com",
          "https://www.instagram.com",
          "https://www.facebook.com",
          "https://staticxx.facebook.com"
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

// Vérification des adresses IP publiques
function isPublicIPv4(ip) {
  const parts = ip.split(".").map(Number);

  if (
    parts.length !== 4 ||
    parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)
  ) {
    return false;
  }

  const [a, b, c] = parts;

  if (
    a === 0 || a === 10 || a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 198 && (b === 18 || b === 19))
  ) {
    return false;
  }

  return true;
}

function isPublicIP(ip) {
  const version = net.isIP(ip);

  if (version === 4) return isPublicIPv4(ip);
  if (version === 6) return false;

  return false;
}

// Validation des liens publics
async function validateDirectUrl(value) {
  let parsed;

  try {
    parsed = new URL(value);
  } catch {
    throw new Error("Adresse vidéo invalide.");
  }

  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    !parsed.hostname
  ) {
    throw new Error("Adresse vidéo non autorisée.");
  }

  const hostname = parsed.hostname.toLowerCase();

  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local")
  ) {
    throw new Error("Adresse de serveur non autorisée.");
  }

  if (net.isIP(hostname)) {
    if (!isPublicIP(hostname)) {
      throw new Error("Adresse IP non publique.");
    }
  } else {
    let addresses;

    try {
      addresses = await dns.lookup(hostname, { all: true });
    } catch {
      throw new Error("Impossible de trouver le serveur du lien.");
    }

    const ipv4Addresses = addresses.filter(
      item => net.isIP(item.address) === 4
    );

    if (
      ipv4Addresses.length === 0 ||
      ipv4Addresses.some(item => !isPublicIPv4(item.address))
    ) {
      throw new Error("Le serveur du lien n'est pas autorisé.");
    }
  }

  return parsed;
}

// Vérification du fichier MP4 distant
async function inspectDirectVideo(value) {
  const parsed = await validateDirectUrl(value);

  let response;

  try {
    response = await fetch(parsed, {
      method: "GET",
      headers: { Range: "bytes=0-31" },
      redirect: "manual",
      signal: AbortSignal.timeout(12000)
    });
  } catch {
    throw new Error("Impossible de joindre le fichier vidéo.");
  }

  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    throw new Error("Les redirections ne sont pas acceptées pour ce lien.");
  }

  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error("Le fichier vidéo est inaccessible.");
  }

  const contentType = (
    response.headers.get("content-type") || ""
  ).toLowerCase();

  if (
    !contentType.includes("video/mp4") &&
    !contentType.includes("application/octet-stream")
  ) {
    await response.body.cancel();
    throw new Error("Cette adresse ne semble pas pointer vers une vidéo MP4.");
  }

  const reader = response.body.getReader();
  let header = new Uint8Array(0);

  try {
    while (header.length < 8) {
      const { done, value } = await reader.read();

      if (done) break;

      const combined = new Uint8Array(header.length + value.length);
      combined.set(header);
      combined.set(value, header.length);
      header = combined;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }

  const isMp4 =
    header.length >= 8 &&
    header[4] === 0x66 &&
    header[5] === 0x74 &&
    header[6] === 0x79 &&
    header[7] === 0x70;

  if (!isMp4) {
    throw new Error("Le contenu reçu n'est pas un fichier MP4 valide.");
  }

  const contentRange = response.headers.get("content-range") || "";
  const rangeMatch = contentRange.match(/\/(\d+)$/);
  const lengthHeader = response.headers.get("content-length");

  const size = rangeMatch
    ? Number(rangeMatch[1])
    : Number(lengthHeader || 0);

  if (size > MAX_VIDEO_SIZE) {
    throw new Error("La vidéo dépasse la limite de 100 Mo.");
  }

  return {
    url: parsed.toString(),
    size: size || null,
    contentType
  };
}

// Reconnaissance des plateformes
function detectPlatform(url) {
  try {
    const parsed = new URL(url);

    if (!["http:", "https:"].includes(parsed.protocol)) return null;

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

const SOCIAL_HOSTS = {
  TikTok: [
    "tiktok.com", "www.tiktok.com", "m.tiktok.com",
    "vm.tiktok.com", "vt.tiktok.com"
  ],
  Instagram: [
    "instagram.com", "www.instagram.com",
    "m.instagram.com", "instagr.am", "www.instagr.am"
  ],
  Facebook: [
    "facebook.com", "www.facebook.com", "m.facebook.com",
    "mbasic.facebook.com", "fb.watch"
  ],
  YouTube: [
    "youtube.com", "www.youtube.com", "m.youtube.com",
    "music.youtube.com", "youtu.be"
  ]
};

function downloadSocialVideo(url, res) {
  let parsed;

  try {
    parsed = new URL(url);
  } catch {
    return res.status(400).json({
      ok: false,
      error: "Lien vidéo invalide."
    });
  }

  const platform = detectPlatform(url);
  const allowedHosts = SOCIAL_HOSTS[platform];

  if (
    !allowedHosts ||
    !allowedHosts.includes(parsed.hostname.toLowerCase()) ||
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password
  ) {
    return res.status(400).json({
      ok: false,
      error: "Cette adresse n'est pas autorisée."
    });
  }

  const ytDlpPath =
    process.env.YT_DLP_PATH || "yt-dlp";

  const folder = path.join(
    os.tmpdir(),
    `videosave-${randomUUID()}`
  );
  
  fs.mkdir(folder, { recursive: true }, error => {
    if (error) {
      return res.status(500).json({
        ok: false,
        error: "Impossible de préparer le téléchargement."
      });
    }

    
const args = [
  "--no-playlist",
  "--no-progress",
  "--no-warnings",
  "--verbose",
  "--socket-timeout", "30",
  "--max-filesize", "100M",
  "--format", "best",
  "--output", path.join(folder, "%(id)s.%(ext)s"),
  "--print", "after_move:filepath",
  parsed.toString()
];


    const child = spawn(ytDlpPath, args, {
      shell: false,
      windowsHide: true
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    child.stdout.on("data", chunk => {
      stdout += chunk.toString();
      if (stdout.length > 20000) {
        stdout = stdout.slice(-20000);
      }
    });

    child.stderr.on("data", chunk => {
  const message = chunk.toString();

  stderr += message;

  if (stderr.length > 15000) {
    stderr = stderr.slice(-15000);
  }

  console.log("[YT-DLP]", message.trim());
}); 

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, 180000);

    child.on("error", error => {
      clearTimeout(timer);
      console.error("Erreur yt-dlp:", error.message);
      fs.rm(folder, { recursive: true, force: true }, () => {});

      if (!res.headersSent) {
        res.status(500).json({
          ok: false,
          error: "Le moteur de téléchargement est indisponible."
        });
      }
    });

    child.on("close", code => {
      clearTimeout(timer);

      if (res.destroyed) {
        fs.rm(folder, { recursive: true, force: true }, () => {});
        return;
      }

      if (timedOut || code !== 0) {
        console.error("yt-dlp:", stderr.slice(-2000));

        fs.rm(folder, { recursive: true, force: true }, () => {});

        if (!res.headersSent) {
          res.status(422).json({
            ok: false,
            error: timedOut
              ? "Le téléchargement a dépassé le délai autorisé."
              : "Téléchargement impossible. Cette vidéo est peut-être privée, protégée ou inaccessible."
          });
        }
        return;
      }

      const outputPath = stdout
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .pop();

      if (!outputPath) {
        fs.rm(folder, { recursive: true, force: true }, () => {});
        return res.status(422).json({
          ok: false,
          error: "Aucun fichier vidéo n'a été généré."
        });
      }

      const resolvedFolder = path.resolve(folder) + path.sep;
      const resolvedFile = path.resolve(outputPath);

      if (!resolvedFile.startsWith(resolvedFolder)) {
        fs.rm(folder, { recursive: true, force: true }, () => {});
        return res.status(400).json({
          ok: false,
          error: "Chemin de fichier non autorisé."
        });
      }

      fs.stat(resolvedFile, (statError, stats) => {
        if (
          statError ||
          !stats.isFile() ||
          stats.size > MAX_VIDEO_SIZE
        ) {
          fs.rm(folder, { recursive: true, force: true }, () => {});
          return res.status(413).json({
            ok: false,
            error: "Fichier absent ou supérieur à 100 Mo."
          });
        }

        res.download(
          resolvedFile,
          "videosave.mp4",
          downloadError => {
            fs.rm(folder, { recursive: true, force: true }, () => {});

            if (downloadError && !res.headersSent) {
              res.status(500).json({
                ok: false,
                error: "Erreur pendant l'envoi de la vidéo."
              });
            }
          }
        );
      });
    });
  });
}

// Informations d'intégration officielle TikTok

async function getTikTokInfo(videoUrl) {
  let parsed;

  try {
    parsed = new URL(videoUrl);
  } catch {
    return {
      available: false,
      message: "Adresse TikTok invalide."
    };
  }

  const allowedHosts = [
    "tiktok.com",
    "www.tiktok.com",
    "m.tiktok.com",
    "vm.tiktok.com",
    "vt.tiktok.com"
  ];

  if (
    !allowedHosts.includes(parsed.hostname.toLowerCase()) ||
    !["http:", "https:"].includes(parsed.protocol)
  ) {
    return {
      available: false,
      message: "Adresse TikTok non prise en charge."
    };
  }

  try {
    const oembedUrl = new URL("https://www.tiktok.com/oembed");
    oembedUrl.searchParams.set("url", parsed.toString());

    const response = await fetch(oembedUrl, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(15000)
    });

    if (!response.ok) {
      return {
        available: false,
        message: "TikTok ne permet pas de charger cet aperçu."
      };
    }

    const data = await response.json();

    const videoId = String(data.embed_product_id || "");

    if (!/^\d+$/.test(videoId)) {
      return {
        available: false,
        message: "Identifiant vidéo TikTok introuvable."
      };
    }

    const usernameMatch = parsed.pathname.match(/^\/@([^/]+)/);

    return {
      available: true,
      title: data.title || "Vidéo TikTok",
      authorName:
        data.author_name ||
        (usernameMatch ? "@" + usernameMatch[1] : "Créateur TikTok"),
      authorUrl: data.author_url || null,
      thumbnail: data.thumbnail_url || null,
      embedUrl:
        `https://www.tiktok.com/player/v1/${videoId}?description=1&music_info=1`
    };

  } catch (error) {
    console.error("Erreur TikTok oEmbed:", error.message);

    return {
      available: false,
      message: "Impossible de charger l'aperçu TikTok."
    };
  }
}


// Aperçu officiel Facebook et Instagram
async function getMetaEmbedInfo(platform, videoUrl) {
  let parsed;

  try {
    parsed = new URL(videoUrl);
  } catch {
    return {
      available: false,
      message: "Adresse invalide."
    };
  }

  const host = parsed.hostname.toLowerCase();

  const allowedHosts = platform === "Instagram"
    ? ["instagram.com", "www.instagram.com"]
    : [
        "facebook.com",
        "www.facebook.com",
        "m.facebook.com",
        "fb.watch"
      ];

  if (!allowedHosts.includes(host)) {
    return {
      available: false,
      message: "Cette adresse n'est pas prise en charge."
    };
  }

  const endpoint = platform === "Instagram"
  ? "instagram_oembed"
  : "oembed_video"; 

  try {
    const apiUrl = new URL(
      `https://graph.facebook.com/v27.0/${endpoint}`
    );

    apiUrl.searchParams.set("url", parsed.toString());
    apiUrl.searchParams.set("omitscript", "true");

    const response = await fetch(apiUrl, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(12000)
    });

    const data = await response.json();

    if (!response.ok || !data.thumbnail_url) { 
  console.error(
    "Erreur Meta oEmbed:",
    response.status,
    JSON.stringify(data)
  );

  return {
    available: false,
    message: "Meta ne permet pas de récupérer l'aperçu de ce contenu."
  };
    } 

    return {
  available: true,
  provider: data.provider_name || platform,
  title: data.title || data.author_name || "Vidéo " + platform,
  authorName: data.author_name || null,
  thumbnail: data.thumbnail_url
}; 

  } catch (error) {
    console.error("Erreur Meta oEmbed:", error.message);

    return {
      available: false,
      message: "Impossible de charger l'aperçu pour le moment."
    };
  }
}

// Identifiant YouTube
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

        if (match) id = match[2];
      }
    }

    return id && /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

// Informations publiques YouTube
async function getYouTubeInfo(videoId) {
  const apiKey = process.env.YOUTUBE_API_KEY;

  if (!apiKey) {
    return {
      available: false,
      message: "La clé YouTube API n'est pas configurée."
    };
  }

  const apiUrl = new URL("https://www.googleapis.com/youtube/v3/videos");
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
    if (error) return callback(false, null);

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
      ffmpeg: { available, version }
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

  if (typeof url !== "string" || !url.trim()) {
    return res.status(400).json({
      ok: false,
      error: "Colle une adresse vidéo valide."
    });
  }

  const cleanUrl = url.trim();
  const platform = detectPlatform(cleanUrl);

  // Les liens directs MP4 sont traités séparément.
  if (!platform) {
    try {
      const video = await inspectDirectVideo(cleanUrl);

      return res.json({
        ok: true,
        platform: "Lien direct MP4",
        status: "detected",
        video: {
          available: true,
          size: video.size,
          contentType: video.contentType
        },
        downloadAvailable: true,
        message: "Vidéo MP4 vérifiée. Le téléchargement est disponible."
      });
    } catch (error) {
      return res.status(400).json({
        ok: false,
        error: "Lien non reconnu ou fichier MP4 inaccessible."
      });
    }
  }

  
  // Aperçu officiel TikTok
  if (platform === "TikTok") {
    const info = await getTikTokInfo(cleanUrl);

    return res.json({
      ok: true,
      platform: "TikTok",
      status: "detected",
      video: info.available ? info : null,
      downloadAvailable: true,
      downloadUrl: "/api/download-social?url=" +
        encodeURIComponent(cleanUrl),
      downloadGuide: "Téléchargement disponible pour les vidéos autorisées.",
      message: info.available
        ? "Vidéo TikTok reconnue. L'aperçu officiel est disponible."
        : info.message
    });
  }
  
  // Informations YouTube officielles
  if (platform === "YouTube") {
    const videoId = getYouTubeVideoId(cleanUrl);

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
      embedUrl: `https://www.youtube.com/embed/${videoId}`,
      message: info.available
        ? "Vidéo YouTube reconnue. Tu peux la regarder avec le lecteur officiel."
        : info.message
    });
  }

  // Aperçu officiel Instagram

  if (platform === "Instagram") {
    const info = await getMetaEmbedInfo("Instagram", cleanUrl);

    return res.json({
      ok: true,
      platform: "Instagram",
      status: "detected",
      video: info.available ? info : null,
      downloadAvailable: true,
      downloadUrl: "/api/download-social?url=" +
        encodeURIComponent(cleanUrl),
      downloadGuide: "Téléchargement disponible pour les vidéos autorisées.",
      message: info.available
        ? "Contenu Instagram reconnu. L'aperçu officiel est disponible."
        : info.message
    });
  }


  
  // Aperçu officiel Facebook
  if (platform === "Facebook") {
    const info = await getMetaEmbedInfo("Facebook", cleanUrl);

    return res.json({
      ok: true,
      platform: "Facebook",
      status: "detected",
      video: info.available ? info : null,
      downloadAvailable: true,
      downloadUrl: "/api/download-social?url=" +
        encodeURIComponent(cleanUrl),
      downloadGuide: "Téléchargement disponible pour les vidéos autorisées.",
      message: info.available
        ? "Contenu Facebook reconnu. L'aperçu officiel est disponible."
        : info.message
    });
  }


  return res.json({
    ok: true,
    platform,
    status: "detected",
    downloadAvailable: false,
    message: "Lien reconnu. Le téléchargement direct n'est pas encore disponible pour cette plateforme."
  });
});

// Téléchargement d'un lien direct MP4 vérifié
app.get("/api/download-direct", async (req, res) => {
  try {
    const url = req.query.url;

    if (typeof url !== "string" || !url) {
      return res.status(400).json({
        ok: false,
        error: "Adresse vidéo manquante."
      });
    }

    await inspectDirectVideo(url);
    const parsed = await validateDirectUrl(url);

    const response = await fetch(parsed, {
      redirect: "manual",
      signal: AbortSignal.timeout(120000)
    });

    if (!response.ok || !response.body) {
      await response.body?.cancel();

      return res.status(422).json({
        ok: false,
        error: "Impossible de récupérer le fichier vidéo."
      });
    }

    if (response.status >= 300 && response.status < 400) {
      await response.body.cancel();

      return res.status(400).json({
        ok: false,
        error: "Redirection non autorisée."
      });
    }

    const contentType = (
      response.headers.get("content-type") || ""
    ).toLowerCase();

    if (
      !contentType.includes("video/mp4") &&
      !contentType.includes("application/octet-stream")
    ) {
      await response.body.cancel();

      return res.status(400).json({
        ok: false,
        error: "Le fichier reçu n'est pas un MP4 reconnu."
      });
    }

    const remoteSize = Number(response.headers.get("content-length") || 0);

    if (remoteSize > MAX_VIDEO_SIZE) {
      await response.body.cancel();

      return res.status(413).json({
        ok: false,
        error: "La vidéo dépasse la limite de 100 Mo."
      });
    }

    res.setHeader("Content-Type", "video/mp4");
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="videosave.mp4"'
    );

    let total = 0;

    const limiter = new Transform({
      transform(chunk, encoding, callback) {
        total += chunk.length;

        if (total > MAX_VIDEO_SIZE) {
          return callback(
            new Error("La vidéo dépasse la limite de 100 Mo.")
          );
        }

        callback(null, chunk);
      }
    });

    await pipeline(
      Readable.fromWeb(response.body),
      limiter,
      res
    );
  } catch (error) {
    console.error("Erreur téléchargement direct:", error.message);

    if (!res.headersSent) {
      res.status(400).json({
        ok: false,
        error: error.message || "Téléchargement impossible."
      });
    } else {
      res.destroy();
    }
  }
});

// Téléchargement des vidéos des plateformes sociales
app.get("/api/download-social", (req, res) => {
  const url = req.query.url;

  if (typeof url !== "string" || !url.trim()) {
    return res.status(400).json({
      ok: false,
      error: "Lien vidéo manquant."
    });
  }

  const platform = detectPlatform(url.trim());

  if (!["TikTok", "Instagram", "Facebook"].includes(platform)) {
    return res.status(403).json({
      ok: false,
      error: "Cette plateforme n'est pas disponible pour cette fonction."
    });
  }

  // Moteur existant conservé
  downloadSocialVideo(url.trim(), res);
});

// Réception des fichiers à convertir
const upload = multer({
  dest: os.tmpdir(),
  limits: {
    fileSize: MAX_VIDEO_SIZE,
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
  if (filePath) fs.unlink(filePath, () => {});
}

// Réception des fichiers audio et vidéo pour les nouveaux outils
const mediaUpload = multer({
  dest: os.tmpdir(),
  limits: {
    fileSize: MAX_VIDEO_SIZE,
    files: 1
  },
  fileFilter: (req, file, callback) => {
    const isVideo = file.mimetype.startsWith("video/");
    const isAudio = file.mimetype.startsWith("audio/");

    if (!isVideo && !isAudio) {
      return callback(
        new Error("Choisis un fichier audio ou vidéo valide.")
      );
    }

    callback(null, true);
  }
});


// Conversion et extraction audio : MP3, M4A, WAV et MP4
app.post("/api/convert/:format", (req, res) => {
  const format = req.params.format.toLowerCase();

  const supportedFormats = ["mp4", "mp3", "m4a", "wav"];

  if (!supportedFormats.includes(format)) {
    return res.status(400).json({
      ok: false,
      error: "Format non pris en charge."
    });
  }

  mediaUpload.single("video")(req, res, uploadError => {
    if (uploadError) {
      return res.status(400).json({
        ok: false,
        error: uploadError.message
      });
    }

    if (!req.file) {
      return res.status(400).json({
        ok: false,
        error: "Aucun fichier audio ou vidéo reçu."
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
        "-y", "-i", inputPath,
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
      const audioArgs = [
        "-y",
        "-i", inputPath,
        "-map", "0:a:0",
        "-vn"
      ];

      if (format === "mp3") {
        audioArgs.push(
          "-c:a", "libmp3lame",
          "-q:a", "2"
        );
      }

      if (format === "m4a") {
        audioArgs.push(
          "-c:a", "aac",
          "-b:a", "192k",
          "-f", "ipod"
        );
      }

      if (format === "wav") {
        audioArgs.push(
          "-c:a", "pcm_s16le"
        );
      }

      args = [...audioArgs, outputPath];
    }

    execFile(
      "ffmpeg",
      args,
      { timeout: 180000 },
      error => {
        removeFile(inputPath);

        if (error) {
          removeFile(outputPath);

          return res.status(422).json({
            ok: false,
            error: "Conversion impossible. Vérifie que le fichier contient une piste audio."
          });
        }

        res.download(
          outputPath,
          `multidownloader.${format}`,
          downloadError => {
            removeFile(outputPath);

            if (downloadError && !res.headersSent) {
              res.status(500).json({
                ok: false,
                error: "Erreur pendant le téléchargement."
              });
            }
          }
        );
      }
    );
  });
});


// Compression vidéo : 1080p, 720p et 480p

// Détection des pistes audio et des sous-titres
app.post("/api/media/tracks", (req, res) => {
  mediaUpload.single("video")(req, res, async uploadError => {
    if (uploadError) {
      return res.status(400).json({
        ok: false,
        error: uploadError.message
      });
    }

    if (!req.file) {
      return res.status(400).json({
        ok: false,
        error: "Aucun fichier reçu."
      });
    }

    const inputPath = req.file.path;

    execFile(
      "ffprobe",
      [
        "-v", "error",
        "-show_streams",
        "-of", "json",
        inputPath
      ],
      { timeout: 30000, maxBuffer: 10 * 1024 * 1024 },
      (error, stdout) => {
        removeFile(inputPath);

        if (error) {
          return res.status(422).json({
            ok: false,
            error: "Impossible d'analyser les pistes du fichier."
          });
        }

        try {
          const data = JSON.parse(stdout);
          const streams = data.streams || [];

          const audioTracks = streams
            .filter(stream => stream.codec_type === "audio")
            .map((stream, index) => ({
              index,
              language: stream.tags?.language || "und",
              title: stream.tags?.title || `Piste audio ${index + 1}`,
              codec: stream.codec_name || "inconnu",
              channels: stream.channels || null
            }));

          const subtitleTracks = streams
            .filter(stream => stream.codec_type === "subtitle")
            .map((stream, index) => ({
              index,
              language: stream.tags?.language || "und",
              title: stream.tags?.title || `Sous-titre ${index + 1}`,
              codec: stream.codec_name || "inconnu"
            }));

          res.json({
            ok: true,
            audioTracks,
            subtitleTracks
          });

        } catch (parseError) {
          res.status(500).json({
            ok: false,
            error: "Erreur lors de l'analyse des pistes."
          });
        }
      }
    );
  });
});

app.post("/api/compress/:level", (req, res) => {
  
 // Télécharger une piste audio précise
app.post("/api/media/audio/:index/:format", (req, res) => {
  const index = Number(req.params.index);
  const format = req.params.format.toLowerCase();

  if (!Number.isInteger(index) || index < 0 || index > 30) {
    return res.status(400).json({
      ok: false,
      error: "Index audio invalide."
    });
  }

  if (!["mp3", "m4a", "wav"].includes(format)) {
    return res.status(400).json({
      ok: false,
      error: "Format audio non pris en charge."
    });
  }

  mediaUpload.single("video")(req, res, uploadError => {
    if (uploadError) {
      return res.status(400).json({
        ok: false,
        error: uploadError.message
      });
    }

    if (!req.file) {
      return res.status(400).json({
        ok: false,
        error: "Aucun fichier reçu."
      });
    }

    const inputPath = req.file.path;
    const outputPath = path.join(
      os.tmpdir(),
      `${randomUUID()}.${format}`
    );

    const args = [
      "-y",
      "-i", inputPath,
      "-map", `0:a:${index}`,
      "-vn"
    ];

    if (format === "mp3") {
      args.push("-c:a", "libmp3lame", "-q:a", "2");
    }

    if (format === "m4a") {
      args.push("-c:a", "aac", "-b:a", "192k", "-f", "ipod");
    }

    if (format === "wav") {
      args.push("-c:a", "pcm_s16le");
    }

    args.push(outputPath);

    execFile("ffmpeg", args, { timeout: 180000 }, error => {
      removeFile(inputPath);

      if (error) {
        removeFile(outputPath);

        return res.status(422).json({
          ok: false,
          error: "Impossible d'extraire cette piste audio."
        });
      }

      res.download(
        outputPath,
        `multidownloader-audio.${format}`,
        downloadError => {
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

  
 // Exportation des sous-titres en SRT et VTT
app.post("/api/media/subtitles/:index/:format", (req, res) => {
  const index = Number(req.params.index);
  const format = req.params.format.toLowerCase();

  if (!Number.isInteger(index) || index < 0 || index > 30) {
    return res.status(400).json({
      ok: false,
      error: "Index de sous-titre invalide."
    });
  }

  if (!["srt", "vtt"].includes(format)) {
    return res.status(400).json({
      ok: false,
      error: "Format accepté : SRT ou VTT."
    });
  }

  mediaUpload.single("video")(req, res, uploadError => {
    if (uploadError) {
      return res.status(400).json({
        ok: false,
        error: uploadError.message
      });
    }

    if (!req.file) {
      return res.status(400).json({
        ok: false,
        error: "Aucun fichier reçu."
      });
    }

    const inputPath = req.file.path;
    const outputPath = path.join(
      os.tmpdir(),
      `${randomUUID()}.${format}`
    );

    execFile(
      "ffmpeg",
      [

// Compression vidéo : 1080p, 720p et 480p
app.post("/api/compress/:level", (req, res) => {
  const profiles = {
    "1080p": {
      width: 1920,
      height: 1080,
      crf: "23"
    },
    "720p": {
      width: 1280,
      height: 720,
      crf: "24"
    },
    "480p": {
      width: 854,
      height: 480,
      crf: "26"
    }
  };

  const profile = profiles[req.params.level];

  if (!profile) {
    return res.status(400).json({
      ok: false,
      error: "Résolution non valide. Choisis 1080p, 720p ou 480p."
    });
  }

  upload.single("video")(req, res, uploadError => {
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
      `${randomUUID()}-compressed.mp4`
    );

    const scaleFilter =
      `scale=w='min(${profile.width},iw)':` +
      `h='min(${profile.height},ih)':` +
      "force_original_aspect_ratio=decrease:" +
      "force_divisible_by=2";

    const args = [
      "-y",
      "-i", inputPath,
      "-map", "0:v:0",
      "-map", "0:a?",
      "-vf", scaleFilter,
      "-c:v", "libx264",
      "-preset", "ultrafast",
      "-crf", profile.crf,
      "-threads", "1",
      "-c:a", "aac",
      "-b:a", "96k",
      "-movflags", "+faststart",
      "-t", "300",
      outputPath
    ];

    execFile("ffmpeg", args, { timeout: 180000 }, error => {
      removeFile(inputPath);

      if (error) {
        removeFile(outputPath);

        return res.status(422).json({
          ok: false,
          error: "La compression a échoué. Essaie une vidéo plus courte ou une résolution inférieure."
        });
      }

      res.download(
        outputPath,
        "multidownloader-compressed.mp4",
        () => removeFile(outputPath)
      );
    });
  });
});


// Détection des pistes audio et des sous-titres
app.post("/api/media/tracks", (req, res) => {
  mediaUpload.single("video")(req, res, uploadError => {
    if (uploadError) {
      return res.status(400).json({
        ok: false,
        error: uploadError.message
      });
    }

    if (!req.file) {
      return res.status(400).json({
        ok: false,
        error: "Aucun fichier reçu."
      });
    }

    const inputPath = req.file.path;

    execFile(
      "ffprobe",
      [
        "-v", "error",
        "-show_streams",
        "-of", "json",
        inputPath
      ],
      { timeout: 30000, maxBuffer: 10 * 1024 * 1024 },
      (error, stdout) => {
        removeFile(inputPath);

        if (error) {
          return res.status(422).json({
            ok: false,
            error: "Impossible d'analyser les pistes du fichier."
          });
        }

        try {
          const data = JSON.parse(stdout);
          const streams = data.streams || [];

          const audioTracks = streams
            .filter(stream => stream.codec_type === "audio")
            .map((stream, index) => ({
              index,
              language: stream.tags?.language || "und",
              title: stream.tags?.title || `Piste audio ${index + 1}`,
              codec: stream.codec_name || "inconnu",
              channels: stream.channels || null
            }));

          const subtitleTracks = streams
            .filter(stream => stream.codec_type === "subtitle")
            .map((stream, index) => ({
              index,
              language: stream.tags?.language || "und",
              title: stream.tags?.title || `Sous-titre ${index + 1}`,
              codec: stream.codec_name || "inconnu"
            }));

          return res.json({
            ok: true,
            audioTracks,
            subtitleTracks
          });

        } catch (parseError) {
          return res.status(500).json({
            ok: false,
            error: "Erreur lors de l'analyse des pistes."
          });
        }
      }
    );
  });
});


// Télécharger une piste audio précise
app.post("/api/media/audio/:index/:format", (req, res) => {
  const index = Number(req.params.index);
  const format = req.params.format.toLowerCase();

  if (!Number.isInteger(index) || index < 0 || index > 30) {
    return res.status(400).json({
      ok: false,
      error: "Index audio invalide."
    });
  }

  if (!["mp3", "m4a", "wav"].includes(format)) {
    return res.status(400).json({
      ok: false,
      error: "Format audio non pris en charge."
    });
  }

  mediaUpload.single("video")(req, res, uploadError => {
    if (uploadError) {
      return res.status(400).json({
        ok: false,
        error: uploadError.message
      });
    }

    if (!req.file) {
      return res.status(400).json({
        ok: false,
        error: "Aucun fichier reçu."
      });
    }

    const inputPath = req.file.path;
    const outputPath = path.join(
      os.tmpdir(),
      `${randomUUID()}.${format}`
    );

    const args = [
      "-y",
      "-i", inputPath,
      "-map", `0:a:${index}`,
      "-vn"
    ];

    if (format === "mp3") {
      args.push("-c:a", "libmp3lame", "-q:a", "2");
    }

    if (format === "m4a") {
      args.push("-c:a", "aac", "-b:a", "192k", "-f", "ipod");
    }

    if (format === "wav") {
      args.push("-c:a", "pcm_s16le");
    }

    args.push(outputPath);

    execFile("ffmpeg", args, { timeout: 180000 }, error => {
      removeFile(inputPath);

      if (error) {
        removeFile(outputPath);

        return res.status(422).json({
          ok: false,
          error: "Impossible d'extraire cette piste audio."
        });
      }

      res.download(
        outputPath,
        `multidownloader-audio.${format}`,
        downloadError => {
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


// Exportation des sous-titres en SRT et VTT
app.post("/api/media/subtitles/:index/:format", (req, res) => {
  const index = Number(req.params.index);
  const format = req.params.format.toLowerCase();

  if (!Number.isInteger(index) || index < 0 || index > 30) {
    return res.status(400).json({
      ok: false,
      error: "Index de sous-titre invalide."
    });
  }

  if (!["srt", "vtt"].includes(format)) {
    return res.status(400).json({
      ok: false,
      error: "Format accepté : SRT ou VTT."
    });
  }

  mediaUpload.single("video")(req, res, uploadError => {
    if (uploadError) {
      return res.status(400).json({
        ok: false,
        error: uploadError.message
      });
    }

    if (!req.file) {
      return res.status(400).json({
        ok: false,
        error: "Aucun fichier reçu."
      });
    }

    const inputPath = req.file.path;
    const outputPath = path.join(
      os.tmpdir(),
      `${randomUUID()}.${format}`
    );

    execFile(
      "ffmpeg",
      [
        "-y",
        "-i", inputPath,
        "-map", `0:s:${index}`,
        "-c:s", format === "srt" ? "srt" : "webvtt",
        outputPath
      ],
      { timeout: 120000 },
      error => {
        removeFile(inputPath);

        if (error) {
          removeFile(outputPath);

          return res.status(422).json({
            ok: false,
            error: "Impossible d'exporter ce sous-titre. Il peut être dans un format image non convertible."
          });
        }

        res.download(
          outputPath,
          `multidownloader.${format}`,
          downloadError => {
            removeFile(outputPath);

            if (downloadError && !res.headersSent) {
              res.status(500).json({
                ok: false,
                error: "Erreur pendant le téléchargement."
              });
            }
          }
        );
      }
    );
  });
});


// Téléchargement social désactivé : les aperçus officiels restent disponibles.
app.get("/api/download-social", (req, res) => {
  return res.status(403).json({
    ok: false,
    error: "Le téléchargement direct de cette plateforme n'est pas disponible. Utilise une source vidéo autorisée."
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
