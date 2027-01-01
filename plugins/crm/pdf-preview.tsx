import { Button, Stack } from "@earendil-works/elanor-react";
import { useMessages } from "@earendil-works/pi-roam/v1/web";
import { useLayoutEffect, useRef, useState } from "react";
import { LoadingStatus } from "../../shared/loading-status/loading-status.tsx";
import { PDF_PAGES, PDF_ROUTE, PDF_TIMEOUT_MS } from "./mail-browse-contract.ts";
import { messages } from "./messages.ts";
import styles from "./web.module.css";

export function PdfPreview({ bytes }: { readonly bytes: Uint8Array }) {
	const { t } = useMessages(messages);
	const frame = useRef<HTMLIFrameElement>(null);
	const go = useRef<(page: number) => void>(undefined);
	const [failed, setFailed] = useState(false);
	const [pending, setPending] = useState(true);
	const [page, setPage] = useState(1);
	const [count, setCount] = useState(0);
	useLayoutEffect(() => {
		const element = frame.current;
		if (!element) return;
		const token = Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) => n.toString(16).padStart(2, "0")).join(
			"",
		);
		let active = true;
		let port: MessagePort | undefined;
		let requested = 1;
		let waiting = true;
		let timer: ReturnType<typeof setTimeout>;
		function dispose() {
			active = false;
			clearTimeout(timer);
			window.removeEventListener("message", ready);
			port?.close();
			go.current = undefined;
		}
		function fail() {
			if (!active) return;
			dispose();
			setFailed(true);
		}
		function ready(event: MessageEvent) {
			if (
				!active ||
				event.source !== element?.contentWindow ||
				event.origin !== "null" ||
				event.data?.kind !== "crm-pdf-ready" ||
				event.data.token !== token ||
				event.ports.length !== 1
			)
				return;
			window.removeEventListener("message", ready);
			port = event.ports[0]!;
			port.onmessage = ({ data }) => {
				if (!active || !waiting) return;
				if (
					data?.kind !== "rendered" ||
					data.page !== requested ||
					!Number.isInteger(data.count) ||
					data.count < requested ||
					data.count > PDF_PAGES
				)
					return fail();
				clearTimeout(timer);
				waiting = false;
				setPage(requested);
				setCount(data.count);
				setPending(false);
			};
			port.onmessageerror = fail;
			go.current = (next) => {
				if (!active || waiting || next < 1 || next > PDF_PAGES) return;
				waiting = true;
				requested = next;
				setPending(true);
				timer = setTimeout(fail, PDF_TIMEOUT_MS);
				port?.postMessage({ page: next });
			};
			const payload = new Uint8Array(bytes).buffer;
			port.postMessage({ page: requested, bytes: payload }, [payload]);
		}
		window.addEventListener("message", ready);
		timer = setTimeout(fail, PDF_TIMEOUT_MS + 2500);
		element.src = `${PDF_ROUTE}#${token}`;
		return dispose;
	}, [bytes]);
	if (failed) return <output>{t("mailPreviewUnsupported")}</output>;
	return (
		<Stack gap="small" align="stretch">
			<LoadingStatus label={pending ? t("mailPdfLoading") : undefined} />
			{count > 0 && (
				<div className={styles.mailActions}>
					<Button hierarchy="secondary" disabled={pending || page <= 1} onClick={() => go.current?.(page - 1)}>
						{t("mailPrevious")}
					</Button>
					<span aria-live="polite">{t("mailPdfPage", page, count)}</span>
					<Button hierarchy="secondary" disabled={pending || page >= count} onClick={() => go.current?.(page + 1)}>
						{t("mailNext")}
					</Button>
				</div>
			)}
			<iframe
				ref={frame}
				data-crm-pdf=""
				className={styles.mailFrame}
				title={t("mailPdfTitle")}
				sandbox="allow-scripts"
				referrerPolicy="no-referrer"
				tabIndex={-1}
			/>
		</Stack>
	);
}
