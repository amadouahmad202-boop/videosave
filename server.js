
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
const http = require("http");
const https = require("https");
const { Transform } = require("stream");
const { pipeline } = require("stream/promises");
const { randomUUID } = require("crypto");

require("dns").setDefaultResultOrder("ipv4first");

const app = express();
const PORT = process.env.PORT || 3000;
const YT_DLP = process.env.YT_DLP_PATH || "yt-dlp";

const MAX_VIDEO_SIZE = 500 * 1024 * 1024;
const MAX_SOCIAL_SIZE = 100 * 1024 * 1024;
const MAX_CONCURRENT_JOBS = 1;

let activeJobs = 0;
const remoteJobs = new Map();
const TEMP_PREFIX = "multidown-";

// ======================================================
// JOURNAUX DE DÉMARRAGE
// ======================================================

console.log("Démarrage de Multi Down...");

execFile(YT_DLP, ["--version"], (error, stdout) => {
  console.log("YT-DLP:", error ? error.message : stdout.trim());
});

execFile("deno", ["--version"], (error, stdout) => {
  console.log("DENO:", error ? error.message : stdout.split("\n")[0]);
});

execFile("ffmpeg", ["-version"], (error, stdout) => {
  console.log("FFMPEG:", error ? error.message : stdout.split("\n")[0]);
});

execFile("ffprobe", ["-version"], (error, stdout) => {
  console.log("FFPROBE:", error ? error.message : stdout.split("\n")[0]);
});

// ======================================================
// GESTION DES TRAITEMENTS SIMULTANÉS
// ======================================================

function acquireJob(res) {
  if (activeJobs >= MAX_CONCURRENT_JOBS) {
    res.status(429).json({
      ok: false,
      error: "Le serveur traite déjà un fichier. Réessaie dans quelques instants."
    });
    return false;
  }

  activeJobs++;
  return true;
}

function releaseJob() {
  activeJobs = Math.max(0, activeJobs - 1);
}

function executeJob(res, operation) {
  if (!acquireJob(res)) return;

  let released = false;

  const release = () => {
    if (released) return;
    released = true;
    releaseJob();
  };

  res.once("close", release);

  Promise.resolve()
    .then(() => operation(release))
    .catch(error => {
      console.error("[JOB ERROR]", error.message);
      release();

      if (!res.headersSent && !res.destroyed) {
        res.status(500).json({
          ok: false,
          error: "Une erreur est survenue pendant le traitement."
        });
      }
    });
}

// ======================================================
// SÉCURITÉ HTTP
// ======================================================

app.disable("x-powered-by");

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
        imgSrc: ["'self'", "data:", "https:"],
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
          "https://www.youtube.com",
          "https://googleads.g.doubleclick.net",
          "https://tpc.googlesyndication.com",
          "https://www.instagram.com",
          "https://www.facebook.com",
          "https://staticxx.facebook.com"
        ],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"]
      }
    }
  })
);

app.use(cors());
app.use(express.json({ limit: "1mb" }));

app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  next();
});

// ======================================================
// SEO
// ======================================================

app.get("/robots.txt", (req, res) => {
  res
    .status(200)
    .type("text/plain")
    .send(
      "User-agent: *\n" +
      "Allow: /\n\n" +
      "Sitemap: https://multidownloader.app/sitemap.xml\n"
    );
});

app.get("/sitemap.xml", (req, res) => {
  const urls = [
    "/",
    "/about.html",
    "/privacy.html",
    "/terms.html",
    "/contact.html"
  ];

  const sitemap = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...urls.map(url =>
      `  <url><loc>https://multidownloader.app${url}</loc></url>`
    ),
    "</urlset>"
  ].join("\n");

  res.status(200).type("application/xml").send(sitemap);
});

// ======================================================
// FICHIERS STATIQUES
// ======================================================

app.use(
  express.static(path.join(__dirname, "public"), {
    maxAge: "1h",
    etag: true
  })
);

// ======================================================
// NETTOYAGE DES FICHIERS
// ======================================================

function removeFile(filePath) {
  if (!filePath) return;
  fs.unlink(filePath, () => {});
}

function removeFolder(folder) {
  if (!folder) return;

  fs.rm(folder, {
    recursive: true,
    force: true
  }, error => {
    if (error) {
      console.error("[CLEANUP]", error.message);
    }
  });
}

function createTempFolder(prefix = "files") {
  return path.join(
    os.tmpdir(),
    `${TEMP_PREFIX}${prefix}-${randomUUID()}`
  );
}

// ======================================================
// OUTILS FFMPEG
// ======================================================

function runFFmpeg(args, timeout = 180000) {
  return new Promise((resolve, reject) => {
    execFile(
      "ffmpeg",
      ["-nostdin", "-hide_banner", ...args],
      {
        timeout,
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true
      },
      (error, stdout, stderr) => {
        if (error) {
          console.error(
            "[FFMPEG ERROR]",
            String(stderr || error.message).slice(-2500)
          );
          return reject(error);
        }

        resolve({ stdout, stderr });
      }
    );
  });
}

function runFFprobe(args, timeout = 30000) {
  return new Promise((resolve, reject) => {
    execFile(
      "ffprobe",
      args,
      {
        timeout,
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true
      },
      (error, stdout, stderr) => {
        if (error) {
          console.error(
            "[FFPROBE ERROR]",
            String(stderr || error.message).slice(-2000)
          );
          return reject(error);
        }

        resolve(stdout);
      }
    );
  });
}

// ======================================================
// VALIDATION DES ADRESSES IP
// ======================================================

const BLOCKED_IPV4_RANGES = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.31.196.0/24",
  "192.52.193.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "192.175.48.0/24",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/4",
  "240.0.0.0/4"
];

function ipv4ToNumber(ip) {
  return ip
    .split(".")
    .map(Number)
    .reduce((value, part) => value * 256 + part, 0);
}

function isInIPv4Range(ip, range) {
  const [network, prefixText] = range.split("/");
  const prefix = Number(prefixText);
  const blockSize = 2 ** (32 - prefix);

  return (
    Math.floor(ipv4ToNumber(ip) / blockSize) ===
    Math.floor(ipv4ToNumber(network) / blockSize)
  );
}

function isPublicIPv4(ip) {
  if (net.isIP(ip) !== 4) return false;

  return !BLOCKED_IPV4_RANGES.some(
    range => isInIPv4Range(ip, range)
  );
}

// ======================================================
// VALIDATION DES LIENS DIRECTS
// ======================================================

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

  let address;

  if (net.isIP(hostname) === 4) {
    if (!isPublicIPv4(hostname)) {
      throw new Error("Adresse IP non publique.");
    }

    address = hostname;
  } else {
    let addresses;

    try {
      addresses = await dns.lookup(hostname, {
        all: true,
        verbatim: true
      });
    } catch {
      throw new Error("Impossible de trouver le serveur du lien.");
    }

    const ipv4 = addresses.filter(
      item => net.isIP(item.address) === 4
    );

    if (
      ipv4.length === 0 ||
      ipv4.some(item => !isPublicIPv4(item.address))
    ) {
      throw new Error("Le serveur du lien n'est pas autorisé.");
    }

    address = ipv4[0].address;
  }

  return { parsed, address };
}

