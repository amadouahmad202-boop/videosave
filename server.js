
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
const MAX_VIDEO_SIZE = 500 * 1024 * 1024;
const MAX_SOCIAL_SIZE = 100 * 1024 * 1024;
const YT_DLP = process.env.YT_DLP_PATH || "yt-dlp";

execFile(YT_DLP, ["--version"], (error, stdout, stderr) => {
  console.log("YT-DLP VERSION:", stdout);
  if (error) console.log("YT-DLP ERROR:", error.message);
  if (stderr) console.log("YT-DLP STDERR:", stderr);
});

execFile("deno", ["--version"], (error, stdout, stderr) => {
  console.log("DENO VERSION:", stdout);
  if (error) console.log("DENO ERROR:", error.message);
  if (stderr) console.log("DENO STDERR:", stderr);
});

// ======================================================
// SÉCURITÉ HTTP
// ======================================================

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
// ======================================================
// FICHIERS SEO : ROBOTS.TXT ET SITEMAP.XML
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
  const sitemap = [
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    "  <url>",
    "    <loc>https://multidownloader.app/</loc>",
    "  </url>",
    "</urlset>"
  ].join("\n");

  res
    .status(200)
    .type("application/xml")
    .send(sitemap);
});

// FICHIERS STATIQUES DU SITE
app.use(express.static(path.join(__dirname, "public")));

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

  const ipNumber = ipv4ToNumber(ip);
  const networkNumber = ipv4ToNumber(network);
  const blockSize = 2 ** (32 - prefix);

  return (
    Math.floor(ipNumber / blockSize) ===
    Math.floor(networkNumber / blockSize)
  );
}

function isPublicIPv4(ip) {
  if (net.isIP(ip) !== 4) return false;

  return !BLOCKED_IPV4_RANGES.some(
    range => isInIPv4Range(ip, range)
  );
}

function isPublicIP(ip) {
  return isPublicIPv4(ip);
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

    const ipv4Addresses = addresses.filter(
      item => net.isIP(item.address) === 4
    );

    if (
      ipv4Addresses.length === 0 ||
      ipv4Addresses.some(
        item => !isPublicIPv4(item.address)
      )
    ) {
      throw new Error("Le serveur du lien n'est pas autorisé.");
    }

    address = ipv4Addresses[0].address;
  }

  return { parsed, address };
}

// ======================================================
// CONNEXION HTTP SUR L'IP VÉRIFIÉE
// ======================================================

function requestPinned(parsed, address, options = {}) {
  return new Promise((resolve, reject) => {
    const transport = parsed.protocol === "https:" ? https : http;
    const timeout = options.timeout || 12000;
    const maxDuration = options.maxDuration || 120000;

    let settled = false;
    let responseStream = null;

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
        if (settled) {
          response.destroy();
          return;
        }

        settled = true;
        responseStream = response;

        response.once("close", () => {
          clearTimeout(totalTimer);
        });

        resolve(response);
      }
    );

    const totalTimer = setTimeout(() => {
      const error = new Error(
        "Durée maximale de téléchargement dépassée."
      );

      if (responseStream) {
        responseStream.destroy(error);
      } else {
        req.destroy(error);

        if (!settled) {
          settled = true;
          reject(error);
        }
      }
    }, maxDuration);

    req.setTimeout(timeout, () => {
      const error = new Error(
        "Connexion trop lente ou inactive."
      );

      if (responseStream) {
        responseStream.destroy(error);
      } else {
        req.destroy(error);
      }
    });

    req.on("error", error => {
      if (!settled) {
        settled = true;
        clearTimeout(totalTimer);
        reject(error);
      }
    });

    req.end();
  });
}

// ======================================================
// INSPECTION DES FICHIERS MP4 DISTANTS
// ======================================================

