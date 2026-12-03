import { DatabaseSync, backup } from "node:sqlite";
import { chmod, link, mkdir, mkdtemp, rm, rmdir } from "node:fs/promises";
import path from "node:path";

const requestedDestination = process.argv[2];
if (!requestedDestination) throw new Error("用法：npm run backup:card-sync -- <备份文件>");
const source = path.resolve(process.env.MIANSHI_CARD_SYNC_DB ?? "data/card-sync.db");
const destination = path.resolve(requestedDestination);
if (source === destination) throw new Error("请选择一个新的备份文件");

await mkdir(path.dirname(destination), { recursive: true });
const dir = await mkdtemp(path.join(path.dirname(destination), ".card-sync-backup-"));
const snapshot = path.join(dir, "snapshot.db");
try {
  const db = new DatabaseSync(source, { readOnly: true });
  try {
    await backup(db, snapshot);
  } finally {
    db.close();
  }
  await chmod(snapshot, 0o600);
  await link(snapshot, destination);
  console.log("[card-sync] 备份已保存到 " + destination);
} finally {
  await rm(snapshot, { force: true });
  await rmdir(dir);
}
