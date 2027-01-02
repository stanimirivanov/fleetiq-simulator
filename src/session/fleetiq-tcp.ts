import {
  encodeFleetIqPacket,
  type FleetIqReceipt,
  readFleetIqPacket,
} from "../wire/fleetiq-tcp.ts";
import { SessionError } from "./state.ts";

/** Own a single frozen packet. Outcomes use original input order across retries. */
export function deliveryWindow(
  bytes: Buffer,
  digest: (bytes: Buffer) => Buffer,
) {
  const decoded = readFleetIqPacket(bytes);
  if (
    decoded.kind !== "packet" ||
    decoded.consumed !== bytes.length ||
    (decoded.packet.type !== "telemetry" && decoded.packet.type !== "event")
  )
    throw new SessionError("invalid-session");
  const type = decoded.packet.type === "event" ? 0x11 : 0x10;
  const records = decoded.packet.records;
  const hashes = records.map((body) => {
    const hash = digest(Buffer.concat([Buffer.from([0xf1, 2, type]), body]));
    if (hash.length !== 32) throw new SessionError("invalid-session");
    return Buffer.from(hash.subarray(0, 16));
  });
  const outcomes = Array<FleetIqReceipt["outcome"] | null>(records.length).fill(
    null,
  );
  return {
    outcomes,
    packet: () =>
      encodeFleetIqPacket(
        type,
        records.filter((_, i) => outcomes[i] === null),
      ),
    match(entries: FleetIqReceipt[]) {
      let progress = false;
      for (const entry of entries) {
        const index = records.findIndex(
          (body, i) =>
            outcomes[i] === null &&
            body[0] === entry.queue &&
            body.readUInt32BE(4) === entry.boot &&
            body.readUInt32BE(8) === entry.sequence &&
            hashes[i]?.equals(entry.digest),
        );
        if (index >= 0) {
          outcomes[index] = entry.outcome;
          progress = true;
        }
      }
      return progress;
    },
  };
}
