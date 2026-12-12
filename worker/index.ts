import { handleApi } from "../lib/job-service.mjs";
import { EXAMPLE_TEXT, EXAMPLE_FILENAME } from "../lib/example.mjs";

interface Env {
  BUCKET: R2Bucket;
  ASSETS: Fetcher;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const pathname = new URL(request.url).pathname;
    if (pathname === "/api/example" && request.method === "GET") {
      return new Response(JSON.stringify({ text: EXAMPLE_TEXT, filename: EXAMPLE_FILENAME }), {
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "public, max-age=3600",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }
    if (pathname.startsWith("/api/")) return handleApi(request, env, ctx);
    return env.ASSETS.fetch(request);
  },
};