// ======================================================
// REQUÊTES SUR UNE IP VÉRIFIÉE
// ======================================================

function requestPinned(parsed, address, options = {}) {
  return new Promise((resolve, reject) => {
    const transport =
      parsed.protocol === "https:" ? https : http;

    const req = transport.request(
      parsed,
      {
        method: options.method || "GET",
        headers: options.headers || {},
        lookup: (hostname, lookupOptions, callback) => {
          if (lookupOptions && lookupOptions.all) {
            return callback(null, [
              { address, family: 4 }
            ]);
          }

          callback(null, address, 4);
        }
      },
      response => {
        clearTimeout(totalTimer);
        resolve(response);
      }
    );

    const totalTimer = setTimeout(() => {
      req.destroy(
        new Error("Durée maximale de connexion dépassée.")
      );
    }, options.maxDuration || 120000);

    req.setTimeout(options.timeout || 12000, () => {
      req.destroy(
        new Error("Connexion trop lente ou inactive.")
      );
    });

    req.on("error", error => {
      clearTimeout(totalTimer);
      reject(error);
    });

    req.end();
  });
}

// ======================================================
// INSPECTION D'UN FICHIER MP4 DISTANT
// ======================================================

async function inspectDirectVideo(value) {
  const { parsed, address } =
    await validateDirectUrl(value);

  let response;

  try {
    response = await requestPinned(parsed, address, {
      headers: { Range: "bytes=0-31" },
      timeout: 12000,
      maxDuration: 15000
    });
  } catch {
    throw new Error("Impossible de joindre le fichier vidéo.");
  }

  try {
    if (![200, 206].includes(response.statusCode)) {
      throw new Error("Le fichier vidéo est inaccessible.");
    }

    const contentType = (
      response.headers["content-type"] || ""
    ).toLowerCase();

    if (
      !contentType.includes("video/mp4") &&
      !contentType.includes("application/octet-stream")
    ) {
      throw new Error("Cette adresse ne semble pas pointer vers un MP4.");
    }

    const contentRange =
      response.headers["content-range"] || "";

    const rangeMatch = contentRange.match(/\/(\d+)$/);
    const size = rangeMatch
      ? Number(rangeMatch[1])
      : Number(response.headers["content-length"] || 0);

    if (
      !Number.isFinite(size) ||
      size < 0 ||
      size > MAX_VIDEO_SIZE
    ) {
      throw new Error("Taille du fichier invalide ou supérieure à 500 Mo.");
    }

    let header = Buffer.alloc(0);

    for await (const chunk of response) {
      header = Buffer.concat([header, chunk]);

      if (header.length >= 8) break;
    }

    const isMp4 =
      header.length >= 8 &&
      header[4] === 0x66 &&
      header[5] === 0x74 &&
      header[6] === 0x79 &&
      header[7] === 0x70;

    if (!isMp4) {
      throw new Error("Le contenu reçu n'est pas un MP4 valide.");
    }

    return {
      url: parsed.toString(),
      address,
      size: size || null,
      contentType
    };
  } finally {
    response.destroy();
  }
}

// ======================================================
// RECONNAISSANCE DES PLATEFORMES
// ======================================================

function detectPlatform(value) {
  try {
    const parsed = new URL(value);

    if (!["http:", "https:"].includes(parsed.protocol)) {
      return null;
    }

    const host = parsed.hostname.toLowerCase();

    if (
      host === "tiktok.com" ||
      host.endsWith(".tiktok.com")
    ) return "TikTok";

    if (
      host === "instagram.com" ||
      host.endsWith(".instagram.com") ||
      host === "instagr.am"
    ) return "Instagram";

    if (
      host === "youtube.com" ||
      host.endsWith(".youtube.com") ||
      host === "youtu.be"
    ) return "YouTube";

    if (
      host === "facebook.com" ||
      host.endsWith(".facebook.com") ||
      host === "fb.watch"
    ) return "Facebook";

    return null;
  } catch {
    return null;
  }
}

const SOCIAL_HOSTS = {
  TikTok: [
    "tiktok.com",
    "www.tiktok.com",
    "m.tiktok.com",
    "vm.tiktok.com",
    "vt.tiktok.com"
  ],
  Instagram: [
    "instagram.com",
    "www.instagram.com",
    "m.instagram.com",
    "instagr.am",
    "www.instagr.am"
  ],
  Facebook: [
    "facebook.com",
    "www.facebook.com",
    "m.facebook.com",
    "mbasic.facebook.com",
    "fb.watch"
  ],
  YouTube: [
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "music.youtube.com",
    "youtu.be"
  ]
};

function validatePlatformUrl(value) {
  let parsed;

  try {
    parsed = new URL(value);
  } catch {
    throw new Error("Lien vidéo invalide.");
  }

  const platform = detectPlatform(value);
  const allowedHosts = SOCIAL_HOSTS[platform];

  if (
    !allowedHosts ||
    !allowedHosts.includes(parsed.hostname.toLowerCase()) ||
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password
  ) {
    throw new Error("Cette adresse de plateforme n'est pas autorisée.");
  }

  return {
    parsed,
    platform,
    url: parsed.toString()
  };
}

// ======================================================
// YT-DLP : ANALYSE DES INFORMATIONS
// ======================================================

function runYtDlp(args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      YT_DLP,
      args,
      {
        timeout: options.timeout || 90000,
        maxBuffer: options.maxBuffer || 25 * 1024 * 1024,
        windowsHide: true
      },
      (error, stdout, stderr) => {
        if (error) {
          console.error(
            "[YT-DLP]",
            String(stderr || error.message).slice(-3000)
          );

          return reject(
            new Error(
              options.errorMessage ||
              "Impossible d'analyser cette vidéo."
            )
          );
        }

        resolve({
          stdout: String(stdout || ""),
          stderr: String(stderr || "")
        });
      }
    );
  });
}

async function getRemoteMetadata(value) {
  const validated = validatePlatformUrl(value);

  const result = await runYtDlp(
    [
      "--dump-single-json",
      "--skip-download",
      "--no-playlist",
      "--no-warnings",
      "--socket-timeout",
      "30",
      validated.url
    ],
    {
      timeout: 90000,
      errorMessage:
        "Analyse impossible. Vérifie que le lien est public et accessible."
    }
  );

  let metadata;

  try {
    metadata = JSON.parse(result.stdout.trim());
  } catch {
    throw new Error("Les informations de cette vidéo sont invalides.");
  }

  if (!metadata || typeof metadata !== "object") {
    throw new Error("Aucune information vidéo disponible.");
  }

  return {
    metadata,
    platform: validated.platform,
    url: validated.url
  };
}

// ======================================================
// INFORMATIONS DES FORMATS
// ======================================================

