import { APIGatewayProxyHandler } from "aws-lambda";
import chromium from "@sparticuz/chromium";
import { chromium as playwrightChromium, Browser } from "playwright-core";
import {
  S3Client,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import { readFileSync } from "fs";

const s3 = new S3Client({});
const BUCKET = process.env.ARTIFACTS_BUCKET!;

// Reuse browser across warm invocations
let browser: Browser | null = null;

async function getBrowser(): Promise<Browser> {
  if (browser?.isConnected()) return browser;
  const headless =
    typeof chromium.headless === "boolean" ? chromium.headless : true;
  browser = await playwrightChromium.launch({
    args: chromium.args,
    executablePath: await chromium.executablePath(),
    headless,
  });
  return browser;
}

async function uploadToS3(key: string, body: Buffer, contentType: string) {
  await s3.send(
    new PutObjectCommand({
      Bucket: BUCKET,
      Key: key,
      Body: body,
      ContentType: contentType,
    })
  );
  return `s3://${BUCKET}/${key}`;
}

async function runTests(targetUrl: string, checks: string[]) {
  const b = await getBrowser();
  const context = await b.newContext({ viewport: { width: 1280, height: 720 } });
  const page = await context.newPage();
  const results: Record<string, { passed: boolean; detail: string }> = {};
  const runId = `${Date.now()}`;

  try {
    const response = await page.goto(targetUrl, {
      waitUntil: "networkidle",
      timeout: 30_000,
    });

    if (!checks.length || checks.includes("page_loads")) {
      results["page_loads"] = {
        passed: response?.status() === 200,
        detail: `HTTP ${response?.status()}`,
      };
    }

    if (!checks.length || checks.includes("has_title")) {
      const title = await page.title();
      results["has_title"] = {
        passed: title.length > 0,
        detail: `Title: "${title}"`,
      };
    }

    if (!checks.length || checks.includes("no_console_errors")) {
      const errors: string[] = [];
      page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
      await page.reload({ waitUntil: "networkidle" });
      results["no_console_errors"] = {
        passed: errors.length === 0,
        detail: errors.length === 0 ? "Clean" : errors.slice(0, 3).join(" | "),
      };
    }

    if (!checks.length || checks.includes("no_broken_images")) {
      const broken = await page.evaluate(() =>
        Array.from(document.querySelectorAll("img"))
          .filter((i) => !i.complete || i.naturalWidth === 0)
          .map((i) => i.src)
      );
      results["no_broken_images"] = {
        passed: broken.length === 0,
        detail: broken.length === 0 ? "All OK" : broken.join(", "),
      };
    }

    // Screenshot → upload to S3
    const screenshotPath = `/tmp/screenshot-${runId}.png`;
    await page.screenshot({ path: screenshotPath, fullPage: true });
    const screenshotKey = `screenshots/${runId}.png`;
    const s3Uri = await uploadToS3(
      screenshotKey,
      readFileSync(screenshotPath),
      "image/png"
    );
    results["screenshot"] = { passed: true, detail: s3Uri };

    // Upload JSON report
    const reportKey = `reports/${runId}.json`;
    await uploadToS3(
      reportKey,
      Buffer.from(JSON.stringify({ url: targetUrl, runId, results }, null, 2)),
      "application/json"
    );
  } finally {
    await context.close();
  }

  return results;
}

export const handler: APIGatewayProxyHandler = async (event: any) => {
  // Support both API GW (query params) and EventBridge (direct payload)
  const targetUrl =
    event.targetUrl ??
    event.queryStringParameters?.url ??
    (event.body ? JSON.parse(event.body).url : null) ??
    "https://google.com";

  const checks: string[] =
    event.checks ??
    (event.body ? JSON.parse(event.body).checks : null) ??
    [];

  console.log(`Testing: ${targetUrl} | checks: ${checks.join(",") || "all"}`);

  try {
    const results = await runTests(targetUrl, checks);
    const passed = Object.values(results).filter((r) => r.passed).length;
    const total = Object.keys(results).length;

    return {
      statusCode: passed === total ? 200 : 422,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: targetUrl,
        summary: `${passed}/${total} passed`,
        allPassed: passed === total,
        results,
      }),
    };
  } catch (err) {
    console.error(err);
    return {
      statusCode: 500,
      body: JSON.stringify({ error: String(err) }),
    };
  }
};