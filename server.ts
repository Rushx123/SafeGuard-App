import express from "express";
import { createServer as createViteServer } from "vite";
import Database from "better-sqlite3";
import path from "path";
import { Server } from "socket.io";
import { createServer } from "http";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";

const db = new Database("parental_control.db");
const JWT_SECRET = process.env.JWT_SECRET || "safeguard-secret-key-123";

// Initialize Database
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL,
    name TEXT
  );

  CREATE TABLE IF NOT EXISTS children (
    id TEXT PRIMARY KEY,
    parent_id INTEGER,
    name TEXT NOT NULL,
    age INTEGER,
    avatar TEXT,
    screen_time_limit INTEGER DEFAULT 120,
    bedtime_start TEXT DEFAULT '21:00',
    bedtime_end TEXT DEFAULT '07:00',
    status TEXT DEFAULT 'offline',
    last_lat REAL,
    last_lng REAL,
    battery_level INTEGER DEFAULT 100,
    is_charging INTEGER DEFAULT 0,
    pairing_code TEXT UNIQUE,
    is_paired INTEGER DEFAULT 0,
    FOREIGN KEY(parent_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS activity_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    child_id TEXT,
    app_name TEXT,
    duration INTEGER,
    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(child_id) REFERENCES children(id)
  );

  CREATE TABLE IF NOT EXISTS blocked_sites (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    child_id TEXT,
    url TEXT,
    FOREIGN KEY(child_id) REFERENCES children(id)
  );

  CREATE TABLE IF NOT EXISTS notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    child_id TEXT,
    app_name TEXT,
    title TEXT,
    message TEXT,
    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(child_id) REFERENCES children(id)
  );

  CREATE TABLE IF NOT EXISTS app_limits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    child_id TEXT,
    app_name TEXT,
    is_blocked INTEGER DEFAULT 0,
    time_limit_minutes INTEGER,
    FOREIGN KEY(child_id) REFERENCES children(id)
  );

  CREATE TABLE IF NOT EXISTS sos_alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    child_id TEXT,
    lat REAL,
    lng REAL,
    status TEXT DEFAULT 'active',
    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(child_id) REFERENCES children(id)
  );

  CREATE TABLE IF NOT EXISTS geofences (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    child_id TEXT,
    name TEXT,
    lat REAL,
    lng REAL,
    radius REAL,
    FOREIGN KEY(child_id) REFERENCES children(id)
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT
  );
