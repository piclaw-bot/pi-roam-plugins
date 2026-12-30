// Lazy KaTeX / Mermaid (Pele) rendering for Flint (#348), built on Elanor
// Markdown's engines so Reading mode and Live Preview share one cached,
// trust-disabled pipeline. KaTeX and Pele load on first use only — a note
// without math or diagrams never pays for them. Live Preview renders KaTeX
// as MathML (native browser typesetting, no webfont/CSS inside the editor's
// shadow DOM); Reading mode uses the host Formula/Diagram components with
// full KaTeX HTML. Diagrams become SVG blob images in Live Preview, so no
// diagram markup or script ever enters the editor DOM.

import { katexMath, mathEngine, peleDiagrams } from "@earendil-works/elanor-markdown/engines";

/** Reading-mode engines for `MarkdownEnginesProvider`. */
export const flintReadingMath = katexMath(() => import("katex").then((module) => module.default));
export const flintReadingDiagram = peleDiagrams(() => import("pele/lazy"));

const liveMath = mathEngine(async () => {
	const katex = (await import("katex")).default;
	return (tex, layout) => {
		let reachesOutside = false;
		try {
			const markup = katex.renderToString(tex, {
				displayMode: layout === "display",
				output: "mathml",
				throwOnError: true,
				trust: () => {
					reachesOutside = true;
					return false;
				},
				strict: "ignore",
				maxSize: 20,
				maxExpand: 1000,
			});
			return reachesOutside ? null : markup;
		} catch {
			return null; // Parse error: caller keeps the TeX source visible.
		}
	};
});

const liveDiagram = peleDiagrams(() => import("pele/lazy"));

/** Typeset TeX to MathML, or null when it cannot be rendered safely. */
export function renderMath(tex: string, display: boolean): Promise<string | null> {
	return liveMath.draw(tex, display ? "display" : "inline").catch(() => null);
}

export function peekMath(tex: string, display: boolean): string | null | undefined {
	return liveMath.peek(tex, display ? "display" : "inline");
}

/** Render Mermaid source to SVG (Pele), or null on a diagram error. */
export function renderDiagram(source: string): Promise<string | null> {
	return liveDiagram.draw(source).catch(() => null);
}

export function peekDiagram(source: string): string | null | undefined {
	return liveDiagram.peek(source);
}

const FORBIDDEN_TAGS = new Set(["script", "iframe", "object", "embed", "link", "meta", "base", "form", "style"]);

/**
 * Insert renderer HTML (KaTeX MathML) into `host` after stripping anything
 * executable: forbidden tags, event-handler attributes and non-http(s)
 * hrefs. Renderer output is already trust-disabled; this is defence in depth
 * for the editor's shadow DOM.
 */
export function insertSanitisedHtml(host: HTMLElement, html: string): void {
	const doc = new DOMParser().parseFromString(html, "text/html");
	const walk = (node: Node) => {
		for (const child of [...node.childNodes]) {
			if (child instanceof Element) {
				if (FORBIDDEN_TAGS.has(child.tagName.toLowerCase())) {
					child.remove();
					continue;
				}
				for (const attr of [...child.attributes]) {
					const name = attr.name.toLowerCase();
					if (name.startsWith("on") || name === "style") child.removeAttribute(attr.name);
					else if ((name === "href" || name === "xlink:href") && !/^(?:https?:|#)/i.test(attr.value)) {
						child.removeAttribute(attr.name);
					}
				}
			}
			walk(child);
		}
	};
	walk(doc.body);
	host.replaceChildren(...[...doc.body.childNodes].map((node) => host.ownerDocument.importNode(node, true)));
}

/** SVG markup as a blob URL for an `<img>` — scripts cannot run in image context. */
export function svgBlobUrl(svg: string): string {
	return URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
}