async function inspectDirectVideo(value) {
  const { parsed, address } = await validateDirectUrl(value);

  let response;

  try {
    response = await requestPinned(parsed, address, {
      method: "GET",
      headers: { Range: "bytes=0-31" },
      timeout: 12000,
      maxDuration: 15000
    });
  } catch {
    throw new Error("Impossible de joindre le fichier vidéo.");
  }

  try {
    if (
      ![200, 206].includes(response.statusCode) ||
      response.destroyed
    ) {
      throw new Error("Le fichier vidéo est inaccessible.");
    }

    const contentType = (
      response.headers["content-type"] || ""
    ).toLowerCase();

    if (
      !contentType.includes("video/mp4") &&
      !contentType.includes("application/octet-stream")
    ) {
      throw new Error(
        "Cette adresse ne semble pas pointer vers une vidéo MP4."
      );
    }

    const contentRange =
      response.headers["content-range"] || "";

    const rangeMatch = contentRange.match(/\/(\d+)$/);
    const lengthHeader = response.headers["content-length"];

    const size = rangeMatch
      ? Number(rangeMatch[1])
      : Number(lengthHeader || 0);

    if (
      !Number.isFinite(size) ||
      size < 0 ||
      size > MAX_VIDEO_SIZE
    ) {
      throw new Error(
        "La vidéo dépasse la limite autorisée ou sa taille est invalide."
      );
    }

    const header = Buffer.alloc(8);
    let offset = 0;

    for await (const chunk of response) {
      const count = Math.min(8 - offset, chunk.length);
      chunk.copy(header, offset, 0, count);
      offset += count;

      if (offset >= 8) break;
    }

    const isMp4 =
      offset >= 8 &&
      header[4] === 0x66 &&
      header[5] === 0x74 &&
      header[6] === 0x79 &&
      header[7] === 0x70;

    if (!isMp4) {
      throw new Error(
        "Le contenu reçu n'est pas un fichier MP4 valide."
      );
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

function detectPlatform(url) {
  try {
    const parsed = new URL(url);

    if (!["http:", "https:"].includes(parsed.protocol)) {
      return null;
    }

    const host = parsed.hostname.toLowerCase();

    if (
      host === "tiktok.com" ||
      host.endsWith(".tiktok.com")
    ) {
      return "TikTok";
    }

    if (
      host === "instagram.com" ||
      host.endsWith(".instagram.com") ||
      host === "instagr.am"
    ) {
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
// OUTILS YT-DLP POUR LES LIENS DISTANTS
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
              "Impossible d'analyser cette vidéo. Elle est peut-être privée ou inaccessible."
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

  const args = [
    "--dump-single-json",
    "--skip-download",
    "--no-playlist",
    "--no-warnings",
    "--socket-timeout",
    "30",
    validated.url
  ];

  const result = await runYtDlp(args, {
    timeout: 90000,
    errorMessage:
      "Analyse impossible. Vérifie que le lien est public et accessible."
  });

  let metadata;

  try {
    metadata = JSON.parse(result.stdout.trim());
  } catch {
    throw new Error("La plateforme n'a pas fourni de données vidéo valides.");
  }

  if (!metadata || !Array.isArray(metadata.formats)) {
    throw new Error("Aucun format vidéo exploitable n'a été trouvé.");
  }

  return {
    metadata,
    platform: validated.platform,
    url: validated.url
  };
}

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
    .sort((a, b) => {
      const heightA = Number(a.height || 0);
      const heightB = Number(b.height || 0);

      if (heightA !== heightB) return heightB - heightA;

      return Number(b.tbr || 0) - Number(a.tbr || 0);
    });

  const seenVideo = new Set();

  const qualities = videoFormats
    .filter(format => {
      const key = [
        format.height || 0,
        format.ext || "",
        format.fps || 0
      ].join("-");

      if (seenVideo.has(key)) return false;
      seenVideo.add(key);
      return true;
    })
    .slice(0, 40)
    .map(format => ({
      formatId: String(format.format_id),
      height: format.height || null,
      resolution: format.resolution || null,
      extension: format.ext || null,
      fps: format.fps || null,
      filesize: formatFilesize(format),
      hasAudio:
        Boolean(format.acodec && format.acodec !== "none")
    }));

  const audioFormats = formats.filter(format =>
    format.format_id &&
    format.acodec &&
    format.acodec !== "none" &&
    (!format.vcodec || format.vcodec === "none")
  );

  const seenAudio = new Set();

  const audioTracks = audioFormats
    .filter(format => {
      const language = String(
        format.language || format.language_preference || ""
      ).toLowerCase();

      if (!language || language === "und") return false;

      const key = language;

      if (seenAudio.has(key)) return false;
      seenAudio.add(key);
      return true;
    })
    .slice(0, 30)
    .map(format => ({
      formatId: String(format.format_id),
      language: String(format.language || "und"),
      title:
        format.format_note ||
        format.language ||
        "Piste audio",
      extension: format.ext || null
    }));

  const subtitles = [];

  for (const [language, entries] of Object.entries(
    metadata.subtitles || {}
  )) {
    if (!Array.isArray(entries) || entries.length === 0) continue;

    subtitles.push({
      language,
      title: language,
      source: "manual"
    });
  }

  for (const [language, entries] of Object.entries(
    metadata.automatic_captions || {}
  )) {
    if (!Array.isArray(entries) || entries.length === 0) continue;

    if (
      subtitles.some(item => item.language === language)
    ) {
      continue;
    }

    subtitles.push({
      language,
      title: language,
      source: "automatic"
    });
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
// TÉLÉCHARGEMENT DISTANT AVEC OPTIONS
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

  const folder = path.join(
    os.tmpdir(),
    `videosave-remote-${randomUUID()}`
  );

  fs.mkdir(folder, { recursive: true }, async folderError => {
    if (folderError) {
      return res.status(500).json({
        ok: false,
        error: "Impossible de préparer le téléchargement."
      });
    }

    try {
      const { metadata } = await getRemoteMetadata(validated.url);
      const formats = metadata.formats || [];

      let args = [
        "--no-playlist",
        "--no-progress",
        "--no-warnings",
        "--socket-timeout",
        "30",
        "--max-filesize",
        "500M",
        "--output",
        path.join(folder, "%(id)s.%(ext)s"),
        "--print",
        "after_move:filepath"
      ];

      let filename = "videosave";

      if (type === "video") {
        const selected = formats.find(
          format =>
            String(format.format_id) === String(formatId) &&
            format.vcodec &&
            format.vcodec !== "none"
        );

        if (!selected) {
          throw new Error(
            "Cette qualité n'est plus disponible. Analyse à nouveau le lien."
          );
        }

        const selectedId = String(selected.format_id);

        const hasAudio =
          selected.acodec && selected.acodec !== "none";

        args.push(
          "-f",
          hasAudio
            ? selectedId
            : `${selectedId}+bestaudio/${selectedId}`,
          "--merge-output-format",
          "mp4"
        );

        filename = "videosave.mp4";
      } else if (type === "audio") {
        const allowedAudioFormats = ["mp3", "m4a", "wav"];

        if (!allowedAudioFormats.includes(audioFormat)) {
          throw new Error("Format audio non pris en charge.");
        }

        let selectedAudio = null;

        if (formatId) {
          selectedAudio = formats.find(
            format =>
              String(format.format_id) === String(formatId) &&
              format.acodec &&
              format.acodec !== "none"
          );

          if (!selectedAudio) {
            throw new Error(
              "Cette piste audio n'est plus disponible. Analyse à nouveau le lien."
            );
          }
        }

        args.push(
          "-f",
          selectedAudio
            ? String(selectedAudio.format_id)
            : "bestaudio",
          "-x",
          "--audio-format",
          audioFormat,
          "--audio-quality",
          "0"
        );

        filename = `videosave.${audioFormat}`;
      } else {
        throw new Error("Type de téléchargement invalide.");
      }

      args.push(validated.url);

      const child = spawn(YT_DLP, args, {
        shell: false,
        windowsHide: true
      });

      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let finished = false;

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, 600000);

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

        console.log("[YT-DLP REMOTE]", chunk.toString().trim());
      });

      child.on("error", error => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);

        fs.rm(folder, { recursive: true, force: true }, () => {});

        if (!res.headersSent) {
          res.status(500).json({
            ok: false,
            error: "Le moteur de téléchargement est indisponible."
          });
        }
      });

      child.on("close", code => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);

        if (res.destroyed) {
          fs.rm(folder, { recursive: true, force: true }, () => {});
          return;
        }

        if (timedOut || code !== 0) {
          console.error("[YT-DLP REMOTE ERROR]", stderr.slice(-2500));

          fs.rm(folder, { recursive: true, force: true }, () => {});

          if (!res.headersSent) {
            res.status(422).json({
              ok: false,
              error: timedOut
                ? "Le téléchargement a dépassé le délai autorisé."
                : "Téléchargement impossible. La vidéo est peut-être privée, protégée ou inaccessible."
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
            error: "Aucun fichier n'a été généré."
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
              error: "Fichier absent ou taille supérieure à la limite autorisée."
            });
          }

          res.download(resolvedFile, filename, downloadError => {
            fs.rm(folder, { recursive: true, force: true }, () => {});

            if (downloadError && !res.headersSent) {
              res.status(500).json({
                ok: false,
                error: "Erreur pendant l'envoi du fichier."
              });
            }
          });
        });
      });
    } catch (error) {
      fs.rm(folder, { recursive: true, force: true }, () => {});

      if (!res.headersSent) {
        res.status(422).json({
          ok: false,
          error: error.message || "Téléchargement impossible."
        });
      }
    }
  });
}

