import { DocPage, P, H2, H3, UL, CodeBlock, Callout, Strong, InlineCode, Link2, Table } from "../../DocPage";
import { buildMetadata } from "@/lib/seo";
import { getGT } from "gt-next/server";

export const metadata = buildMetadata({
  title: "Rate Limits",
  description:
    "SerikaCord bot API rate limits: per-bot buckets, X-RateLimit headers, the 429 response, and how to retry and what happens when limits are ignored.",
  path: "/developers/docs/topics/rate-limits",
  keywords: ["SerikaCord rate limits", "API throttling", "429", "rate limit headers", "bucket"],
});

export default async function RateLimitsDoc() {
  const gt = await getGT();
  return (
    <DocPage title={gt("Rate Limits")} description={gt("How the bot API rate limits requests, the headers it sends, and how to handle a 429.")}>
      <P>
        {gt("Every request made with a bot token counts against limits for that bot. Responses carry Discord-style rate limit headers, so libraries that pace themselves from them work unchanged.")}
      </P>

      <H2 id="headers">{gt("Rate Limit Headers")}</H2>
      <Table headers={[gt("Header"), gt("Description")]} rows={[
        ["X-RateLimit-Limit", gt("Requests allowed in the bucket's window")],
        ["X-RateLimit-Remaining", gt("Requests left in the current window")],
        ["X-RateLimit-Reset", gt("Epoch time (seconds, with decimals) when the window resets")],
        ["X-RateLimit-Reset-After", gt("Seconds until the window resets")],
        ["X-RateLimit-Bucket", gt("Opaque id of the bucket this route uses")],
        ["X-RateLimit-Scope", gt("On a 429: user, or global for the per-bot budget")],
        ["Retry-After", gt("On a 429: seconds to wait (rounded up)")],
      ]} />

      <H2 id="limits">{gt("Limits")}</H2>
      <Table headers={[gt("Bucket"), gt("Limit"), gt("Per")]} rows={[
        [gt("All requests"), "30 / 1s", gt("bot (global)")],
        [gt("All requests"), "600 / 60s", gt("bot (global)")],
        [gt("Reads (GET)"), "20 / 10s", gt("bot, route and channel or server")],
        [gt("Other writes (POST, PUT, PATCH, DELETE)"), "10 / 10s", gt("bot, route and channel or server")],
        ["POST /channels/:id/messages", "5 / 5s", gt("bot and channel")],
        [gt("Messages in all channels together"), "100 / 60s", gt("bot")],
        [gt("Reactions (add / remove)"), "3 / 1s", gt("bot and channel")],
        ["DELETE /channels/:id/messages/:id", "3 / 1s", gt("bot and channel")],
        ["POST /channels/:id/messages/bulk-delete", "1 / 2s", gt("bot and channel")],
        ["POST /channels/:id/typing", "3 / 10s", gt("bot and channel")],
        ["GET /guilds/:id/messages/search", "40 / 60s", gt("bot (the same budget as search in the app)")],
      ]} />
      <P>
        {gt("These numbers can change. Read the headers instead of hard-coding them.")}
      </P>

      <H2 id="rate-limited-response">{gt("Rate Limited Response")}</H2>
      <P>{gt("Over a limit the API answers")}{" "}<InlineCode>429 Too Many Requests</InlineCode>{" "}{gt("with this body:")}</P>
      <CodeBlock lang="json">{`{
  "message": "You are being rate limited.",
  "retry_after": 0.642,
  "global": false,
  "code": 0
}`}</CodeBlock>

      <H2 id="suspension">{gt("Ignoring rate limits")}</H2>
      <P>
        {gt("Reaching a limit is fine. Sending more requests to the same bucket before retry_after has passed is not. Requests that were already on their way when you got the 429 don't count, up to half a second.")}
      </P>
      <UL>
        <li>{gt("After 50 ignored waits within 10 minutes, the owner gets a warning by direct message")}</li>
        <li>{gt("After 200, API access is suspended")}</li>
        <li>{gt("Then every request answers 403 with api_suspended set to true, and the gateway closes with 4004")}</li>
        <li>{gt("It applies to all applications of the owner. The SerikaCord account itself keeps working")}</li>
        <li>{gt("It doesn't end by itself: fix the cause and contact support@serika.dev")}</li>
      </UL>
      <CodeBlock lang="json">{`{
  "code": 0,
  "message": "Your API access is suspended because rate limits were ignored. ...",
  "api_suspended": true
}`}</CodeBlock>
      <P>
        {gt("For a webhook made in a channel only that webhook is suspended, and for a user's OAuth2 token only that user's use of the app. Slack- and GitHub-compatible webhooks are limited but never suspended, because those services can't wait. Hitting the gateway's limits again and again counts too.")}
      </P>

      <H2 id="other-requests">{gt("Other requests")}</H2>
      <P>
        {gt("Requests with a user's OAuth2 Bearer token have the same limits as a bot, per user and app. Bot API requests without a valid token are limited to 60 per minute per IP; going over blocks that IP from the bot API for a minute.")}
      </P>
      <P>
        {gt("POST /oauth2/token, token revocation and the client-credential partner-sdk routes allow 30 requests per minute per IP.")}
      </P>

      <H2 id="webhooks">{gt("Webhook execution")}</H2>
      <P>
        {gt("Executing a channel webhook is limited to 10 requests per 10 seconds per webhook. A 429 includes a Retry-After header and a retry_after field in the body.")}
      </P>
      <Table headers={[gt("Scope"), gt("Limit"), gt("On 429")]} rows={[
        [gt("Bot token (Authorization: Bot ...)"), gt("See Limits above"), "Retry-After + { message, retry_after, global }"],
        [gt("Bot API without a valid token, per IP"), "60 / 60s", "Retry-After + { message, retry_after, global }"],
        [gt("Webhook execution, per webhook"), "10 / 10s", "Retry-After + { message, retry_after, global }"],
        [gt("Other webhook token routes (get, edit, delete, message edits), per webhook"), "10 / 10s", "Retry-After"],
        [gt("Interaction token routes (callback, followups, @original), per interaction"), "5 / 2s", "retry_after"],
        [gt("Interaction token routes, per application"), "30 / 1s", "retry_after"],
      ]} />
      <P>
        {gt("The Slack- and GitHub-compatible execute routes count against the same per-webhook execution limit.")}
      </P>

      <H2 id="handling">{gt("Handling 429s")}</H2>
      <UL>
        <li>{gt("Track X-RateLimit-Remaining per bucket and slow down before it reaches 0")}</li>
        <li>{gt("On any 429, wait retry_after seconds (or the Retry-After header) before retrying")}</li>
        <li>{gt("Use exponential backoff when a 429 has no Retry-After")}</li>
        <li>{gt("Queue requests per channel instead of sending bursts")}</li>
        <li>{gt("Cache responses where possible to reduce API calls")}</li>
      </UL>

      <H3 id="retry-example">{gt("Retry example (Node.js)")}</H3>
      <CodeBlock lang="javascript">{`async function request(url, options, attempt = 0) {
  const res = await fetch(url, options);
  if (res.status !== 429) return res;
  const header = Number(res.headers.get("Retry-After"));
  const waitSeconds = Number.isFinite(header) && header > 0 ? header : Math.min(2 ** attempt, 60);
  await new Promise((r) => setTimeout(r, waitSeconds * 1000));
  return request(url, options, attempt + 1);
}`}</CodeBlock>

      <H2 id="gateway">{gt("Gateway")}</H2>
      <P>
        {gt("A connection may send 120 payloads per 60 seconds; the next one closes it with code")}{" "}<InlineCode>4008</InlineCode>{". "}
        {gt("Each bot may IDENTIFY once every 5 seconds (a faster IDENTIFY is answered with op 9, Invalid Session) and 500 times per 24 hours (past that the connection closes with 4008). GET /gateway/bot reports what is left in session_start_limit. A full member list through op 8 is allowed once per guild every 30 seconds per session; an earlier request gets a RATE_LIMITED dispatch with retry_after.")}
      </P>
      <P>
        {gt("A connection that misses heartbeats is closed with code")}{" "}<InlineCode>4009</InlineCode>{". "}
        {gt("Requesting a privileged intent that is not enabled for your application closes the connection with code")}{" "}<InlineCode>4014</InlineCode>{". "}
        <Link2 href="/developers/docs/topics/gateway">{gt("Gateway")}</Link2>
      </P>

      <Callout type="warning" title={gt("Be a good citizen")}>
        <Strong>{gt("Back off when told to.")}</Strong>{" "}{gt("Bots that keep sending while they are told to wait lose their API access.")}
      </Callout>
    </DocPage>
  );
}
