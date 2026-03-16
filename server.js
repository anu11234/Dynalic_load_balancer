// ===============================
// ULTIMATE INTELLIGENT LOAD BALANCER
// ===============================

const express = require("express");
const httpProxy = require("http-proxy");
const http = require("http");
const os = require("os");
const path = require("path");
const fs = require("fs");
const WebSocket = require("ws");
const jwt = require("jsonwebtoken");
const rateLimit = require("express-rate-limit");
const si = require("systeminformation");
const prom = require("prom-client");

const app = express();
const proxy = httpProxy.createProxyServer();
const SECRET = "super-admin-secret-2025";
let requestCount = 0;
let nextPort = 3003;
let requestLog = [];
let rrIndex = 0;

// Prometheus
const collectDefaultMetrics = prom.collectDefaultMetrics;
collectDefaultMetrics();

const requestsTotal = new prom.Counter({
  name: 'lb_requests_total',
  help: 'Total requests processed',
  labelNames: ['target', 'status']
});

const requestDuration = new prom.Histogram({
  name: 'lb_request_duration_ms',
  help: 'Request duration in ms',
  labelNames: ['target', 'status'],
  buckets: [50, 100, 200, 500, 1000, 2000]
});

const activeConnections = new prom.Gauge({
  name: 'lb_active_connections',
  help: 'Active connections per backend',
  labelNames: ['server']
});

// Config with adaptive state
let config = {
  algorithm: "least-connections",
  maxServers: 10,
  minServers: 2
};

let manualOverrideUntil = 0; // Unix timestamp (ms) until which manual override is active

// System metrics
let currentCpuLoad = '0.00';
let currentFreeMem = '0.00';
let recentRequestsPerSec = 0;
let lastRequestCount = 0;

// Backends
const servers = [
  { url: "http://localhost:3001", alive: true, connections: 0, responseTime: 0, name: "Backend-1", handledRequests: 0, weight: 1, errors: 0 },
  { url: "http://localhost:3002", alive: true, connections: 0, responseTime: 0, name: "Backend-2", handledRequests: 0, weight: 1, errors: 0 }
];

function startBackend(port, name) {
  const backend = express();
  backend.get("/", (req, res) => {
    const cpuStart = Date.now();
    let dummy = 0;
    while (Date.now() - cpuStart < 200) {
      dummy += Math.sin(dummy * 0.1);
    }

    const delay = Math.random() * 400 + 100;
    setTimeout(() => {
      res.json({ server: name, timestamp: new Date().toISOString(), simulatedDelayMs: delay });
    }, delay);
  });
  const instance = backend.listen(port, () => console.log(`✅ ${name} started on :${port}`));
  return instance;
}

servers.forEach(s => {
  s.instance = startBackend(parseInt(s.url.split(":").pop()), s.name);
});

// Middleware
app.set('trust proxy', true);
app.use(express.json());

const limiter = rateLimit({
  windowMs: 60 * 1000,
  max: 200,
  message: "Too many requests"
});
app.use(limiter);

// Auth
function auth(req, res, next) {
  const token = req.headers.authorization?.split(" ")[1];
  if (!token) return res.sendStatus(401);
  jwt.verify(token, SECRET, err => {
    if (err) return res.sendStatus(403);
    next();
  });
}

app.post("/login", (req, res) => {
  const { username, password } = req.body || {};
  if (username === "admin" && password === "admin123") {
    const token = jwt.sign({ role: "admin" }, SECRET, { expiresIn: "24h" });
    res.json({ token });
  } else {
    res.status(401).json({ error: "Invalid credentials" });
  }
});

app.get("/dashboard", (req, res) => res.sendFile(path.join(__dirname, "dashboard.html")));

// Manual override endpoint (new)
app.post("/config/override", auth, (req, res) => {
  const { algorithm } = req.body;
  const validAlgos = ["round-robin", "least-connections", "least-response-time", "weighted-least-connections", "ip-hash"];
  if (!validAlgos.includes(algorithm)) return res.status(400).json({error: "Invalid algorithm"});
  
  config.algorithm = algorithm;
  manualOverrideUntil = Date.now() + (5 * 60 * 1000); // 5 minutes
  console.log(`🔧 Manual override: ${algorithm} (auto disabled for 5 min)`);
  res.json({success: true});
});