function formatFilesize(format) {
  const size = Number(
    format.filesize || format.filesize_approx || 0
  );

  if (!Number.isFinite(size) || size <= 0) return null;

  if (size >= 1024 * 1024 * 1024) {
    return (size / (1024 * 1024 * 1024)).toFixed(2) + " Go";
  }

  return (size / (1024 * 1024)).toFixed(1) + " Mo";
}

function buildRemoteOptions(metadata) {
  const formats = metadata.formats || [];

  const videoFormats = formats
    .filter(format =>
      format.format_id &&
      format.vcodec &&
      format.vcodec !== "none"
    )
    .sort((a, b) =>
      Number(b.height || 0) - Number(a.height || 0)
    );

  const qualities = [];
  const seenVideo = new Set();

  for (const format of videoFormats) {
    const key = [
      format.height || 0,
      format.ext || "",
      format.fps || 0
    ].join("-");

    if (seenVideo.has(key)) continue;
    seenVideo.add(key);

    qualities.push({
      formatId: String(format.format_id),
      height: format.height || null,
      resolution: format.resolution || null,
      extension: format.ext || null,
      fps: format.fps || null,
      filesize: formatFilesize(format),
      hasAudio: Boolean(
        format.acodec && format.acodec !== "none"
      )
    });

    if (qualities.length >= 30) break;
  }

  const audioFormats = formats.filter(format =>
    format.format_id &&
    format.acodec &&
    format.acodec !== "none" &&
    (!format.vcodec || format.vcodec === "none")
  );

  const audioTracks = [];
  const seenAudio = new Set();

  for (const format of audioFormats) {
    const language = String(
      format.language || format.language_preference || ""
    ).toLowerCase();

    if (!language || language === "und") continue;
    if (seenAudio.has(language)) continue;

    seenAudio.add(language);

    audioTracks.push({
      formatId: String(format.format_id),
      language,
      title: format.format_note || language,
      extension: format.ext || null
    });

    if (audioTracks.length >= 30) break;
  }

  const subtitles = [];

  for (const [language, entries] of Object.entries(
    metadata.subtitles || {}
  )) {
    if (Array.isArray(entries) && entries.length) {
      subtitles.push({
        language,
        title: language,
        source: "manual"
      });
    }
  }

  for (const [language, entries] of Object.entries(
    metadata.automatic_captions || {}
  )) {
    if (
      Array.isArray(entries) &&
      entries.length &&
      !subtitles.some(item => item.language === language)
    ) {
      subtitles.push({
        language,
        title: language,
        source: "automatic"
      });
    }
  }

  return {
    qualities,
    audioTracks,
    subtitles: subtitles.slice(0, 80),
    audioAvailable: audioFormats.length > 0,
    videoAvailable: qualities.length > 0
  };
}

// ======================================================
// TÉLÉCHARGEMENTS DISTANTS
// ======================================================

