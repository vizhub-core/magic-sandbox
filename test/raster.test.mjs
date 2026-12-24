import puppeteer from "puppeteer";
import { afterAll, beforeAll, expect, it } from "vitest";

const { magicSandbox, supportsRasterMediaProxy } = process.env
  .TEST_BUILT_ARTIFACT
  ? await import("magic-sandbox")
  : await import("../src/index.ts");

let browser;
beforeAll(async () => {
  browser = await puppeteer.launch({
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });
});
afterAll(() => browser?.close());

async function fixture(body, test) {
  const page = await browser.newPage();
  const network = [];
  try {
    // Give srcdoc a real base URL so an early native request is observable.
    await page.setRequestInterception(true);
    page.on("request", (r) => {
      if (!r.url().startsWith("http")) return r.continue();
      network.push(r.url());
      return r.respond({
        status: 200,
        contentType: "text/html",
        body: "<iframe sandbox='allow-scripts'></iframe>",
      });
    });
    await page.goto("https://fixture.test/");
    const html = magicSandbox(
      { "index.html": body },
      {
        proxyRoutes: [
          { paths: ["assets/*"], media: true },
          { paths: ["data/*"] },
        ],
        proxyTimeoutMs: 1000,
      },
    );
    await page.evaluate((html) => {
      const iframe = document.querySelector("iframe");
      const requests = (window.requests = []);
      const canvas = document.createElement("canvas");
      canvas.width = 2;
      canvas.height = 1;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#1d5a9c";
      ctx.fillRect(0, 0, 2, 1);
      const png = Uint8Array.from(atob(canvas.toDataURL().split(",")[1]), (c) =>
        c.charCodeAt(0),
      );
      const raster = (s) =>
        Uint8Array.from(atob(s), (c) => c.charCodeAt(0)).buffer;
      // One second of a solid-color VP8 video, with no audio track.
      const video =
        "GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwH/////////EU2bdKtNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHLTbuMU6uEElTDZ1OsggEY7AEAAAAAAABoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmpSrXsYMPQkBNgIxMYXZmNjEuNy4xMDNXQYxMYXZmNjEuNy4xMDMWVK5ryK4BAAAAAAAAP9eBAXPFiIoSFM62fQBUnIEAIrWcg3VuZIiBAIaFVl9WUDiDgQEj44OEC+vCAOCQsIEQuoEQmoECVbCEVbmBARJUw2fXc3OfY8CAZ8iZRaOHRU5DT0RFUkSHjExhdmY2MS43LjEwM3NzsmPAi2PFiIoSFM62fQBUZ8ihRaOHRU5DT0RFUkSHlExhdmM2MS4xOS4xMDEgbGlidnB4H0O2dUCa54EAo7mBAACAcAIAnQEqEAAQAABHCIWFiIWEiAICAnWqAgy9zgD+/43k//20D/9tA//bQP/toH+N5vNasQCjlYEAyACxAQAFEKwAGAAYWC/0AAgAAKOVgQGQALEBAAUQrAAYABhYL/QACAAAo5WBAlgAsQEABRCsABgAGFgv9AAIAACjlYEDIACxAQAFEKwAGAAYWC/0AAgAAA==";
      function fixtureReply(path) {
        switch (path.split("/").pop()) {
          case "doc":
            return { content: "café" };
          case "blocked":
            return { status: 403 };
          case "oversize":
            return {
              mimeType: "image/png",
              bytes: new ArrayBuffer(10 * 1024 * 1024 + 1),
            };
          case "wrong-mime":
            return { mimeType: "image/svg+xml", bytes: png.buffer };
          case "wrong-bytes":
            return {
              mimeType: "image/png",
              bytes: new Uint8Array([1, 2, 3]).buffer,
            };
          case "broken":
            return { mimeType: "image/png", bytes: png.slice(0, 8).buffer };
          case "clip.webm":
            return { mimeType: "video/webm", bytes: raster(video) };
          case "plot.gif":
            return {
              mimeType: "image/gif",
              bytes: raster("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=="),
            };
          case "plot.jpeg":
          case "plot.webp": {
            const mimeType = "image/" + path.split(".").pop();
            return {
              mimeType,
              bytes: raster(canvas.toDataURL(mimeType).split(",")[1]),
            };
          }
          default:
            return { mimeType: "image/png", bytes: png.buffer };
        }
      }
      window.addEventListener("message", (e) => {
        if (
          e.source !== iframe.contentWindow ||
          e.origin !== "null" ||
          e.data?.type !== "proxyRequest"
        )
          return;
        const { requestId, path } = e.data;
        requests.push(path);
        const reply = fixtureReply(path);
        setTimeout(
          () =>
            iframe.contentWindow.postMessage(
              { type: "proxyResponse", requestId, ...reply },
              "*",
            ),
          path.endsWith("slow") ? 175 : 0,
        );
      });
      iframe.srcdoc = html;
    }, html);
    const frame = await (await page.$("iframe")).contentFrame();
    await frame.waitForFunction(
      () =>
        "__magicSandboxResolveAssetURL" in window &&
        document.readyState !== "loading",
    );
    await test(frame, page, network);
  } finally {
    await page.close();
  }
}