// Weights
app.patch("/servers/weights", auth, (req, res) => {
  const weights = req.body;
  servers.forEach(s => {
    if (weights[s.name] !== undefined) s.weight = Math.max(1, parseInt(weights[s.name]));
  });
  console.log("⚖ Weights updated:", weights);
  res.json({success: true});
});

// Scaling
app.post("/scale/up", auth, (req, res) => {
  if (servers.length >= config.maxServers) return res.status(400).json({ error: "Max reached" });
  const port = nextPort++;
  const name = `Backend-${servers.length + 1}`;
  const instance = startBackend(port, name);
  servers.push({
    url: `http://localhost:${port}`,
    alive: true,
    connections: 0,
    responseTime: 0,
    name,
    instance,
    handledRequests: 0,
    weight: 1,
    errors: 0
  });
  console.log("📈 Manual UP:", name);
  res.json({ success: true });
});

app.post("/scale/down", auth, (req, res) => {
  if (servers.length <= config.minServers) return res.status(400).json({ error: "Min reached" });
  const removed = servers.pop();
  removed.instance.close(() => console.log("📉 Manual DOWN:", removed.name));
  res.json({ success: true });
});

// Prometheus
app.get("/metrics", auth, async (req, res) => {
  res.set('Content-Type', prom.register.contentType);
  res.end(await prom.register.metrics());
});

// Adaptive algorithm switching
setInterval(() => {
  if (Date.now() < manualOverrideUntil) return; // Respect manual override

  const cpu = parseFloat(currentCpuLoad);
  const rps = recentRequestsPerSec;

  let newAlgo = config.algorithm;
  if (cpu < 30 && rps < 50) {
    newAlgo = "round-robin";
  } else if (cpu < 70 && rps < 200) {
    newAlgo = "least-connections";
  } else {
    newAlgo = "least-response-time"; // Best for high load – routes to fastest
  }

  if (newAlgo !== config.algorithm) {
    config.algorithm = newAlgo;
    console.log(`🧠 Adaptive switch → ${newAlgo} (CPU: ${cpu}%, RPS: ${rps.toFixed(0)})`);
  }
}, 10000); // Every 10 seconds

// Request rate tracking
setInterval(() => {
  recentRequestsPerSec = requestCount - lastRequestCount;
  lastRequestCount = requestCount;
}, 1000);

// Load balancing
app.use((req, res, next) => {
  if (["/login", "/dashboard", "/config/override", "/servers/weights", "/scale/up", "/scale/down", "/metrics"].includes(req.path)) return next();

  requestCount++;
  const available = servers.filter(s => s.alive);
  if (available.length === 0) return res.status(503).send("No healthy backends");

  let target;

  if (config.algorithm === "ip-hash") {
    const ip = req.ip || "127.0.0.1";
    let hash = 0;
    for (let i = 0; i < ip.length; i++) hash = (hash * 31 + ip.charCodeAt(i)) >>> 0;
    target = available[hash % available.length];
  } else if (config.algorithm === "round-robin") {
    target = available[rrIndex % available.length];
    rrIndex++;
  } else if (config.algorithm === "least-response-time") {
    target = available.reduce((a, b) => (a.responseTime || 9999) < (b.responseTime || 9999) ? a : b);
  } else if (config.algorithm === "weighted-least-connections") {
    target = available.reduce((a, b) => {
      const scoreA = a.connections / (a.weight || 1);
      const scoreB = b.connections / (b.weight || 1);
      return scoreA < scoreB ? a : b;
    });
  } else {
    // least-connections + response time
    target = available.reduce((a, b) => {
      const scoreA = a.connections + (a.responseTime / 100);
      const scoreB = b.connections + (b.responseTime / 100);
      return scoreA < scoreB ? a : b;
    });
  }

  target.connections++;
  target.handledRequests++;
  activeConnections.inc({ server: target.name });

  const start = Date.now();

  requestLog.push({ time: new Date().toISOString(), target: target.name });
  if (requestLog.length > 100) requestLog.shift();

  const logLine = `${new Date().toISOString()} | ${req.ip} | ${req.method} ${req.url} | Algo: ${config.algorithm} | -> ${target.name}`;

  proxy.web(req, res, { target: target.url }, err => {
    target.connections--;
    activeConnections.dec({ server: target.name });
    target.errors++;
    requestsTotal.inc({ target: target.name, status: 'error' });
    fs.appendFile('access.log', `${logLine} | ERROR ${err?.message || 'unknown'}\n`, () => {});
    if (!res.headersSent) res.status(502).send("Backend error");
  });

  res.on("finish", () => {
    target.connections--;
    activeConnections.dec({ server: target.name });
    const rt = Date.now() - start;
    if (res.statusCode >= 500) target.errors++;
    target.responseTime = target.responseTime === 0 ? rt : (target.responseTime * 0.9 + rt * 0.1);

    requestsTotal.inc({ target: target.name, status: res.statusCode });
    requestDuration.observe({ target: target.name, status: res.statusCode }, rt);

    fs.appendFile('access.log', `${logLine} | ${res.statusCode} | ${rt}ms\n`, () => {});
  });
});

