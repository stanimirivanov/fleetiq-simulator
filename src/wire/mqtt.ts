/** Only the reviewed synthetic v1 mapping may be sent or subscribed to. */
export const mqttClientId = "gateway-a";

/** Exact publication topic, including the route generation. */
export const mqttUplink = "fiq/v1/t/ta/c/ca/d/da/g/g1/up";

/** Exact response topic authorized by the private broker mapping. */
export const mqttReceipt = "fiq/v1/t/ta/c/ca/d/da/g/g1/receipt";

/** Admit only signed 32-bit readings before reservation or encoding. */
export function isMqttCount(count: number | undefined): count is number {
  return (
    count !== undefined &&
    Number.isInteger(count) &&
    count >= -2147483648 &&
    count <= 2147483647
  );
}

/** Check the complete canonical bytes against the reserved event key. */
export function isMqttFrame(key: string, hex: string): boolean {
  const frame = Buffer.from(hex, "hex");
  return (
    frame.length === 26 &&
    mqttPayload(key, frame.readInt32BE(22)).toString("hex") === hex
  );
}

/** Encodes one signed reading for the fixed four-byte synthetic gateway identifier. */
export function mqttPayload(key: string, count: number): Buffer {
  if (!/^[a-f0-9]{32}$/.test(key) || !isMqttCount(count))
    throw new RangeError("mqtt-invalid");
  const frame = Buffer.alloc(26);
  frame[0] = 1;
  frame.write(key, 1, "hex");
  frame[17] = 4;
  frame.write("gw01", 18, "ascii");
  frame.writeInt32BE(count, 22);
  return frame;
}

/** Freeze the exact success record before handing a writable frame to the transport. */
export function receiptMatcher(
  frame: Buffer,
  digest: (payload: Buffer) => Buffer,
) {
  const expected = Buffer.concat([
    Buffer.of(1, 1),
    frame.subarray(1, 17),
    digest(frame),
  ]);
  return (topic: string, payload: Buffer): boolean =>
    topic === mqttReceipt && payload.length === 50 && payload.equals(expected);
}
