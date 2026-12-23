import assert from "node:assert/strict";
import { test } from "node:test";
import {
  printableLayer,
  qualifyScan,
  rejectIdentityFiles,
  validateLeakExit,
  validateScan,
} from "../../src/qualification/image/image-qualify.mjs";

import { verifyLocaleIsolation } from "../../src/qualification/image/locale-vex.mjs";

const id = `sha256:${"c".repeat(64)}`;

test("scanner accepts clean and lower-severity reports, rejects secrets, high findings and malformed output", () => {
  const report = {
    SchemaVersion: 2,
    ArtifactType: "container_image",
    Metadata: { ImageID: id },
    Results: [{ Vulnerabilities: [{ Severity: "LOW" }] }],
  };
  assert.doesNotThrow(() => validateScan(report, id));
  for (const altered of [
    { ...report, Results: [{ Vulnerabilities: [{ Severity: "HIGH" }] }] },
    { ...report, Results: [{ Secrets: [{ Severity: "LOW" }] }] },
    {},
    { ...report, Results: [null] },
    { ...report, Results: ["malformed"] },
    { ...report, Metadata: { ImageID: "wrong" } },
  ])
    assert.throws(() => validateScan(altered, id), /image-scan-/);
});

test("layer findings cannot be confused with missing or broken scanners", () => {
  assert.doesNotThrow(() => validateLeakExit(0, undefined));
  assert.throws(() => validateLeakExit(42, undefined), /image-layer-secret/);
  for (const code of [null, 1, 2])
    assert.throws(() => validateLeakExit(code, undefined), /image-tool-failed/);
  assert.throws(
    () => validateLeakExit(0, new Error("private diagnostic")),
    /image-tool-failed/,
  );
});

test("binary layer normalization preserves embedded credentials instead of triggering binary skips", () => {
  const identity = "3".repeat(15);
  const value = Buffer.concat([
    Buffer.from([0, 255]),
    Buffer.from(identity),
    Buffer.from([0]),
    Buffer.from('api_key="synthetic-key"'),
  ]);
  assert.equal(
    printableLayer(value).toString(),
    `FLEETIQ ASCII LAYER\n\n\n${identity}\napi_key="synthetic-key"`,
  );
});

/** Builds a bounded USTAR control without using the production layer reader. @param {Buffer} payload */
function layer(payload) {
  const header = Buffer.alloc(512);
  header.write("fixture");
  header.write(`${payload.length.toString(8).padStart(11, "0")}\0`, 124);
  header.fill(32, 148, 156);
  header[156] = 48;
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148);
  return Buffer.concat([
    header,
    payload,
    Buffer.alloc(((512 - (payload.length % 512)) % 512) + 1024),
  ]);
}

test("layer identity checks honor file boundaries instead of mistaking runtime constants for private input", () => {
  const identity = "3".repeat(15);
  assert.doesNotThrow(() =>
    rejectIdentityFiles(layer(Buffer.from(`binary\0${identity}\0`))),
  );
  assert.throws(
    () =>
      rejectIdentityFiles(
        layer(Buffer.from(JSON.stringify({ device: identity }))),
      ),
    /image-layer-secret/,
  );
  assert.doesNotThrow(() =>
    rejectIdentityFiles(layer(Buffer.from('{"version":"1.0.0"}'))),
  );
  const corrupted = layer(Buffer.from("safe"));
  corrupted[0] = 0;
  assert.throws(() => rejectIdentityFiles(corrupted), /image-layers-invalid/);
  assert.throws(
    () => rejectIdentityFiles(layer(Buffer.from("safe")).subarray(0, 513)),
    /image-layers-invalid/,
  );
});