function downloadRemoteFile({
  url,
  type,
  formatId,
  audioFormat,
  res
}) {
  let validated;

  try {
    validated = validatePlatformUrl(url);
  } catch (error) {
    return res.status(400).json({
      ok: false,
      error: error.message
    });
  }

  if (!acquireJob(res)) return;

  const jobId = randomUUID();
  const folder = createTempFolder("remote");
  let released = false;

  const job = {
    id: jobId,
    folder,
    child: null,
    file: null,
    filename: null,
    status: "processing",
    percent: 0,
    step: "video",
    message: "Préparation du téléchargement…",
    clients: new Set(),
    released: false,
    cancelled: false,
    cleanupTimer: null
  };

  const release = () => {
    if (released) return;
    released = true;
    job.released = true;
    releaseJob();
  };

  const sendProgress = () => {
    const payload = JSON.stringify({
      status: job.status,
      percent: job.percent,
      step: job.step,
      message: job.message
    });

    for (const client of job.clients) {
      if (!client.destroyed) {
        client.write(`data: ${payload}\n\n`);
      }
    }
  };

  const cleanup = () => {
    if (job.cleanupTimer) {
      clearTimeout(job.cleanupTimer);
    }

    if (job.child && job.child.exitCode === null) {
      job.child.kill("SIGKILL");
    }

    for (const client of job.clients) {
      if (!client.destroyed) client.end();
    }

    job.clients.clear();
    removeFolder(folder);
    remoteJobs.delete(jobId);
    release();
  };

  const expire = () => {
    job.cleanupTimer = setTimeout(cleanup, 15 * 60 * 1000);
  };

  remoteJobs.set(jobId, job);

  res.status(202).json({
    ok: true,
    jobId
  });

  (async () => {
    try {
      await fs.promises.mkdir(folder, { recursive: true });

      const { metadata } = await getRemoteMetadata(validated.url);

if (job.cancelled) return;

const formats = metadata.formats || [];

      let args = [
        "--no-playlist",
        "--newline",
        "--no-warnings",
        "--socket-timeout",
        "30",
        "--max-filesize",
        "100M",
        "--output",
        path.join(folder, "%(id)s.%(ext)s"),
        "--print",
        "after_move:filepath"
      ];

      if (type === "video") {
        const selected = formats.find(format =>
          String(format.format_id) === String(formatId) &&
          format.vcodec &&
          format.vcodec !== "none"
        );

        if (!selected) {
          throw new Error("Cette qualité n'est plus disponible.");
        }

        const hasAudio =
          selected.acodec && selected.acodec !== "none";

        args.push(
          "-f",
          hasAudio
            ? String(selected.format_id)
            : `${selected.format_id}+bestaudio/${selected.format_id}`,
          "--merge-output-format",
          "mp4"
        );

        job.filename = "multidown.mp4";
      } else if (type === "audio") {
        if (!["mp3", "m4a", "wav"].includes(audioFormat)) {
          throw new Error("Format audio non pris en charge.");
        }

        args.push(
          "-f",
          formatId || "bestaudio",
          "-x",
          "--audio-format",
          audioFormat,
          "--audio-quality",
          "0"
        );

        job.filename = `multidown.${audioFormat}`;
      } else {
        throw new Error("Type de téléchargement invalide.");
      }

      args.push(validated.url);

      job.message = "Téléchargement de la vidéo…";
      sendProgress();

      const result = await new Promise((resolve, reject) => {
        const child = spawn(YT_DLP, args, {
          shell: false,
          windowsHide: true
        });

        job.child = child;

        let stdout = "";
        let stderr = "";
        let lastPercent = 0;
        let audioDetected = false;

        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error("Délai de téléchargement dépassé."));
        }, 300000);

        child.stdout.on("data", chunk => {
          stdout += chunk.toString();

          if (stdout.length > 30000) {
            stdout = stdout.slice(-30000);
          }
        });

        child.stderr.on("data", chunk => {
          const text = chunk.toString();

          stderr += text;

          if (stderr.length > 20000) {
            stderr = stderr.slice(-20000);
          }

          for (const line of text.split(/\r?\n/)) {
            if (
              line.includes("[Merger]") ||
              line.includes("[VideoRemuxer]") ||
              line.toLowerCase().includes("merging formats")
            ) {
              job.step = "merge";
              job.message = "Fusion des pistes vidéo et audio…";
              job.percent = Math.max(job.percent, 95);
              sendProgress();
              continue;
            }

            const match = line.match(/(\d+(?:\.\d+)?)%/);

            if (match) {
              const percent = Math.min(
                99,
                Math.max(0, Number(match[1]))
              );

              if (
                percent < lastPercent - 20 &&
                !audioDetected
              ) {
                audioDetected = true;
                job.step = "audio";
                job.message = "Téléchargement de la piste audio…";
              } else if (job.step !== "merge") {
                job.step = audioDetected ? "audio" : "video";
                job.message = audioDetected
                  ? "Téléchargement de la piste audio…"
                  : "Téléchargement de la vidéo…";
              }

              lastPercent = percent;
              job.percent = Math.max(job.percent, percent);
              sendProgress();
            }
          }
        });

        child.once("error", error => {
          clearTimeout(timer);
          reject(error);
        });

        child.once("close", code => {
          clearTimeout(timer);

          if (job.cancelled) {
            return reject(new Error("Téléchargement arrêté."));
          }

          if (code !== 0) {
            console.error(
              "[REMOTE DOWNLOAD]",
              stderr.slice(-2500)
            );

            return reject(
              new Error("Téléchargement impossible.")
            );
          }

          resolve(stdout.trim());
        });
      });

      if (job.cancelled) return;

      const outputPath = result
        .split(/\r?\n/)
        .filter(Boolean)
        .pop();

      if (!outputPath) {
        throw new Error("Aucun fichier n'a été généré.");
      }

      const root = path.resolve(folder) + path.sep;
      const file = path.resolve(outputPath);

      if (!file.startsWith(root)) {
        throw new Error("Chemin de fichier non autorisé.");
      }

      const stats = await fs.promises.stat(file);

      if (
        !stats.isFile() ||
        stats.size > MAX_SOCIAL_SIZE
      ) {
        throw new Error("Fichier absent ou supérieur à 100 Mo.");
      }

      job.file = file;
      job.status = "completed";
      job.percent = 100;
      job.step = "done";
      job.message = "Téléchargement terminé.";

      release();
      sendProgress();
      expire();

    } catch (error) {
      console.error("[REMOTE JOB]", error.message);

      if (job.cancelled) return;

      job.status = "error";
      job.message = error.message || "Téléchargement impossible.";

      release();
      sendProgress();
      expire();
    }
  })();
}


  // YouTube est maintenant autorisé ici.
  // Il utilise le même traitement vidéo que les autres plateformes.

  const folder = createTempFolder("remote");

  executeJob(res, async release => {
    try {
      await fs.promises.mkdir(folder, { recursive: true });

      const { metadata } = await getRemoteMetadata(validated.url);
      const formats = metadata.formats || [];

      let args = [
        "--no-playlist",
        "--no-progress",
        "--no-warnings",
        "--socket-timeout",
        "30",
        "--max-filesize",
        "100M",
        "--output",
        path.join(folder, "%(id)s.%(ext)s"),
        "--print",
        "after_move:filepath"
      ];

      let filename;

      if (type === "video") {
        const selected = formats.find(format =>
          String(format.format_id) === String(formatId) &&
          format.vcodec &&
          format.vcodec !== "none"
        );

        if (!selected) {
          throw new Error("Cette qualité n'est plus disponible.");
        }

        const hasAudio =
          selected.acodec && selected.acodec !== "none";

        args.push(
          "-f",
          hasAudio
            ? String(selected.format_id)
            : `${selected.format_id}+bestaudio/${selected.format_id}`,
          "--merge-output-format",
          "mp4"
        );

        filename = "multidown.mp4";
      } else if (type === "audio") {
        if (!["mp3", "m4a", "wav"].includes(audioFormat)) {
          throw new Error("Format audio non pris en charge.");
        }

        let selected = null;

        if (formatId) {
          selected = formats.find(format =>
            String(format.format_id) === String(formatId) &&
            format.acodec &&
            format.acodec !== "none"
          );

          if (!selected) {
            throw new Error("Cette piste audio n'est plus disponible.");
          }
        }

        args.push(
          "-f",
          selected ? String(selected.format_id) : "bestaudio",
          "-x",
          "--audio-format",
          audioFormat,
          "--audio-quality",
          "0"
        );

        filename = `multidown.${audioFormat}`;
      } else {
        throw new Error("Type de téléchargement invalide.");
      }

      args.push(validated.url);

      const result = await new Promise((resolve, reject) => {
        const child = spawn(YT_DLP, args, {
          shell: false,
          windowsHide: true
        });

        let stdout = "";
        let stderr = "";

        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error("Délai de téléchargement dépassé."));
        }, 300000);

        child.stdout.on("data", chunk => {
          stdout += chunk.toString();
          if (stdout.length > 30000) {
            stdout = stdout.slice(-30000);
          }
        });

        child.stderr.on("data", chunk => {
          stderr += chunk.toString();
          if (stderr.length > 20000) {
            stderr = stderr.slice(-20000);
          }
        });

        child.once("error", error => {
          clearTimeout(timer);
          reject(error);
        });

        child.once("close", code => {
          clearTimeout(timer);

          if (code !== 0) {
            console.error("[REMOTE DOWNLOAD]", stderr.slice(-2500));
            return reject(new Error("Téléchargement impossible."));
          }

          resolve(stdout.trim());
        });
      });

      const outputPath = result
        .split(/\r?\n/)
        .filter(Boolean)
        .pop();

      if (!outputPath) {
        throw new Error("Aucun fichier n'a été généré.");
      }

      const root = path.resolve(folder) + path.sep;
      const file = path.resolve(outputPath);

      if (!file.startsWith(root)) {
        throw new Error("Chemin de fichier non autorisé.");
      }

      const stats = await fs.promises.stat(file);

      if (
        !stats.isFile() ||
        stats.size > MAX_SOCIAL_SIZE
      ) {
        throw new Error("Fichier absent ou supérieur à 100 Mo.");
      }

      res.download(file, filename, error => {
        removeFolder(folder);
        release();

        if (error) {
          console.error("[DOWNLOAD SEND]", error.message);
        }
      });
    } catch (error) {
      removeFolder(folder);
      release();

      if (!res.headersSent && !res.destroyed) {
        res.status(422).json({
          ok: false,
          error: error.message || "Téléchargement impossible."
        });
      }
    }
  });
}

// ======================================================
// SOUS-TITRES DISTANTS
// ======================================================

