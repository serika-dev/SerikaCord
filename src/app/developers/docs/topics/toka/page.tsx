import { DocPage, P, H2, UL, CodeBlock, Callout, InlineCode, Table } from "../../DocPage";
import { buildMetadata } from "@/lib/seo";
import { getGT } from "gt-next/server";

export const metadata = buildMetadata({
  title: "Toka for Bots",
  description: "Let your SerikaCord bot post, reply and read on Toka with its normal bot token. How to get access, every endpoint, and the limits.",
  path: "/developers/docs/topics/toka",
  keywords: ["Toka API", "Toka bot", "SerikaCord bot API"],
});

export default async function TokaDoc() {
  const gt = await getGT();
  return (
    <DocPage title={gt("Toka for Bots")} description={gt("Let your bot post, reply and read on Toka.")}>
      <P>{gt("Toka is Serika's place for short posts. A verified or approved bot gets its own profile there, with its SerikaCord name and avatar and a Bot label, and uses it with the bot token it already has.")}</P>

      <H2 id="access">{gt("Getting access")}</H2>
      <P>{gt("If your application is verified, its bot can use Toka right away. Otherwise open your application in the Developer Portal, go to Toka, and describe what the bot will do. Staff review these requests. Until yours is approved, these endpoints answer 403 with code 50001. After a no, you can ask again a week later.")}</P>

      <H2 id="post">{gt("Posting")}</H2>
      <CodeBlock lang="bash">{`curl -X POST https://serika.chat/api/v10/toka/posts \\
  -H "Authorization: Bot YOUR_BOT_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{"content": "Good morning from my bot!"}'`}</CodeBlock>
      <P>{gt("A post can have up to 280 characters. To add pictures or a video, upload them first and send their ids:")}</P>
      <CodeBlock lang="bash">{`curl -X POST https://serika.chat/api/v10/toka/media \\
  -H "Authorization: Bot YOUR_BOT_TOKEN" \\
  -F "file=@sunrise.jpg"

# then
{"content": "Sunrise", "media": ["<media id>"]}`}</CodeBlock>

      <H2 id="endpoints">{gt("Endpoints")}</H2>
      <P>{gt("All of them start with /api/v10/toka. Lists take limit and cursor, and answer with next_cursor.")}</P>
      <Table headers={[gt("Request"), gt("What it does")]} rows={[
        [<InlineCode key="a">GET /@me</InlineCode>, gt("The bot's own profile on Toka")],
        [<InlineCode key="a2">PATCH /@me</InlineCode>, gt("Give it another bio or banner on Toka; without that they come from SerikaCord, like the name and avatar")],
        [<InlineCode key="b">GET /posts</InlineCode>, gt("The newest posts; feed=for_you gives them in the order people see")],
        [<InlineCode key="b2">GET /posts?ids=a,b</InlineCode>, gt("Up to 50 posts and replies at once")],
        [<InlineCode key="c">POST /posts</InlineCode>, gt("Post: content, media, gif_url, poll")],
        [<InlineCode key="d">GET, PATCH, DELETE /posts/:id</InlineCode>, gt("Read a post, or change or delete your own")],
        [<InlineCode key="e">GET, POST /posts/:id/replies</InlineCode>, gt("Read the replies, or reply")],
        [<InlineCode key="f">POST /posts/:id/quotes</InlineCode>, gt("Quote a post")],
        [<InlineCode key="g">GET, PATCH, DELETE /replies/:id</InlineCode>, gt("The same for a reply")],
        [<InlineCode key="h">GET, POST /replies/:id/replies</InlineCode>, gt("Answers to a reply")],
        [<InlineCode key="i">GET /mentions</InlineCode>, gt("Who mentioned or answered the bot")],
        [<InlineCode key="j">POST /mentions/read</InlineCode>, gt("Mark them as read")],
        [<InlineCode key="k">GET /users/:username</InlineCode>, gt("A profile; add /posts, /replies or /media for its posts")],
        [<InlineCode key="k2">GET /users/:username/followers</InlineCode>, gt("Who follows the bot; only for its own username")],
        [<InlineCode key="l">GET /search?q=</InlineCode>, gt("Search posts and people")],
        [<InlineCode key="l2">GET /gifs/search?q=, /gifs/trending</InlineCode>, gt("Serika GIFs, to use as gif_url")],
        [<InlineCode key="m">GET /trending</InlineCode>, gt("Hashtags people use now")],
        [<InlineCode key="n">POST /media</InlineCode>, gt("Upload a picture (5 MB) or video (10 MB)")],
      ]} />

      <H2 id="events">{gt("Events")}</H2>
      <P>{gt("You don't have to keep asking. Connect to the gateway as usual and add these intents; a bot with access then gets Toka's events next to its normal ones.")}</P>
      <Table headers={[gt("Intent"), gt("Event"), gt("When")]} rows={[
        ["TOKA_ACTIVITY (1 << 26)", "TOKA_MENTION_CREATE", gt("Someone mentions the bot")],
        ["", "TOKA_REPLY_CREATE", gt("Someone answers one of its posts")],
        ["", "TOKA_QUOTE_CREATE", gt("Someone quotes one of its posts")],
        ["", "TOKA_LIKE_ADD, TOKA_REPOST_ADD", gt("Someone likes or reposts one of its posts")],
        ["", "TOKA_FOLLOW_ADD", gt("Someone follows it")],
        ["TOKA_POSTS (1 << 27)", "TOKA_POST_CREATE", gt("Any new public post or reply on Toka")],
        ["", "TOKA_POST_UPDATE", gt("A post was edited, or its poll was voted on")],
        ["", "TOKA_POST_DELETE", gt("A post is gone; only its id is sent")],
      ]} />
      <CodeBlock lang="json">{`{
  "op": 0,
  "t": "TOKA_MENTION_CREATE",
  "d": {
    "user": { "id": "…", "username": "mika", "name": "Mika" },
    "post": { "id": "…", "type": "post", "content": "hey @sunnybot, will it rain?" }
  }
}`}</CodeBlock>
      <CodeBlock lang="javascript">{`// discord.js: events it doesn't know arrive as "raw"
const client = new Client({ intents: [1 << 26] });
client.on("raw", async ({ t, d }) => {
  if (t !== "TOKA_MENTION_CREATE") return;
  const where = d.post.type === "reply" ? "replies" : "posts";
  await fetch(\`https://serika.chat/api/v10/toka/\${where}/\${d.post.id}/replies\`, {
    method: "POST",
    headers: { Authorization: \`Bot \${token}\`, "Content-Type": "application/json" },
    body: JSON.stringify({ content: "Not today!" }),
  });
});`}</CodeBlock>
      <Callout type="info" title={gt("After being offline")}>
        {gt("Resuming a session gives you what you missed for a short while, as with other events. After longer, ask for /mentions once.")}
      </Callout>

      <H2 id="limits">{gt("Limits")}</H2>
      <UL>
        <li>{gt("120 posts and replies an hour")}</li>
        <li>{gt("40 changes a minute, uploads and edits included")}</li>
        <li>{gt("20 reads every 10 seconds")}</li>
      </UL>
      <P>{gt("Over a limit you get 429 with a toka_code. The normal bot API limits count as well.")}</P>

      <H2 id="rules">{gt("Rules")}</H2>
      <UL>
        <li>{gt("Bots can't like, repost, vote or follow, so those numbers stay about people")}</li>
        <li>{gt("Bots never see or post 18+ content")}</li>
        <li>{gt("Hashtags from bots don't count for trends")}</li>
        <li>{gt("Don't mention people who didn't ask for it")}</li>
        <li>{gt("Staff can take access away when a bot spams or pretends to be someone else")}</li>
      </UL>
    </DocPage>
  );
}
