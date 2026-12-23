import { createHash } from "node:crypto";
import { SpoolError } from "../session/spool.ts";
import { FileStore } from "./spool.ts";

/** An absent checkpoint is distinguishable from any committed body. */
function fingerprint(body: string | undefined) {
  return body === undefined
    ? "empty"
    : createHash("sha256").update(body).digest("hex");
}

/**
 * Bind MQTT allocation history to both private inodes and the last durable replacement.
 * The lock database witnesses rollback of the JSON file. Restoring both files in place
 * still requires external fencing and a fresh epoch.
 */
export class MqttStore extends FileStore {
  static readonly #schema =
    "CREATE TABLE IF NOT EXISTS mqtt (id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT NOT NULL, current TEXT NOT NULL, candidate TEXT)";

  /** Accept either side of an interrupted rename, never an older reservation or a clone. */
  override read(): string | undefined {
    const body = super.read();
    this.locked((db, identity) => {
      db.exec(MqttStore.#schema);
      const witness = db
        .prepare("SELECT owner, current, candidate FROM mqtt WHERE id=1")
        .get();
      if (!witness) {
        if (body !== undefined) throw new SpoolError("spool-invalid");
        db.prepare("INSERT INTO mqtt VALUES(1, ?, 'empty', NULL)").run(
          identity,
        );
        db.exec("COMMIT; BEGIN EXCLUSIVE;");
      } else {
        const hash = fingerprint(body);
        if (
          witness.owner !== identity ||
          (witness.current !== hash && witness.candidate !== hash)
        )
          throw new SpoolError("spool-invalid");
      }
    });
    return body;
  }

  /** Seal the new hash before the caller can publish, keeping the prior hash only during replacement. */
  override write(body: string): void {
    const prior = fingerprint(this.read());
    const next = fingerprint(body);
    this.locked((db) => {
      db.prepare("UPDATE mqtt SET current=?, candidate=? WHERE id=1").run(
        prior,
        next,
      );
      db.exec("COMMIT; BEGIN EXCLUSIVE;");
      super.write(body);
      db.prepare("UPDATE mqtt SET current=?, candidate=NULL WHERE id=1").run(
        next,
      );
      db.exec("COMMIT; BEGIN EXCLUSIVE;");
    });
  }
}