it("decodes only declared image sources via the parent, without an early network load", async () => {
  expect(supportsRasterMediaProxy).toBe(true);
  await fixture(
    '<img id="literal" src="./assets/plot.png">',
    async (frame, page, network) => {
      await frame.waitForFunction(
        () => document.querySelector("img").naturalWidth === 2,
      );
      const pixels = await frame.evaluate(async () => {
        const property = document.createElement("img");
        const attribute = document.createElement("img");
        const detached = new Image();
        document.body.append(property, attribute);
        property.src = "./assets/property.png";
        attribute.setAttribute("src", "assets/attribute.png");
        detached.src = "assets/detached.png";
        const imgs = [
          document.querySelector("#literal"),
          property,
          attribute,
          detached,
        ];
        await Promise.all(imgs.map((i) => i.decode()));
        return imgs.map((i) => {
          const ctx = document.createElement("canvas").getContext("2d");
          ctx.drawImage(i, 0, 0);
          return [
            i.naturalWidth,
            i.naturalHeight,
            ...ctx.getImageData(1, 0, 1, 1).data,
          ];
        });
      });
      expect(pixels).toEqual(Array(4).fill([2, 1, 29, 90, 156, 255]));
      expect(await page.evaluate(() => window.requests.slice().sort())).toEqual(
        [
          "assets/attribute.png",
          "assets/detached.png",
          "assets/plot.png",
          "assets/property.png",
        ],
      );
      expect(network.filter((u) => u.includes("/assets/"))).toEqual([]);
      expect(
        await frame.evaluate(async () => {
          const cv = document.createElement("canvas");
          const i = new Image();
          i.src = cv.toDataURL();
          await i.decode();
          const remote = new Image();
          remote.src = "https://fixture.test/ordinary.png";
          const ordinary = new Image();
          ordinary.src = "data/local.png";
          const b = await (await fetch("data/doc")).arrayBuffer();
          return [
            i.naturalWidth,
            remote.getAttribute("src"),
            ordinary.getAttribute("src"),
            ...new Uint8Array(b),
          ];
        }),
      ).toEqual([
        300,
        "https://fixture.test/ordinary.png",
        "data/local.png",
        99,
        97,
        102,
        195,
        169,
      ]);
      expect(await page.evaluate(() => window.requests.length)).toBe(5);
    },
  );
});

it("decodes JPEG, GIF and WebP through the same declared image routes", async () => {
  await fixture("", async (frame) => {
    expect(
      await frame.evaluate(async () =>
        Promise.all(
          ["jpeg", "gif", "webp"].map(async (ext) => {
            const i = new Image();
            i.src = "assets/plot." + ext;
            await i.decode();
            return [i.naturalWidth, i.naturalHeight];
          }),
        ),
      ),
    ).toEqual([
      [2, 1],
      [1, 1],
      [2, 1],
    ]);
  });
});

it("cancels stale requests and releases image URLs on replacement, decode failure and unmount", async () => {
  await fixture("<div id='holder'><img></div>", async (frame) => {
    const result = await frame.evaluate(async () => {
      const img = document.querySelector("img");
      const revoked = [];
      const revoke = URL.revokeObjectURL.bind(URL);
      URL.revokeObjectURL = (u) => {
        revoked.push(u);
        revoke(u);
      };
      img.src = "assets/slow";
      const old = img.decode().then(
        () => false,
        () => true,
      );
      img.src = "assets/first";
      await img.decode();
      const first = img.src;
      img.src = "assets/second";
      await img.decode();
      const second = img.src;
      await new Promise((r) => setTimeout(r, 225));
      const stable = img.src === second;
      const holder = document.querySelector("#holder");
      holder.remove();
      await new Promise((r) => setTimeout(r, 0));
      const removed = !img.hasAttribute("src") && revoked.includes(second);
      document.body.append(holder);
      await new Promise((resolve, reject) => {
        img.onload = resolve;
        img.onerror = reject;
      });
      const restored = img.naturalWidth === 2 && img.src !== second;
      const errors = [];
      for (const path of [
        "wrong-mime",
        "wrong-bytes",
        "blocked",
        "oversize",
        "broken",
      ]) {
        const err = new Promise((r) =>
          img.addEventListener("error", r, { once: true }),
        );
        img.src = "assets/" + path;
        await err;
        errors.push(
          !img.naturalWidth &&
            (!img.hasAttribute("src") || revoked.includes(img.src)),
        );
      }
      return [
        await old,
        revoked.includes(first),
        stable,
        removed,
        restored,
        ...errors,
      ];
    });
    expect(result).toEqual(Array(10).fill(true));
  });
});

it("keeps video playback on a real button gesture", async () => {
  await fixture(
    '<video src="assets/clip.webm"></video><button>Play</button>',
    async (frame) => {
      await frame.waitForFunction(
        () => document.querySelector("video").readyState >= 2,
      );
      await frame.evaluate(() => {
        document.querySelector("button").onclick = () =>
          document.querySelector("video").play();
      });
      await frame.click("button");
      await frame.waitForFunction(
        () => document.querySelector("video").currentTime > 0,
      );
    },
  );
});