async function downloadRemoteSubtitle(
  url,
  language,
  format,
  source,
  res
) {
  let validated;

  try {
    validated = validatePlatformUrl(url);
  } catch (error) {
    return res.status(400).json({
      ok: false,
      error: error.message
    });
  }

  if (validated.platform === "YouTube") {
    return res.status(403).json({
      ok: false,
      error: "L'exportation de sous-titres YouTube n'est pas proposée."
    });
  }

  if (!["srt", "vtt"].includes(format)) {
    return res.status(400).json({
      ok: false,
      error: "Choisis SRT ou VTT."
    });
  }

  if (
    typeof language !== "string" ||
    !/^[a-zA-Z0-9_.-]{1,30}$/.test(language)
  ) {
    return res.status(400).json({
      ok: false,
      error: "Langue de sous-titres invalide."
    });
  }

  if (!["manual", "automatic"].includes(source)) {
    return res.status(400).json({
      ok: false,
      error: "Source de sous-titres invalide."
    });
  }

  const folder = createTempFolder("subtitles");

  executeJob(res, async release => {
    try {
      await fs.promises.mkdir(folder, { recursive: true });

      const { metadata } = await getRemoteMetadata(validated.url);

      const collection = source === "manual"
        ? metadata.subtitles || {}
        : metadata.automatic_captions || {};

      if (!collection[language]) {
        throw new Error("Ces sous-titres ne sont plus disponibles.");
      }

      const args = [
        "--skip-download",
        "--no-playlist",
        "--no-warnings",
        "--socket-timeout",
        "30",
        "--max-filesize",
        "20M",
        "--output",
        path.join(folder, "%(id)s.%(ext)s"),
        "--sub-langs",
        language,
        "--sub-format",
        "best",
        "--convert-subs",
        format
      ];

      args.push(
        source === "manual" ? "--write-subs" : "--write-auto-subs",
        validated.url
      );

      await runYtDlp(args, {
        timeout: 120000,
        errorMessage: "Impossible de récupérer ces sous-titres."
      });

      const files = await fs.promises.readdir(folder);

      const subtitleFile = files.find(file =>
        file.toLowerCase().endsWith("." + format)
      );

      if (!subtitleFile) {
        throw new Error("Aucun fichier de sous-titres généré.");
      }

      const outputPath = path.join(folder, subtitleFile);
      const stats = await fs.promises.stat(outputPath);

      if (stats.size > 20 * 1024 * 1024) {
        throw new Error("Fichier de sous-titres trop volumineux.");
      }

      res.download(
        outputPath,
        `multidown-${language}.${format}`,
        () => {
          removeFolder(folder);
          release();
        }
      );
    } catch (error) {
      removeFolder(folder);
      release();

      if (!res.headersSent && !res.destroyed) {
        res.status(422).json({
          ok: false,
          error: error.message || "Exportation impossible."
        });
      }
    }
  });
}

// ======================================================
// TÉLÉCHARGEMENT SOCIAL TIKTOK / INSTAGRAM / FACEBOOK
// ======================================================

function downloadSocialVideo(url, res) {
  let validated;

  try {
    validated = validatePlatformUrl(url);
  } catch (error) {
    return res.status(400).json({
      ok: false,
      error: error.message
    });
  }

  if (!["TikTok", "Instagram", "Facebook"].includes(validated.platform)) {
    return res.status(403).json({
      ok: false,
      error: "Cette plateforme n'est pas disponible."
    });
  }

  const folder = createTempFolder("social");

  executeJob(res, async release => {
    try {
      await fs.promises.mkdir(folder, { recursive: true });

      const args = [
        "--no-playlist",
        "--no-progress",
        "--no-warnings",
        "--socket-timeout",
        "30",
        "--max-filesize",
        "100M",
        "--format",
        "best",
        "--output",
        path.join(folder, "%(id)s.%(ext)s"),
        "--print",
        "after_move:filepath",
        validated.url
      ];

      const result = await new Promise((resolve, reject) => {
        const child = spawn(YT_DLP, args, {
          shell: false,
          windowsHide: true
        });

        let stdout = "";
        let stderr = "";

        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error("Délai de téléchargement dépassé."));
        }, 180000);

        child.stdout.on("data", chunk => {
          stdout += chunk.toString();
          if (stdout.length > 20000) {
            stdout = stdout.slice(-20000);
          }
        });

        child.stderr.on("data", chunk => {
          stderr += chunk.toString();
          if (stderr.length > 15000) {
            stderr = stderr.slice(-15000);
          }
        });

        child.once("error", error => {
          clearTimeout(timer);
          reject(error);
        });

        child.once("close", code => {
          clearTimeout(timer);

          if (code !== 0) {
            console.error("[SOCIAL DOWNLOAD]", stderr.slice(-2000));
            return reject(new Error("Téléchargement impossible."));
          }

          resolve(stdout.trim());
        });
      });

      const outputPath = result
        .split(/\r?\n/)
        .filter(Boolean)
        .pop();

      if (!outputPath) {
        throw new Error("Aucun fichier vidéo généré.");
      }

      const root = path.resolve(folder) + path.sep;
      const file = path.resolve(outputPath);

      if (!file.startsWith(root)) {
        throw new Error("Chemin de fichier non autorisé.");
      }

      const stats = await fs.promises.stat(file);

      if (!stats.isFile() || stats.size > MAX_SOCIAL_SIZE) {
        throw new Error("Fichier absent ou supérieur à 100 Mo.");
      }

      res.download(file, "multidown.mp4", () => {
        removeFolder(folder);
        release();
      });
    } catch (error) {
      removeFolder(folder);
      release();

      if (!res.headersSent && !res.destroyed) {
        res.status(422).json({
          ok: false,
          error: error.message || "Téléchargement impossible."
        });
      }
    }
  });
}

// ======================================================
// APERÇU TIKTOK
// ======================================================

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

  const allowed = SOCIAL_HOSTS.TikTok;

  if (!allowed.includes(parsed.hostname.toLowerCase())) {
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

    return {
      available: true,
      title: data.title || "Vidéo TikTok",
      authorName: data.author_name || "Créateur TikTok",
      authorUrl: data.author_url || null,
      thumbnail: data.thumbnail_url || null,
      embedUrl:
        `https://www.tiktok.com/player/v1/${videoId}?description=1&music_info=1`
    };
  } catch (error) {
    console.error("[TIKTOK PREVIEW]", error.message);

    return {
      available: false,
      message: "Impossible de charger l'aperçu TikTok."
    };
  }
}

// ======================================================
// APERÇU FACEBOOK ET INSTAGRAM
// ======================================================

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

  const allowed = platform === "Instagram"
    ? SOCIAL_HOSTS.Instagram
    : SOCIAL_HOSTS.Facebook;

  if (!allowed.includes(parsed.hostname.toLowerCase())) {
    return {
      available: false,
      message: "Adresse non prise en charge."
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
      return {
        available: false,
        message: "Impossible de récupérer l'aperçu de ce contenu."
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
    console.error("[META PREVIEW]", error.message);

    return {
      available: false,
      message: "Impossible de charger l'aperçu pour le moment."
    };
  }
}

// ======================================================
// IDENTIFIANT YOUTUBE
// ======================================================

function getYouTubeVideoId(value) {
  try {
    const parsed = new URL(value);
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

    return id && /^[a-zA-Z0-9_-]{11}$/.test(id)
      ? id
      : null;
  } catch {
    return null;
  }
}

// ======================================================
// INFORMATIONS PUBLIQUES YOUTUBE
// ======================================================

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
    const response = await fetch(apiUrl, {
      signal: AbortSignal.timeout(12000)
    });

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
    console.error("[YOUTUBE API]", error.message);

    return {
      available: false,
      message: "Erreur lors de la communication avec YouTube."
    };
  }
}