// ======================================================
// EXPORTATION DES SOUS-TITRES DISTANTS
// ======================================================

async function downloadRemoteSubtitle(url, language, format, source, res) {
  let validated;

  try {
    validated = validatePlatformUrl(url);
  } catch (error) {
    return res.status(400).json({
      ok: false,
      error: error.message
    });
  }

  if (!["srt", "vtt"].includes(format)) {
    return res.status(400).json({
      ok: false,
      error: "Choisis le format SRT ou VTT."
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

  const folder = path.join(
    os.tmpdir(),
    `videosave-subs-${randomUUID()}`
  );

  try {
    const { metadata } = await getRemoteMetadata(validated.url);

    const subtitleCollection = source === "manual"
      ? metadata.subtitles || {}
      : metadata.automatic_captions || {};

    if (!subtitleCollection[language]) {
      throw new Error(
        "Ces sous-titres ne sont plus disponibles. Analyse à nouveau le lien."
      );
    }

    await fs.promises.mkdir(folder, { recursive: true });

    const args = [
      "--skip-download",
      "--no-playlist",
      "--no-warnings",
      "--socket-timeout",
      "30",
      "--output",
      path.join(folder, "%(id)s.%(ext)s"),
      "--sub-langs",
      language,
      "--sub-format",
      "best",
      "--convert-subs",
      format
    ];

    if (source === "manual") {
      args.push("--write-subs");
    } else {
      args.push("--write-auto-subs");
    }

    args.push(validated.url);

    await runYtDlp(args, {
      timeout: 180000,
      errorMessage: "Impossible de récupérer ces sous-titres."
    });

    const files = await fs.promises.readdir(folder);

    const subtitleFile = files.find(file =>
      file.toLowerCase().endsWith("." + format)
    );

    if (!subtitleFile) {
      throw new Error(
        "La plateforme n'a pas fourni le fichier de sous-titres demandé."
      );
    }

    const outputPath = path.join(folder, subtitleFile);

    res.download(
      outputPath,
      `videosave-${language}.${format}`,
      () => {
        fs.rm(folder, { recursive: true, force: true }, () => {});
      }
    );
  } catch (error) {
    fs.rm(folder, { recursive: true, force: true }, () => {});

    if (!res.headersSent) {
      res.status(422).json({
        ok: false,
        error: error.message || "Exportation des sous-titres impossible."
      });
    }
  }
}

// ======================================================
// MOTEUR DE TÉLÉCHARGEMENT SOCIAL EXISTANT
// ======================================================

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
      parsed.toString()
    ];

    const child = spawn(YT_DLP, args, {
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
          stats.size > MAX_SOCIAL_SIZE
        ) {
          fs.rm(folder, { recursive: true, force: true }, () => {});

          return res.status(413).json({
            ok: false,
            error: "Fichier absent ou supérieur à 100 Mo."
          });
        }

        res.download(resolvedFile, "videosave.mp4", downloadError => {
          fs.rm(folder, { recursive: true, force: true }, () => {});

          if (downloadError && !res.headersSent) {
            res.status(500).json({
              ok: false,
              error: "Erreur pendant l'envoi de la vidéo."
            });
          }
        });
      });
    });
  });
}

