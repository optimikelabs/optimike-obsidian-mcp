import { runAutonomousOperator } from "./services/autonomousHttp.js";

try {
  const [action, snapshot, destination] = process.argv.slice(2);
  const result = await runAutonomousOperator(action ?? "status", snapshot, destination);
  process.stdout.write(JSON.stringify(result) + "\n");
  if (action === "resume" && "readOnly" in result && result.readOnly) process.exitCode = 1;
} catch {
  process.stderr.write("Autonomous HTTP operator command refused. Verify the configuration, server lock and destination.\n");
  process.exitCode = 1;
}
