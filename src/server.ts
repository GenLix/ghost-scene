export function handle(request: Request): Response {
  return new URL(request.url).pathname === "/api/health"
    ? Response.json({ ok: true })
    : new Response("Not found", { status: 404 });
}

if (import.meta.main) {
  Bun.serve({
    port: Number(process.env.PORT ?? 8787),
    fetch: handle,
  });
}
