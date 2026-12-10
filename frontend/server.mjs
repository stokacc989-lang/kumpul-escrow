// Tiny static server for the built frontend (dist/). No dependencies.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
const port = Number(process.env.PORT ?? 5173);

createServer(async (req, res) => {
  const path = req.url === "/" ? "index.html" : req.url.slice(1);
  try {
    const body = await readFile(join("dist", path));
    res.writeHead(200, { "content-type": TYPES[extname(path)] ?? "application/octet-stream" });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end("not found");
  }
}).listen(port, () => console.log(`KumpulEscrow frontend at http://localhost:${port}`));
