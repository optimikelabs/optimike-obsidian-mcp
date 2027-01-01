import net from "node:net";

/** Asks without taking the port, so a server starting at the same moment is not disturbed. */
export function portAnswers(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: "127.0.0.1" });
    const end = (answers: boolean): void => {
      socket.destroy();
      resolve(answers);
    };
    socket.once("connect", () => end(true)).once("error", () => end(false)).setTimeout(2000, () => end(false));
  });
}

export async function portIsFree(port: number): Promise<boolean> {
  // macOS lets us take 127.0.0.1 while another program holds the same port on every address.
  if (await portAnswers(port)) return false;
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen({ port, host: "127.0.0.1", exclusive: true }, () => server.close(() => resolve(true)));
  });
}