test("scan diagnostics count all blockers but expose only bounded package metadata", () => {
  const high = {
    Severity: "HIGH",
    VulnerabilityID: "CVE-2026-146838",
    PkgName: "libc6",
    InstalledVersion: "2.41-12+deb13u6",
    Description: "private details",
    PkgPath: "/private/path",
  };
  const report = {
    SchemaVersion: 2,
    ArtifactType: "container_image",
    Metadata: { ImageID: id },
    Results: [
      { Vulnerabilities: [high, { Severity: "LOW" }] },
      {
        Secrets: [{ Match: "private credential" }],
        Vulnerabilities: [
          { ...high, Severity: "CRITICAL", FixedVersion: "2.42-1" },
          {
            ...high,
            PkgName: "bad\n::error::private",
            InstalledVersion: "x".repeat(256),
            VulnerabilityID: "private",
            FixedVersion: "/private/file",
          },
          ...Array(5).fill(high),
        ],
      },
    ],
  };
  assert.throws(
    () => validateScan(report, id),
    (error) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /^image-scan-secret/);
      assert.match(
        error.message,
        /Blocking vulnerabilities=8, secret findings=1/,
      );
      assert.match(
        error.message,
        /HIGH CVE-2026-146838 libc6 2\.41-12\+deb13u6 fix=unavailable/,
      );
      assert.match(
        error.message,
        /CRITICAL CVE-2026-146838 libc6 2\.41-12\+deb13u6 fix=2\.42-1/,
      );
      assert.doesNotMatch(error.message, /private|::error::|xxx|LOW/);
      assert.equal(error.message.match(/^(HIGH|CRITICAL) /gm)?.length, 5);
      return true;
    },
  );
  assert.throws(
    () => validateScan({ ...report, Metadata: { ImageID: "other" } }, id),
    /^Error: image-scan-invalid$/,
  );
  for (const finding of [null, {}, { Severity: "OTHER" }])
    assert.throws(
      () =>
        validateScan(
          { ...report, Results: [{ Vulnerabilities: [finding] }] },
          id,
        ),
      /image-scan-invalid/,
    );
});

test("only one unfixed Debian libc6 finding can use current proof for this exact image", () => {
  const pkg = "libc6@2.41-12+deb13u6";
  const PURL =
    "pkg:deb/debian/libc6@2.41-12%2Bdeb13u6?arch=amd64&distro=debian-13.8";
  const finding = {
    Severity: "HIGH",
    VulnerabilityID: "CVE-2026-146838",
    PkgName: "libc6",
    PkgID: pkg,
    InstalledVersion: "2.41-12+deb13u6",
    PkgIdentifier: { PURL },
    DataSource: { ID: "debian" },
    Status: "affected",
  };
  const result = {
    Class: "os-pkgs",
    Type: "debian",
    Packages: [
      {
        Name: "libc6",
        ID: pkg,
        Version: "2.41",
        Arch: "amd64",
        Identifier: { PURL },
      },
    ],
    Vulnerabilities: [finding],
  };
  const report = {
    SchemaVersion: 2,
    ArtifactType: "container_image",
    Metadata: { ImageID: id, OS: { Family: "debian", Name: "13.8" } },
    Results: [result],
  };
  const now = Date.parse("2026-12-24T00:00:00Z");
  let proofs = 0;
  const verify = () => {
    proofs++;
  };
  const evidence = qualifyScan(report, id, verify, now);
  assert.equal(proofs, 1);
  assert.equal(evidence?.document.statements[0]?.status, "not_affected");
  assert.throws(() => validateScan(report, id), /image-scan-vulnerability/);
  assert.throws(
    () =>
      qualifyScan(
        report,
        id,
        () => {
          throw new Error("image-vex-runtime-invalid");
        },
        now,
      ),
    /image-vex-runtime-invalid/,
  );
  for (const changed of [
    { Severity: "CRITICAL" },
    { FixedVersion: "2.42" },
    { InstalledVersion: "2.41" },
    { VulnerabilityID: "CVE-2026-1111" },
    { PkgIdentifier: {} },
    { PkgName: "other" },
    { DataSource: { ID: "other" } },
    { Status: "fixed" },
  ]) {
    assert.throws(
      () =>
        qualifyScan(
          {
            ...report,
            Results: [
              { ...result, Vulnerabilities: [{ ...finding, ...changed }] },
            ],
          },
          id,
          verify,
          now,
        ),
      /image-scan-vulnerability/,
    );
  }
  for (const altered of [
    { ...result, Packages: [] },
    { ...result, Class: "lang-pkgs" },
    { ...result, Secrets: [{}] },
    { ...result, Vulnerabilities: [finding, finding] },
    { ...result, Vulnerabilities: [finding, { Severity: "HIGH" }] },
  ])
    assert.throws(
      () => qualifyScan({ ...report, Results: [altered] }, id, verify, now),
      /image-scan-/,
    );
  assert.throws(
    () => qualifyScan(report, id, verify, Date.parse("2027-01-22T00:00:00Z")),
    /image-vex-expired/,
  );
  assert.throws(
    () => qualifyScan(report, "wrong", verify, now),
    /image-scan-invalid/,
  );
  assert.equal(
    qualifyScan({ ...report, Results: [{}] }, id, verify, now),
    undefined,
  );
  assert.equal(proofs, 1);
});

