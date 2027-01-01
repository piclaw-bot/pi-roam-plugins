import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pluginFile } from "@earendil-works/chord/plugins";
import type { HttpRequest, HttpResponse } from "@earendil-works/pi-roam/v1/server";
import {
	PDF_PAGE_OPERATIONS,
	PDF_PAGES,
	PDF_PIXELS,
	PDF_SIDE,
	PDF_TIMEOUT_MS,
	PREVIEW_BYTES,
} from "./mail-browse-contract.ts";

// Runs only in the opaque frame. This is the rendering API, not the PDF.js viewer or scripting sandbox.
// A real, separately terminable worker parses the document. No fake-worker fallback, URL source, assets,
// PDF metadata, annotation layer, action handler, forms, XFA, or PDF-authored HTML are used.
const BOOT = `
const canvas = document.querySelector('canvas');
const nonceFromParent = location.hash.slice(1);
if (parent !== window && /^[a-f0-9]{32}$/.test(nonceFromParent)) {
  const channel = new MessageChannel();
  const port = channel.port1;
  let worker, workerUrl, pdf, renderTask, timer, busy = false, closed = false;
  const maxPixels = ${PDF_PIXELS};
  const maxSide = ${PDF_SIDE};
  // PDF.js can request scratch canvases for transparency groups, masks, and image scaling.
  class BoundedCanvasFactory extends DOMCanvasFactory {
    #areas = new Map();
    #total = 0;
    #check(old, width, height) {
      const count = width * height;
      const total = this.#total - old + count;
      if (!(width > 0 && height > 0 && width <= maxSide * 2 && height <= maxSide * 2 &&
            count <= maxPixels && total <= maxPixels * 4)) throw new Error('Canvas limit');
      return total;
    }
    create(width, height) {
      width = Math.ceil(width); height = Math.ceil(height);
      const total = this.#check(0, width, height);
      const entry = super.create(width, height);
      this.#total = total;
      this.#areas.set(entry, width * height);
      return entry;
    }
    reset(entry, width, height) {
      width = Math.ceil(width); height = Math.ceil(height);
      const total = this.#check(this.#areas.get(entry) || 0, width, height);
      super.reset(entry, width, height);
      this.#total = total;
      this.#areas.set(entry, width * height);
    }
    destroy(entry) {
      super.destroy(entry);
      this.#total -= this.#areas.get(entry) || 0;
      this.#areas.delete(entry);
    }
  }
  class LocalAssets {
    async fetch({ kind, filename }) {
      const key = kind + '/' + filename;
      if (!Object.hasOwn(assets, key)) throw new Error('External data is disabled');
      return Uint8Array.fromBase64(assets[key]);
    }
  }
  function dispose() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    renderTask?.cancel();
    worker?.terminate();
    if (workerUrl) URL.revokeObjectURL(workerUrl);
    port.close();
    canvas.width = canvas.height = 0;
  }
  function fail() {
    if (!closed) port.postMessage({ kind: 'unavailable' });
    dispose();
  }
  addEventListener('pagehide', dispose, { once: true });
  port.onmessage = async ({ data }) => {
    if (closed || busy || !data || !Number.isInteger(data.page)) return;
    busy = true;
    timer = setTimeout(fail, ${PDF_TIMEOUT_MS});
    try {
      if (!pdf) {
        if (data.page !== 1 || !(data.bytes instanceof ArrayBuffer) ||
            data.bytes.byteLength === 0 || data.bytes.byteLength > ${PREVIEW_BYTES}) return fail();
        workerUrl = URL.createObjectURL(new Blob([Uint8Array.fromBase64(workerData)], { type: 'text/javascript' }));
        worker = new Worker(workerUrl);
        worker.addEventListener('error', fail, { once: true });
        const task = getDocument({
          data: new Uint8Array(data.bytes), worker: new PDFWorker({ port: worker }),
          stopAtErrors: true, isEvalSupported: false, enableXfa: false,
          disableFontFace: true, useSystemFonts: false, useWorkerFetch: false, useWasm: false,
          disableWorkerRendering: true, isOffscreenCanvasSupported: false, isImageDecoderSupported: false,
          maxImageSize: maxPixels, canvasMaxAreaInBytes: 4 * maxPixels, enableHWA: false,
          CanvasFactory: BoundedCanvasFactory, BinaryDataFactory: LocalAssets,
          standardFontDataUrl: 'local/', cMapUrl: 'local/', cMapPacked: true,
        });
        task.onPassword = fail;
        pdf = await task.promise;
        URL.revokeObjectURL(workerUrl);
        workerUrl = undefined;
        if (!(pdf.numPages >= 1 && pdf.numPages <= ${PDF_PAGES})) return fail();
      } else if (data.bytes !== undefined) return fail();
      if (closed || data.page < 1 || data.page > pdf.numPages) return fail();
      const page = await pdf.getPage(data.page);
      if (closed) return;
      const { width, height } = page.getViewport({ scale: 1 });
      if (!(width > 0 && height > 0 && width <= 14400 && height <= 14400)) return fail();
      const scale = Math.min(1.5, (maxSide - 1) / Math.max(width, height), Math.sqrt((maxPixels - 2 * maxSide) / (width * height)));
      const viewport = page.getViewport({ scale });
      const w = Math.ceil(viewport.width), h = Math.ceil(viewport.height);
      if (!(w > 0 && h > 0 && w <= maxSide && h <= maxSide && w * h <= maxPixels)) return fail();
      canvas.width = w;
      canvas.height = h;
      // Use the static rendering intent to avoid an off-screen opaque iframe's suspended animation frames.
      // This only uses the canvas API; it never opens or invokes print UI or PDF actions.
      renderTask = page.render({
        canvas, viewport, intent: 'print', annotationMode: AnnotationMode.DISABLE, background: '#fff',
        operationsFilter(index) {
          if (index >= ${PDF_PAGE_OPERATIONS}) throw new Error('Page complexity limit');
          return true;
        },
      });
      renderTask.onContinue = (next) => setTimeout(() => { if (!closed) next(); }, 0);
      await renderTask.promise;
      renderTask = undefined;
      page.cleanup();
      await pdf.cleanup();
      if (!closed) port.postMessage({ kind: 'rendered', page: data.page, count: pdf.numPages });
    } catch { fail(); }
    finally { clearTimeout(timer); busy = false; }
  };
  parent.postMessage({ kind: 'crm-pdf-ready', token: nonceFromParent }, '*', [channel.port2]);
}
`;

