// utils/s3Logger.js
const { s3, PutObjectCommand, ListObjectsV2Command, GetObjectCommand } = require("../config/awsConfig");
const { HeadBucketCommand } = require("@aws-sdk/client-s3");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const LOGS_DIR = path.join(__dirname, "../logs/audit");
let bucketAvailability = "unknown";

const sanitizeKeyPart = (value, fallback = "unknown") => {
  const normalized = String(value || "").trim().toLowerCase();
  if (!normalized) return fallback;
  return normalized.replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || fallback;
};

const getEnvironmentScope = () => {
  const dbHost = String(process.env.DB_HOST || "unknown-host").trim();
  const dbName = String(process.env.DB_NAME || "unknown-db").trim();
  const scopeKey = sanitizeKeyPart(dbHost);

  return {
    dbHost,
    dbName,
    scopeKey,
  };
};

async function ensureBucketAccessible(bucketName) {
  if (bucketAvailability === "available") return true;
  if (bucketAvailability === "unavailable") return false;

  try {
    await s3.send(new HeadBucketCommand({ Bucket: bucketName }));
    bucketAvailability = "available";
    return true;
  } catch (error) {
    bucketAvailability = "unavailable";
    console.warn(
      `[S3Logger] S3 audit bucket ${bucketName} is unavailable (${error.name || "UnknownError"}). Falling back to local logging.`
    );
    return false;
  }
}

const streamToString = (stream) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    stream.on("data", (chunk) => chunks.push(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });

async function uploadAuditLog(logObject, attendanceFile = null) {
  const bucketName = process.env.AWS_LOGS_S3_BUCKET || "matrixtrack-audit-logs";
  const dateStr = logObject.timestamp.slice(0, 10);
  const envScope = getEnvironmentScope();
  const folder = attendanceFile?.folder || dateStr;
  const filename = attendanceFile?.filename || `${new Date(logObject.timestamp).getTime()}-${logObject.actor?.user_id || "guest"}.json`;
  const s3Key = `audit-logs/${envScope.scopeKey}/${folder}/${filename}`;
  const logPayload = {
    ...logObject,
    environment: {
      db_host: envScope.dbHost,
      db_name: envScope.dbName,
      scope_key: envScope.scopeKey,
    },
  };
  const logString = JSON.stringify(logPayload, null, 2);

  if (process.env.AWS_ACCESS_KEY && process.env.AWS_SECRET_ACCESS_KEY) {
    try {
      const bucketReady = await ensureBucketAccessible(bucketName);
      if (bucketReady) {
        await s3.send(new PutObjectCommand({
          Bucket: bucketName,
          Key: s3Key,
          Body: logString,
          ContentType: "application/json"
        }));
        // Attendance file names hold employee names, so they stay out of the server log.
        if (!attendanceFile) console.log(`[S3Logger] Uploaded audit log to S3: ${s3Key}`);
        return;
      }
    } catch (s3Error) {
      console.error(`[S3Logger] S3 upload failed (falling back to local file):`, s3Error.message);
    }
  } else {
    console.warn(`[S3Logger] AWS credentials not fully set up. Falling back to local logging.`);
  }

  try {
    const dailyDir = path.join(LOGS_DIR, envScope.scopeKey, folder);
    if (!fs.existsSync(dailyDir)) {
      fs.mkdirSync(dailyDir, { recursive: true });
    }
    const localFilePath = path.join(dailyDir, filename);
    fs.writeFileSync(localFilePath, logString, "utf8");
    if (!attendanceFile) console.log(`[S3Logger] Wrote audit log to local file: ${localFilePath}`);
  } catch (localError) {
    console.error(`[S3Logger] Local logging fallback failed:`, localError.message);
  }
}