test("locale proof rejects changed layers, binaries, overrides, archives and individual locale data", () => {
  const Layers = [
    "sha256:a840dc2895e4fad2818f1924cbc18b764eedb5ef8e014ac085b9f70532578c48",
    "sha256:621c35e751a51a9a9dc3e80aa0b7fe8be2a93402ea6ccd307d30852cd7776cda",
    "sha256:b64fe4bb89ff075efc03878811052cbaf4f9dd891aed968e9ed6993fedf1f4a7",
    "sha256:b5764396d8d3f88c6c91b8e97022f147ec721afcf85710d96775922e0df881af",
    "sha256:275a30dd8ce958b21daa9ad962c6fbc09f98306ee2f486b65c9075dc257b1412",
    "sha256:4d049f83d9cf21d1f5cc0e11deaf36df02790d0e60c1a3829538fb4b61685368",
    "sha256:af5aa97ebe6ce1604747ec1e21af7136ded391bcabe4acef882e718a87c86bcc",
    "sha256:6f1cdceb6a3146f0ccb986521156bef8a422cdbb0863396f7f751f575ba308f4",
    "sha256:bd3cdfae1d3fdd83a2231d608969b38b82349777c2fff9a7c12d54f8ac5c9b38",
    "sha256:4cde6b0bb6f50a5f255eef7b2a42162c661cf776b803225dcac9a659e396bb6b",
    "sha256:ad51d0769d16ba578106a177987dfe3d2e02c1668c852b795b2f6b024068242a",
    "sha256:f0e42608573850bddc6e1dcabb8a6ea34676a336964b3dbf006a4451f448be9f",
    "sha256:0762a1f6557d1e88a761ab05aa7f65a10dc0e559913ea13befb873d907e1a396",
    "sha256:afc005091a8de57f178ebcaecac966a18146bc7ba5349c1957060a58382176a8",
  ];
  const Env = [
    "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    "SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt",
  ];
  const image = { Config: { Env }, RootFS: { Layers } };
  const listing = [
    "usr/",
    "usr/lib/",
    "usr/local/",
    "usr/local/bin/",
    "usr/lib/x86_64-linux-gnu/",
    "usr/local/bin/node",
    "usr/lib/x86_64-linux-gnu/libc.so.6",
    "usr/lib/x86_64-linux-gnu/gconv/CP1255.so",
  ].join("\n");

  /** @param {string} path Pinned bytes from the reviewed image. */
  const digest = (path) =>
    path === "usr/local/bin/node"
      ? "41a74efb34cbde5c7632cdac0cf8bd1a14d0b8d73dc1e82755014d9a9ce70f5c"
      : "c66a84daaeb6dc9e981282f22685037ba36914860f749c45dff6ab4273f4ffde";
  verifyLocaleIsolation(image, listing, digest);
  for (const extra of [
    "usr/lib/locale",
    "usr/lib/locale/locale-archive",
    "custom/yi_US/LC_CTYPE",
    "app/native.node",
    "etc/ld.so.preload",
    "../other",
  ])
    assert.throws(
      () => verifyLocaleIsolation(image, `${listing}\n${extra}`, digest),
      /image-vex-runtime-invalid/,
    );
  for (const changed of [
    { ...image, RootFS: { Layers: Layers.slice(1) } },
    { ...image, Config: { Env: [...Env, "LOCPATH=/tmp"] } },
    { ...image, Config: { Env, Volumes: {} } },
    { ...image, Config: { Env, Cmd: ["--require"] } },
  ])
    assert.throws(
      () => verifyLocaleIsolation(changed, listing, digest),
      /image-vex-runtime-invalid/,
    );
  for (const file of [
    "usr/local/bin/node",
    "usr/lib/x86_64-linux-gnu/libc.so.6",
  ])
    assert.throws(
      () =>
        verifyLocaleIsolation(image, listing, (path) =>
          path === file ? "changed" : digest(path),
        ),
      /image-vex-runtime-invalid/,
    );
});
