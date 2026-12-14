const { createRequire } = require("node:module");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const [home, backupDir] = process.argv.slice(2);
const root = home + "/runtime/node_modules";
const serverRequire = createRequire(root + "/@paperclipai/server/package.json");
const dbRequire = createRequire(root + "/@paperclipai/db/package.json");
serverRequire("dotenv").config({ path: home + "/server.env", quiet: true });
const config = JSON.parse(fs.readFileSync(home + "/data/instances/default/config.json", "utf8"));
const url = process.env.DATABASE_URL || config.database.connectionString ||
  "postgres://paperclip:paperclip@127.0.0.1:" + (config.database.embeddedPostgresPort ?? 54329) + "/paperclip";

function clientMajor(binary) {
  try {
    const version = execFileSync(binary, ["--version"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] });
    return Number(version.match(/\(PostgreSQL\) (\d+)/)?.[1]);
  } catch {
    return null;
  }
}

function nativeClient(serverMajor) {
  const privateBin = path.join(os.homedir(), ".local/share/paperclip/postgres-client", String(serverMajor), "bin");
  for (const [dump, restore] of [
    [process.env.PAPERCLIP_PG_DUMP_PATH || "pg_dump", process.env.PAPERCLIP_PSQL_PATH || "psql"],
    [path.join(privateBin, "pg_dump"), path.join(privateBin, "psql")],
  ]) {
    if (clientMajor(dump) === serverMajor && clientMajor(restore) === serverMajor) return { dump, restore };
  }
  return null;
}

function backupWithPgDump(client) {
  const stamp = new Date().toISOString().replaceAll(/[-:]/g, "").replace("T", "-").slice(0, 15);
  const backupFile = path.resolve(backupDir, `pre-deployment-${stamp}.sql.gz`);
  const temporary = backupFile + ".partial";
  const connection = new URL(url);
  const password = connection.searchParams.get("password") ?? (connection.password ? decodeURIComponent(connection.password) : undefined);
  connection.password = "";
  connection.searchParams.delete("password");
  const env = { ...process.env, PGCONNECT_TIMEOUT: process.env.PGCONNECT_TIMEOUT ?? "5" };
  if (password !== undefined) env.PGPASSWORD = password;
  fs.closeSync(fs.openSync(temporary, "wx", 0o600));
  try {
    const args = [
      `--dbname=${connection.href}`, "--no-password", "--format=plain", "--clean", "--if-exists",
      "--no-owner", "--no-privileges", "--compress=1", "--file", temporary,
    ];
    execFileSync(client.dump, args, { env, stdio: ["ignore", "ignore", "pipe"], timeout: 1000000 });
    const sizeBytes = fs.statSync(temporary).size;
    if (!sizeBytes) throw new Error("pg_dump produced an empty archive");
    fs.renameSync(temporary, backupFile);
    return { backupFile, sizeBytes, prunedCount: 0, engine: "pg_dump", restoreClient: client.restore };
  } catch {
    throw new Error("与服务器同版本的 pg_dump 备份失败");
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

(async () => {
  const sql = dbRequire("postgres")(url, { max: 1 });
  try {
    const [{ active, serverMajor }] = await sql`
      select count(*)::int as active, current_setting('server_version_num')::int / 10000 as "serverMajor"
      from heartbeat_runs where status in ('queued','running','scheduled_retry')
    `;
    if (active) {
      console.error(`等待 ${active} 个 heartbeat 运行结束后再发布。`);
      process.exitCode = 10;
      return;
    }
    if (process.argv[4] === "--check-idle") return;
    const client = nativeClient(serverMajor);
    let backup;
    if (client) {
      console.error("正在用 pg_dump 生成压缩的数据库备份。");
      backup = backupWithPgDump(client);
    } else {
      console.error(`未找到与 PostgreSQL ${serverMajor} 同版本的 pg_dump 和 psql，沿用现有备份引擎。`);
      const { runDatabaseBackup } = await import(root + "/@paperclipai/db/dist/index.js");
      backup = await runDatabaseBackup({
        connectionString: url, backupDir, filenamePrefix: "pre-deployment",
        retention: { dailyDays: 30, weeklyWeeks: 4, monthlyMonths: 1 },
      });
      backup.engine = "library";
    }
    console.log(JSON.stringify({ activeRuns: active, ...backup }));
  } finally {
    await sql.end();
  }
})().catch(error => {
  console.error(error.message === "与服务器同版本的 pg_dump 备份失败" ? error.message : "数据库预检或备份失败。");
  process.exitCode = 1;
});