`);

// Migration: Add parent_id if it doesn't exist (for existing databases)
try {
  db.exec("ALTER TABLE children ADD COLUMN parent_id INTEGER;");
} catch (e) {}

try {
  db.exec("ALTER TABLE children ADD COLUMN battery_level INTEGER DEFAULT 100;");
} catch (e) {}

try {
  db.exec("ALTER TABLE children ADD COLUMN is_charging INTEGER DEFAULT 0;");
} catch (e) {}

try {
  db.exec("ALTER TABLE children ADD COLUMN pairing_code TEXT UNIQUE;");
} catch (e) {}

try {
  db.exec("ALTER TABLE children ADD COLUMN is_paired INTEGER DEFAULT 0;");
} catch (e) {}


// Helper for distance calculation (Haversine formula)
function calculateDistance(lat1: number, lon1: number, lat2: number, lon2: number) {
  const R = 6371e3; // metres
  const φ1 = lat1 * Math.PI/180;
  const φ2 = lat2 * Math.PI/180;
  const Δφ = (lat2-lat1) * Math.PI/180;
  const Δλ = (lon2-lon1) * Math.PI/180;

  const a = Math.sin(Δφ/2) * Math.sin(Δφ/2) +
          Math.cos(φ1) * Math.cos(φ2) *
          Math.sin(Δλ/2) * Math.sin(Δλ/2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));

  return R * c; // in metres
}

async function startServer() {
  const app = express();
  const httpServer = createServer(app);
  const io = new Server(httpServer);
  const PORT = 3000;

  app.use(express.json());

  // Socket.io connection handling
  io.on("connection", (socket) => {
    console.log("A user connected:", socket.id);

    socket.on("join_room", (roomId) => {
      socket.join(roomId);
      console.log(`User ${socket.id} joined room ${roomId}`);
    });

    socket.on("child_location_update", (data) => {
      const { childId, lat, lng } = data;
      db.prepare("UPDATE children SET last_lat = ?, last_lng = ?, status = 'online' WHERE id = ?")
        .run(lat, lng, childId);
      
      // Check Geofences
      const fences = db.prepare("SELECT * FROM geofences WHERE child_id = ?").all(childId) as any[];
      fences.forEach(fence => {
        const distance = calculateDistance(lat, lng, fence.lat, fence.lng);
        const isInside = distance <= fence.radius;
        io.to(`parent_${childId}`).emit("geofence_status", {
          fenceName: fence.name,
          isInside,
          distance
        });
      });

      io.to(`parent_${childId}`).emit("location_update", { lat, lng });
    });

    socket.on("child_sos", (data) => {
      const { childId, lat, lng } = data;
      const result = db.prepare("INSERT INTO sos_alerts (child_id, lat, lng) VALUES (?, ?, ?)")
        .run(childId, lat, lng);
      io.to(`parent_${childId}`).emit("sos_alert", { 
        id: result.lastInsertRowid,
        childId, 
        lat, 
        lng, 
        timestamp: new Date() 
      });
    });

    socket.on("parent_lock_device", (data) => {
      const { childId, locked } = data;
      io.to(`child_${childId}`).emit("device_lock_status", { locked });
    });

    socket.on("disconnect", () => {
      console.log("User disconnected");
    });
  });

  // API Routes
  // API routes
  app.post("/api/auth/register", async (req, res) => {
    const { email, password, name } = req.body;
    try {
      const hashedPassword = await bcrypt.hash(password, 10);
      db.prepare("INSERT INTO users (email, password, name) VALUES (?, ?, ?)")
        .run(email, hashedPassword, name);
      res.status(201).json({ success: true });
    } catch (err: any) {
      if (err.message.includes("UNIQUE constraint failed")) {
        return res.status(400).json({ error: "Email already exists" });
      }
      res.status(500).json({ error: "Registration failed" });
    }
  });

  app.post("/api/auth/login", async (req, res) => {
    const { email, password } = req.body;
    const user = db.prepare("SELECT * FROM users WHERE email = ?").get(email) as any;
    
    if (!user || !(await bcrypt.compare(password, user.password))) {
      return res.status(401).json({ error: "Invalid credentials" });
    }

    const token = jwt.sign({ userId: user.id, email: user.email }, JWT_SECRET, { expiresIn: '24h' });
    res.json({ token, user: { id: user.id, email: user.email, name: user.name } });
  });

  // Middleware to verify JWT
  const authenticateToken = (req: any, res: any, next: any) => {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];

    if (!token) return res.status(401).json({ error: "Unauthorized" });

    jwt.verify(token, JWT_SECRET, (err: any, user: any) => {
      if (err) return res.status(403).json({ error: "Forbidden" });
      
      // Verify user still exists in DB (important after DB resets)
      const userExists = db.prepare("SELECT id FROM users WHERE id = ?").get(user.userId);
      if (!userExists) {
        return res.status(401).json({ error: "User session expired or invalid. Please login again." });
      }
      
      req.user = user;
      next();
    });
  };

  app.get("/api/auth/me", authenticateToken, (req: any, res) => {
    const user = db.prepare("SELECT id, email, name FROM users WHERE id = ?").get(req.user.userId) as any;
    res.json(user);
  });

  app.get("/api/settings", authenticateToken, (req: any, res) => {
    const settings = db.prepare("SELECT * FROM settings").all();
    const settingsMap = settings.reduce((acc: any, curr: any) => {
      acc[curr.key] = curr.value;
      return acc;
    }, {});
    res.json(settingsMap);
  });

  app.post("/api/settings", authenticateToken, (req: any, res) => {
    const { key, value } = req.body;
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)")
      .run(key, value);
    res.json({ success: true });
  });

  app.get("/api/children", authenticateToken, (req: any, res) => {
    const children = db.prepare("SELECT * FROM children WHERE parent_id = ?").all(req.user.userId);
    res.json(children);
  });

  app.post("/api/children", authenticateToken, (req: any, res) => {
    const { name, age, avatar } = req.body;
    const id = Math.random().toString(36).substring(2, 11);
    const pairing_code = Math.floor(100000 + Math.random() * 900000).toString(); // 6 digit code
    
    try {
      db.prepare("INSERT INTO children (id, name, age, avatar, parent_id, pairing_code) VALUES (?, ?, ?, ?, ?, ?)")
        .run(id, name, age, avatar, req.user.userId, pairing_code);
      res.status(201).json({ success: true, id, pairing_code });
    } catch (err: any) {
      console.error("Error creating child:", err);
      res.status(500).json({ error: "Failed to create child profile. Your session might be invalid, please try logging out and back in." });
    }
  });

  app.post("/api/pair", (req, res) => {
    const { pairing_code } = req.body;
    const child = db.prepare("SELECT id, name FROM children WHERE pairing_code = ? AND is_paired = 0").get(pairing_code) as any;
    
    if (!child) {
      return res.status(404).json({ error: "Invalid or already used pairing code" });
    }

    db.prepare("UPDATE children SET is_paired = 1 WHERE id = ?").run(child.id);
    res.json({ success: true, childId: child.id, name: child.name });
  });

  app.put("/api/children/:id", authenticateToken, (req: any, res) => {
    const { name, age, avatar } = req.body;
    // Verify ownership
    const child = db.prepare("SELECT id FROM children WHERE id = ? AND parent_id = ?").get(req.params.id, req.user.userId);
    if (!child) return res.status(403).json({ error: "Forbidden" });

    db.prepare("UPDATE children SET name = ?, age = ?, avatar = ? WHERE id = ?")
      .run(name, age, avatar, req.params.id);
    res.json({ success: true });
  });

  app.delete("/api/children/:id", authenticateToken, (req: any, res) => {
    // Verify ownership
    const child = db.prepare("SELECT id FROM children WHERE id = ? AND parent_id = ?").get(req.params.id, req.user.userId);
    if (!child) return res.status(403).json({ error: "Forbidden" });

    // Delete related data first
    db.prepare("DELETE FROM activity_logs WHERE child_id = ?").run(req.params.id);
    db.prepare("DELETE FROM notifications WHERE child_id = ?").run(req.params.id);
    db.prepare("DELETE FROM app_limits WHERE child_id = ?").run(req.params.id);
    db.prepare("DELETE FROM sos_alerts WHERE child_id = ?").run(req.params.id);
    db.prepare("DELETE FROM geofences WHERE child_id = ?").run(req.params.id);
    db.prepare("DELETE FROM children WHERE id = ?").run(req.params.id);
    res.json({ success: true });
  });

  app.post("/api/children/:id/status", (req, res) => {
    const { lat, lng, battery_level, is_charging } = req.body;
    const child_id = req.params.id;
    
    db.prepare("UPDATE children SET last_lat = ?, last_lng = ?, battery_level = ?, is_charging = ? WHERE id = ?")
      .run(lat, lng, battery_level, is_charging, child_id);
    
    io.to(`parent_${child_id}`).emit("status_update", { 
      child_id, 
      lat, 
      lng, 
      battery_level, 
      is_charging,
      status: 'online' 
    });
    
    res.json({ success: true });
  });

  app.get("/api/children/:id/sos", authenticateToken, (req: any, res) => {
    // Verify ownership
    const child = db.prepare("SELECT id FROM children WHERE id = ? AND parent_id = ?").get(req.params.id, req.user.userId);
    if (!child) return res.status(403).json({ error: "Forbidden" });

    const alerts = db.prepare("SELECT * FROM sos_alerts WHERE child_id = ? AND status = 'active'").all(req.params.id);
    res.json(alerts);
  });

  app.post("/api/children/:id/sos/resolve", authenticateToken, (req: any, res) => {
    // Verify ownership
    const child = db.prepare("SELECT id FROM children WHERE id = ? AND parent_id = ?").get(req.params.id, req.user.userId);
    if (!child) return res.status(403).json({ error: "Forbidden" });

    db.prepare("UPDATE sos_alerts SET status = 'resolved' WHERE child_id = ?").run(req.params.id);
    res.json({ success: true });
  });

  app.get("/api/children/:id/sites", authenticateToken, (req: any, res) => {
    // Verify ownership
    const child = db.prepare("SELECT id FROM children WHERE id = ? AND parent_id = ?").get(req.params.id, req.user.userId);
    if (!child) return res.status(403).json({ error: "Forbidden" });

    const sites = db.prepare("SELECT * FROM blocked_sites WHERE child_id = ?").all(req.params.id);
    res.json(sites);
  });

  app.post("/api/children/:id/sites", authenticateToken, (req: any, res) => {
    const { url } = req.body;
    // Verify ownership
    const child = db.prepare("SELECT id FROM children WHERE id = ? AND parent_id = ?").get(req.params.id, req.user.userId);
    if (!child) return res.status(403).json({ error: "Forbidden" });

    db.prepare("INSERT INTO blocked_sites (child_id, url) VALUES (?, ?)")
      .run(req.params.id, url);
    
    io.to(`child_${req.params.id}`).emit("web_filter_update");
    
    res.status(201).json({ success: true });
  });

  app.delete("/api/children/:id/sites/:siteId", authenticateToken, (req: any, res) => {
    // Verify ownership
    const child = db.prepare("SELECT id FROM children WHERE id = ? AND parent_id = ?").get(req.params.id, req.user.userId);
    if (!child) return res.status(403).json({ error: "Forbidden" });

    db.prepare("DELETE FROM blocked_sites WHERE id = ? AND child_id = ?")
      .run(req.params.siteId, req.params.id);
    
    io.to(`child_${req.params.id}`).emit("web_filter_update");
    
    res.json({ success: true });
  });

  app.get("/api/children/:id/geofences", authenticateToken, (req: any, res) => {
    // Verify ownership
    const child = db.prepare("SELECT id FROM children WHERE id = ? AND parent_id = ?").get(req.params.id, req.user.userId);
    if (!child) return res.status(403).json({ error: "Forbidden" });

    const fences = db.prepare("SELECT * FROM geofences WHERE child_id = ?").all(req.params.id);
    res.json(fences);
  });

  app.post("/api/children/:id/geofences", authenticateToken, (req: any, res) => {
    const { name, lat, lng, radius } = req.body;
    // Verify ownership
    const child = db.prepare("SELECT id FROM children WHERE id = ? AND parent_id = ?").get(req.params.id, req.user.userId);
    if (!child) return res.status(403).json({ error: "Forbidden" });

    db.prepare("INSERT INTO geofences (child_id, name, lat, lng, radius) VALUES (?, ?, ?, ?, ?)")
      .run(req.params.id, name, lat, lng, radius);
    res.status(201).json({ success: true });
  });

  app.delete("/api/children/:id/geofences/:fenceId", authenticateToken, (req: any, res) => {
    // Verify ownership
    const child = db.prepare("SELECT id FROM children WHERE id = ? AND parent_id = ?").get(req.params.id, req.user.userId);
    if (!child) return res.status(403).json({ error: "Forbidden" });

    db.prepare("DELETE FROM geofences WHERE id = ? AND child_id = ?")
      .run(req.params.fenceId, req.params.id);
    res.json({ success: true });
  });

  app.get("/api/children/:id/reports", authenticateToken, (req: any, res) => {
    // Verify ownership
    const child = db.prepare("SELECT id FROM children WHERE id = ? AND parent_id = ?").get(req.params.id, req.user.userId);
    if (!child) return res.status(403).json({ error: "Forbidden" });

    const report = db.prepare(`
      SELECT app_name, SUM(duration) as total_duration 
      FROM activity_logs 
      WHERE child_id = ? 
      GROUP BY app_name 
      ORDER BY total_duration DESC
    `).all(req.params.id);
    res.json(report);
  });

  app.get("/api/children/:id/reports/trends", authenticateToken, (req: any, res) => {
    // Verify ownership
    const child = db.prepare("SELECT id FROM children WHERE id = ? AND parent_id = ?").get(req.params.id, req.user.userId);
    if (!child) return res.status(403).json({ error: "Forbidden" });

    const period = req.query.period === 'monthly' ? 30 : 7;
    const trends = db.prepare(`
      SELECT date(timestamp) as date, SUM(duration) as total_duration
      FROM activity_logs
      WHERE child_id = ? AND timestamp >= date('now', ?)
      GROUP BY date(timestamp)
      ORDER BY date ASC
    `).all(req.params.id, `-${period} days`);
    res.json(trends);
  });

  app.get("/api/children/:id/activity", authenticateToken, (req: any, res) => {
    // Verify ownership
    const child = db.prepare("SELECT id FROM children WHERE id = ? AND parent_id = ?").get(req.params.id, req.user.userId);
    if (!child) return res.status(403).json({ error: "Forbidden" });

    const logs = db.prepare("SELECT * FROM activity_logs WHERE child_id = ? ORDER BY timestamp DESC LIMIT 50")
      .all(req.params.id);
    res.json(logs);
  });

  app.post("/api/children/:id/activity", (req, res) => {
    const { app_name, duration } = req.body;
    const child_id = req.params.id;
    
    // Insert activity log
    db.prepare("INSERT INTO activity_logs (child_id, app_name, duration) VALUES (?, ?, ?)")
      .run(child_id, app_name, duration);
    
    // Check if limit exceeded for today
    const limit = db.prepare("SELECT * FROM app_limits WHERE child_id = ? AND app_name = ?")
      .get(child_id, app_name) as any;
    
    if (limit && limit.time_limit_minutes > 0) {
      const usage = db.prepare(`
        SELECT SUM(duration) as total 
        FROM activity_logs 
        WHERE child_id = ? AND app_name = ? AND date(timestamp) = date('now')
      `).get(child_id, app_name) as any;
      
      if (usage.total >= limit.time_limit_minutes) {
        // Auto-block the app
        db.prepare("UPDATE app_limits SET is_blocked = 1 WHERE id = ?").run(limit.id);
        
        // Notify both parent and child
        io.to(`child_${child_id}`).emit("app_limit_exceeded", { app_name });
        io.to(`parent_${child_id}`).emit("app_limit_exceeded_alert", { 
          child_id, 
          app_name, 
          usage: usage.total, 
          limit: limit.time_limit_minutes 
        });
      }
    }
    
    res.status(201).json({ success: true });
  });

  app.get("/api/children/:id/notifications", authenticateToken, (req: any, res) => {
    // Verify ownership
    const child = db.prepare("SELECT id FROM children WHERE id = ? AND parent_id = ?").get(req.params.id, req.user.userId);
    if (!child) return res.status(403).json({ error: "Forbidden" });

    const notifications = db.prepare("SELECT * FROM notifications WHERE child_id = ? ORDER BY timestamp DESC LIMIT 100")
      .all(req.params.id);
    res.json(notifications);
  });

  app.post("/api/children/:id/notifications", (req, res) => {
    const { app_name, title, message } = req.body;
    const result = db.prepare("INSERT INTO notifications (child_id, app_name, title, message) VALUES (?, ?, ?, ?)")
      .run(req.params.id, app_name, title, message);
    
    // Push notification to parent in real-time
    io.to(`parent_${req.params.id}`).emit("new_notification", { 
      id: result.lastInsertRowid,
      app_name, 
      title, 
      message, 
      timestamp: new Date() 
    });
    
    res.status(201).json({ success: true });
  });

  app.get("/api/children/:id/apps", authenticateToken, (req: any, res) => {
    // Verify ownership
    const child = db.prepare("SELECT id FROM children WHERE id = ? AND parent_id = ?").get(req.params.id, req.user.userId);
    if (!child) return res.status(403).json({ error: "Forbidden" });

    const apps = db.prepare("SELECT * FROM app_limits WHERE child_id = ?").all(req.params.id);
    res.json(apps);
  });

  app.post("/api/children/:id/apps/update", authenticateToken, (req: any, res) => {
    const { app_name, is_blocked, time_limit_minutes } = req.body;
    // Verify ownership
    const child = db.prepare("SELECT id FROM children WHERE id = ? AND parent_id = ?").get(req.params.id, req.user.userId);
    if (!child) return res.status(403).json({ error: "Forbidden" });

    const existing = db.prepare("SELECT id FROM app_limits WHERE child_id = ? AND app_name = ?").get(req.params.id, app_name) as any;
    
    if (existing) {
      db.prepare("UPDATE app_limits SET is_blocked = ?, time_limit_minutes = ? WHERE id = ?")
        .run(is_blocked ? 1 : 0, time_limit_minutes || null, existing.id);
    } else {
      db.prepare("INSERT INTO app_limits (child_id, app_name, is_blocked, time_limit_minutes) VALUES (?, ?, ?, ?)")
        .run(req.params.id, app_name, is_blocked ? 1 : 0, time_limit_minutes || null);
    }
    
    // Notify child device
    io.to(`child_${req.params.id}`).emit("app_limit_update", { app_name, is_blocked, time_limit_minutes });
    
    res.json({ success: true });
  });

  app.post("/api/children/:id/settings", authenticateToken, (req: any, res) => {
    const { screen_time_limit, bedtime_start, bedtime_end } = req.body;
    // Verify ownership
    const child = db.prepare("SELECT id FROM children WHERE id = ? AND parent_id = ?").get(req.params.id, req.user.userId);
    if (!child) return res.status(403).json({ error: "Forbidden" });

    db.prepare("UPDATE children SET screen_time_limit = ?, bedtime_start = ?, bedtime_end = ? WHERE id = ?")
      .run(screen_time_limit, bedtime_start, bedtime_end, req.params.id);
    res.json({ success: true });
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(path.join(process.cwd(), "dist")));
    app.get("*", (req, res) => {
      res.sendFile(path.join(process.cwd(), "dist", "index.html"));
    });
  }

  // Bedtime Auto-lock logic (runs every minute)
  setInterval(() => {
    const now = new Date();
    const currentTime = `${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')}`;
    
    const children = db.prepare("SELECT * FROM children").all() as any[];
    children.forEach(child => {
      if (!child.bedtime_start || !child.bedtime_end) return;
      
      const isBedtime = child.bedtime_start < child.bedtime_end 
        ? (currentTime >= child.bedtime_start && currentTime < child.bedtime_end)
        : (currentTime >= child.bedtime_start || currentTime < child.bedtime_end);
        
      // If it's bedtime, send lock command.
      io.to(`child_${child.id}`).emit("device_lock_status", { 
        locked: isBedtime, 
        reason: isBedtime ? "Bedtime Schedule" : "Schedule Ended" 
      });
    });
  }, 60000);

  httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
