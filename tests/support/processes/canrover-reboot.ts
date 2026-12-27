import { MqttStore } from "../../../src/storage/mqtt.ts";
import { confirmedPair } from "../playback/canrover.ts";

const directory = process.argv[2];
if (!directory) process.exit(2);

const store = new MqttStore(directory);
try {
  const { sender } = confirmedPair(store);
  sender.advanceTo(59999);
} finally {
  store.close();
}
