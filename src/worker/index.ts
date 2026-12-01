import { LogLine, Stagehand } from "@browserbasehq/stagehand";
import { acquire, endpointURLString } from "@cloudflare/playwright";
import { z } from "zod";
import { WorkersAIClient } from "./workersAIClient";
import { startScreencast } from "./screencast";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(request.url);

    // --- NEW: CSLB Kitesurf Test Endpoint (plain HTTP JSON response for easy testing) ---
    if (url.pathname === "/cslb") {
      const fileType = (url.searchParams.get("type") || "M").toUpperCase(); // M, W, or P
      if (!["M", "W", "P"].includes(fileType)) {
        return Response.json({ error: "Invalid type. Use M, W, or P." }, { status: 400 });
      }

      // Connect to Kitesurf instead of Chromium
      const { sessionId } = await acquire(env.BROWSER, { browser: "kitesurf" } as any);
      const baseCdpUrl = endpointURLString(env.BROWSER, { sessionId });
      const cdpUrl = baseCdpUrl.includes("browser=kitesurf")
        ? baseCdpUrl
        : `${baseCdpUrl}${baseCdpUrl.includes("?") ? "&" : "?"}browser=kitesurf`;

      const stagehand = new Stagehand({
        env: "LOCAL",
        localBrowserLaunchOptions: { cdpUrl },
        llmClient: new WorkersAIClient(env.AI),
        verbose: 1,
      });

      try {
        await stagehand.init();
        const page = stagehand.page;

        await page.goto("https://www.cslb.ca.gov/OnlineServices/DataPortal/ContractorList.aspx", {
          waitUntil: "networkidle",
        });

        // 1. Trigger the ASP.NET __doPostBack('ctl00$MainContent$ddlStatus', '')
        await page.selectOption("#MainContent_ddlStatus", fileType);

        // 2. Wait for the UpdatePanel (#MainContent_uplinks / #MainContent_lblMasterFile) to populate links
        await page.waitForSelector("#MainContent_lblMasterFile a", { timeout: 15000 });

        // 3. Extract all rendered download links (CSV & XLS) and metadata text
        const result = await page.evaluate(() => {
          const container = document.querySelector("#MainContent_lblMasterFile");
          const anchors = Array.from(container?.querySelectorAll("a") || []);
          return {
            rawText: container?.textContent?.trim() || "",
            links: anchors.map((a) => ({
              text: a.textContent?.trim() || "",
              href: (a as HTMLAnchorElement).href,
            })),
          };
        });

        // 4. Optional: Verify we can stream the first CSV link directly
        const csvLink = result.links.find((l) => l.href.toLowerCase().includes(".csv") || l.text.toLowerCase().includes("csv"));
        let csvPreview: string | null = null;

        if (csvLink) {
          const csvRes = await fetch(csvLink.href);
          if (csvRes.ok && csvRes.body) {
            const reader = csvRes.body.getReader();
            const { value } = await reader.read();
            await reader.cancel(); // Only read the first chunk for the test
            csvPreview = new TextDecoder().decode(value).split("\n").slice(0, 5).join("\n");
          }
        }

        return Response.json({
          engine: "kitesurf",
          fileType,
          ...result,
          csvLink: csvLink?.href || null,
          csvPreview,
        });
      } catch (e) {
        const { message, stack } = e as Error;
        return Response.json({ engine: "kitesurf", error: message, stack }, { status: 500 });
      } finally {
        await stagehand.close();
      }
    }

    // --- Existing /movie WebSocket route ---
    if (url.pathname !== "/movie")
      return new Response("Not found", { status: 404 });

    if (request.headers.get("Upgrade") !== "websocket")
      return new Response("Expected Upgrade: websocket", { status: 426 });

    const webSocketPair = new WebSocketPair();
    const [client, server] = Object.values(webSocketPair);

    server.accept();

    const logger = (line: LogLine) => server.send(JSON.stringify({ type: "log", data: line }));

    const run = async () => {
      const { sessionId } = await acquire(env.BROWSER);
      const cdpUrl = endpointURLString(env.BROWSER, { sessionId });
      const stagehand = new Stagehand({
        env: "LOCAL",
        localBrowserLaunchOptions: { cdpUrl },
        llmClient: new WorkersAIClient(env.AI, { logger }),
        logger,
        verbose: 1,
      });

      await stagehand.init();
      const page = stagehand.page;

      startScreencast(server, page);

      try {
        await page.goto("https://demo.playwright.dev/movies");

        const actions = await page.observe('Search for "Furiosa"');
        for (const action of actions)
          await page.act(action);

        await page.act("Click the search result");

        await page.waitForSelector(".info-wrapper .cast");

        let movieInfo = await page.extract({
          instruction: "Extract movie information",
          schema: z.object({
            title: z.string(),
            year: z.number(),
            rating: z.number(),
            genres: z.array(z.string()),
            duration: z.number().describe("Duration in minutes"),
          }),
        });

        server.send(JSON.stringify({ type: "extracted", data: movieInfo }));
      } catch (e) {
        const { message, stack } = e as Error;
        server.send(JSON.stringify({ type: "error", data: { message, stack } }));
      } finally {
        await stagehand.close();
      }
    };
    ctx.waitUntil(run());

    return new Response(null, {
      status: 101,
      webSocket: client,
    });
  },
};