// Health checks
setInterval(() => {
  servers.forEach(s => {
    const start = Date.now();
    const req = http.get(s.url, () => {
      s.alive = true;
      const rt = Date.now() - start;
      s.responseTime = s.responseTime === 0 ? rt : (s.responseTime * 0.9 + rt * 0.1);
    });
    req.on("error", () => s.alive = false);
    req.setTimeout(2000, () => { s.alive = false; req.destroy(); });
  });
}, 3000);

// System metrics
setInterval(async () => {
  try {
    const load = await si.currentLoad();
    currentCpuLoad = load.currentLoad.toFixed(2);
    const mem = await si.mem();
    currentFreeMem = (mem.available / 1024 / 1024 / 1024).toFixed(2);
  } catch (e) {
    console.error('System info error:', e);
  }
}, 3000);

// Auto-scaling
setInterval(() => {
  const cpu = parseFloat(currentCpuLoad);
  if (cpu > 70 && servers.length < config.maxServers) {
    const port = nextPort++;
    const name = `Backend-${servers.length + 1}`;
    const instance = startBackend(port, name);
    servers.push({ url: `http://localhost:${port}`, alive: true, connections: 0, responseTime: 0, name, instance, handledRequests: 0, weight: 1, errors: 0 });
    console.log("📈 Auto-scaled UP:", name, `(CPU: ${cpu}%)`);
  }
  if (cpu < 30 && servers.length > config.minServers) {
    const removed = servers.pop();
    removed.instance.close(() => console.log("📉 Auto-scaled DOWN:", removed.name, `(CPU: ${cpu}%)`));
  }
}, 8000);

// Metrics collection
function collectMetrics() {
  return {
    requests: requestCount,
    cpu: currentCpuLoad,
    freeMemory: currentFreeMem,
    uptime: Math.floor(os.uptime()),
    servers: servers.map(s => ({ ...s, instance: undefined })),
    recentRequests: requestLog,
    config
  };
}

// Server & WS
const server = app.listen(4000, () => {
  console.log("🚀 Ultimate Intelligent Load Balancer running on http://localhost:4000");
  console.log("📊 Dashboard: http://localhost:4000/dashboard");
});

const wss = new WebSocket.Server({ server });
wss.on("connection", (ws, req) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const token = url.searchParams.get("token");
  if (!token) return ws.close(1008, "No token");
  jwt.verify(token, SECRET, err => {
    if (err) return ws.close(1008, "Invalid token");
    ws.isAuthenticated = true;
  });
});

setInterval(() => {
  const data = JSON.stringify(collectMetrics());
  wss.clients.forEach(client => {
    if (client.readyState === WebSocket.OPEN && client.isAuthenticated) {
      client.send(data);
    }
  });
}, 1000);