// ======================================================
// APERÇU OFFICIEL TIKTOK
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

// ======================================================
// APERÇU OFFICIEL FACEBOOK ET INSTAGRAM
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

// ======================================================
// IDENTIFIANT YOUTUBE
// ======================================================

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
    console.error("Erreur YouTube API:", error.message);

    return {
      available: false,
      message: "Erreur lors de la communication avec YouTube."
    };
  }
}

// ======================================================
// VÉRIFICATION FFMPEG
// ======================================================

function checkFFmpeg(callback) {
  execFile(
    "ffmpeg",
    ["-version"],
    { timeout: 5000 },
    (error, stdout) => {
      if (error) return callback(false, null);

      const version = stdout.match(/ffmpeg version ([^\s]+)/);

      callback(true, version ? version[1] : "installé");
    }
  );
}

// ======================================================
// SANTÉ DU SERVEUR
// ======================================================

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

// ======================================================
// NOUVELLE ROUTE : ANALYSE DES FORMATS D'UN LIEN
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
    const { metadata, platform } = await getRemoteMetadata(url.trim());
    const options = buildRemoteOptions(metadata);

    return res.json({
      ok: true,
      platform,
      title: metadata.title || "Vidéo sans titre",
      thumbnail: metadata.thumbnail || null,
      duration: metadata.duration || null,
      uploader: metadata.uploader || metadata.channel || null,
      qualities: options.qualities,
      audioTracks: options.audioTracks,
      subtitles: options.subtitles,
      videoAvailable: options.videoAvailable,
      audioAvailable: options.audioAvailable,
      message: "Analyse des formats terminée."
    });
  } catch (error) {
    console.error("Analyse distante:", error.message);

    return res.status(422).json({
      ok: false,
      error: error.message || "Analyse du lien impossible."
    });
  }
});

