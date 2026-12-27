/** Only this synthetic E1-boot binding is commissioned for the one-record drill. */
export const canRoverClientId = "CR1-000017";

/** Fixed synthetic device scope shared with the offline queue model. */
export const canRoverPrefix = `fms/v1/demo/dev/${canRoverClientId}/`;

/** Non-retained event destination for the fixed device. */
export const canRoverEvent = `${canRoverPrefix}evt`;

/** Exact application receipt subscription, with no wildcard or alias. */
export const canRoverAck = `${canRoverPrefix}ack`;

/**
 * E1-boot from fleetiq-platform@07acebad0a4275822950b55b9e480bf4732987f5,
 * contracts/mqtt/canrover/v1/canrover-receipt-v1-vectors.json. Keep the original
 * tp in the frozen publication. The 16-byte digest excludes that top-level pair.
 */
export const canRoverBoot = Object.freeze({
  ring: "e",
  b: 412,
  sq: 1129,
  record:
    "ab616219019c6164a362667767312e322e302b306372737468706f7765725f6f6e64736c6f7400616b6b6465766963652e626f6f74616d190352626d74636576746270768201006273711904696274701b000001a2a77366f8627471a163737263646e6f6e6563736576006373726363646576",
  digest: "5becc32e691fe8edfcb53cc772ad56d8",
});

/** Both outcomes transfer custody on either ring. Only acceptance indicates ingestion. */
type ReceiptOutcome = "accepted" | "quarantined";

/** Retain the single-event drill's public disposition type. */
export type BootOutcome = ReceiptOutcome;

// RFC 8949 §4.2 canonical three-pair map through the acks key, before the list header.
const envelope = Buffer.from("a3626d746361636b6270768201006461636b73", "hex");
const accepted = Buffer.from("\x68accepted");
const quarantined = Buffer.from("\x6bquarantined");

/** Read only preferred, unsigned CBOR integers representable by a ring counter. */
function counter(bytes: Buffer, offset: number) {
  const tag = bytes[offset];
  if (tag === undefined || tag > 26) return;
  if (tag < 24) return { value: tag, next: offset + 1 };
  const width = 1 << (tag - 24);
  const next = offset + 1 + width;
  if (next > bytes.length) return;
  const value = bytes.readUIntBE(offset + 1, width);
  if (value < (width === 1 ? 24 : width === 2 ? 256 : 65536)) return;
  return { value, next };
}

/** An ordinary confirmation in the fixed device scope. */
export type CanRoverReceipt = {
  ring: "e" | "t";
  b: number;
  sq: number;
  outcome: ReceiptOutcome;
  digest: string;
};

/**
 * Return entries only after checking the entire deterministic v1.0 receipt.
 * The broker-facing caller checks delivery flags and record eligibility.
 */
export function canRoverReceipts(
  topic: string,
  bytes: Buffer,
): CanRoverReceipt[] | undefined {
  if (
    topic !== canRoverAck ||
    bytes.length > 512 ||
    !bytes.subarray(0, envelope.length).equals(envelope)
  )
    return;
  let offset = envelope.length;
  const count = (bytes[offset++] ?? 0) - 0x80;
  if (count < 1 || count > 8) return;
  const entries: CanRoverReceipt[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < count; i++) {
    if (bytes[offset++] !== 0x85 || bytes[offset++] !== 0x61) return;
    const ring = bytes[offset++];
    if (ring !== 0x65 && ring !== 0x74) return;
    const boot = counter(bytes, offset);
    if (!boot) return;
    const sequence = counter(bytes, boot.next);
    if (!sequence) return;
    offset = sequence.next;
    const key = `${ring}/${boot.value}/${sequence.value}`;
    if (seen.has(key)) return;
    seen.add(key);
    const outcome = bytes[offset] === 0x68 ? accepted : quarantined;
    if (!bytes.subarray(offset, offset + outcome.length).equals(outcome))
      return;
    offset += outcome.length;
    if (bytes[offset++] !== 0x50 || offset + 16 > bytes.length) return;
    entries.push({
      ring: ring === 0x65 ? "e" : "t",
      b: boot.value,
      sq: sequence.value,
      outcome: outcome === accepted ? "accepted" : "quarantined",
      digest: bytes.toString("hex", offset, offset + 16),
    });
    offset += 16;
  }
  return offset === bytes.length ? entries : undefined;
}

/** The one-event drill can settle only the pinned E1 record. */
export function bootOutcome(
  topic: string,
  bytes: Buffer,
): BootOutcome | undefined {
  return canRoverReceipts(topic, bytes)?.find(
    ({ ring, b, sq, digest }) =>
      ring === canRoverBoot.ring &&
      b === canRoverBoot.b &&
      sq === canRoverBoot.sq &&
      digest === canRoverBoot.digest,
  )?.outcome;
}
