require("dotenv").config();
require('./utils/selfAttendanceNaming').loadLegacyEnvironment();
const http = require("http");
const express = require("express");
const cors = require("cors");
const cookieParser = require("cookie-parser");
const path = require("path");
const cron = require('./utils/startupCron').createStartupCron(require('node-cron'));
const { runAutoPunchOut } = require("./utils/autoPunchOutScheduler");
const { runMigrations } = require("./db/migrations");
const pool = require("./config/db");
const fs = require("fs");
const { spawn } = require("child_process");
const socketUtil = require("./utils/socket");


process.on("unhandledRejection", (reason) => {
  console.error("UNHANDLED REJECTION:", reason);
});

process.on("uncaughtException", (error) => {
  console.error("UNCAUGHT EXCEPTION:", error);
});

// const DEFAULT_TEST_NUMBERS = ["918827232995", "919131042937", "918982622996", "919111899909"];
const NEW_REPORT_WEEKLY_RECIPIENTS = ["918827232995"];
const CRON_RUNS_TABLE = "whatsapp_cron_runs";

const todayKey = () =>
  new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

const ensureCronRunsTable = async () => {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ${CRON_RUNS_TABLE} (
      job_name TEXT NOT NULL,
      run_key TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (job_name, run_key)
    )
  `);
};

const markCronRunStarted = async (client, jobName, runKey) => {
  const { rowCount } = await client.query(
    `
      INSERT INTO ${CRON_RUNS_TABLE} (job_name, run_key)
      VALUES ($1, $2)
      ON CONFLICT (job_name, run_key) DO NOTHING
    `,
    [jobName, runKey]
  );

  return rowCount === 1;
};


// Import Routes
const authRoutes = require("./routes/authRoutes");
const allRoutes = require("./routes/index");
const appRoutes = require("./routes/appRoutes/index");
const selfAttendanceRoutes = require("./routes/appRoutes/newAttendaceRoutes");
const supervisorAadharRoutes = require("./routes/supervisorAadharRoutes");
const supervisorPhotoRoutes = require("./routes/supervisorPhotoRoutes");
const otpRoutes = require("./routes/otpRoutes");
const compression = require("compression");

const app = express();

// Middleware
app.use(compression());
app.use((req, res, next) => {
  console.log(`[HTTP] ${req.method} ${require('./utils/safeRequestUrl')(req.url)}`);
  next();
});
// PROD SAFETY: 2 MB JSON limit. 8 MB was too large — allowed clients to bypass
// multer's file-size cap by encoding images as base64 in JSON body.
app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: true, limit: "2mb" }));
app.use(require('./middleware/selfAttendanceCompatibility'));
const defaultOrigins = [
  "http://localhost:3000",
  "http://localhost:3002",
  "http://localhost:5001",
  "http://localhost:3001",
  "http://192.168.29.213:3000",
  "http://192.168.29.213:61960",
  "http://matrixtrack.duckdns.org:5000",
  "https://matrixtrack.duckdns.org:5000",
  "http://matrixtrack.duckdns.org",
  "https://matrixtrack.duckdns.org",
  "https://d30v7d7vnspm71.cloudfront.net",
  "http://attendease-frontend.s3-website.ap-south-1.amazonaws.com",
  "http://matrixtrackfrontend.s3-website.ap-south-1.amazonaws.com",
  "https://c68e-2405-201-300b-8910-9562-50d3-77c0-e73d.ngrok-free.app",
  "http://192.168.29.88:8081",
  "http://192.168.29.88:19000",
  "http://10.205.83.56:8081",
  "http://10.205.83.56:8082",
  "http://10.205.83.56:19000",
  "https://portal.matrixtrack.in",
  "https://api.matrixtrack.in",
];

const parseOrigins = (value) =>
  value?.split(",").map((o) => o.trim()).filter(Boolean);

const envOrigins = parseOrigins(process.env.FRONTEND_ORIGINS) || [];
const allowedOrigins = [...new Set([...defaultOrigins, ...envOrigins])];

const isPrimaryCronInstance =
  !process.env.NODE_APP_INSTANCE || process.env.NODE_APP_INSTANCE === "0";

if (isPrimaryCronInstance) {
  cron.schedule('* * * * *', async () => {
    try { await require('./utils/selfAttendanceLeaveSchema').ensureSelfAttendanceLeaveSchema(); }
    catch (error) { console.error('[LeaveExpiry Cron]', error.message); }
  }, { timezone: 'Asia/Kolkata' });
}

// Nightly auto-heal for face embeddings (defaults ON; set AUTO_HEAL_CRON_ENABLED=false to disable)
const AUTO_HEAL_CRON_ENABLED = process.env.AUTO_HEAL_CRON_ENABLED !== "false";
if (AUTO_HEAL_CRON_ENABLED && isPrimaryCronInstance) {
  cron.schedule(
    "10 3 * * *", // 03:10 IST daily
    () => {
      console.log("[AutoHealCron] Spawning face healing process...");
      const scriptPath = path.join(__dirname, "auto_heal_faces.js");
      const child = spawn(process.execPath, [scriptPath], {
        stdio: "inherit",
        env: process.env,
      });
      child.on("exit", (code) => {
        console.log(`[AutoHealCron] auto_heal_faces.js exited with code ${code}`);
      });
    },
    { timezone: "Asia/Kolkata" }
  );
}

app.use(
  cors({
    origin: (origin, callback) => {
      console.log("Incoming Origin:", origin);

      if (!origin || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }

      console.log("Blocked Origin:", origin);
      callback(new Error("Not allowed by CORS"));
    },
    credentials: true,
  })
);

app.use(cookieParser());
app.use("/uploads", express.static(path.join(__dirname, "uploads")));

// =======================
// 🔔 REPORT / WHATSAPP CRON
// ⏰ 9:30 AM IST
// =======================

// ========= WHATSAPP WEEKLY DEDUP =========
const LAST_RUN_FILE_WEEKLY = path.join(__dirname, "whatsapp_report_weekly_last_run.txt");
const hasSentTodayWeekly = (key) => {
  try {
    const stored = fs.readFileSync(LAST_RUN_FILE_WEEKLY, "utf8").trim();
    return stored === key;
  } catch (err) {
    return false;
  }
};
const markSentTodayWeekly = (key) => {
  try {
    fs.writeFileSync(LAST_RUN_FILE_WEEKLY, key, "utf8");
  } catch (err) {
    console.error("Unable to record Weekly WhatsApp send date:", err.message);
  }
};

const { sendWeeklyWhatsAppReport } = require("./utils/msg91WhatsAppWeekly");
// const { sendSupervisorDailyReport } = require("./utils/msg91SupervisorDailyReport");
const { sendDailyWhatsAppReportFinal } = require("./utils/msg91MatrixtrackDailyReport");

const { isReportEnabled } = require("./utils/whatsappSettings");

const LAST_RUN_FILE_DAILY_FINAL = path.join(__dirname, "whatsapp_report_daily_final_last_run.txt");
const hasSentTodayDailyFinal = (key) => {
  try {
    const stored = fs.readFileSync(LAST_RUN_FILE_DAILY_FINAL, "utf8").trim();
    return stored === key;
  } catch (err) {
    return false;
  }
};
const markSentTodayDailyFinal = (key) => {
  try {
    fs.writeFileSync(LAST_RUN_FILE_DAILY_FINAL, key, "utf8");
  } catch (err) {
    console.error("Unable to record Daily Final WhatsApp send date:", err.message);
  }
};

const WHATSAPP_CRON_ENABLED = process.env.WHATSAPP_CRON_ENABLED === "true";
const { runScheduledWhatsAppReports } = require('./utils/whatsappCronScheduler');
if (WHATSAPP_CRON_ENABLED && isPrimaryCronInstance) {
  // Flexible DB-driven scheduler — reads send_time + days_of_week per report every minute
  cron.schedule('* * * * *', async () => {
    try { await runScheduledWhatsAppReports(); }
    catch (err) { console.error('[WhatsApp Sched Cron]', err.message); }
  }, { timezone: 'Asia/Kolkata' });
  console.log('[WhatsApp Sched Cron] Registered — polling every minute for DB-configured schedules.');
  cron.schedule(
    "30 09 * * *",
    async () => {
      console.log('[WhatsApp Daily Final Cron] Daily final attendance report triggered');
      if (!(await isReportEnabled("daily-final-report"))) {
        console.log('[WhatsApp Daily Final Cron] Report is PAUSED/DISABLED in settings; skipping dispatch.');
        return;
      }

      const client = await pool.connect();
      let lockAcquired = false;
      const FINAL_DAILY_LOCK_ID = 812350; // Unique ID
      try {
        const { rows } = await client.query("SELECT pg_try_advisory_lock($1) AS locked", [FINAL_DAILY_LOCK_ID]);
        lockAcquired = Boolean(rows[0]?.locked);

        if (!lockAcquired) {
          console.log("[WhatsApp Daily Final Cron] Another instance is handling send; skipping.");
          return;
        }

        const runKey = todayKey();
        const runClaimed = await markCronRunStarted(client, "daily_final_report", runKey);
        if (!runClaimed) {
          console.log("[WhatsApp Daily Final Cron] Already claimed today, skipping.");
          return;
        }

        const recipients = ["918827232995", "919131042937", "918982622996", "919111899909", "919229499999", "918349733213"];

        for (const mobile of recipients) {
          try {
            const result = await sendDailyWhatsAppReportFinal({
              phoneNumber: mobile,
              useDispatchGuard: true,
            });
            if (result.skipped) {
              console.log('[WhatsApp Daily Final Cron] Duplicate suppressed for:', mobile, result.reportData.date);
            } else {
              console.log('[WhatsApp Daily Final Cron] Sent to:', mobile, result.reportData.date);
            }
          } catch (error) {
            console.error('[WhatsApp Daily Final Cron] Failed for:', mobile, error.message);
          }
        }

        markSentTodayDailyFinal(runKey);

        await client.query("SELECT pg_advisory_unlock($1)", [FINAL_DAILY_LOCK_ID]);
        lockAcquired = false;
      } catch (err) {
        console.error('[WhatsApp Daily Final Cron] Cron error:', err.message);
      } finally {
        if (lockAcquired) {
          try {
            await client.query("SELECT pg_advisory_unlock($1)", [FINAL_DAILY_LOCK_ID]);
          } catch (unlockErr) {
            console.error('[WhatsApp Daily Final Cron] Unlock error:', unlockErr.message);
          }
        }
        client.release();
      }
    },
    {
      timezone: "Asia/Kolkata",
    }
  );

  // City bulletin scheduling is owned by whatsappCronScheduler and DB settings.

  // Weekly Performance Report Cron (Every Monday at 10:00 AM IST)
  cron.schedule(
    "00 10 * * 1",
    async () => {
      console.log('[WhatsApp Weekly Cron] Weekly performance report triggered');
      const client = await pool.connect();
      let lockAcquired = false;
      const WEEKLY_LOCK_ID = 812348; // Unique ID for this report
      try {
        const { rows } = await client.query(
          "SELECT pg_try_advisory_lock($1) AS locked", [WEEKLY_LOCK_ID]
        );
        lockAcquired = Boolean(rows[0]?.locked);
        if (!lockAcquired) {
          console.log("[WhatsApp Weekly Cron] Another instance is handling send; skipping.");
          return;
        }

        const runKey = todayKey();
        if (hasSentTodayWeekly(runKey)) {
          console.log("[WhatsApp Weekly Cron] Already sent today; skipping.");
          return;
        }

        // Recipients are defined at the top of app.js as NEW_REPORT_WEEKLY_RECIPIENTS
        for (const mobile of NEW_REPORT_WEEKLY_RECIPIENTS) {
          try {
            const { reportData } = await sendWeeklyWhatsAppReport({
              phoneNumber: mobile,
            });
            console.log('[WhatsApp Weekly Cron] Sent to:', mobile, reportData.period);
          } catch (error) {
            console.error('[WhatsApp Weekly Cron] Failed for:', mobile, error.message);
          }
        }

        markSentTodayWeekly(runKey);

        await client.query("SELECT pg_advisory_unlock($1)", [WEEKLY_LOCK_ID]);
        lockAcquired = false;
      } catch (err) {
        console.error('[WhatsApp Weekly Cron] Cron error:', err.message);
      } finally {
        if (lockAcquired) {
          try {
            await client.query("SELECT pg_advisory_unlock($1)", [WEEKLY_LOCK_ID]);
          } catch (unlockErr) {
            console.error('[WhatsApp Weekly Cron] Unlock error:', unlockErr.message);
          }
        }
        client.release();
      }
    },
    {
      timezone: "Asia/Kolkata",
    }
  );

  // =============================================
  // Supervisor Daily Report Cron (8:00 PM IST)
  // ISOLATED: own lock ID (812347), own tracking file
  // Recipients: defined inside msg91SupervisorDailyReport.js
  // =============================================
  /*
  const LAST_RUN_FILE_SUP = path.join(__dirname, "whatsapp_report_supervisor_last_run.txt");
  const hasSentTodaySup = (key) => {
    try {
      const stored = fs.readFileSync(LAST_RUN_FILE_SUP, "utf8").trim();
      return stored === key;
    } catch (_) { return false; }
  };
  const markSentTodaySup = (key) => {
    try { fs.writeFileSync(LAST_RUN_FILE_SUP, key, "utf8"); }
    catch (err) { console.error("[SupervisorCron] Unable to record run date:", err.message); }
  };

  cron.schedule(
    "00 20 * * *",          // 8:00 PM IST daily
    async () => {
      console.log("[SupervisorCron] Supervisor daily report triggered.");
      const client = await pool.connect();
      let lockAcquired = false;
      const SUP_LOCK_ID = 812347;   // unique — never reuse this number
      try {
        const { rows } = await client.query(
          "SELECT pg_try_advisory_lock($1) AS locked", [SUP_LOCK_ID]
        );
        lockAcquired = Boolean(rows[0]?.locked);
        if (!lockAcquired) {
          console.log("[SupervisorCron] Another instance running; skipping.");
          return;
        }

        const runKey = todayKey();
        if (hasSentTodaySup(runKey)) {
          console.log("[SupervisorCron] Already sent today; skipping.");
          return;
        }

        const result = await sendSupervisorDailyReport();
        markSentTodaySup(runKey);
        console.log(`[SupervisorCron] Done. Processed ${result.count} supervisors for ${result.isoDate}.`);

        await client.query("SELECT pg_advisory_unlock($1)", [SUP_LOCK_ID]);
        lockAcquired = false;
      } catch (err) {
        console.error("[SupervisorCron] Error:", err.message);
      } finally {
        if (lockAcquired) {
          await client.query("SELECT pg_advisory_unlock($1)", [SUP_LOCK_ID]);
        }
        client.release();
      }
    },
    { timezone: "Asia/Kolkata" }
  );
  */

} else {
  console.log(
    `[WhatsApp Cron] Skipping cron registration (WHATSAPP_CRON_ENABLED: ${process.env.WHATSAPP_CRON_ENABLED}, instance: ${process.env.NODE_APP_INSTANCE})`
  );
}

// =============================================
// ⏰ SITE ATTENDANCE REMINDER CRON
// Runs every minute for explicitly enabled Superadmin site schedules (IST).
// Persisted delivery keys prevent duplicate daily punch-in/out reminders.
// =============================================
const {
  REMINDER_CATCH_UP_MINUTES,
} = require("./utils/selfAttendancePunchInReminder");
const { run: runSiteAttendanceReminders } = require('./utils/siteAttendanceReminders');
const SELF_ATTENDANCE_REMINDER_CRON_ENABLED =
  process.env.SELF_ATTENDANCE_REMINDER_CRON_ENABLED !== "false";
const SELF_ATTENDANCE_REMINDER_CRON_VERBOSE =
  process.env.SELF_ATTENDANCE_REMINDER_CRON_VERBOSE === "true";
let selfAttendanceReminderCronRunning = false;

if (SELF_ATTENDANCE_REMINDER_CRON_ENABLED && isPrimaryCronInstance) {
  cron.schedule(
    "* * * * *",
    async () => {
      if (selfAttendanceReminderCronRunning) {
        if (SELF_ATTENDANCE_REMINDER_CRON_VERBOSE) {
          console.log("[SelfAttendanceReminderCron] Previous run still active, skipping this minute.");
        }
        return;
      }

      selfAttendanceReminderCronRunning = true;
      if (SELF_ATTENDANCE_REMINDER_CRON_VERBOSE) {
        console.log(`[SelfAttendanceReminderCron] Checking enabled site punch-in/out schedules (IST)`);
      }
      try {
        await runSiteAttendanceReminders();
      } catch (err) {
        console.error("[SelfAttendanceReminderCron] Error:", err.message);
      } finally {
        selfAttendanceReminderCronRunning = false;
      }
    },
    { timezone: "Asia/Kolkata" }
  );
  console.log(
    `[SelfAttendanceReminderCron] Registered - Superadmin site punch-in/out schedules (IST); ` +
    `${REMINDER_CATCH_UP_MINUTES}-minute restart recovery window.`
  );
} else {
  console.log(
    `[SelfAttendanceReminderCron] Disabled or non-primary instance - skipping registration (enabled: ${process.env.SELF_ATTENDANCE_REMINDER_CRON_ENABLED}, instance: ${process.env.NODE_APP_INSTANCE || "0"})`
  );
}

// =======================
// ⏰ AUTO PUNCH-OUT CRON
// Midnight: at least nine hours. Morning: all previous-date open punches.
// These are fixed policy-specific schedules; legacy HOURS/CRON_EXPR overrides
// cannot accidentally apply the morning catch-up policy at another time.
// Set AUTO_PUNCHOUT_CRON_ENABLED=false in .env to disable.
// =======================
const AUTO_PUNCHOUT_CRON_ENABLED = process.env.AUTO_PUNCHOUT_CRON_ENABLED !== "false";
let autoPunchOutRunning = false;
if (AUTO_PUNCHOUT_CRON_ENABLED && isPrimaryCronInstance) {
  for (const [expression, mode] of [['0 0 * * *', 'midnight'], ['0 7 * * *', 'previous_day']]) {
    cron.schedule(expression, async () => {
      if (autoPunchOutRunning) return;
      autoPunchOutRunning = true;
      try { await runAutoPunchOut({ mode }); }
      finally { autoPunchOutRunning = false; }
    }, { timezone: "Asia/Kolkata" });
    console.log(`[AutoPunchOut Cron] Registered: "${expression}" (${mode}, IST).`);
  }
} else {
  console.log("[AutoPunchOut Cron] Disabled or non-primary instance; skipping.");
}

// Run after the 07:00 auto-close so auto-punched records are included in the
// Project Head follow-up and the three-day employee warning.
const MISSED_PUNCHOUT_FOLLOWUP_ENABLED = process.env.MISSED_PUNCHOUT_FOLLOWUP_ENABLED !== "false";
if (MISSED_PUNCHOUT_FOLLOWUP_ENABLED && isPrimaryCronInstance) {
  const { runMissedPunchOutFollowUp } = require('./utils/missedPunchOutFollowUp');
  let missedPunchOutFollowUpRunning = false;
  cron.schedule('15 7 * * *', async () => {
    if (missedPunchOutFollowUpRunning) return;
    missedPunchOutFollowUpRunning = true;
    try { await runMissedPunchOutFollowUp(); }
    catch (error) { console.error('[MissedPunchOutFollowUp] Error:',error.message); }
    finally { missedPunchOutFollowUpRunning = false; }
  }, { timezone: 'Asia/Kolkata' });
  console.log('[MissedPunchOutFollowUp] Registered for 07:15 IST daily.');
} else {
  console.log('[MissedPunchOutFollowUp] Disabled or non-primary instance; skipping.');
}

// MatrixTrack Update: each enabled report uses its own IST schedule.
const attendanceEmailReports = require('./utils/attendanceEmailReports');
if (process.env.ATTENDANCE_EMAIL_CRON_ENABLED !== 'false' && isPrimaryCronInstance) {
  let attendanceEmailRunning = false;
  cron.schedule('* * * * *', async () => {
    if (attendanceEmailRunning) return;
    attendanceEmailRunning = true;
    try { await attendanceEmailReports.run(); }
    catch (error) { console.error('[Attendance email cron]',error.message); }
    finally { attendanceEmailRunning = false; }
  }, {timezone:'Asia/Kolkata'});
}

// General API Route
app.get("/", (req, res) => {
  res.send("Attendance System API is running...");
});

// Mount IP Blocking Middleware
const ipBlockMiddleware = require("./middleware/ipBlockMiddleware");
app.use("/api", ipBlockMiddleware);

// ── External API (API Key auth — no JWT, separate from internal routes) ────
const externalApiRoutes = require("./routes/externalApiRoutes");
app.use("/api/v1/external", externalApiRoutes);

// Mount Global Audit Logger Middleware (Asynchronous S3 logging)
const auditLoggerMiddleware = require("./middleware/auditLoggerMiddleware");
app.use("/api", require('./utils/androidAppVersion').androidAppVersionGate);
app.use("/api", require('./middleware/attendanceImageGuard'));
app.use("/api", auditLoggerMiddleware);

// Auth & Consent Routes
const consentRoutes = require("./routes/consentRoutes");
app.use("/api/consent", consentRoutes);
app.use("/api/auth", authRoutes);
app.use("/api/otp", otpRoutes);

// Other Routes
app.use("/api", allRoutes);

// App Routes
app.use("/api/app", appRoutes);
app.use("/api/app/attendance/employee", selfAttendanceRoutes);
app.use("/api/supervisor-aadhar", supervisorAadharRoutes);
app.use("/api/supervisor-photo", supervisorPhotoRoutes);

// Start Server
const PORT = process.env.PORT || 5000;
const httpServer = http.createServer(app);

// Run migrations before starting the server
runMigrations().then(() => {
  return ensureCronRunsTable();
}).then(() => {
  // Initialize socket.io on the HTTP server
  socketUtil.init(httpServer);
  httpServer.listen(PORT, "0.0.0.0", () => {
    cron.start();
    console.log(`Server running on port ${PORT}`);
  });
}).catch(err => {
  console.error("Fatal: Migrations failed on startup", err);
  process.exit(1);
});