// ======================================================
// NOUVELLE ROUTE : TÉLÉCHARGEMENT VIDÉO OU AUDIO DISTANT
// ======================================================

app.get("/api/media/remote/download", (req, res) => {
  const url = req.query.url;
  const type = req.query.type;
  const formatId = req.query.formatId;
  const audioFormat = req.query.audioFormat;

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

  if (
    type === "video" &&
    (typeof formatId !== "string" || !formatId.trim())
  ) {
    return res.status(400).json({
      ok: false,
      error: "Choisis une qualité vidéo disponible."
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
    formatId: typeof formatId === "string" ? formatId : null,
    audioFormat,
    res
  });
});

// ======================================================
// NOUVELLE ROUTE : EXPORTATION DES SOUS-TITRES DISTANTS
// ======================================================

app.get("/api/media/remote/subtitles", (req, res) => {
  const url = req.query.url;
  const language = req.query.language;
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
// ANALYSE DES LIENS EXISTANTE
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
        message: "Vidéo MP4 vérifiée. Le téléchargement est disponible."
      });
    } catch {
      return res.status(400).json({
        ok: false,
        error: "Lien non reconnu ou fichier MP4 inaccessible."
      });
    }
  }

  if (platform === "TikTok") {
    const info = await getTikTokInfo(cleanUrl);

    return res.json({
      ok: true,
      platform: "TikTok",
      status: "detected",
      video: info.available ? info : null,
      downloadAvailable: true,
      downloadUrl:
        "/api/download-social?url=" +
        encodeURIComponent(cleanUrl),
      downloadGuide:
        "Téléchargement disponible pour les vidéos autorisées.",
      message: info.available
        ? "Vidéo TikTok reconnue. L'aperçu officiel est disponible."
        : info.message
    });
  }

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
      embedUrl:
        `https://www.youtube.com/embed/${videoId}`,
      message: info.available
        ? "Vidéo YouTube reconnue. Les formats accessibles peuvent être analysés séparément."
        : info.message
    });
  }

  if (platform === "Instagram") {
    const info = await getMetaEmbedInfo("Instagram", cleanUrl);

    return res.json({
      ok: true,
      platform: "Instagram",
      status: "detected",
      video: info.available ? info : null,
      downloadAvailable: true,
      downloadUrl:
        "/api/download-social?url=" +
        encodeURIComponent(cleanUrl),
      downloadGuide:
        "Téléchargement disponible pour les vidéos autorisées.",
      message: info.available
        ? "Contenu Instagram reconnu. L'aperçu officiel est disponible."
        : info.message
    });
  }

  if (platform === "Facebook") {
    const info = await getMetaEmbedInfo("Facebook", cleanUrl);

    return res.json({
      ok: true,
      platform: "Facebook",
      status: "detected",
      video: info.available ? info : null,
      downloadAvailable: true,
      downloadUrl:
        "/api/download-social?url=" +
        encodeURIComponent(cleanUrl),
      downloadGuide:
        "Téléchargement disponible pour les vidéos autorisées.",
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
    message: "Lien reconnu. Le téléchargement direct n'est pas disponible pour cette plateforme."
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
    const address = inspected.address;

    response = await requestPinned(parsed, address, {
      timeout: 12000,
      maxDuration: 600000
    });

    if (
      response.statusCode !== 200 ||
      response.destroyed
    ) {
      response.destroy();

      return res.status(422).json({
        ok: false,
        error: "Impossible de récupérer le fichier vidéo complet."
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

    if (
      contentLength > MAX_VIDEO_SIZE ||
      !Number.isFinite(contentLength)
    ) {
      response.destroy();

      return res.status(413).json({
        ok: false,
        error: "La vidéo dépasse la limite autorisée."
      });
    }

    res.setHeader("Content-Type", "video/mp4");
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="videosave.mp4"'
    );

    let total = 0;
    let header = Buffer.alloc(0);
    let headerValidated = false;

    const limiter = new Transform({
      transform(chunk, encoding, callback) {
        total += chunk.length;

        if (total > MAX_VIDEO_SIZE) {
          return callback(
            new Error("La vidéo dépasse la limite autorisée.")
          );
        }

        if (!headerValidated) {
          header = Buffer.concat([header, chunk]);

          if (header.length < 8) {
            return callback();
          }

          const isMp4 =
            header[4] === 0x66 &&
            header[5] === 0x74 &&
            header[6] === 0x79 &&
            header[7] === 0x70;

          if (!isMp4) {
            return callback(
              new Error("Le fichier reçu n'est pas un MP4 valide.")
            );
          }

          headerValidated = true;
          this.push(header);
          header = Buffer.alloc(0);

          return callback();
        }

        this.push(chunk);
        callback();
      },

      flush(callback) {
        if (!headerValidated) {
          return callback(
            new Error("Fichier MP4 incomplet ou invalide.")
          );
        }

        callback();
      }
    });

    await pipeline(response, limiter, res);
  } catch (error) {
    if (response && !response.destroyed) {
      response.destroy();
    }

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

// ======================================================
// TÉLÉCHARGEMENT DES PLATEFORMES SOCIALES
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
      error: "Cette plateforme n'est pas disponible pour cette fonction."
    });
  }

  downloadSocialVideo(url.trim(), res);
});

