// Node entry: node src/node.mjs (PORT defaults to 8787). Needs src/data.json (pnpm run data).
import { createServer } from "node:http";
import data from "./data.json" with { type: "json" };
import { createHandler, MAX_BODY_BYTES } from "./server.mjs";

const handle = createHandler(data, {
  openaiAppsChallenge: process.env.OPENAI_APPS_CHALLENGE,
});

/** Read the request body, giving up once it passes the limit. */
async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

createServer(async (req, res) => {
  try {
    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    const body = hasBody ? await readBody(req) : undefined;
    if (body === null) {
      res.writeHead(413, { "content-type": "text/plain", connection: "close" });
      res.end("Request body too large\n");
      return;
    }
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (typeof value === "string") headers.set(name, value);
    }
    const request = new Request(new URL(req.url ?? "/", "http://localhost"), {
      method: req.method,
      headers,
      body: hasBody && body.length ? body : undefined,
    });
    const response = await handle(request);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch {
    if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain" });
    res.end("Internal error\n");
  }
}).listen(process.env.PORT ?? 8787);