// ======================================================
// SANTÉ DU SERVEUR
// ======================================================

app.get("/api/health", async (req, res) => {
  const check = command => new Promise(resolve => {
    execFile(command, ["-version"], { timeout: 5000 }, (error, stdout) => {
      resolve({
        available: !error,
        version: error
          ? null
          : (stdout.match(/version\s+([^\s]+)/i) || [])[1] || "installé"
      });
    });
  });

  const [ffmpeg, ffprobe] = await Promise.all([
    check("ffmpeg"),
    check("ffprobe")
  ]);

  res.json({
    ok: true,
    service: "Multi Down",
    status: "online",
    processing: {
      active: activeJobs,
      maximum: MAX_CONCURRENT_JOBS
    },
    ffmpeg,
    ffprobe
  });
});

app.get("/api/info-test", (req, res) => {
  res.json({
    ok: true,
    message: "L'API Multi Down fonctionne correctement."
  });
});

// ======================================================
// ANALYSE DISTANTE DES INFORMATIONS
// ======================================================

app.post("/api/media/remote/info", async (req, res) => {
  const { url } = req.body || {};

  if (typeof url !== "string" || !url.trim()) {
    return res.status(400).json({
      ok: false,
      error: "Colle une adresse vidéo valide."
    });
  }

  try {
    const { metadata, platform } =
      await getRemoteMetadata(url.trim());

    // YouTube : récupérer maintenant les qualités vidéo disponibles.
    if (platform === "YouTube") {
      const videoId = getYouTubeVideoId(url.trim());

      const info = videoId
        ? await getYouTubeInfo(videoId)
        : { available: false };

      const options = buildRemoteOptions(metadata);

      return res.json({
        ok: true,
        platform,
        title: info.title || metadata.title || "Vidéo YouTube",
        thumbnail: info.thumbnail || metadata.thumbnail || null,
        duration: info.duration || metadata.duration || null,
        uploader: info.channel || metadata.uploader || metadata.channel || null,
        qualities: options.qualities,

        // Conservés pour compatibilité avec les anciennes versions.
        // Ils ne sont pas nécessaires à l'interface de téléchargement vidéo.
        audioTracks: [],
        subtitles: [],

        videoAvailable: options.videoAvailable,
        audioAvailable: false,
        downloadAvailable: options.videoAvailable,
        message: options.videoAvailable
          ? "Analyse YouTube terminée. Choisis une qualité vidéo."
          : "Aucune qualité vidéo disponible pour ce lien."
      });
    }

    const options = buildRemoteOptions(metadata);

    return res.json({
      ok: true,
      platform,
      title: metadata.title || "Vidéo sans titre",
      thumbnail: metadata.thumbnail || null,
      duration: metadata.duration || null,
      uploader: metadata.uploader || metadata.channel || null,
      qualities: options.qualities,

      // Les pistes audio et les sous-titres ne sont plus affichés dans l'interface.
      audioTracks: [],
      subtitles: [],

      videoAvailable: options.videoAvailable,
      audioAvailable: false,
      downloadAvailable: options.videoAvailable,
      message: "Analyse terminée."
    });
  } catch (error) {
    console.error("[REMOTE INFO]", error.message);

    return res.status(422).json({
      ok: false,
      error: error.message || "Analyse du lien impossible."
    });
  }
});

// ======================================================
// PROGRESSION DES TÉLÉCHARGEMENTS DISTANTS
// ======================================================

// Démarrer un téléchargement
app.post("/api/media/remote/jobs", (req, res) => {
  const { url, type, formatId, audioFormat } = req.body || {};

  if (typeof url !== "string" || !url.trim()) {
    return res.status(400).json({
      ok: false,
      error: "Lien vidéo manquant."
    });
  }

  if (!["video", "audio"].includes(type)) {
    return res.status(400).json({
      ok: false,
      error: "Type de téléchargement invalide."
    });
  }

  if (type === "video" && !formatId) {
    return res.status(400).json({
      ok: false,
      error: "Choisis une qualité vidéo."
    });
  }

  downloadRemoteFile({
    url: url.trim(),
    type,
    formatId,
    audioFormat,
    res
  });
});

