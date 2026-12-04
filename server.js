
import express from "express";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import dotenv from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";

dotenv.config();

const app = express();
const PORT = Number(process.env.PORT || 3000);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");

app.disable("x-powered-by");

app.use(helmet({
  crossOriginResourcePolicy: { policy: "cross-origin" }
}));

app.use(express.json({ limit: "10kb" }));

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: "draft-7",
  legacyHeaders: false
});

app.use("/api/", apiLimiter);

// Vérification du serveur
app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    service: "VideoSave",
    status: "online"
  });
});

// Analyse : en attente d'une intégration autorisée
app.get("/api/info", (_req, res) => {
  res.status(503).json({
    ok: false,
    error: "Le service d'analyse n'est pas encore configuré."
  });
});

// Téléchargement : en attente d'une intégration autorisée
app.get("/api/download", (_req, res) => {
  res.status(503).json({
    ok: false,
    error: "Le service de téléchargement autorisé n'est pas encore configuré."
  });
});

// Fichiers du site
app.use(express.static(PUBLIC_DIR));

app.get("*", (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, "index.html"));
});

// Démarrage
app.listen(PORT, "0.0.0.0", () => {
  console.log(`VideoSave démarré sur le port ${PORT}`);
});