async function sources() {
	const require = createRequire(pluginFile("package.json"));
	const entry = require.resolve("pdfjs-dist/build/pdf.mjs");
	const root = dirname(dirname(entry));
	const [script, worker, fonts, cmaps] = await Promise.all([
		readFile(entry, "utf8"),
		readFile(require.resolve("pdfjs-dist/build/pdf.worker.min.mjs"), "utf8").then(classicWorker),
		localAssets(join(root, "standard_fonts"), "standardFontDataUrl", /^(Foxit\w+\.pfb|LiberationSans-\w+\.ttf)$/),
		localAssets(join(root, "cmaps"), "cMapUrl", /^[A-Za-z0-9_-]+\.bcmap$/),
	]);
	return `${script}\nconst workerData = '${worker}';\nconst assets = ${JSON.stringify({ ...fonts, ...cmaps })};\n${BOOT}`.replace(
		/<\/script/gi,
		"<\\/script",
	);
}

// A sandboxed opaque document can use a classic blob worker. Chromium rejects a module blob
// worker here. Adapt just the module URL and export in the pinned, self-contained distribution.
// A distribution change must be audited here; it cannot silently pick a new loader or fallback.
function classicWorker(source: string): string {
	const end = /export\{WorkerMessageHandler\};\s*$/;
	if (!end.test(source) || source.split("import.meta.url").length !== 3) {
		throw new Error("Unexpected CRM PDF worker distribution");
	}
	const classic = source.replaceAll("import.meta.url", "self.location.href").replace(end, "");
	return Buffer.from(classic).toString("base64");
}

// Package assets, not paths from PDF input. The frame gets a fixed, local name-to-bytes map.
async function localAssets(folder: string, kind: string, pattern: RegExp) {
	const names = (await readdir(folder)).filter((name) => pattern.test(name));
	return Object.fromEntries(
		await Promise.all(names.map(async (name) => [`${kind}/${name}`, await readFile(join(folder, name), "base64")])),
	);
}

let staticSource: Promise<string> | undefined;

/** This public route serves the same trusted renderer to everyone. No private bytes or identities in HTTP. */
export async function pdfFrame({ nonce, framer }: HttpRequest): Promise<HttpResponse> {
	staticSource ??= sources().catch((error) => {
		staticSource = undefined;
		throw error;
	});
	const source = await staticSource;
	return {
		kind: "html",
		headers: {
			"Cache-Control": "no-store",
			"Referrer-Policy": "no-referrer",
			"X-Content-Type-Options": "nosniff",
			"Content-Security-Policy": [
				"sandbox allow-scripts",
				"default-src 'none'",
				`script-src 'nonce-${nonce}'`,
				`style-src 'nonce-${nonce}'`,
				"worker-src blob:",
				"connect-src 'none'",
				"base-uri 'none'",
				"form-action 'none'",
				`frame-ancestors 'self'${framer ? ` ${framer}` : ""}`,
			].join("; "),
		},
		body: `<!doctype html><meta charset="utf-8"><meta name="color-scheme" content="light dark"><style nonce="${nonce}">html{color-scheme:light dark}body{margin:0;text-align:center}canvas{display:block;max-width:100%;height:auto;margin:auto}</style><canvas></canvas><script type="module" nonce="${nonce}">${source}</script>`,
	};
}