// Recevoir la progression en direct
app.get("/api/media/remote/progress/:jobId", (req, res) => {
  const job = remoteJobs.get(req.params.jobId);

  if (!job) {
    return res.status(404).end();
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();

  job.clients.add(res);

  res.write("data: " + JSON.stringify({
    status: job.status,
    percent: job.percent,
    step: job.step,
    message: job.message
  }) + "\n\n");

  const heartbeat = setInterval(() => {
    if (!res.destroyed) {
      res.write(": heartbeat\n\n");
    }
  }, 20000);

  res.on("close", () => {
    clearInterval(heartbeat);
    job.clients.delete(res);
  });
});

// Télécharger le fichier terminé
app.get("/api/media/remote/file/:jobId", (req, res) => {
  const job = remoteJobs.get(req.params.jobId);

  if (!job || job.status !== "completed" || !job.file) {
    return res.status(404).json({
      ok: false,
      error: "Fichier indisponible ou téléchargement non terminé."
    });
  }

  res.download(job.file, job.filename, error => {
    if (error) {
      console.error("[REMOTE FILE]", error.message);
    }

    if (job.cleanupTimer) {
      clearTimeout(job.cleanupTimer);
    }

    removeFolder(job.folder);

    for (const client of job.clients) {
      if (!client.destroyed) client.end();
    }

    job.clients.clear();
    remoteJobs.delete(job.id);
  });
});

// Arrêter un téléchargement
app.post("/api/media/remote/cancel/:jobId", (req, res) => {
  const job = remoteJobs.get(req.params.jobId);

  if (!job) {
    return res.status(404).json({
      ok: false,
      error: "Traitement introuvable."
    });
  }

  job.cancelled = true;

  if (job.child && job.child.exitCode === null) {
    job.child.kill("SIGKILL");
  }

  job.status = "error";
  job.message = "Téléchargement arrêté.";

  for (const client of job.clients) {
    if (!client.destroyed) {
      client.write("data: " + JSON.stringify({
        status: "error",
        percent: job.percent,
        step: job.step,
        message: job.message
      }) + "\n\n");
    }
  }

  if (job.cleanupTimer) {
    clearTimeout(job.cleanupTimer);
  }

  removeFolder(job.folder);

  for (const client of job.clients) {
    if (!client.destroyed) client.end();
  }

  job.clients.clear();
  remoteJobs.delete(job.id);

  if (!job.released) {
    job.released = true;
    releaseJob();
  }

  res.json({
    ok: true,
    message: "Téléchargement arrêté."
  });
});


// ======================================================
// TÉLÉCHARGEMENT DISTANT
// ======================================================

app.get("/api/media/remote/download", (req, res) => {
  const { url, type, formatId, audioFormat } = req.query;

  if (typeof url !== "string" || !url.trim()) {
    return res.status(400).json({
      ok: false,
      error: "Lien vidéo manquant."
    });
  }

  if (!["video", "audio"].includes(type)) {
    return res.status(400).json({
      ok: false,
      error: "Choisis vidéo ou audio."
    });
  }

  if (type === "video" && !formatId) {
    return res.status(400).json({
      ok: false,
      error: "Choisis une qualité vidéo."
    });
  }

  if (
    type === "audio" &&
    !["mp3", "m4a", "wav"].includes(audioFormat)
  ) {
    return res.status(400).json({
      ok: false,
      error: "Choisis MP3, M4A ou WAV."
    });
  }

  downloadRemoteFile({
    url: url.trim(),
    type,
    formatId,
    audioFormat,
    res
  });
});

// ======================================================
// EXPORTATION DES SOUS-TITRES DISTANTS
// ======================================================

app.get("/api/media/remote/subtitles", (req, res) => {
  const { url, language } = req.query;
  const format = req.query.format || "srt";
  const source = req.query.source || "manual";

  if (typeof url !== "string" || !url.trim()) {
    return res.status(400).json({
      ok: false,
      error: "Lien vidéo manquant."
    });
  }

  downloadRemoteSubtitle(
    url.trim(),
    language,
    format,
    source,
    res
  );
});

// ======================================================
// ANALYSE DES LIENS
// ======================================================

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
        downloadUrl:
          "/api/download-direct?url=" +
          encodeURIComponent(cleanUrl),
        message: "Vidéo MP4 reconnue."
      });
    } catch (error) {
      return res.status(400).json({
        ok: false,
        error: error.message || "Lien MP4 inaccessible."
      });
    }
  }

  if (platform === "YouTube") {
    try {
      const { metadata } = await getRemoteMetadata(cleanUrl);
      const options = buildRemoteOptions(metadata);
      const videoId = getYouTubeVideoId(cleanUrl);

      const info = videoId
        ? await getYouTubeInfo(videoId)
        : { available: false };

      return res.json({
        ok: true,
        platform: "YouTube",
        status: "detected",
        videoId,
        video: {
          available: true,
          title: info.title || metadata.title || "Vidéo YouTube",
          thumbnail: info.thumbnail || metadata.thumbnail || null,
          duration: info.duration || metadata.duration || null,
          channel: info.channel || metadata.uploader || null
        },
        qualities: options.qualities,
        downloadAvailable: options.videoAvailable,
        embedUrl: videoId
          ? `https://www.youtube.com/embed/${videoId}`
          : null,
        message: options.videoAvailable
          ? "Vidéo YouTube reconnue. Choisis une qualité pour télécharger."
          : "Aucune qualité vidéo disponible pour ce lien."
      });
    } catch (error) {
      return res.status(422).json({
        ok: false,
        error: error.message || "Analyse YouTube impossible."
      });
    }
  }

  if (platform === "TikTok") {
    const info = await getTikTokInfo(cleanUrl);

    return res.json({
      ok: true,
      platform,
      status: "detected",
      video: info.available ? info : null,
      downloadAvailable: true,
      downloadUrl:
        "/api/download-social?url=" +
        encodeURIComponent(cleanUrl),
      message: info.available
        ? "Vidéo TikTok reconnue."
        : info.message
    });
  }

  if (platform === "Instagram" || platform === "Facebook") {
    const info = await getMetaEmbedInfo(platform, cleanUrl);

    return res.json({
      ok: true,
      platform,
      status: "detected",
      video: info.available ? info : null,
      downloadAvailable: true,
      downloadUrl:
        "/api/download-social?url=" +
        encodeURIComponent(cleanUrl),
      message: info.available
        ? `Contenu ${platform} reconnu.`
        : info.message
    });
  }

  return res.status(400).json({
    ok: false,
    error: "Plateforme non prise en charge."
  });
});

// ======================================================
// TÉLÉCHARGEMENT DIRECT MP4
// ======================================================

app.get("/api/download-direct", async (req, res) => {
  let response;

  try {
    const url = req.query.url;

    if (typeof url !== "string" || !url.trim()) {
      return res.status(400).json({
        ok: false,
        error: "Adresse vidéo manquante."
      });
    }

    const inspected = await inspectDirectVideo(url);
    const parsed = new URL(inspected.url);

    response = await requestPinned(
      parsed,
      inspected.address,
      {
        timeout: 12000,
        maxDuration: 600000
      }
    );

    if (response.statusCode !== 200) {
      response.destroy();

      return res.status(422).json({
        ok: false,
        error: "Impossible de récupérer le fichier complet."
      });
    }

    const contentType = (
      response.headers["content-type"] || ""
    ).toLowerCase();

    if (
      !contentType.includes("video/mp4") &&
      !contentType.includes("application/octet-stream")
    ) {
      response.destroy();

      return res.status(400).json({
        ok: false,
        error: "Le fichier reçu n'est pas un MP4 reconnu."
      });
    }

    const contentLength = Number(
      response.headers["content-length"] || 0
    );

    if (contentLength > MAX_VIDEO_SIZE) {
      response.destroy();

      return res.status(413).json({
        ok: false,
        error: "La vidéo dépasse la limite de 500 Mo."
      });
    }

    res.setHeader("Content-Type", "video/mp4");
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="multidown.mp4"'
    );

    let total = 0;
    let header = Buffer.alloc(0);
    let validated = false;

    const limiter = new Transform({
      transform(chunk, encoding, callback) {
        total += chunk.length;

        if (total > MAX_VIDEO_SIZE) {
          return callback(new Error("Fichier supérieur à 500 Mo."));
        }

        if (!validated) {
          header = Buffer.concat([header, chunk]);

          if (header.length < 8) return callback();

          const valid =
            header[4] === 0x66 &&
            header[5] === 0x74 &&
            header[6] === 0x79 &&
            header[7] === 0x70;

          if (!valid) {
            return callback(new Error("Fichier MP4 invalide."));
          }

          validated = true;
          this.push(header);
          header = Buffer.alloc(0);
          return callback();
        }

        this.push(chunk);
        callback();
      },

      flush(callback) {
        if (!validated) {
          return callback(new Error("Fichier MP4 incomplet."));
        }

        callback();
      }
    });

    await pipeline(response, limiter, res);
  } catch (error) {
    if (response && !response.destroyed) {
      response.destroy();
    }

    console.error("[DIRECT DOWNLOAD]", error.message);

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

// ======================================================
// TÉLÉCHARGEMENT SOCIAL
// ======================================================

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
      error: "Plateforme non disponible pour cette fonction."
    });
  }

  downloadSocialVideo(url.trim(), res);
});

// ======================================================
// RÉCEPTION DES FICHIERS
// ======================================================

const mediaUpload = multer({
  dest: os.tmpdir(),
  limits: {
    fileSize: MAX_VIDEO_SIZE,
    files: 1,
    fields: 10
  },
  fileFilter: (req, file, callback) => {
    const video =
      file.mimetype && file.mimetype.startsWith("video/");

    const audio =
      file.mimetype && file.mimetype.startsWith("audio/");

    if (!video && !audio) {
      return callback(
        new Error("Choisis un fichier audio ou vidéo valide.")
      );
    }

    callback(null, true);
  }
});

