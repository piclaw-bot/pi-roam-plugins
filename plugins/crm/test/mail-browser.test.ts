import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context, Workspace } from "@earendil-works/pi-roam/v1";
import { Things } from "@earendil-works/pi-roam/v1/server";
import {
	BROWSER_SKIP,
	DESKTOP,
	openPage,
	PHONE,
	person,
	targetPath,
	thingsStore,
} from "@earendil-works/pi-roam/v1/testing";
import { type ArchiveId, ArchiveKind, ArchiveView } from "../contract.ts";
import { CrmStore } from "../crm-store.ts";
import { PDF_ROUTE } from "../mail-browse-contract.ts";
import { crmPlugin } from "../plugin.ts";
import { stageCrm } from "./crm-fixture.ts";
import { fixturePdf, fixturePng, mailMime } from "./mail-fixture.ts";

const buttons = (text: string, container = "document") =>
	`Array.from(${container}.querySelectorAll('button')).find(b => b.textContent.trim() === ${JSON.stringify(text)})`;

test(
	"CRM mail results, genuine threads, isolated previews, keyboard, scheme and live revocation",
	{ skip: BROWSER_SKIP, timeout: 180_000 },
	async () => {
		const source = await stageCrm();
		let leaked = 0;
		const trap = createServer((_req, res) => {
			leaked++;
			res.end("Unexpected request");
		});
		await new Promise<void>((resolve) => trap.listen(0, "127.0.0.1", resolve));
		try {
			const address = trap.address();
			assert.ok(address && typeof address !== "string");
			const url = `http://127.0.0.1:${address.port}/sender-resource`;
			const page = await openPage(
				{
					plugins: [source],
					as: async (server, ctx) => {
						const pi = await server.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), ctx);
						return person(server, { name: "Mail browser viewer", in: [pi], role: "viewer" }, ctx);
					},
					viewport: DESKTOP,
				},
				context,
			);
			try {
				const { server, browser, as } = page;
				assert.equal(as.kind, "person");
				const pi = await server.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
				const archives = await server.host.root(async (ctx) => {
					const ws = await ctx.get(Workspace, { workspace: pi });
					return Promise.all(
						["Mail fixtures", "Separate archive"].map(
							async (name) =>
								(await ws.makeThing!({ kind: ArchiveKind.name, name, input: {} }, ctx)).thing as ArchiveId,
						),
					);
				}, context);
				const archive = archives[0]!;
				const path = join(server.dataDir, "crm", archive);
				await mkdir(path, { recursive: true });
				const pdf = await fixturePdf(url);
				const raw = mailMime(
					[
						{ name: "two-pages.pdf", mime: "application/pdf", data: pdf },
						{ name: "pixel.png", mime: "image/png", data: fixturePng() },
						{
							name: "bad.pdf",
							mime: "application/pdf",
							data: Buffer.from("%PDF-1.7\nxref\nthis is not a document\nstartxref\n9\n%%EOF"),
						},
					],
					`<p><b>Formatted fixture body</b> <a href="${url}">link text</a></p><img src="${url}"><form action="${url}"><input></form><style>p{background:url(${url})}</style><meta http-equiv="refresh" content="0;url=${url}">`,
				);
				const store = new CrmStore(join(path, "crm.sqlite"));
				try {
					store.upsertContact("Fixture correspondent", { email: "sender@example.test" });
					store.putRaw(raw, {
						subject: "Search result report",
						threadId: "fixture-thread",
						sentAt: "2027-01-02T00:00:00.000Z",
						from: "sender@example.test",
						fromName: "Fixture",
						bodyText: "Stored plain fixture body.",
						hasAttachments: true,
					});
					store.putRaw(Buffer.from("Synthetic earlier"), {
						subject: "Earlier subject",
						threadId: "fixture-thread",
						sentAt: "2027-01-01T00:00:00.000Z",
						from: "different@example.test",
						bodyText: "Earlier body unique to the thread",
					});
					store.putRaw(Buffer.from("Synthetic unrelated"), {
						subject: "Recent unrelated",
						sentAt: "2027-01-03T00:00:00.000Z",
						from: "sender@example.test",
					});
				} finally {
					store.close();
				}
				const renderer = await fetch(`http://127.0.0.1:${server.port}${PDF_ROUTE}`);
				assert.equal(renderer.status, 200);
				assert.match(
					renderer.headers.get("content-security-policy") ?? "",
					/sandbox allow-scripts; default-src 'none'.*worker-src blob:; connect-src 'none'/,
				);
				const rendererSource = await renderer.text();
				assert.doesNotMatch(rendererSource, /Formatted fixture body|sender-resource|two-pages\.pdf/);
				await page.open(
					targetPath([pi], { kind: "thing", thing: archive, workspace: pi }, { kind: "view", view: ArchiveView }),
				);
				await browser.wait(
					`document.querySelector('[data-crm-navigator-rows]')?.textContent.includes('Fixture correspondent')`,
				);
				await browser.evaluate(`${buttons("Open")}.click()`);
				await browser.wait(
					`document.querySelector('[data-crm-navigator-mail]')?.textContent.includes('Search result report')`,
				);
				await browser.evaluate(
					`${buttons("Search result report", "document.querySelector('[data-crm-navigator-mail]')")}.focus()`,
				);
				await browser.enter();
				await browser.wait(
					`document.querySelector('[data-crm-plain]')?.textContent.includes('Stored plain fixture')`,
				);
				assert.deepEqual(
					await browser.evaluate(
						`Array.from(document.querySelectorAll('[data-crm-thread] [data-crm-mail-title]')).map(b => b.textContent.trim())`,
					),
					["Earlier subject", "Search result report"],
				);
				await browser.evaluate(`${buttons("Close thread")}.click()`);
				assert.equal(await browser.evaluate(`document.activeElement?.textContent.trim()`), "Search result report");
				await browser.evaluate(
					`Array.from(document.querySelectorAll('button[aria-haspopup=menu]')).find(el => el.textContent.includes('Contacts')).click()`,
				);
				await browser.wait(
					`!!Array.from(document.querySelectorAll('[role=menuitemradio]')).find(el => el.textContent.trim() === 'Messages')`,
				);
				await browser.evaluate(
					`Array.from(document.querySelectorAll('[role=menuitemradio]')).find(el => el.textContent.trim() === 'Messages').click()`,
				);
				await browser.wait(
					`document.querySelector('[data-crm-mail-results]')?.textContent.includes('Recent unrelated')`,
				);
				const attachmentIndicators = await browser.evaluate(
					`Array.from(document.querySelectorAll('[data-crm-mail-results] [data-crm-mail-row]')).map(row => [row.querySelector('button').textContent.trim(), row.querySelector('[data-crm-has-attachments]')?.textContent.trim() ?? null])`,
				);
				assert.deepEqual(attachmentIndicators, [
					["Recent unrelated", null],
					["Search result report", "Has attachments"],
					["Earlier subject", null],
				]);
				await browser.type("[data-crm-mail-search]", "Search result");
				await browser.enter();
				await browser.wait(
					`document.querySelector('[data-crm-mail-results]')?.textContent.includes('Search results')`,
				);
				assert.deepEqual(
					await browser.evaluate(
						`Array.from(document.querySelectorAll('[data-crm-mail-results] [data-crm-mail-title]')).map(b => b.textContent.trim())`,
					),
					["Search result report"],
				);
				await browser.click("[data-crm-mail-results] [data-crm-mail-title]");
				await browser.wait(
					`document.querySelector('[data-crm-plain]')?.textContent.includes('Stored plain fixture')`,
				);
				const resultsFirst = await browser.evaluate<boolean>(
					`Boolean(document.querySelector('[data-crm-mail-results]').compareDocumentPosition(document.querySelector('[data-crm-thread]')) & Node.DOCUMENT_POSITION_FOLLOWING)`,
				);
				const previewMounted = await browser.evaluate<boolean>(
					`Boolean(document.querySelector('[data-crm-rich], [data-crm-pdf], [data-crm-attachments]'))`,
				);
				assert.equal(resultsFirst, true);
				assert.equal(previewMounted, false);
				await browser.evaluate(`${buttons("Show formatted body")}.click()`);
				await browser.wait(`!!document.querySelector('[data-crm-rich]')`);
				const iframe = await browser.evaluate<{ sandbox: string; content: string }>(
					`(() => { const f = document.querySelector('[data-crm-rich]'); return { sandbox: f.getAttribute('sandbox'), content: f.srcdoc }; })()`,
				);
				assert.equal(iframe.sandbox, "");
				assert.match(iframe.content, /<b>Formatted fixture body<\/b> link text/);
				assert.doesNotMatch(iframe.content, /sender-resource|<a[ >]|<img|<form|refresh/);
				await browser.wait(`document.querySelector('[data-crm-rich]').contentDocument === null`);
				await browser.evaluate(`${buttons("Show plain text")}.click()`);
				await browser.evaluate(`${buttons("List attachments")}.click()`);
				await browser.wait(`!!document.querySelector('[aria-label="Preview two-pages.pdf"]')`);
				// Even a caller that supplies the right token and an opaque-origin claim is not the selected frame.
				await browser.evaluate(`(() => {
					window.wrongFrameReceivedCrmBytes = false;
					const observer = new MutationObserver(() => {
						const frame = document.querySelector('[data-crm-pdf][src]');
						if (!frame) return;
						observer.disconnect();
						const channel = new MessageChannel();
						channel.port1.onmessage = () => { window.wrongFrameReceivedCrmBytes = true; channel.port1.close(); };
						const token = new URL(frame.src).hash.slice(1);
						window.dispatchEvent(new MessageEvent('message', { source: window, origin: 'null', data: {kind: 'crm-pdf-ready', token}, ports: [channel.port2] }));
					});
					observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
				})()`);
				await browser.click('[aria-label="Preview two-pages.pdf"]');
				await browser.wait(
					`document.querySelector('[data-crm-file-preview]')?.textContent.includes('Page 1 of 2') || document.querySelector('[data-crm-file-preview]')?.textContent.includes('No safe preview')`,
				);
				assert.match(await browser.text("[data-crm-file-preview]"), /Page 1 of 2/, browser.console.join("\n"));
				assert.equal(await browser.evaluate(`window.wrongFrameReceivedCrmBytes`), false);
				await browser.click("[data-crm-pdf]");
				assert.equal(
					await browser.evaluate(`document.querySelector('[data-crm-pdf]').getAttribute('sandbox')`),
					"allow-scripts",
				);
				assert.equal(
					await browser.evaluate(`document.querySelector('[data-crm-pdf]').contentDocument === null`),
					true,
				);
				await browser.evaluate(
					`${buttons("Next page", "document.querySelector('[data-crm-file-preview]')")}.click()`,
				);
				await browser.wait(
					`document.querySelector('[data-crm-file-preview]')?.textContent.includes('Page 2 of 2')`,
				);
				for (const viewport of [DESKTOP, PHONE]) {
					await browser.size(viewport);
					await browser.evaluate(`document.querySelector('[data-crm-mail-search]').focus()`);
					for (const scheme of ["light", "dark"] as const) {
						await browser.colorScheme(scheme);
						await browser.wait(`matchMedia('(prefers-color-scheme: ${scheme})').matches`);
						assert.equal(
							await browser.evaluate(
								`document.activeElement === document.querySelector('[data-crm-mail-search]') && document.activeElement.value === 'Search result' && document.documentElement.scrollWidth <= innerWidth && document.querySelector('[data-crm-file-preview]').textContent.includes('Page 2 of 2')`,
							),
							true,
						);
					}
				}
				await browser.evaluate(`${buttons("Close preview")}.click()`);
				assert.equal(
					await browser.evaluate(`document.activeElement.getAttribute('aria-label')`),
					"Preview two-pages.pdf",
				);
				await browser.evaluate(`(() => {
					const originalUrl = URL.createObjectURL;
					URL.createObjectURL = (blob) => {
						if (blob.type === 'application/octet-stream') blob.arrayBuffer().then(buffer => { window.crmDownloadBytes = new Uint8Array(buffer).toBase64(); });
						return originalUrl(blob);
					};
					const originalClick = HTMLAnchorElement.prototype.click;
					HTMLAnchorElement.prototype.click = function() {
						if (this.download) { window.crmDownloadName = this.download; return; }
						return originalClick.call(this);
					};
					document.querySelector('[aria-label="Download two-pages.pdf"]').click();
				})()`);
				await browser.wait(
					`typeof window.crmDownloadBytes === 'string' && window.crmDownloadName === 'two-pages.pdf'`,
				);
				assert.equal(await browser.evaluate(`window.crmDownloadBytes`), Buffer.from(pdf).toString("base64"));
				await browser.evaluate(`document.querySelector('[aria-label="Preview bad.pdf"]').click()`);
				await browser.wait(
					`document.querySelector('[data-crm-file-preview]')?.textContent.includes('No safe preview')`,
				);
				await browser.evaluate(
					`window.revokedCrm = []; const prior = URL.revokeObjectURL; URL.revokeObjectURL = (url) => { window.revokedCrm.push(url); prior(url); }; document.querySelector('[aria-label="Preview pixel.png"]').click()`,
				);
				await browser.wait(`!!document.querySelector('[data-crm-file-preview] img')?.naturalWidth`);
				const blob = await browser.evaluate<string>(`document.querySelector('[data-crm-file-preview] img').src`);
				const registry = await thingsStore(server.host, context);
				const grant = (role: "viewer" | "none") =>
					registry.setRole(
						{
							workspace: pi,
							thing: archive,
							party: { kind: "person", person: as.person },
							role,
							source: { kind: "plugin", plugin: crmPlugin.name },
							by: { kind: "plugin", plugin: crmPlugin.name },
						},
						context,
					);
				await grant("none");
				await browser.wait(
					`!document.querySelector('[data-crm-mail-search], [data-crm-thread], [data-crm-file-preview]') && window.revokedCrm.includes(${JSON.stringify(blob)})`,
				);
				await grant("viewer");
				await page.open(
					targetPath(
						[pi],
						{ kind: "thing", thing: archives[1]!, workspace: pi },
						{ kind: "view", view: ArchiveView },
					),
				);
				await browser.wait(`document.body.innerText.includes('0 messages')`);
				assert.equal(
					await browser.evaluate(`document.body.innerText.includes('Stored plain fixture body.')`),
					false,
				);
				assert.equal(leaked, 0);
				assert.deepEqual(await browser.others(), []);
				assert.deepEqual(await browser.leave(), []);
				assert.deepEqual(browser.errors, []);
				assert.deepEqual(server.errors, []);
			} finally {
				await page.close(context);
			}
		} finally {
			await new Promise<void>((resolve) => trap.close(() => resolve()));
			await rm(source, { recursive: true, force: true });
		}
	},
);
