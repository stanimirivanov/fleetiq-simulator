import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

const advisory = "CVE-2026-146838";
const version = "2.41-12+deb13u6";
const purl =
  "pkg:deb/debian/libc6@2.41-12%2Bdeb13u6?arch=amd64&distro=debian-13.8";
const reviewed = "2026-12-23T00:00:00Z";
const expires = "2027-01-22T00:00:00Z";

/** @typedef {{Severity:string,VulnerabilityID:string,PkgName:string,PkgID:string,InstalledVersion:string,PkgIdentifier?:{PURL:string},DataSource?:{ID:string},Status:string,FixedVersion?:unknown}} Advisory */
/** @typedef {{Name:string,ID:string,Version:string,Arch:string,Identifier?:{PURL:string}}} Package */
/** @typedef {{Class:string,Type:string,Packages?:Package[],Vulnerabilities?:Advisory[]}} Result */

/**
 * Match the advisory to the independently inventoried Debian package.
 * Return a copy for a second full policy check, leaving raw evidence intact.
 * @param {unknown} report Already validated by the strict scan gate.
 */
export function withoutReviewedFinding(report) {
  const scan =
    /** @type {{Metadata:{OS?:{Family:string,Name:string}},Results:Result[]}} */ (
      report
    );
  const os = scan.Metadata.OS;
  const systems = scan.Results.filter((r) => r.Class === "os-pkgs");
  const system = systems[0];
  if (
    os?.Family !== "debian" ||
    os.Name !== "13.8" ||
    systems.length !== 1 ||
    system?.Type !== "debian" ||
    !Array.isArray(system.Packages)
  )
    return;
  const packages = system.Packages.filter((p) => p?.Name === "libc6");
  const pkg = packages[0];
  const findings = scan.Results.flatMap((r) => r.Vulnerabilities ?? []).filter(
    (f) => f.VulnerabilityID === advisory,
  );
  const f = findings[0];
  if (
    packages.length !== 1 ||
    pkg?.ID !== `libc6@${version}` ||
    pkg.Version !== "2.41" ||
    pkg.Arch !== "amd64" ||
    pkg.Identifier?.PURL !== purl ||
    findings.length !== 1 ||
    !f ||
    !system.Vulnerabilities?.includes(f) ||
    f.PkgName !== "libc6" ||
    f.PkgID !== pkg.ID ||
    f.PkgIdentifier?.PURL !== purl ||
    f.InstalledVersion !== version ||
    f.Severity !== "HIGH" ||
    f.DataSource?.ID !== "debian" ||
    f.Status !== "affected" ||
    Object.hasOwn(f, "FixedVersion")
  )
    return;
  return {
    ...scan,
    Results: scan.Results.map((r) =>
      r === system
        ? { ...r, Vulnerabilities: r.Vulnerabilities?.filter((v) => v !== f) }
        : r,
    ),
  };
}

/**
 * glibc needs compiled LC_CTYPE data to select these encodings. Converter
 * modules alone do not provide it. Check the merged filesystem from outside
 * the stopped container, including symlinks, with no image code execution.
 * @param {{Config:{Env:string[],Volumes?:unknown,Cmd?:unknown},RootFS:{Layers:string[]}}} image
 * @param {string} listing GNU tar with escaped control characters.
 * @param {(path:string)=>string} digest SHA-256 of exact file bytes.
 */
export function verifyLocaleIsolation(image, listing, digest) {
  const env = [
    "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    "SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt",
  ];
  const paths = listing.trimEnd().split("\n");
  const base = createHash("sha256")
    .update(`${image.RootFS.Layers.slice(0, 14).join("\n")}\n`)
    .digest("hex");
  if (
    base !==
      "218fae6eace5a9145b491e5bc121a42fb5b5d390d8455b73bc8588635ac0ea2d" ||
    !isDeepStrictEqual(image.Config.Env, env) ||
    image.Config.Volumes != null ||
    image.Config.Cmd != null ||
    ![
      "usr/",
      "usr/lib/",
      "usr/local/",
      "usr/local/bin/",
      "usr/lib/x86_64-linux-gnu/",
      "usr/local/bin/node",
      "usr/lib/x86_64-linux-gnu/libc.so.6",
    ].every((path) => paths.includes(path)) ||
    paths.some(
      (path) =>
        !path ||
        path.startsWith("/") ||
        path.includes("\\") ||
        /(^|\/)(?:\.{1,2}|locale|locale-archive[^/]*|LC_CTYPE|i18n|ld\.so\.preload)(\/|$)|\.node$/u.test(
          path,
        ),
    ) ||
    digest("usr/lib/x86_64-linux-gnu/libc.so.6") !==
      "c66a84daaeb6dc9e981282f22685037ba36914860f749c45dff6ab4273f4ffde" ||
    digest("usr/local/bin/node") !==
      "41a74efb34cbde5c7632cdac0cf8bd1a14d0b8d73dc1e82755014d9a9ce70f5c"
  )
    throw new Error("image-vex-runtime-invalid");
}

/**
 * Bind local evidence to the exact scanner subject. Publication reconstructs
 * the same statement and independently checks the review window.
 * @param {string} id
 * @param {number} now
 */
export function localeEvidence(id, now) {
  if (!(now >= Date.parse(reviewed) && now < Date.parse(expires)))
    throw new Error("image-vex-expired");
  return {
    expires,
    document: {
      "@context": "https://openvex.dev/ns/v0.2.0",
      "@id": `https://github.com/stanimirivanov/fleetiq-simulator/vex/${advisory}/${id}`,
      author: "FleetIQ Simulator maintainers",
      timestamp: reviewed,
      version: 1,
      statements: [
        {
          vulnerability: {
            "@id": `https://security-tracker.debian.org/tracker/${advisory}`,
            name: advisory,
          },
          products: [
            {
              "@id": `pkg:oci/fleetiq-simulator@${id}`,
              subcomponents: [{ "@id": purl }],
            },
          ],
          status: "not_affected",
          justification: "vulnerable_code_not_in_execute_path",
          impact_statement:
            "The restricted linux/amd64 image has no compiled CP1255/CP1258 locale or locale archive. Applies only with the verified environment and no external locale data, native extensions or loader overrides.",
        },
      ],
    },
  };
}