// ======================================================
// CONVERSION MP4 / MP3 / M4A / WAV
// ======================================================

app.post("/api/convert/:format", (req, res) => {
  const format = String(req.params.format).toLowerCase();

  if (!["mp4", "mp3", "m4a", "wav"].includes(format)) {
    return res.status(400).json({
      ok: false,
      error: "Format non pris en charge."
    });
  }

  if (!acquireJob(res)) return;

  let released = false;
  const release = () => {
    if (!released) {
      released = true;
      releaseJob();
    }
  };

  res.once("close", release);

  mediaUpload.single("video")(req, res, async uploadError => {
    if (uploadError) {
      release();

      return res.status(400).json({
        ok: false,
        error: uploadError.message
      });
    }

    if (!req.file) {
      release();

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

    try {
      const streamsText = await runFFprobe([
        "-v", "error",
        "-show_entries", "stream=codec_type",
        "-of", "json",
        inputPath
      ]);

      const streams = JSON.parse(streamsText).streams || [];
      const hasVideo = streams.some(s => s.codec_type === "video");
      const hasAudio = streams.some(s => s.codec_type === "audio");

      if (format === "mp4" && !hasVideo) {
        throw new Error("Ce fichier ne contient pas de vidéo.");
      }

      if (format !== "mp4" && !hasAudio) {
        throw new Error("Ce fichier ne contient pas de piste audio.");
      }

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
      }

      await runFFmpeg(args, 180000);

      const stats = await fs.promises.stat(outputPath);

      if (!stats.isFile() || stats.size === 0) {
        throw new Error("Le fichier converti est vide.");
      }

      res.download(
        outputPath,
        `multidown.${format}`,
        () => {
          removeFile(inputPath);
          removeFile(outputPath);
          release();
        }
      );
    } catch (error) {
      removeFile(inputPath);
      removeFile(outputPath);
      release();

      if (!res.headersSent && !res.destroyed) {
        res.status(422).json({
          ok: false,
          error: error.message || "Conversion impossible."
        });
      }
    }
  });
});

// ======================================================
// ANALYSE DES PISTES AUDIO ET SOUS-TITRES
// ======================================================

app.post("/api/media/tracks", (req, res) => {
  if (!acquireJob(res)) return;

  let released = false;
  const release = () => {
    if (!released) {
      released = true;
      releaseJob();
    }
  };

  res.once("close", release);

  mediaUpload.single("video")(req, res, async uploadError => {
    if (uploadError) {
      release();

      return res.status(400).json({
        ok: false,
        error: uploadError.message
      });
    }

    if (!req.file) {
      release();

      return res.status(400).json({
        ok: false,
        error: "Aucun fichier reçu."
      });
    }

    const inputPath = req.file.path;

    try {
      const output = await runFFprobe([
        "-v", "error",
        "-show_streams",
        "-of", "json",
        inputPath
      ]);

      const data = JSON.parse(output);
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

      removeFile(inputPath);
      release();

      return res.json({
        ok: true,
        audioTracks,
        subtitleTracks
      });
    } catch (error) {
      removeFile(inputPath);
      release();

      if (!res.headersSent && !res.destroyed) {
        res.status(422).json({
          ok: false,
          error: "Impossible d'analyser les pistes de ce fichier."
        });
      }
    }
  });
});

// ======================================================
// EXTRACTION D'UNE PISTE AUDIO
// ======================================================

app.post("/api/media/audio/:index/:format", (req, res) => {
  const index = Number(req.params.index);
  const format = String(req.params.format).toLowerCase();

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

  if (!acquireJob(res)) return;

  let released = false;
  const release = () => {
    if (!released) {
      released = true;
      releaseJob();
    }
  };

  res.once("close", release);

  mediaUpload.single("video")(req, res, async uploadError => {
    if (uploadError) {
      release();

      return res.status(400).json({
        ok: false,
        error: uploadError.message
      });
    }

    if (!req.file) {
      release();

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

    try {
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

      await runFFmpeg(args, 180000);

      res.download(
        outputPath,
        `multidown-audio.${format}`,
        () => {
          removeFile(inputPath);
          removeFile(outputPath);
          release();
        }
      );
    } catch (error) {
      removeFile(inputPath);
      removeFile(outputPath);
      release();

      if (!res.headersSent && !res.destroyed) {
        res.status(422).json({
          ok: false,
          error: "Impossible d'extraire cette piste audio."
        });
      }
    }
  });
});

// ======================================================
// EXTRACTION DES SOUS-TITRES D'UN FICHIER
// ======================================================

app.post("/api/media/subtitles/:index/:format", (req, res) => {
  const index = Number(req.params.index);
  const format = String(req.params.format).toLowerCase();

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

  if (!acquireJob(res)) return;

  let released = false;
  const release = () => {
    if (!released) {
      released = true;
      releaseJob();
    }
  };

  res.once("close", release);

  mediaUpload.single("video")(req, res, async uploadError => {
    if (uploadError) {
      release();

      return res.status(400).json({
        ok: false,
        error: uploadError.message
      });
    }

    if (!req.file) {
      release();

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

    try {
      await runFFmpeg([
        "-y",
        "-i", inputPath,
        "-map", `0:s:${index}`,
        "-c:s",
        format === "srt" ? "srt" : "webvtt",
        outputPath
      ], 120000);

      res.download(
        outputPath,
        `multidown.${format}`,
        () => {
          removeFile(inputPath);
          removeFile(outputPath);
          release();
        }
      );
    } catch (error) {
      removeFile(inputPath);
      removeFile(outputPath);
      release();

      if (!res.headersSent && !res.destroyed) {
        res.status(422).json({
          ok: false,
          error: "Impossible d'exporter ce sous-titre. Il peut être dans un format image non convertible."
        });
      }
    }
  });
});

// ======================================================
// ROUTE DE COMPRESSION DÉSACTIVÉE
// ======================================================

app.all("/api/compress/:level", (req, res) => {
  res.status(410).json({
    ok: false,
    error: "La compression vidéo n'est actuellement pas disponible sur Multi Down."
  });
});

// ======================================================
// ROUTE 404 POUR LES API INCONNUES
// ======================================================

app.use("/api", (req, res) => {
  res.status(404).json({
    ok: false,
    error: "Cette fonctionnalité n'existe pas ou n'est pas disponible."
  });
});

// ======================================================
// GESTION GÉNÉRALE DES ERREURS
// ======================================================

app.use((err, req, res, next) => {
  console.error("[SERVER ERROR]", err.message);

  if (res.headersSent) {
    return next(err);
  }

  res.status(err.status || 400).json({
    ok: false,
    error: err.message || "Une erreur est survenue."
  });
});

// ======================================================
// DÉMARRAGE
// ======================================================

const server = app.listen(PORT, "0.0.0.0", () => {
  console.log(`Multi Down est lancé sur le port ${PORT}`);
});

server.requestTimeout = 10 * 60 * 1000;
server.headersTimeout = 65 * 1000;
server.keepAliveTimeout = 5000;