// ======================================================
// RÉCEPTION DES FICHIERS
// ======================================================

const upload = multer({
  dest: os.tmpdir(),
  limits: {
    fileSize: MAX_VIDEO_SIZE,
    files: 1
  },
  fileFilter: (req, file, callback) => {
    if (
      !file.mimetype ||
      !file.mimetype.startsWith("video/")
    ) {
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

const mediaUpload = multer({
  dest: os.tmpdir(),
  limits: {
    fileSize: MAX_VIDEO_SIZE,
    files: 1
  },
  fileFilter: (req, file, callback) => {
    const isVideo =
      file.mimetype && file.mimetype.startsWith("video/");

    const isAudio =
      file.mimetype && file.mimetype.startsWith("audio/");

    if (!isVideo && !isAudio) {
      return callback(
        new Error("Choisis un fichier audio ou vidéo valide.")
      );
    }

    callback(null, true);
  }
});

// ======================================================
// CONVERSION ET EXTRACTION AUDIO
// ======================================================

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
      const audioArgs = [
        "-y",
        "-i", inputPath,
        "-map", "0:a:0",
        "-vn"
      ];

      if (format === "mp3") {
        audioArgs.push("-c:a", "libmp3lame", "-q:a", "2");
      }

      if (format === "m4a") {
        audioArgs.push(
          "-c:a", "aac",
          "-b:a", "192k",
          "-f", "ipod"
        );
      }

      if (format === "wav") {
        audioArgs.push("-c:a", "pcm_s16le");
      }

      args = [...audioArgs, outputPath];
    }

    execFile("ffmpeg", args, { timeout: 180000 }, error => {
      removeFile(inputPath);

      if (error) {
        removeFile(outputPath);

        return res.status(422).json({
          ok: false,
          error: "Conversion impossible. Vérifie que le fichier contient une piste audio ou vidéo compatible."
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
    });
  });
});

// ======================================================
// COMPRESSION VIDÉO
// ======================================================


app.post("/api/compress/:level", (req, res) => {
  const profiles = {
    "1080p": { width: 1920, height: 1080, crf: "23" },
    "720p": { width: 1280, height: 720, crf: "24" },
    "480p": { width: 854, height: 480, crf: "26" }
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

    // Vérifier la durée réelle de la vidéo avant compression.
    execFile(
      "ffprobe",
      [
        "-v", "error",
        "-show_entries", "format=duration",
        "-of", "default=noprint_wrappers=1:nokey=1",
        inputPath
      ],
      { timeout: 30000 },
      (probeError, stdout) => {
        if (probeError) {
          removeFile(inputPath);

          return res.status(422).json({
            ok: false,
            error: "Impossible de vérifier la durée de cette vidéo. Essaie un autre fichier."
          });
        }

        const duration = Number(stdout.trim());

        if (!Number.isFinite(duration) || duration <= 0) {
          removeFile(inputPath);

          return res.status(422).json({
            ok: false,
            error: "La durée de cette vidéo n'a pas pu être déterminée."
          });
        }

        if (duration > 300) {
          removeFile(inputPath);

          return res.status(422).json({
            ok: false,
            error: "Cette vidéo dépasse la durée maximale de 5 minutes. Choisis une vidéo plus courte."
          });
        }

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
      }
    );
  });
});


// ======================================================
// DÉTECTION DES PISTES AUDIO ET SOUS-TITRES D'UN FICHIER
// ======================================================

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
        "-v",
        "error",
        "-show_streams",
        "-of",
        "json",
        inputPath
      ],
      {
        timeout: 30000,
        maxBuffer: 10 * 1024 * 1024
      },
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
              title:
                stream.tags?.title || `Piste audio ${index + 1}`,
              codec: stream.codec_name || "inconnu",
              channels: stream.channels || null
            }));

          const subtitleTracks = streams
            .filter(stream => stream.codec_type === "subtitle")
            .map((stream, index) => ({
              index,
              language: stream.tags?.language || "und",
              title:
                stream.tags?.title || `Sous-titre ${index + 1}`,
              codec: stream.codec_name || "inconnu"
            }));

          return res.json({
            ok: true,
            audioTracks,
            subtitleTracks
          });
        } catch {
          return res.status(500).json({
            ok: false,
            error: "Erreur lors de l'analyse des pistes."
          });
        }
      }
    );
  });
});

// ======================================================
// TÉLÉCHARGER UNE PISTE AUDIO D'UN FICHIER
// ======================================================

app.post("/api/media/audio/:index/:format", (req, res) => {
  const index = Number(req.params.index);
  const format = req.params.format.toLowerCase();

  if (
    !Number.isInteger(index) ||
    index < 0 ||
    index > 30
  ) {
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

// ======================================================
// EXPORTATION DES SOUS-TITRES D'UN FICHIER
// ======================================================

app.post("/api/media/subtitles/:index/:format", (req, res) => {
  const index = Number(req.params.index);
  const format = req.params.format.toLowerCase();

  if (
    !Number.isInteger(index) ||
    index < 0 ||
    index > 30
  ) {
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
        "-c:s",
        format === "srt" ? "srt" : "webvtt",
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

// ======================================================
// GESTION DES ERREURS
// ======================================================

app.use((err, req, res, next) => {
  console.error(err.message);

  if (!res.headersSent) {
    res.status(400).json({
      ok: false,
      error: err.message || "Une erreur est survenue."
    });
  }
});

// ======================================================
// DÉMARRAGE DU SERVEUR
// ======================================================

app.listen(PORT, () => {
  console.log(`VideoSave est lancé sur le port ${PORT}`);
});