async function fetchAuditLogsForDate(dateString) {
  const bucketName = process.env.AWS_LOGS_S3_BUCKET || "matrixtrack-audit-logs";
  const envScope = getEnvironmentScope();
  const prefix = `audit-logs/${envScope.scopeKey}/${dateString}/`;
  const parsedLogs = [];

  if (process.env.AWS_ACCESS_KEY && process.env.AWS_SECRET_ACCESS_KEY) {
    try {
      const bucketReady = await ensureBucketAccessible(bucketName);
      if (!bucketReady) {
        return parsedLogs;
      }

      const listData = await s3.send(new ListObjectsV2Command({
        Bucket: bucketName,
        Prefix: prefix
      }));

      const contents = listData.Contents || [];
      if (contents.length > 0) {
        const fetchPromises = contents.map(async (obj) => {
          try {
            const data = await s3.send(new GetObjectCommand({
              Bucket: bucketName,
              Key: obj.Key
            }));
            const jsonString = await streamToString(data.Body);
            const parsed = JSON.parse(jsonString);
            const parsedScope = parsed?.environment?.scope_key;
            if (parsedScope && parsedScope !== envScope.scopeKey) {
              return null;
            }
            return parsed;
          } catch (fetchError) {
            console.error(`[S3Logger] Failed to fetch log object ${obj.Key}:`, fetchError.message);
            return null;
          }
        });

        const results = await Promise.all(fetchPromises);
        results.forEach((log) => {
          if (log) parsedLogs.push(log);
        });

        return parsedLogs.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
      }
    } catch (s3Error) {
      console.error(`[S3Logger] S3 log fetch failed:`, s3Error.message);
    }
  }

  try {
    const dailyDir = path.join(LOGS_DIR, envScope.scopeKey, dateString);
    if (fs.existsSync(dailyDir)) {
      const files = fs.readdirSync(dailyDir);
      for (const file of files) {
        if (!file.endsWith(".json")) continue;
        const content = fs.readFileSync(path.join(dailyDir, file), "utf8");
        try {
          const parsed = JSON.parse(content);
          const parsedScope = parsed?.environment?.scope_key;
          if (!parsedScope || parsedScope === envScope.scopeKey) {
            parsedLogs.push(parsed);
          }
        } catch (e) {
        }
      }
      return parsedLogs.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
    }
  } catch (localError) {
    console.error(`[S3Logger] Local log fetch failed:`, localError.message);
  }

  return [];
}

// Attendance has its own folder: fetchAuditLogsForDate reads at most 1,000 files a
// day, so thousands of punches in that folder would hide admin activity.
// File name: <time>_<site id>_<code and name>_<random>.json, so a day can be
// filtered by site and searched by name without downloading every file.
const searchable = (value) => String(value || "").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "");

async function uploadAttendanceLog(logObject) {
  const { site_id: siteId, emp_code: empCode, name } = logObject.attendance;
  const time = new Date(logObject.timestamp);
  const day = time.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  await uploadAuditLog(logObject, {
    folder: `attendance/${day}`,
    filename: `${time.getTime()}_${siteId || 0}_${searchable(`${empCode || ""} ${name || ""}`).slice(0, 60)}_${crypto.randomBytes(4).toString("hex")}.json`,
  });
}

async function fetchAttendanceLogs(date, { search = "", siteIds = null, limit = 200 } = {}) {
  const Bucket = process.env.AWS_LOGS_S3_BUCKET || "matrixtrack-audit-logs";
  const folder = `${getEnvironmentScope().scopeKey}/attendance/${date}`;
  const localDir = path.join(LOGS_DIR, folder);
  const inS3 = process.env.AWS_ACCESS_KEY && process.env.AWS_SECRET_ACCESS_KEY && (await ensureBucketAccessible(Bucket));
  const files = [];
  if (inS3) {
    const Prefix = `audit-logs/${folder}/`;
    let ContinuationToken;
    do {
      const page = await s3.send(new ListObjectsV2Command({ Bucket, Prefix, ContinuationToken }));
      (page.Contents || []).forEach(({ Key }) => files.push(Key.slice(Prefix.length)));
      ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (ContinuationToken);
  } else if (fs.existsSync(localDir)) {
    files.push(...fs.readdirSync(localDir));
  }

  const term = searchable(search);
  const matches = files.filter((file) => {
    const [, site, person] = file.split("_");
    return (!siteIds || siteIds.includes(Number(site))) && (!search.trim() || (term && person?.includes(term)));
  }).sort().reverse();
  const data = await Promise.all(matches.slice(0, limit).map(async (file) => {
    try {
      return JSON.parse(inS3
        ? await streamToString((await s3.send(new GetObjectCommand({ Bucket, Key: `audit-logs/${folder}/${file}` }))).Body)
        : fs.readFileSync(path.join(localDir, file), "utf8"));
    } catch (error) {
      console.error("[S3Logger] Failed to read an attendance log:", error.message);
      return null;
    }
  }));
  return { data: data.filter(Boolean), has_more: matches.length > limit };
}

module.exports = {
  fetchAttendanceLogs,
  fetchAuditLogsForDate,
  getEnvironmentScope,
  uploadAttendanceLog,
  uploadAuditLog,
};
