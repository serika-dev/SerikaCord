// Toka (toka.serika.dev) for bots: /api/v10/toka/*. A Serika extension, not
// part of Discord's API. Works for verified applications, and for those staff approved
// (Developer Portal → Toka, Settings → Admin → Apps & Bots → Toka).
//
// Events (somebody answered the bot, a new post) come over the gateway:
// src/lib/toka/events.ts.
//
// Mounted at the end of botApiRoutes, so the per-bot rate limits run here too.
// Answers are raw Responses: Toka's ids are not SerikaCord ids and must not go
// through the snowflake boundary. Routes and rules: src/lib/toka/access.ts,
// docs: /developers/docs/topics/toka.
import { Elysia } from 'elysia';
import { fromToka, toTokaBody, toTokaProfile, tokaError, tokaTarget } from '@/lib/toka/access';

const MAX_UPLOAD = 10 * 1024 * 1024;

const answer = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

export const tokaBotRoutes = new Elysia()
  .all('/toka/*', async ({ headers, request, params, query, body }) => {
    const { authenticateBot } = await import('@/lib/api/botApi');
    const auth = await authenticateBot(headers);
    if (!auth) return answer(401, { code: 0, message: '401: Unauthorized' });
    const { callToka, hasTokaAccess } = await import('@/lib/services/tokaAccess');
    if (!(await hasTokaAccess(auth.app))) {
      return answer(403, { code: 50001, message: 'This bot is not approved for Toka. Its owner can ask for access in the Developer Portal.' });
    }
    const target = tokaTarget(request.method, String((params as Record<string, string>)['*'] ?? ''), query as Record<string, string | undefined>);
    if (!target) return answer(404, { code: 0, message: '404: Not Found' });

    let payload: Record<string, unknown> | FormData | null = null;
    if (target.body === 'json') payload = toTokaBody(body);
    if (target.body === 'profile') payload = toTokaProfile(body);
    if (target.body === 'file') {
      const file = (body as { file?: unknown } | null)?.file;
      if (!(file instanceof Blob)) return answer(400, { code: 50035, message: 'Send the picture or video as multipart/form-data in "file"' });
      if (file.size > MAX_UPLOAD) return answer(413, { code: 40005, message: 'Files can be 10 MB at most' });
      payload = new FormData();
      payload.append('files', file, (file as File).name || 'file');
    }

    const res = await callToka({ ...auth.botUser, about: auth.app.description }, target, payload);
    if (!res) return answer(503, { code: 0, message: 'Toka is unavailable right now. Try again later.' });
    if (res.status >= 400) {
      const e = tokaError(res.status, res.body);
      if (e.body.retry_after) {
        const { appCaller, noteRefusal } = await import('@/lib/services/apiAccess');
        await noteRefusal(appCaller(auth.app), 'toka', e.body.retry_after * 1000);
      }
      return answer(e.status, e.body);
    }
    return answer(res.status, fromToka(res.body));
  });
