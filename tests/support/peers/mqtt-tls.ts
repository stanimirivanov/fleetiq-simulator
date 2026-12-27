import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function credentials(clientName: string) {
  const cwd = mkdtempSync(join(tmpdir(), "mqtt-peer-"));
  const issue = (name: string) => {
    execFileSync(
      "openssl",
      [
        "req",
        "-new",
        "-nodes",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-days",
        "1",
        "-subj",
        `/CN=${name}`,
        "-addext",
        `subjectAltName=DNS:${name}`,
        "-keyout",
        "key",
        "-out",
        "cert",
      ],
      { cwd, stdio: "ignore", timeout: 5000 },
    );
    return {
      key: readFileSync(join(cwd, "key"), "utf8"),
      cert: readFileSync(join(cwd, "cert"), "utf8"),
    };
  };
  try {
    return { server: issue("localhost"), client: issue(clientName) };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
